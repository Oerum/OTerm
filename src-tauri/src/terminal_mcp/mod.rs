mod codex_probe;
mod installed;
mod origin;
mod provider_event;
mod role;

use crate::{ssh_terminal::SshTerminalManager, terminal::manager::PtyManager};
use oterm_mcp_ipc::{
    endpoint::{client_pid, Listener},
    process::{installed_peer, Identity, ProcessTable, HELPER_EXE},
    provider::HOOK_DEADLINE,
    read_frame, write_frame, Request, ACK, DEADLINE, MAX_REQUEST, MAX_RESPONSE, RELEASE,
    UNAVAILABLE,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    io::{self, ErrorKind, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, Webview};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{oneshot, watch},
    time::{timeout_at, Instant},
};
use uuid::Uuid;

pub(crate) struct TerminalMcp {
    state: Mutex<AccessState>,
    changes: watch::Sender<()>,
    ready: AtomicBool,
    listener: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

struct AccessState {
    epoch: Uuid,
    enabled: bool,
    revision: Option<u64>,
    pending: Option<Pending>,
}

struct Pending {
    id: Uuid,
    revision: u64,
    reply: oneshot::Sender<Value>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Query {
    request_id: Uuid,
    caller_session_id: Uuid,
    operation: &'static str,
    handle: Option<Uuid>,
    revision: u64,
}

struct Ticket<'a> {
    broker: &'a TerminalMcp,
    query: Query,
    changes: watch::Receiver<()>,
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.broker.state.lock() {
            if state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.id == self.query.request_id)
            {
                state.pending = None;
            }
        }
    }
}

impl Default for AccessState {
    fn default() -> Self {
        Self {
            epoch: Uuid::new_v4(),
            enabled: false,
            revision: None,
            pending: None,
        }
    }
}

impl Default for TerminalMcp {
    fn default() -> Self {
        Self {
            state: Mutex::new(AccessState::default()),
            changes: watch::channel(()).0,
            ready: AtomicBool::new(false),
            listener: Mutex::new(None),
        }
    }
}

impl TerminalMcp {
    pub(crate) fn start(&self, app: AppHandle) -> Option<()> {
        let identity = ProcessTable::new()?.lookup(std::process::id())?.identity;
        let mut task = self.listener.lock().ok()?;
        if self.ready.load(Ordering::Acquire) && task.is_some() {
            return Some(());
        }
        let listener = tauri::async_runtime::block_on(async { Listener::bind(identity) }).ok()?;
        *task = Some(tauri::async_runtime::spawn(serve(app, identity, listener)));
        self.ready.store(true, Ordering::Release);
        Some(())
    }

    pub(crate) fn reset(&self) {
        let _ = self.renew_epoch();
    }

    fn renew_epoch(&self) -> Option<Uuid> {
        let mut state = self.state.lock().ok()?;
        *state = AccessState::default();
        self.changes.send_replace(());
        Some(state.epoch)
    }

    pub(crate) fn stop(&self) {
        self.ready.store(false, Ordering::Release);
        self.reset();
        if let Ok(mut listener) = self.listener.lock() {
            if let Some(task) = listener.take() {
                task.abort();
            }
        }
    }

