use crate::provider::{HookIdentity, Provider, ProviderEventKind};
use serde::{Deserialize, Serialize};
use std::io::{self, ErrorKind};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

pub mod endpoint;
pub mod process;
pub mod provider;
pub mod stdio;

#[cfg(test)]
mod tests;

pub const MAX_REQUEST: usize = 16 * 1024;
pub const MAX_RESPONSE: usize = 256 * 1024;
pub const DEADLINE: Duration = Duration::from_secs(2);
pub const CREATE_DEADLINE: Duration = Duration::from_secs(10);
pub const WRITE_DEADLINE: Duration = Duration::from_secs(5);
pub const UNAVAILABLE: &str = "Terminal unavailable";
pub const ACK: u8 = 1;
pub const RELEASE: u8 = 2;

pub const MAX_CWD_BYTES: usize = 1024;
pub const MAX_SHELL_BYTES: usize = 64;
pub const MAX_TITLE_BYTES: usize = 256;
pub const MAX_TITLE_CHARS: usize = 120;
pub const MAX_COMMAND_BYTES: usize = 4096;
pub const MAX_TERMINALS: usize = 512;

pub const ERR_UNKNOWN_SHELL: &str = "Unknown shell profile";
pub const ERR_INVALID_CWD: &str = "Working directory does not exist";
pub const ERR_TAB_ALREADY_SPLIT: &str = "Cannot split a tab that already has two panes";
pub const ERR_MAX_TERMINALS: &str = "Maximum terminal limit reached";
pub const ERR_CREATE_FAILED: &str = "Failed to create terminal";
pub const ERR_DIFFERENT_GROUP: &str = "Anchor terminal is in a different group";
pub const ERR_NOT_SPLIT_TAB: &str = "Terminal is not in a split tab";
pub const ERR_WRITE_SELF: &str = "Cannot write to your own terminal";
pub const ERR_WRITE_SSH: &str = "Cannot write to an SSH terminal";
pub const ERR_WRITE_BUSY: &str = "Target terminal is busy or has unsent input";
pub const ERR_WRITE_FAILED: &str = "Failed to write to terminal";

