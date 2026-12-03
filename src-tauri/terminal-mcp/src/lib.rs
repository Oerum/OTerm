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

pub const MAX_REQUEST: usize = 1024;
pub const MAX_RESPONSE: usize = 256 * 1024;
pub const DEADLINE: Duration = Duration::from_secs(2);
pub const UNAVAILABLE: &str = "Terminal unavailable";
pub const ACK: u8 = 1;
pub const RELEASE: u8 = 2;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    ListTerminals {},
    ReadTerminal {
        handle: Option<Uuid>,
    },
    AgentHook {
        provider: Provider,
        event: ProviderEventKind,
        identity: HookIdentity,
    },
}

impl Request {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let request = serde_json::from_slice(bytes).ok()?;
        if matches!(&request, Self::AgentHook { identity, .. } if !identity.valid()) {
            return None;
        }
        Some(request)
    }

    pub fn operation(&self) -> &'static str {
        match self {
            Self::ListTerminals {} => "list_terminals",
            Self::ReadTerminal { .. } => "read_terminal",
            Self::AgentHook { .. } => "agent_hook",
        }
    }

    pub fn handle(&self) -> Option<Uuid> {
        match self {
            Self::ReadTerminal { handle } => *handle,
            Self::ListTerminals {} | Self::AgentHook { .. } => None,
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