    fn set_enabled(&self, epoch: Uuid, enabled: bool) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        if state.epoch != epoch || enabled && !self.ready.load(Ordering::Acquire) {
            return None;
        }
        if state.enabled != enabled {
            state.enabled = enabled;
            state.pending = None;
            self.changes.send_replace(());
        }
        Some(())
    }

    fn invalidate(&self, epoch: Uuid, revision: u64) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        if state.epoch != epoch {
            return None;
        }
        if state.revision.is_none_or(|old| revision > old) {
            state.revision = Some(revision);
            state.pending = None;
            self.changes.send_replace(());
        }
        Some(())
    }

    fn begin(
        &self,
        caller_session_id: Uuid,
        request: &Request,
    ) -> Option<(Ticket<'_>, oneshot::Receiver<Value>)> {
        let mut state = self.state.lock().ok()?;
        if !state.enabled || state.pending.is_some() {
            return None;
        }
        let query = Query {
            request_id: Uuid::new_v4(),
            caller_session_id,
            operation: request.operation(),
            handle: request.handle(),
            revision: state.revision?,
        };
        let (reply, response) = oneshot::channel();
        state.pending = Some(Pending {
            id: query.request_id,
            revision: query.revision,
            reply,
        });
        Some((
            Ticket {
                broker: self,
                query,
                changes: self.changes.subscribe(),
            },
            response,
        ))
    }

    fn reply(&self, id: Uuid, revision: u64, result: Value) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        let pending = state.pending.as_ref()?;
        if pending.id != id || pending.revision != revision {
            return None;
        }
        state.pending.take()?.reply.send(result).ok()
    }
}

#[tauri::command]
pub(crate) fn terminal_mcp_helper_path(webview: Webview) -> Result<String, &'static str> {
    main_webview(&webview)?;
    let helper = installed_helper().filter(|path| path.is_file()).ok_or(
        "Install an OTerm build that includes the terminal MCP helper, then reopen OTerm.",
    )?;
    #[cfg(target_os = "linux")]
    {
        let env = webview.env();
        if env.appimage.is_some() && env.appdir.is_some_and(|dir| helper.starts_with(dir)) {
            return Err("Extract the AppImage to a permanent directory and open its AppRun before copying a setup prompt.");
        }
    }
    installed::launch_spelling(&helper)
        .ok_or("The installed helper path cannot be used for registration.")
}

fn installed_helper() -> Option<std::path::PathBuf> {
    installed_peer(&std::env::current_exe().ok()?, HELPER_EXE)
}

#[tauri::command]
pub(crate) async fn terminal_mcp_codex_launch(
    webview: Webview,
) -> Option<codex_probe::CodexLaunch> {
    main_webview(&webview).ok()?;
    codex_probe::query_launch().await
}

#[tauri::command]
pub(crate) fn terminal_mcp_epoch(
    app: AppHandle,
    webview: Webview,
    broker: State<'_, TerminalMcp>,
) -> Result<Uuid, &'static str> {
    main_webview(&webview)?;
    let epoch = broker.renew_epoch().ok_or(UNAVAILABLE)?;
    broker.start(app).ok_or(UNAVAILABLE)?;
    Ok(epoch)
}

#[tauri::command]
pub(crate) fn terminal_mcp_set_enabled(
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    epoch: Uuid,
    enabled: bool,
) -> Result<(), &'static str> {
    main_webview(&webview)?;
    broker.set_enabled(epoch, enabled).ok_or(UNAVAILABLE)
}

#[tauri::command]
pub(crate) fn terminal_mcp_invalidate(
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    epoch: Uuid,
    revision: u64,
) -> Result<(), &'static str> {
    main_webview(&webview)?;
    broker.invalidate(epoch, revision).ok_or(UNAVAILABLE)
}

#[tauri::command]
pub(crate) fn terminal_mcp_reply(
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    request_id: Uuid,
    revision: u64,
    result: Value,
) -> Result<(), &'static str> {
    main_webview(&webview)?;
    broker
        .reply(request_id, revision, result)
        .ok_or(UNAVAILABLE)
}

fn main_webview(webview: &Webview) -> Result<(), &'static str> {
    (webview.label() == "main").then_some(()).ok_or(UNAVAILABLE)
}

async fn serve(app: AppHandle, identity: Identity, mut listener: Listener) {
    while let Ok(mut stream) = listener.accept().await {
        let deadline = Instant::now() + DEADLINE;
        let Ok(peer_pid) = client_pid(&stream) else {
            continue;
        };
        let _ = timeout_at(
            deadline,
            respond(&app, &mut stream, peer_pid, identity, deadline),
        )
        .await;
    }
    app.state::<TerminalMcp>().stop();
}