pub const CONTROL_ERRORS: &[&str] = &[
    ERR_UNKNOWN_SHELL,
    ERR_INVALID_CWD,
    ERR_TAB_ALREADY_SPLIT,
    ERR_MAX_TERMINALS,
    ERR_CREATE_FAILED,
    ERR_DIFFERENT_GROUP,
    ERR_NOT_SPLIT_TAB,
    ERR_WRITE_SELF,
    ERR_WRITE_SSH,
    ERR_WRITE_BUSY,
    ERR_WRITE_FAILED,
];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SplitDirection {
    Horizontal,
    Vertical,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MoveDirection {
    Up,
    Down,
    Top,
    Bottom,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum ControlKey {
    #[serde(rename = "ctrl+c")]
    CtrlC,
    #[serde(rename = "ctrl+d")]
    CtrlD,
    #[serde(rename = "ctrl+z")]
    CtrlZ,
    #[serde(rename = "enter")]
    Enter,
    #[serde(rename = "escape")]
    Escape,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    ListTerminals {},
    ReadTerminal {
        handle: Option<Uuid>,
    },
    CreateTerminal {
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        shell: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        focus: bool,
        #[serde(default)]
        split: Option<SplitDirection>,
    },
    MoveTerminal {
        #[serde(default)]
        handle: Option<Uuid>,
        #[serde(default)]
        position: Option<usize>,
        #[serde(default)]
        direction: Option<MoveDirection>,
        #[serde(default)]
        before: Option<Uuid>,
        #[serde(default)]
        after: Option<Uuid>,
        #[serde(default)]
        split: Option<SplitDirection>,
        #[serde(default, rename = "swapPanes")]
        swap_panes: bool,
    },
    WriteTerminal {
        handle: Uuid,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        submit: Option<bool>,
        #[serde(default)]
        key: Option<ControlKey>,
    },
    AgentHook {
        provider: Provider,
        event: ProviderEventKind,
        identity: HookIdentity,
    },
}

fn is_forbidden_control(ch: char, allow_tab: bool) -> bool {
    (ch.is_control() && !(allow_tab && ch == '\t')) || matches!(ch, '\u{2028}' | '\u{2029}')
}

fn normalize_cwd(raw: Option<String>) -> Option<Option<String>> {
    let Some(value) = raw else {
        return Some(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_CWD_BYTES
        || trimmed.chars().any(|ch| is_forbidden_control(ch, false))
    {
        return None;
    }
    Some(Some(trimmed.to_owned()))
}

fn normalize_shell(raw: Option<String>) -> Option<Option<String>> {
    let Some(value) = raw else {
        return Some(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SHELL_BYTES
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Some(Some(trimmed.to_owned()))
}

fn normalize_title(raw: Option<String>) -> Option<Option<String>> {
    let Some(value) = raw else {
        return Some(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_TITLE_BYTES
        || trimmed.chars().count() > MAX_TITLE_CHARS
        || trimmed.chars().any(|ch| is_forbidden_control(ch, false))
    {
        return None;
    }
    Some(Some(trimmed.to_owned()))
}

fn normalize_command(raw: Option<String>) -> Option<Option<String>> {
    let Some(value) = raw else {
        return Some(None);
    };
    let stripped = value.trim_end_matches(['\r', '\n']);
    let trimmed = stripped.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_COMMAND_BYTES
        || trimmed.chars().any(|ch| is_forbidden_control(ch, true))
    {
        return None;
    }
    Some(Some(trimmed.to_owned()))
}

fn normalize_write_text(raw: String, submit: bool) -> Option<String> {
    if submit {
        let stripped = raw.trim_end_matches(['\r', '\n']);
        let trimmed = stripped.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_COMMAND_BYTES
            || trimmed.chars().any(|ch| is_forbidden_control(ch, true))
        {
            return None;
        }
        return Some(trimmed.to_owned());
    }
    if raw.is_empty()
        || raw.len() > MAX_COMMAND_BYTES
        || raw.chars().any(|ch| is_forbidden_control(ch, true))
    {
        return None;
    }
    Some(raw)
}

impl Request {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let request: Self = serde_json::from_slice(bytes).ok()?;
        request.validate_and_normalize()
    }

    pub fn validate_and_normalize(self) -> Option<Self> {
        match self {
            Self::ListTerminals {} | Self::ReadTerminal { .. } => Some(self),
            Self::AgentHook { ref identity, .. } => identity.valid().then_some(self),
            Self::CreateTerminal {
                cwd,
                shell,
                title,
                command,
                focus,
                split,
            } => Some(Self::CreateTerminal {
                cwd: normalize_cwd(cwd)?,
                shell: normalize_shell(shell)?,
                title: normalize_title(title)?,
                command: normalize_command(command)?,
                focus,
                split,
            }),
            Self::MoveTerminal {
                handle,
                position,
                direction,
                before,
                after,
                split,
                swap_panes,
            } => {
                let placement_count = usize::from(position.is_some())
                    + usize::from(direction.is_some())
                    + usize::from(before.is_some())
                    + usize::from(after.is_some());
                if placement_count > 1 {
                    return None;
                }
                if placement_count == 0 && split.is_none() && !swap_panes {
                    return None;
                }
                if position.is_some_and(|index| index > MAX_TERMINALS) {
                    return None;
                }
                Some(Self::MoveTerminal {
                    handle,
                    position,
                    direction,
                    before,
                    after,
                    split,
                    swap_panes,
                })
            }
            Self::WriteTerminal {
                handle,
                text,
                submit,
                key,
            } => match (text, key) {
                (Some(text), None) => {
                    let should_submit = submit.unwrap_or(true);
                    let normalized = normalize_write_text(text, should_submit)?;
                    Some(Self::WriteTerminal {
                        handle,
                        text: Some(normalized),
                        submit: Some(should_submit),
                        key: None,
                    })
                }
                (None, Some(key)) if submit.is_none() => Some(Self::WriteTerminal {
                    handle,
                    text: None,
                    submit: None,
                    key: Some(key),
                }),
                _ => None,
            },
        }
    }

    pub fn operation(&self) -> &'static str {
        match self {
            Self::ListTerminals {} => "list_terminals",
            Self::ReadTerminal { .. } => "read_terminal",
            Self::CreateTerminal { .. } => "create_terminal",
            Self::MoveTerminal { .. } => "move_terminal",
            Self::WriteTerminal { .. } => "write_terminal",
            Self::AgentHook { .. } => "agent_hook",
        }
    }

    pub fn is_control(&self) -> bool {
        matches!(
            self,
            Self::CreateTerminal { .. } | Self::MoveTerminal { .. } | Self::WriteTerminal { .. }
        )
    }

    pub fn deadline(&self) -> Duration {
        match self {
            Self::CreateTerminal { .. } => CREATE_DEADLINE,
            Self::WriteTerminal { .. } => WRITE_DEADLINE,
            Self::ListTerminals {}
            | Self::ReadTerminal { .. }
            | Self::MoveTerminal { .. }
            | Self::AgentHook { .. } => DEADLINE,
        }
    }

    pub fn handle(&self) -> Option<Uuid> {
        match self {
            Self::ReadTerminal { handle } | Self::MoveTerminal { handle, .. } => *handle,
            Self::WriteTerminal { handle, .. } => Some(*handle),
            Self::ListTerminals {} | Self::CreateTerminal { .. } | Self::AgentHook { .. } => None,
        }
    }
}

pub async fn read_frame(reader: &mut (impl AsyncRead + Unpin), max: usize) -> io::Result<Vec<u8>> {
    let len = reader.read_u32().await? as usize;
    if len == 0 || len > max {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "Invalid frame length",
        ));
    }
    let mut data = vec![0; len];
    reader.read_exact(&mut data).await?;
    Ok(data)
}

pub async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), data: &[u8]) -> io::Result<()> {
    writer.write_u32(data.len() as u32).await?;
    writer.write_all(data).await
}
