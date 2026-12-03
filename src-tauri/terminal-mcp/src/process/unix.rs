use super::{Identity, Process};
#[cfg(target_os = "linux")]
use std::fs;
use std::path::PathBuf;

pub struct ProcessTable;

impl ProcessTable {
    pub fn new() -> Option<Self> {
        Some(Self)
    }

    pub fn lookup(&self, pid: u32) -> Option<Process> {
        let (parent, started) = identity(pid)?;
        let executable = executable(pid)?;
        if identity(pid)? != (parent, started) {
            return None;
        }
        Some(Process {
            identity: Identity { pid, started },
            parent,
            executable,
        })
    }
}

#[cfg(target_os = "linux")]
fn identity(pid: u32) -> Option<(u32, u64)> {
    let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
    let end_comm = stat.iter().rposition(|&byte| byte == b')')?;
    let mut fields = std::str::from_utf8(stat.get(end_comm + 1..)?)
        .ok()?
        .split_ascii_whitespace();
    if matches!(fields.next()?, "Z" | "X" | "x") {
        return None;
    }
    let parent = fields.next()?.parse().ok()?;
    let started = fields.nth(17)?.parse().ok()?;
    Some((parent, started))
}

#[cfg(target_os = "linux")]
fn executable(pid: u32) -> Option<PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn identity(pid: u32) -> Option<(u32, u64)> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let read = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    const ZOMBIE: u32 = 5;
    if read != size || info.pbi_status == ZOMBIE {
        return None;
    }
    let start = info
        .pbi_start_tvsec
        .checked_mul(1_000_000)?
        .checked_add(info.pbi_start_tvusec)?;
    Some((info.pbi_ppid, start))
}

#[cfg(target_os = "macos")]
fn executable(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let len =
        unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    let len = usize::try_from(len).ok().filter(|&len| len > 0)?;
    let bytes = path.get(..len)?;
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(
        bytes.strip_suffix(&[0]).unwrap_or(bytes),
    )))
}
