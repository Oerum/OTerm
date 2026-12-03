use std::ffi::OsString;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Agent {
    Codex,
    Claude,
    Agy,
}

#[derive(Clone, Copy)]
enum Arity {
    Flag,
    Value,
    Optional,
    Many,
}

pub(super) fn foreground(agent: Agent, args: &[OsString]) -> bool {
    let mut args = args.iter().peekable();
    let mut positionals = 0;
    let mut positional_limit = if agent == Agent::Agy { 0 } else { 1 };
    let mut first_positional = true;
    while let Some(arg) = args.next() {
        let Some(arg) = arg.to_str() else {
            return false;
        };
        if arg == "--" {
            return positionals + args.len() <= positional_limit;
        }
        if let Some(option) = arg.strip_prefix('-') {
            let (option, supplied) = option
                .split_once('=')
                .map_or((option, None), |(key, value)| (key, Some(value)));
            let (arity, supplied) = if let Some(arity) = option_arity(agent, option) {
                (arity, supplied)
            } else if !option.starts_with('-') && option.len() > 1 {
                // A single short value option may be joined to its value. Reject flag clusters.
                let Some(short) = option.get(..1) else {
                    return false;
                };
                let Some(arity @ (Arity::Value | Arity::Optional)) = option_arity(agent, short)
                else {
                    return false;
                };
                (arity, Some(&option[1..]))
            } else {
                return false;
            };
            if supplied.is_some() {
                if matches!(arity, Arity::Flag) {
                    return false;
                }
                continue;
            }
            match arity {
                Arity::Flag => {}
                Arity::Value => {
                    if args.peek().and_then(positional_value).is_none() {
                        return false;
                    }
                    args.next();
                }
                Arity::Optional => {
                    if args
                        .peek()
                        .and_then(positional_value)
                        .is_some_and(|arg| !management_command(agent, arg))
                    {
                        args.next();
                    }
                }
                Arity::Many => {
                    let mut consumed = false;
                    while let Some(value) = args.peek().and_then(positional_value) {
                        if management_command(agent, value) {
                            return false;
                        }
                        args.next();
                        consumed = true;
                    }
                    if !consumed {
                        return false;
                    }
                }
            }
            continue;
        }
        if first_positional {
            first_positional = false;
            if agent == Agent::Codex && matches!(arg, "resume" | "fork") {
                positional_limit = 2;
                continue;
            }
            if management_command(agent, arg) {
                return false;
            }
        }
        positionals += 1;
        if positionals > positional_limit {
            return false;
        }
    }
    true
}

fn positional_value<'a>(arg: &&'a OsString) -> Option<&'a str> {
    arg.to_str().filter(|arg| !arg.starts_with('-'))
}

fn management_command(agent: Agent, arg: &str) -> bool {
    match agent {
        Agent::Codex => matches!(
            arg,
            "agents"
                | "exec"
                | "e"
                | "review"
                | "login"
                | "logout"
                | "mcp"
                | "mcp-server"
                | "plugin"
                | "app-server"
                | "app-server-daemon"
                | "remote-control"
                | "app"
                | "completion"
                | "update"
                | "doctor"
                | "sandbox"
                | "debug"
                | "apply"
                | "a"
                | "queue"
                | "archive"
                | "delete"
                | "unarchive"
                | "migrate-rollouts"
                | "migrate-nfs-db"
                | "cloud"
                | "cloud-tasks"
                | "exec-server"
                | "features"
                | "tcp-tunnel"
                | "responses-api-proxy"
                | "help"
        ),
        Agent::Claude => matches!(
            arg,
            "agents"
                | "auth"
                | "auto-mode"
                | "doctor"
                | "gateway"
                | "install"
                | "mcp"
                | "plugin"
                | "plugins"
                | "project"
                | "remote-control"
                | "rc"
                | "setup-token"
                | "ultrareview"
                | "update"
                | "upgrade"
                | "help"
        ),
        Agent::Agy => true,
    }
}

