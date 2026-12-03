use super::origin::Origin;
use oterm_mcp_ipc::provider::{opaque_key, HookIdentity, Provider, ProviderEventKind};
use serde::Serialize;
use uuid::Uuid;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProviderEvent {
    session_id: Uuid,
    agent_id: Provider,
    #[serde(rename = "type")]
    event: ProviderEventKind,
    agent_instance_key: String,
    provider_session_key: String,
    turn_key: Option<String>,
    occurrence_key: Option<String>,
}

impl ProviderEvent {
    pub(super) fn from_hook(
        origin: &Origin,
        provider: Provider,
        event: ProviderEventKind,
        hook: HookIdentity,
    ) -> Option<Self> {
        let identity = origin.hook_agent(provider)?;
        Some(Self {
            session_id: origin.session,
            agent_id: provider,
            event,
            agent_instance_key: opaque_key(
                b"local-agent",
                &[
                    origin.session.as_bytes(),
                    provider.id().as_bytes(),
                    &identity.pid.to_be_bytes(),
                    &identity.started.to_be_bytes(),
                ],
            ),
            provider_session_key: hook.provider_session_key,
            turn_key: hook.turn_key,
            occurrence_key: hook.occurrence_key,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn provider_payload_conforms_to_the_renderer_event_contract() {
        let session_id = Uuid::new_v4();
        let payload = ProviderEvent {
            session_id,
            agent_id: Provider::Claude,
            event: ProviderEventKind::PermissionRequest,
            agent_instance_key: "instance".into(),
            provider_session_key: "conversation".into(),
            turn_key: Some("prompt".into()),
            occurrence_key: None,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({
                "sessionId": session_id,
                "agentId": "claude",
                "type": "PermissionRequest",
                "agentInstanceKey": "instance",
                "providerSessionKey": "conversation",
                "turnKey": "prompt",
                "occurrenceKey": null,
            })
        );
    }
}
