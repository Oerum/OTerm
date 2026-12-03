use std::path::{Path, PathBuf};

#[cfg(unix)]
#[path = "process/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "process/windows.rs"]
mod platform;

#[cfg(windows)]
pub(crate) use platform::OwnedHandle;
pub use platform::ProcessTable;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Identity {
    pub pid: u32,
    pub started: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Process {
    pub identity: Identity,
    pub parent: u32,
    pub executable: PathBuf,
}

impl ProcessTable {
    pub fn ancestry(
        &self,
        pid: u32,
        mut stop: impl FnMut(&Process) -> bool,
    ) -> Option<Vec<Process>> {
        let mut chain: Vec<Process> = Vec::new();
        let mut pid = pid;
        for _ in 0..64 {
            let process = self.lookup(pid)?;
            if chain.iter().any(|child| {
                child.identity.pid == pid || child.identity.started < process.identity.started
            }) {
                return None;
            }
            let done = stop(&process);
            pid = process.parent;
            chain.push(process);
            if done {
                return Some(chain);
            }
        }
        None
    }
}

pub fn installed_peer(executable: &Path, filename: &str) -> Option<PathBuf> {
    executable.parent()?.join(filename).canonicalize().ok()
}

pub fn same_executable(executable: &Path, expected: &Path) -> bool {
    executable.canonicalize().is_ok_and(|path| path == expected)
}

pub const APP_EXE: &str = if cfg!(windows) { "oterm.exe" } else { "oterm" };
pub const HELPER_EXE: &str = if cfg!(windows) {
    "oterm-terminal-mcp.exe"
} else {
    "oterm-terminal-mcp"
};
