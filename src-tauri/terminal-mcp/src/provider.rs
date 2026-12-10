use crate::{endpoint, Request};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const MAX_HOOK_INPUT: usize = 64 * 1024;
pub const HOOK_DEADLINE: Duration = Duration::from_millis(if cfg!(windows) { 1200 } else { 500 });

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
    Agy,
}

impl Provider {
    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Agy => "agy",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum ProviderEventKind {
    UserPromptSubmit,
    PermissionRequest,
    Stop,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct HookIdentity {
    pub provider_session_key: String,
    pub turn_key: Option<String>,
    pub occurrence_key: Option<String>,
}

impl HookIdentity {
    pub(crate) fn valid(&self) -> bool {
        let is_key = |key: &str| {
            key.len() == 64
                && key
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        };
        is_key(&self.provider_session_key)
            && self.turn_key.as_deref().is_none_or(is_key)
            && self.occurrence_key.as_deref().is_none_or(is_key)
    }
}

pub fn opaque_key(domain: &[u8], parts: &[&[u8]]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update((domain.len() as u64).to_be_bytes());
    hash.update(domain);
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part);
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    hash.finalize()
        .iter()
        .flat_map(|byte| {
            [
                char::from(HEX[usize::from(byte >> 4)]),
                char::from(HEX[usize::from(byte & 0x0f)]),
            ]
        })
        .collect()
}

#[derive(Deserialize)]
struct HookInput<'a> {
    hook_event_name: ProviderEventKind,
    #[serde(borrow)]
    session_id: std::borrow::Cow<'a, str>,
    turn_id: Option<&'a str>,
    prompt_id: Option<&'a str>,
    tool_use_id: Option<&'a str>,
    agent_id: Option<serde::de::IgnoredAny>,
    agent_type: Option<serde::de::IgnoredAny>,
    agent_transcript_path: Option<serde::de::IgnoredAny>,
}

fn deserialize_optional_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct OptionalU64Visitor;
    impl<'de> serde::de::Visitor<'de> for OptionalU64Visitor {
        type Value = Option<u64>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an optional u64 or numeric string")
        }

        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<Self::Value, E> {
            Ok(Some(value))
        }

        fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<Self::Value, E> {
            u64::try_from(value).map(Some).map_err(E::custom)
        }

        fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
            value.parse::<u64>().map(Some).map_err(E::custom)
        }

        fn visit_some<D2: serde::Deserializer<'de>>(
            self,
            deserializer: D2,
        ) -> Result<Self::Value, D2::Error> {
            deserializer.deserialize_any(self)
        }
    }

    deserializer.deserialize_option(OptionalU64Visitor)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyHookInput<'a> {
    #[serde(borrow)]
    hook_event_name: std::borrow::Cow<'a, str>,
    #[serde(borrow)]
    conversation_id: std::borrow::Cow<'a, str>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    invocation_num: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_u64")]
    initial_num_steps: Option<u64>,
    #[serde(borrow)]
    termination_reason: Option<std::borrow::Cow<'a, str>>,
    fully_idle: Option<bool>,
}

fn parse_agy_hook(bytes: &[u8]) -> Option<Request> {
    let input: AgyHookInput<'_> = serde_json::from_slice(bytes).ok()?;
    let valid_id = |id: &str| !id.trim().is_empty() && id.len() <= 256;
    if !valid_id(&input.conversation_id) {
        return None;
    }

    let provider_session_key = opaque_key(
        b"provider-session",
        &[
            Provider::Agy.id().as_bytes(),
            input.conversation_id.as_bytes(),
        ],
    );
    let session = provider_session_key.as_bytes();

    match input.hook_event_name.as_ref() {
        "PreInvocation" => {
            // Proto3 protojson may omit default zero values (invocationNum == 0, initialNumSteps == 0).
            if input.invocation_num.unwrap_or(0) != 0 {
                return None;
            }
            let step_str = input.initial_num_steps.unwrap_or(0).to_string();
            let turn_key = Some(opaque_key(
                b"provider-turn",
                &[session, step_str.as_bytes()],
            ));
            let occurrence_key = turn_key
                .as_ref()
                .map(|turn| opaque_key(b"submit", &[session, turn.as_bytes()]));
            Some(Request::AgentHook {
                provider: Provider::Agy,
                event: ProviderEventKind::UserPromptSubmit,
                identity: HookIdentity {
                    provider_session_key,
                    turn_key,
                    occurrence_key,
                },
            })
        }
        "Stop" => {
            if input.fully_idle == Some(false)
                || input.termination_reason.as_deref() == Some("USER_CANCELED")
            {
                return None;
            }
            Some(Request::AgentHook {
                provider: Provider::Agy,
                event: ProviderEventKind::Stop,
                identity: HookIdentity {
                    provider_session_key,
                    turn_key: None,
                    occurrence_key: None,
                },
            })
        }
        _ => None,
    }
}

