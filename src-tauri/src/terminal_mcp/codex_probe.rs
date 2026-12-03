use super::installed;
use crate::process::hidden_command;
use serde::Serialize;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const MAX_HELP_BYTES: usize = 32 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexLaunch {
    program: String,
    supports_no_daemon: bool,
}

pub(super) async fn query_launch() -> Option<CodexLaunch> {
    let installed = installed::catalog();
    let program = installed.codex()?;
    let spelling = installed::launch_spelling(program)?;
    let supports_no_daemon = timeout(Duration::from_secs(1), probe(program))
        .await
        .ok()??;
    (installed.codex() == Some(program)).then_some(CodexLaunch {
        program: spelling,
        supports_no_daemon,
    })
}

async fn probe(program: &Path) -> Option<bool> {
    let mut child = Command::from(hidden_command(program))
        .env_clear()
        .current_dir(program.parent()?)
        .arg("--help")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut help = Vec::new();
    child
        .stdout
        .take()?
        .take(MAX_HELP_BYTES as u64 + 1)
        .read_to_end(&mut help)
        .await
        .ok()?;
    if help.len() > MAX_HELP_BYTES || !child.wait().await.ok()?.success() {
        return None;
    }
    Some(advertises_no_daemon(&help))
}

fn advertises_no_daemon(help: &[u8]) -> bool {
    std::str::from_utf8(help).is_ok_and(|help| {
        help.lines()
            .any(|line| line.split_whitespace().next() == Some("--no-daemon"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_requires_the_literal_help_option() {
        assert!(advertises_no_daemon(
            b"Options:\r\n      --no-daemon\r\n          Run without the shared background server"
        ));
        assert!(!advertises_no_daemon(
            b"Example: codex --no-daemon\n      --no-daemon-proxy"
        ));
        assert!(!advertises_no_daemon(
            b"Unrecognized argument '--no-daemon'"
        ));
        assert!(!advertises_no_daemon(b"\xff"));
    }
}