async fn respond(
    app: &AppHandle,
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    peer_pid: u32,
    identity: Identity,
    deadline: Instant,
) -> Option<()> {
    let helper = installed_helper()?;
    let pty = app.state::<PtyManager>();
    let catalog = installed::catalog();
    let origin = origin::resolve(peer_pid, identity, &helper, &pty, &catalog)?;
    if Instant::now() >= deadline {
        return None;
    }
    let request = Request::parse(&read_frame(stream, MAX_REQUEST).await.ok()?)?;
    if let Request::AgentHook {
        provider,
        event,
        identity: hook,
    } = request
    {
        let payload = provider_event::ProviderEvent::from_hook(&origin, provider, event, hook)?;
        let hook_deadline = deadline - DEADLINE + HOOK_DEADLINE;
        if !same_origin(peer_pid, identity, &helper, &pty, &catalog, &origin)
            || Instant::now() >= hook_deadline
        {
            return None;
        }
        app.emit_to(
            EventTarget::webview_window("main"),
            "terminal-agent-provider-event",
            payload,
        )
        .ok()?;
        return timeout_at(hook_deadline, async {
            stream.write_u8(ACK).await.ok()?;
            (stream.read_u8().await.ok()? == ACK).then_some(())
        })
        .await
        .ok()?;
    }
    let broker = app.state::<TerminalMcp>();
    let (mut ticket, response) = broker.begin(origin.session, &request)?;
    app.emit_to(
        EventTarget::webview_window("main"),
        "terminal-mcp-query",
        &ticket.query,
    )
    .ok()?;
    let result = tokio::select! {
        biased;
        _ = ticket.changes.changed() => return None,
        result = response => result.ok()?,
    };
    let panes = validate_result(&request, origin.session, &result)?;
    let mut data = ResponseBuffer(Vec::new());
    serde_json::to_writer(&mut data, &result).ok()?;
    if !panes_live(app, panes).await {
        return None;
    }
    if !same_origin(peer_pid, identity, &helper, &pty, &catalog, &origin)
        || Instant::now() >= deadline
        || ticket.changes.has_changed().ok()?
    {
        return None;
    }
    tokio::select! {
        biased;
        _ = ticket.changes.changed() => return None,
        written = write_frame(stream, &data.0) => written.ok()?,
    }
    let acknowledged = tokio::select! {
        biased;
        _ = ticket.changes.changed() => return None,
        read = stream.read_u8() => read.ok()?,
    };
    if acknowledged != ACK
        || !panes_live(app, panes).await
        || !same_origin(peer_pid, identity, &helper, &pty, &catalog, &origin)
        || Instant::now() >= deadline
        || ticket.changes.has_changed().ok()?
    {
        return None;
    }
    tokio::select! {
        biased;
        _ = ticket.changes.changed() => return None,
        written = stream.write_u8(RELEASE) => written.ok()?,
    }
    (stream.read_u8().await.ok()? == ACK).then_some(())
}

fn same_origin(
    peer_pid: u32,
    identity: Identity,
    helper: &Path,
    pty: &PtyManager,
    catalog: &installed::Catalog,
    origin: &origin::Origin,
) -> bool {
    origin::resolve(peer_pid, identity, helper, pty, catalog).as_ref() == Some(origin)
}