pub(crate) fn parse_hook(provider: Provider, bytes: &[u8]) -> Option<Request> {
    if bytes.len() > MAX_HOOK_INPUT {
        return None;
    }
    if provider == Provider::Agy {
        return parse_agy_hook(bytes);
    }
    let input: HookInput<'_> = serde_json::from_slice(bytes).ok()?;
    let valid_id = |id: &str| !id.trim().is_empty() && id.len() <= 256;
    if !valid_id(&input.session_id)
        || input.agent_id.is_some()
        || input.agent_type.is_some()
        || input.agent_transcript_path.is_some()
    {
        return None;
    }

    let provider_session_key = opaque_key(
        b"provider-session",
        &[provider.id().as_bytes(), input.session_id.as_bytes()],
    );
    let session = provider_session_key.as_bytes();
    let turn = match provider {
        Provider::Claude => input.prompt_id,
        Provider::Codex => input.turn_id,
        Provider::Agy => unreachable!(),
    };
    let turn_key = turn
        .filter(|id| valid_id(id))
        .map(|id| opaque_key(b"provider-turn", &[session, id.as_bytes()]));
    let occurrence_key = match input.hook_event_name {
        ProviderEventKind::PermissionRequest => {
            input.tool_use_id.filter(|id| valid_id(id)).map(|tool| {
                opaque_key(
                    b"permission",
                    &[
                        session,
                        turn_key.as_deref().unwrap_or_default().as_bytes(),
                        tool.as_bytes(),
                    ],
                )
            })
        }
        ProviderEventKind::UserPromptSubmit => turn_key
            .as_ref()
            .map(|turn| opaque_key(b"submit", &[session, turn.as_bytes()])),
        ProviderEventKind::Stop => turn_key
            .as_ref()
            .map(|turn| opaque_key(b"stop", &[session, turn.as_bytes()])),
    };
    Some(Request::AgentHook {
        provider,
        event: input.hook_event_name,
        identity: HookIdentity {
            provider_session_key,
            turn_key,
            occurrence_key,
        },
    })
}

pub fn run_hook(provider: &str) {
    let provider = match provider {
        "claude" => Provider::Claude,
        "codex" => Provider::Codex,
        "agy" => Provider::Agy,
        _ => return,
    };
    let deadline = Instant::now() + HOOK_DEADLINE;
    let (finished, wait) = mpsc::sync_channel(1);
    // Keep the whole invocation bounded, including synchronous platform discovery inside IPC.
    if thread::Builder::new()
        .spawn(move || {
            forward_hook(provider, deadline);
            let _ = finished.send(());
        })
        .is_ok()
    {
        let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    }
    if provider == Provider::Agy {
        // Antigravity CLI parses hook stdout strictly as protojson; emit an empty valid object.
        let mut out = io::stdout().lock();
        let _ = out.write_all(b"{}\n");
        let _ = out.flush();
    }
}

fn forward_hook(provider: Provider, deadline: Instant) {
    let mut bytes = Vec::new();
    if io::stdin()
        .lock()
        .take(MAX_HOOK_INPUT as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return;
    }
    let Some(request) = parse_hook(provider, &bytes) else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    if !remaining.is_zero() {
        let _ = runtime
            .block_on(async { tokio::time::timeout(remaining, endpoint::notify(request)).await });
    }
}
