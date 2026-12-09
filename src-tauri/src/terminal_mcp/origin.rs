use super::{
    installed::{Catalog, Role},
    role::{foreground, Agent},
};
use crate::terminal::manager::PtyManager;
use oterm_mcp_ipc::process::{same_executable, Identity, Process, ProcessTable};
use oterm_mcp_ipc::provider::Provider;
use std::{ffi::OsString, path::Path};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use uuid::Uuid;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Origin {
    pub session: Uuid,
    agent: (Identity, Agent),
    chain: Vec<Process>,
}

impl Origin {
    pub(super) fn hook_agent(&self, provider: Provider) -> Option<Identity> {
        let agent = match provider {
            Provider::Claude => Agent::Claude,
            Provider::Codex => Agent::Codex,
            Provider::Agy => Agent::Agy,
        };
        (self.agent.1 == agent).then_some(self.agent.0)
    }
}

pub(super) fn resolve(
    peer_pid: u32,
    app: Identity,
    helper: &Path,
    pty: &PtyManager,
    catalog: &Catalog,
) -> Option<Origin> {
    let chain = ProcessTable::new()?.ancestry(peer_pid, |process| process.identity == app)?;
    if !same_executable(&chain.first()?.executable, helper) {
        return None;
    }
    authorize(
        chain,
        |root| pty.live_mcp_root(root),
        |process| step_for_process(process, catalog),
    )
}

enum Step {
    Shell,
    Agent(Agent, Vec<OsString>),
    CodexWrapper(Vec<OsString>),
}

fn step_for_process(process: &Process, catalog: &Catalog) -> Option<Step> {
    let role = catalog.image(process)?;
    if role == Role::Shell {
        return Some(Step::Shell);
    }
    let pid = Pid::from_u32(process.identity.pid);
    let mut system = System::new().ok()?;
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
    );
    let (_, args) = system.process(pid)?.cmd().split_first()?;
    match role {
        Role::Provider(agent) if foreground(agent, args) => Some(Step::Agent(agent, args.to_vec())),
        Role::CodexNode if catalog.codex_entry_point(args) => {
            Some(Step::CodexWrapper(args[1..].to_vec()))
        }
        _ => None,
    }
}

fn authorize(
    chain: Vec<Process>,
    session: impl Fn(Identity) -> Option<String>,
    step: impl Fn(&Process) -> Option<Step>,
) -> Option<Origin> {
    let (app, ancestors) = chain.split_last()?;
    let (helper, ancestors) = ancestors.split_first()?;
    let (root, _) = ancestors.split_last()?;
    if root.parent != app.identity.pid || helper.identity == root.identity {
        return None;
    }
    let session = Uuid::parse_str(&session(root.identity)?).ok()?;
    let mut agent = None;
    let mut vendor_args = None;
    for process in ancestors {
        match step(process)? {
            Step::Shell => vendor_args = None,
            Step::Agent(id, args) if agent.is_none() => {
                agent = Some((process.identity, id));
                if id == Agent::Codex {
                    vendor_args = Some(args);
                }
            }
            // The packaged Node launcher forwards its arguments to its immediate vendor child.
            Step::CodexWrapper(args) if vendor_args.take().is_some_and(|vendor| vendor == args) => {
            }
            _ => return None,
        }
    }
    Some(Origin {
        session,
        agent: agent?,
        chain,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_provider_hook_key_changes_with_its_live_process_incarnation() {
        use super::super::provider_event::ProviderEvent;
        use oterm_mcp_ipc::provider::{HookIdentity, ProviderEventKind};

        let session = Uuid::new_v4();
        let mut origin = Origin {
            session,
            agent: (
                Identity {
                    pid: 42,
                    started: 3,
                },
                Agent::Claude,
            ),
            chain: Vec::new(),
        };
        let payload = |origin: &Origin, provider| {
            ProviderEvent::from_hook(
                origin,
                provider,
                ProviderEventKind::Stop,
                HookIdentity {
                    provider_session_key: "a".repeat(64),
                    turn_key: Some("b".repeat(64)),
                    occurrence_key: Some("c".repeat(64)),
                },
            )
            .map(|event| serde_json::to_value(event).unwrap())
        };
        let old = payload(&origin, Provider::Claude).unwrap();
        assert_eq!(Some(&old), payload(&origin, Provider::Claude).as_ref());
        assert!(payload(&origin, Provider::Codex).is_none());
        assert!(payload(&origin, Provider::Agy).is_none());
        origin.agent.1 = Agent::Agy;
        assert!(payload(&origin, Provider::Agy).is_some());
        assert!(payload(&origin, Provider::Claude).is_none());
        origin.agent.1 = Agent::Claude;
        origin.agent.0.started += 1;
        let new = payload(&origin, Provider::Claude).unwrap();
        assert_ne!(old["agentInstanceKey"], new["agentInstanceKey"]);
        assert_eq!(old["providerSessionKey"], new["providerSessionKey"]);
        assert_eq!(old["turnKey"], new["turnKey"]);
    }

    #[test]
    fn verifies_live_pty_and_exactly_one_proven_provider_invocation() {
        use Agent::*;
        let process = |pid, parent, started, image: &str| Process {
            identity: Identity { pid, started },
            parent,
            executable: image.into(),
        };
        let app = process(1, 0, 1, "oterm");
        let shell = process(2, 1, 2, "shell");
        let helper = process(5, 4, 5, "oterm-terminal-mcp");
        let session =
            |id| (id == shell.identity).then(|| "deadd00d-dead-4000-8000-000000000000".to_owned());
        let verified = |node: &Process| {
            Some(match node.executable.to_str()? {
                "codex" => Step::Agent(Codex, vec!["--no-daemon".into()]),
                "claude" => Step::Agent(Claude, Vec::new()),
                "agy" => Step::Agent(Agy, Vec::new()),
                "wrapper" => Step::CodexWrapper(vec!["--no-daemon".into()]),
                "mismatched-wrapper" => Step::CodexWrapper(vec!["resume".into()]),
                "shell" => Step::Shell,
                _ => return None,
            })
        };
        for image in ["codex", "claude", "agy"] {
            let client = process(4, 2, 4, image);
            let valid = vec![helper.clone(), client.clone(), shell.clone(), app.clone()];
            let accepted = authorize(valid.clone(), session, verified).unwrap();
            assert_eq!(accepted.agent.0, client.identity);

            let mut reused = valid;
            reused[2].identity.started += 1;
            assert!(authorize(reused, session, verified).is_none());
        }
        for outer in [
            "wrapper",
            "mismatched-wrapper",
            "codex",
            "claude",
            "unknown",
        ] {
            let chain = vec![
                helper.clone(),
                process(4, 3, 4, "codex"),
                process(3, 2, 3, outer),
                shell.clone(),
                app.clone(),
            ];
            assert_eq!(
                authorize(chain, session, verified).is_some(),
                outer == "wrapper"
            );
        }
        let direct = process(5, 2, 5, "oterm-terminal-mcp");
        assert!(authorize(vec![direct, shell.clone(), app.clone()], session, verified).is_none());
        let no_vendor = vec![helper, process(4, 2, 4, "wrapper"), shell.clone(), app];
        assert!(authorize(no_vendor, session, verified).is_none());
    }
}