fn validate_result<'a>(request: &Request, caller: Uuid, result: &'a Value) -> Option<&'a [Value]> {
    let results = match request {
        Request::ListTerminals {} if result.as_object()?.len() == 1 => {
            let terminals = result["terminals"].as_array()?;
            if terminals.len() > 512 {
                return None;
            }
            terminals.as_slice()
        }
        Request::ReadTerminal { .. } => {
            if result["text"].as_str()?.len() > 32 * 1024 || !result["truncated"].is_boolean() {
                return None;
            }
            std::slice::from_ref(result)
        }
        _ => return None,
    };
    let mut handles = std::collections::HashSet::new();
    for pane in results {
        let handle = pane["handle"].as_str()?;
        let id = Uuid::parse_str(handle).ok()?;
        if !handles.insert(id)
            || pane["isSelf"].as_bool()? != (id == caller)
            || pane["title"].as_str()?.len() > 1024
            || !short_optional(pane.get("agent")?, 128)
            || !short_optional(pane.get("status")?, 128)
        {
            return None;
        }
        match request {
            Request::ListTerminals {} if pane.as_object()?.len() != 5 => return None,
            Request::ReadTerminal { handle }
                if pane.as_object()?.len() != 7 || id != handle.unwrap_or(caller) =>
            {
                return None
            }
            _ => {}
        }
    }
    Some(results)
}

async fn panes_live(app: &AppHandle, panes: &[Value]) -> bool {
    let pty = app.state::<PtyManager>();
    let ssh = app.state::<SshTerminalManager>();
    for pane in panes {
        let Some(handle) = pane["handle"].as_str() else {
            return false;
        };
        if !pty.mcp_session_live(handle) && !ssh.mcp_session_live(handle).await {
            return false;
        }
    }
    true
}

fn short_optional(value: &Value, max: usize) -> bool {
    value.is_null() || value.as_str().is_some_and(|text| text.len() <= max)
}

struct ResponseBuffer(Vec<u8>);

impl Write for ResponseBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_RESPONSE - self.0.len() {
            return Err(ErrorKind::InvalidData.into());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stale_topology_replies_and_control_messages_fail_closed() {
        let broker = TerminalMcp::default();
        let caller = Uuid::new_v4();
        let list = Request::ListTerminals {};
        assert!(broker.begin(caller, &list).is_none());
        broker.ready.store(true, Ordering::Release);
        let epoch = broker.state.lock().unwrap().epoch;
        broker.invalidate(epoch, 1).unwrap();
        broker.set_enabled(epoch, true).unwrap();
        let (first, _) = broker.begin(caller, &list).unwrap();
        assert!(broker.begin(caller, &list).is_none());
        broker.invalidate(epoch, 2).unwrap();
        assert!(first.changes.has_changed().unwrap());
        assert!(broker
            .reply(first.query.request_id, 1, Value::Null)
            .is_none());
        let (second, _response) = broker.begin(caller, &list).unwrap();
        drop(first);
        assert!(broker
            .reply(second.query.request_id, 1, Value::Null)
            .is_none());
        assert!(broker
            .reply(second.query.request_id, 2, Value::Null)
            .is_some());
        let next_epoch = broker.renew_epoch().unwrap();
        assert_ne!(next_epoch, epoch);
        assert!(second.changes.has_changed().unwrap());
        assert!(broker.set_enabled(epoch, true).is_none());
        assert!(broker.invalidate(epoch, 99).is_none());
        assert!(broker.begin(caller, &list).is_none());
    }

    #[test]
    fn returned_panes_must_match_the_requested_handle_and_self_flag() {
        let caller = Uuid::new_v4();
        let other = Uuid::new_v4();
        let own = json!({
            "handle": caller, "title": "Synthetic", "agent": null,
            "status": "idle", "isSelf": true,
        });
        let duplicate = json!({"terminals": [own.clone(), own.clone()]});
        assert!(validate_result(&Request::ListTerminals {}, caller, &duplicate).is_none());
        let mut read = own;
        read["text"] = json!("Synthetic screen");
        read["truncated"] = false.into();
        assert!(validate_result(&Request::ReadTerminal { handle: None }, caller, &read).is_some());
        assert!(validate_result(
            &Request::ReadTerminal {
                handle: Some(other)
            },
            caller,
            &read,
        )
        .is_none());
        read["isSelf"] = false.into();
        assert!(validate_result(&Request::ReadTerminal { handle: None }, caller, &read).is_none());
    }
}