fn option_arity(agent: Agent, option: &str) -> Option<Arity> {
    use Arity::*;
    Some(match agent {
        Agent::Codex => match option {
            "c" | "-config" | "-enable" | "-disable" | "m" | "-model" | "-local-provider" | "p"
            | "-profile" | "s" | "-sandbox" | "C" | "-cd" | "-add-dir" | "a"
            | "-ask-for-approval" | "-color" => Value,
            "i" | "-image" => Many,
            "-strict-config"
            | "-oss"
            | "-approve-for-me"
            | "-dangerously-bypass-approvals-and-sandbox"
            | "-dangerously-bypass-hook-trust"
            | "-worktree"
            | "-search"
            | "-no-alt-screen"
            | "-no-daemon"
            | "-last"
            | "-all"
            | "-include-non-interactive"
            | "-skip-git-repo-check"
            | "-full-auto" => Flag,
            _ => return None,
        },
        Agent::Claude => match option {
            "-agent"
            | "-agents"
            | "-append-system-prompt"
            | "-append-system-prompt-file"
            | "-debug-file"
            | "-effort"
            | "-model"
            | "n"
            | "-name"
            | "-permission-mode"
            | "-plugin-dir"
            | "-plugin-url"
            | "-remote-control-session-name-prefix"
            | "-session-id"
            | "-setting-sources"
            | "-settings"
            | "-system-prompt"
            | "-system-prompt-file" => Value,
            "-add-dir" | "-allowedTools" | "-allowed-tools" | "-betas" | "-disallowedTools"
            | "-disallowed-tools" | "-file" | "-mcp-config" | "-tools" => Many,
            "d"
            | "-debug"
            | "-from-pr"
            | "-remote-control"
            | "r"
            | "-resume"
            | "-prompt-suggestions"
            | "w"
            | "-worktree" => Optional,
            "-allow-dangerously-skip-permissions"
            | "-ax-screen-reader"
            | "-brief"
            | "-chrome"
            | "c"
            | "-continue"
            | "-dangerously-skip-permissions"
            | "-disable-slash-commands"
            | "-exclude-dynamic-system-prompt-sections"
            | "-fork-session"
            | "-ide"
            | "-no-chrome"
            | "-safe-mode"
            | "-strict-mcp-config"
            | "-verbose" => Flag,
            _ => return None,
        },
        Agent::Agy => match option {
            "-add-dir"
            | "-agent"
            | "-conversation"
            | "-effort"
            | "i"
            | "-prompt-interactive"
            | "-log-file"
            | "-mode"
            | "-model"
            | "-project"
            | "r"
            | "-resume"
            | "-settings" => Value,
            "c"
            | "-continue"
            | "-dangerously-skip-permissions"
            | "-new-project"
            | "-remote-control"
            | "-sandbox" => Flag,
            _ => return None,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct InvocationFixture {
        command: String,
        argv: Vec<String>,
        expected: Option<String>,
        #[serde(rename = "nativeForeground")]
        native_foreground: Option<bool>,
    }

    #[test]
    fn native_foreground_matches_shared_invocation_fixtures() {
        let cases: Vec<InvocationFixture> = serde_json::from_str(include_str!(
            "../../../src/lib/terminalAgentMode.fixtures.json"
        ))
        .unwrap();
        let mut checked = 0;
        for case in cases {
            let Some(expected) = case.native_foreground else {
                continue;
            };
            let provider = match case.expected.as_deref() {
                Some("codex") => Agent::Codex,
                Some("claude") => Agent::Claude,
                Some("agy") => Agent::Agy,
                _ => panic!("missing native provider for {}", case.command),
            };
            let (_, args) = case.argv.split_first().expect("fixture has an executable");
            let args: Vec<OsString> = args.iter().map(OsString::from).collect();
            assert_eq!(foreground(provider, &args), expected, "{}", case.command);
            checked += 1;
        }
        assert!(checked > 0, "missing native foreground fixtures");
    }

    #[test]
    fn verifies_documented_interactive_roles_and_rejects_other_roles() {
        use Agent::*;
        for (provider, accepted, argv) in [
            (Codex, true, &["--no-daemon", "resume", "--last"][..]),
            (
                Codex,
                true,
                &["--model", "review", "fork", "conversation-id"],
            ),
            (Codex, true, &["--", "app-server"]),
            (Codex, false, &["--no-daemon", "app-server", "--stdio"]),
            (Codex, false, &["app-server", "--listen=stdio://"]),
            (Codex, false, &["exec", "--", "resume"]),
            (Codex, false, &["e"]),
            (Codex, false, &["resume", "--remote=unix://"]),
            (Codex, false, &["--remote-auth-token-env", "KEY"]),
            (Claude, true, &["-r", "conversation-id", "hello"]),
            (
                Claude,
                true,
                &["--mcp-config", "a.json", "b.json", "--strict-mcp-config"],
            ),
            (Claude, true, &["--remote-control", "my session"]),
            (Claude, true, &["--", "remote-control"]),
            (
                Claude,
                false,
                &["--model", "opus", "remote-control", "--spawn", "same-dir"],
            ),
            (Claude, false, &["--background"]),
            (Claude, false, &["-p", "hello"]),
            (Claude, false, &["-cp", "hello"]),
            (Claude, false, &["--worktree", "--tmux"]),
            (Agy, true, &["-i", "remote-control"]),
            (
                Agy,
                true,
                &[
                    "--mode",
                    "plan",
                    "--settings",
                    r#"{"synthetic":true}"#,
                    "-i",
                    "initial prompt",
                ],
            ),
            (Agy, true, &["--prompt-interactive=app-server"]),
            (Agy, true, &["--remote-control"]),
            (Agy, false, &["remote-control", "start"]),
            (Agy, false, &["--remote-agent"]),
            (Agy, false, &["-p", "hello"]),
            (Agy, false, &["acp"]),
            (Agy, false, &["--", "acp"]),
        ] {
            let argv: Vec<_> = argv.iter().map(OsString::from).collect();
            assert_eq!(
                foreground(provider, &argv),
                accepted,
                "{provider:?} {argv:?}"
            );
        }
    }
}
