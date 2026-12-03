use crate::process::Identity;
use std::{
    fs::{self, DirBuilder},
    io,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::PathBuf,
};
use tokio::net::{UnixListener, UnixStream};

pub struct Listener {
    inner: UnixListener,
    path: PathBuf,
}

impl Listener {
    pub fn bind(identity: Identity) -> io::Result<Self> {
        let path = socket_path(identity, true)?;
        let inner = UnixListener::bind(&path)?;
        Ok(Self { inner, path })
    }

    pub async fn accept(&mut self) -> io::Result<UnixStream> {
        let (stream, _) = self.inner.accept().await?;
        Ok(stream)
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub async fn connect(identity: Identity) -> io::Result<UnixStream> {
    UnixStream::connect(socket_path(identity, false)?).await
}

pub fn client_pid(stream: &UnixStream) -> io::Result<u32> {
    let cred = stream.peer_cred()?;
    cred.pid()
        .and_then(|pid| u32::try_from(pid).ok())
        .filter(|&pid| pid > 0 && cred.uid() == uid())
        .ok_or(io::ErrorKind::PermissionDenied.into())
}

pub use client_pid as server_pid;

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn socket_path(identity: Identity, create: bool) -> io::Result<PathBuf> {
    let dir = PathBuf::from(format!("/tmp/oterm-mcp-{}", uid()));
    if create {
        if let Err(err) = DirBuilder::new().mode(0o700).create(&dir) {
            if err.kind() != io::ErrorKind::AlreadyExists {
                return Err(err);
            }
        }
    }
    let metadata = fs::symlink_metadata(&dir)?;
    if !metadata.is_dir() || metadata.uid() != uid() || metadata.mode() & 0o777 != 0o700 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(dir.join(format!("{}-{}.sock", identity.pid, identity.started)))
}
