#[cfg(unix)]
#[path = "endpoint/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "endpoint/windows.rs"]
mod platform;

use crate::process::{installed_peer, same_executable, Process, ProcessTable, APP_EXE};
use crate::{read_frame, write_frame, Request, ACK, MAX_RESPONSE, RELEASE};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub use platform::{client_pid, Listener};

pub async fn query(request: Request) -> Option<Value> {
    let deadline = request.deadline();
    tokio::time::timeout(deadline, exchange(request))
        .await
        .ok()?
}

async fn exchange(request: Request) -> Option<Value> {
    let (mut stream, server) = verified_connection().await?;
    let data = serde_json::to_vec(&request).ok()?;
    write_frame(&mut stream, &data).await.ok()?;
    let data = receive_response(&mut stream).await?;
    if ProcessTable::new()?.lookup(server.identity.pid)? != server {
        return None;
    }
    serde_json::from_slice(&data)
        .ok()
        .filter(|result: &Value| !result.is_null())
}

pub(crate) async fn notify(request: Request) -> Option<()> {
    let (mut stream, _) = verified_connection().await?;
    send_notification(&mut stream, request).await
}

async fn send_notification(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    request: Request,
) -> Option<()> {
    write_frame(stream, &serde_json::to_vec(&request).ok()?)
        .await
        .ok()?;
    if stream.read_u8().await.ok()? != ACK {
        return None;
    }
    stream.write_u8(ACK).await.ok()?;
    Some(())
}

async fn verified_connection() -> Option<(impl AsyncRead + AsyncWrite + Unpin, Process)> {
    let app_executable = installed_peer(&std::env::current_exe().ok()?, APP_EXE)?;
    let mut chain = ProcessTable::new()?.ancestry(std::process::id(), |process| {
        same_executable(&process.executable, &app_executable)
    })?;
    let server = chain.pop()?;
    let stream = platform::connect(server.identity).await.ok()?;
    if platform::server_pid(&stream).ok()? != server.identity.pid
        || ProcessTable::new()?.lookup(server.identity.pid)? != server
    {
        return None;
    }
    Some((stream, server))
}

async fn receive_response(stream: &mut (impl AsyncRead + AsyncWrite + Unpin)) -> Option<Vec<u8>> {
    let data = read_frame(stream, MAX_RESPONSE).await.ok()?;
    // Keep the staged response private until the broker rechecks release authorization.
    stream.write_u8(ACK).await.ok()?;
    if stream.read_u8().await.ok()? != RELEASE {
        return None;
    }
    stream.write_u8(ACK).await.ok()?;
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{HookIdentity, Provider, ProviderEventKind};
    use crate::DEADLINE;

    #[tokio::test]
    async fn local_endpoint_authenticates_both_peers_and_survives_reconnection() {
        let identity = ProcessTable::new()
            .unwrap()
            .lookup(std::process::id())
            .unwrap()
            .identity;
        tokio::time::timeout(DEADLINE, async {
            let mut listener = Listener::bind(identity).unwrap();
            assert!(Listener::bind(identity).is_err());
            let server = async {
                for marker in [b"first".as_slice(), b"second".as_slice()] {
                    let mut pipe = listener.accept().await.unwrap();
                    assert_eq!(client_pid(&pipe).unwrap(), identity.pid);
                    let request = read_frame(&mut pipe, 16).await.unwrap();
                    assert_eq!(request, marker);
                    write_frame(&mut pipe, &request).await.unwrap();
                    assert_eq!(pipe.read_u8().await.unwrap(), ACK);
                    if marker == b"first" {
                        pipe.write_u8(RELEASE).await.unwrap();
                        assert_eq!(pipe.read_u8().await.unwrap(), ACK);
                    }
                }
                let mut pipe = listener.accept().await.unwrap();
                assert_eq!(client_pid(&pipe).unwrap(), identity.pid);
                assert_eq!(
                    Request::parse(&read_frame(&mut pipe, crate::MAX_REQUEST).await.unwrap()),
                    Some(Request::AgentHook {
                        provider: Provider::Claude,
                        event: ProviderEventKind::UserPromptSubmit,
                        identity: HookIdentity {
                            provider_session_key: "a".repeat(64),
                            turn_key: None,
                            occurrence_key: None,
                        },
                    }),
                );
                pipe.write_u8(ACK).await.unwrap();
                assert_eq!(pipe.read_u8().await.unwrap(), ACK);
                drop(listener);
            };
            let client = async {
                for marker in [b"first".as_slice(), b"second".as_slice()] {
                    let mut pipe = platform::connect(identity).await.unwrap();
                    assert_eq!(platform::server_pid(&pipe).unwrap(), identity.pid);
                    write_frame(&mut pipe, marker).await.unwrap();
                    let result = receive_response(&mut pipe).await;
                    if marker == b"first" {
                        assert_eq!(result.as_deref(), Some(marker));
                        let _ = pipe.read_u8().await;
                    } else {
                        assert!(result.is_none());
                    }
                }
                let mut pipe = platform::connect(identity).await.unwrap();
                assert_eq!(platform::server_pid(&pipe).unwrap(), identity.pid);
                assert_eq!(
                    send_notification(
                        &mut pipe,
                        Request::AgentHook {
                            provider: Provider::Claude,
                            event: ProviderEventKind::UserPromptSubmit,
                            identity: HookIdentity {
                                provider_session_key: "a".repeat(64),
                                turn_key: None,
                                occurrence_key: None,
                            },
                        }
                    )
                    .await,
                    Some(()),
                );
            };
            tokio::join!(server, client);
        })
        .await
        .unwrap();
    }
}
