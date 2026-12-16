mod codex_probe;
mod installed;
mod origin;
mod provider_event;
mod role;

use crate::{
    ssh_terminal::SshTerminalManager,
    terminal::{manager::PtyManager, profiles},
};
use oterm_mcp_ipc::{
    endpoint::{client_pid, Listener},
    process::{installed_peer, Identity, ProcessTable, HELPER_EXE},
    provider::HOOK_DEADLINE,
    read_frame, write_frame, ControlKey, MoveDirection, Request, SplitDirection, ACK,
    CONTROL_ERRORS, CREATE_DEADLINE, DEADLINE, ERR_CREATE_FAILED, ERR_INVALID_CWD,
    ERR_UNKNOWN_SHELL, MAX_CWD_BYTES, MAX_REQUEST, MAX_RESPONSE, MAX_SHELL_BYTES, MAX_TERMINALS,
    RELEASE, UNAVAILABLE,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{self, ErrorKind, Write},
    path::{Component, Path, PathBuf},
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
    access_changes: watch::Sender<()>,
    ready: AtomicBool,
    listener: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

struct AccessState {
    epoch: Uuid,
    enabled: bool,
    allow_control: bool,
    revision: Option<u64>,
    pending: Option<Pending>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PendingKind {
    Read,
    Create,
    Control,
}

struct Pending {
    id: Uuid,
    revision: u64,
    kind: PendingKind,
    spawned: bool,
    reply: oneshot::Sender<Value>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateQuery {
    cwd: Option<String>,
    shell: Option<String>,
    title: Option<String>,
    command: Option<String>,
    focus: bool,
    split: Option<SplitDirection>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MoveQuery {
    position: Option<usize>,
    direction: Option<MoveDirection>,
    before: Option<Uuid>,
    after: Option<Uuid>,
    split: Option<SplitDirection>,
    swap_panes: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteQuery {
    text: Option<String>,
    submit: Option<bool>,
    key: Option<ControlKey>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Query {
    request_id: Uuid,
    caller_session_id: Uuid,
    operation: &'static str,
    handle: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    create: Option<CreateQuery>,
    #[serde(rename = "move", skip_serializing_if = "Option::is_none")]
    move_args: Option<MoveQuery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    write: Option<WriteQuery>,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpSpawnRequest {
    epoch: Uuid,
    request_id: Uuid,
    revision: u64,
    shell_id: String,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    caller_cwd: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpSpawnResult {
    session_id: String,
    cwd: String,
    shell_id: String,
}

struct Ticket<'a> {
    broker: &'a TerminalMcp,
    query: Query,
    changes: watch::Receiver<()>,
    access_changes: watch::Receiver<()>,
    is_control: bool,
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
            allow_control: false,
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
            access_changes: watch::channel(()).0,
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
        self.access_changes.send_replace(());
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
            self.access_changes.send_replace(());
            self.changes.send_replace(());
        }
        Some(())
    }

    fn set_allow_control(&self, epoch: Uuid, allow_control: bool) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        if state.epoch != epoch {
            return None;
        }
        if state.allow_control != allow_control {
            state.allow_control = allow_control;
            if !allow_control
                && state
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.kind != PendingKind::Read)
            {
                state.pending = None;
            }
            self.access_changes.send_replace(());
        }
        Some(())
    }

    fn invalidate(&self, epoch: Uuid, revision: u64, barrier: bool) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        if state.epoch != epoch {
            return None;
        }
        let advanced = state.revision.is_none_or(|old| revision > old);
        if advanced {
            state.revision = Some(revision);
        }
        if barrier {
            state.pending = None;
            self.access_changes.send_replace(());
            self.changes.send_replace(());
        } else if advanced {
            if state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.kind == PendingKind::Read)
            {
                state.pending = None;
            }
            self.changes.send_replace(());
        }
        Some(())
    }

    fn begin_spawn(&self, epoch: Uuid, request_id: Uuid, revision: u64) -> Option<()> {
        let mut state = self.state.lock().ok()?;
        if state.epoch != epoch || !state.enabled || !state.allow_control {
            return None;
        }
        let pending = state.pending.as_mut()?;
        if pending.id != request_id
            || pending.revision != revision
            || pending.kind != PendingKind::Create
            || pending.spawned
        {
            return None;
        }
        pending.spawned = true;
        Some(())
    }

    fn confirm_spawn(&self, epoch: Uuid, request_id: Uuid, revision: u64) -> Option<()> {
        let state = self.state.lock().ok()?;
        if state.epoch != epoch || !state.enabled || !state.allow_control {
            return None;
        }
        let pending = state.pending.as_ref()?;
        (pending.id == request_id
            && pending.revision == revision
            && pending.kind == PendingKind::Create
            && pending.spawned)
            .then_some(())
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
        if request.is_control() && !state.allow_control {
            return None;
        }
        let kind = match request {
            Request::CreateTerminal { .. } => PendingKind::Create,
            Request::MoveTerminal { .. } | Request::WriteTerminal { .. } => PendingKind::Control,
            Request::ListTerminals {} | Request::ReadTerminal { .. } => PendingKind::Read,
            Request::AgentHook { .. } => return None,
        };
        let (create, move_args, write) = match request {
            Request::CreateTerminal {
                cwd,
                shell,
                title,
                command,
                focus,
                split,
            } => (
                Some(CreateQuery {
                    cwd: cwd.clone(),
                    shell: shell.clone(),
                    title: title.clone(),
                    command: command.clone(),
                    focus: *focus,
                    split: *split,
                }),
                None,
                None,
            ),
            Request::MoveTerminal {
                position,
                direction,
                before,
                after,
                split,
                swap_panes,
                ..
            } => (
                None,
                Some(MoveQuery {
                    position: *position,
                    direction: *direction,
                    before: *before,
                    after: *after,
                    split: *split,
                    swap_panes: *swap_panes,
                }),
                None,
            ),
            Request::WriteTerminal {
                text, submit, key, ..
            } => (
                None,
                None,
                Some(WriteQuery {
                    text: text.clone(),
                    submit: *submit,
                    key: *key,
                }),
            ),
            _ => (None, None, None),
        };
        let query = Query {
            request_id: Uuid::new_v4(),
            caller_session_id,
            operation: request.operation(),
            handle: request.handle(),
            create,
            move_args,
            write,
            revision: state.revision?,
        };
        let (reply, response) = oneshot::channel();
        state.pending = Some(Pending {
            id: query.request_id,
            revision: query.revision,
            kind,
            spawned: false,
            reply,
        });
        Some((
            Ticket {
                broker: self,
                query,
                changes: self.changes.subscribe(),
                access_changes: self.access_changes.subscribe(),
                is_control: request.is_control(),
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

fn installed_helper() -> Option<PathBuf> {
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
pub(crate) fn terminal_mcp_set_allow_control(
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    epoch: Uuid,
    allow_control: bool,
) -> Result<(), &'static str> {
    main_webview(&webview)?;
    broker
        .set_allow_control(epoch, allow_control)
        .ok_or(UNAVAILABLE)
}

#[tauri::command]
pub(crate) fn terminal_mcp_invalidate(
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    epoch: Uuid,
    revision: u64,
    barrier: Option<bool>,
) -> Result<(), &'static str> {
    main_webview(&webview)?;
    broker
        .invalidate(epoch, revision, barrier.unwrap_or(false))
        .ok_or(UNAVAILABLE)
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

#[tauri::command]
pub(crate) async fn terminal_mcp_spawn(
    app: AppHandle,
    webview: Webview,
    broker: State<'_, TerminalMcp>,
    request: McpSpawnRequest,
) -> Result<McpSpawnResult, &'static str> {
    main_webview(&webview)?;
    broker
        .begin_spawn(request.epoch, request.request_id, request.revision)
        .ok_or(UNAVAILABLE)?;
    if request.cols < 2 || request.rows < 2 {
        return Err(ERR_CREATE_FAILED);
    }
    let shell_id = request.shell_id.trim().to_owned();
    if shell_id.is_empty() || shell_id.len() > MAX_SHELL_BYTES {
        return Err(ERR_UNKNOWN_SHELL);
    }
    let epoch = request.epoch;
    let request_id = request.request_id;
    let revision = request.revision;
    let cols = request.cols;
    let rows = request.rows;
    let explicit_cwd = request.cwd;
    let caller_cwd = request.caller_cwd;
    let app_handle = app.clone();
    let spawned = tauri::async_runtime::spawn_blocking(move || {
        if profiles::resolve_shell(&shell_id).is_none() {
            return Err(ERR_UNKNOWN_SHELL);
        }
        let resolved_cwd = resolve_mcp_cwd(explicit_cwd.as_deref(), caller_cwd.as_deref())?;
        let display_cwd = resolved_cwd.clone().unwrap_or_else(|| "~".to_owned());
        let session_id = app_handle
            .state::<PtyManager>()
            .spawn(
                app_handle.clone(),
                shell_id.clone(),
                cols,
                rows,
                resolved_cwd,
            )
            .map_err(|_| ERR_CREATE_FAILED)?;
        Ok(McpSpawnResult {
            session_id,
            cwd: display_cwd,
            shell_id,
        })
    })
    .await
    .map_err(|_| ERR_CREATE_FAILED)??;

    if broker.confirm_spawn(epoch, request_id, revision).is_none() {
        let _ = app.state::<PtyManager>().kill(&spawned.session_id);
        return Err(UNAVAILABLE);
    }
    Ok(spawned)
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized
}

fn is_allowed_local_absolute_path(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut components = path.components();
        matches!(
            components.next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::Disk(_))
        ) && matches!(components.next(), Some(Component::RootDir))
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn has_forbidden_path_char(value: &str) -> bool {
    value
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
}

fn is_safe_tilde_subpath(rest: &str) -> bool {
    if rest.is_empty() {
        return true;
    }
    if rest.starts_with('/') || rest.starts_with('\\') {
        return false;
    }
    !Path::new(rest)
        .components()
        .any(|component| matches!(component, Component::Prefix(_) | Component::RootDir))
}

fn join_tilde_path(rest: &str) -> Option<PathBuf> {
    if !is_safe_tilde_subpath(rest) {
        return None;
    }
    let home = home_dir()?;
    if rest.is_empty() {
        Some(home)
    } else {
        Some(home.join(rest))
    }
}

fn resolve_base_dir(raw: Option<&str>) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CWD_BYTES || has_forbidden_path_char(trimmed) {
        return None;
    }
    let path = if trimmed == "~" {
        home_dir()?
    } else if let Some(rest) = strip_tilde_prefix(trimmed) {
        join_tilde_path(rest)?
    } else {
        let candidate = PathBuf::from(trimmed);
        if !is_allowed_local_absolute_path(&candidate) {
            return None;
        }
        candidate
    };
    let normalized = normalize_lexical_path(&path);
    if !is_allowed_local_absolute_path(&normalized) {
        return None;
    }
    std::fs::metadata(&normalized)
        .is_ok_and(|meta| meta.is_dir())
        .then_some(normalized)
}

fn strip_tilde_prefix(value: &str) -> Option<&str> {
    if let Some(rest) = value.strip_prefix("~/") {
        return Some(rest);
    }
    #[cfg(windows)]
    if let Some(rest) = value.strip_prefix("~\\") {
        return Some(rest);
    }
    None
}

fn resolve_mcp_cwd(
    explicit: Option<&str>,
    caller_cwd: Option<&str>,
) -> Result<Option<String>, &'static str> {
    if let Some(raw) = explicit {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_CWD_BYTES || has_forbidden_path_char(trimmed) {
            return Err(ERR_INVALID_CWD);
        }
        let candidate = if trimmed == "~" {
            home_dir().ok_or(ERR_INVALID_CWD)?
        } else if let Some(rest) = strip_tilde_prefix(trimmed) {
            join_tilde_path(rest).ok_or(ERR_INVALID_CWD)?
        } else {
            let path = PathBuf::from(trimmed);
            #[cfg(windows)]
            {
                let has_prefix = matches!(path.components().next(), Some(Component::Prefix(_)));
                if (has_prefix || path.has_root()) && !is_allowed_local_absolute_path(&path) {
                    return Err(ERR_INVALID_CWD);
                }
            }
            if path.is_absolute() {
                if !is_allowed_local_absolute_path(&path) {
                    return Err(ERR_INVALID_CWD);
                }
                path
            } else {
                let base = resolve_base_dir(caller_cwd).ok_or(ERR_INVALID_CWD)?;
                base.join(path)
            }
        };
        let normalized = normalize_lexical_path(&candidate);
        if !is_allowed_local_absolute_path(&normalized)
            || !std::fs::metadata(&normalized).is_ok_and(|meta| meta.is_dir())
        {
            return Err(ERR_INVALID_CWD);
        }
        return Ok(Some(normalized.to_string_lossy().into_owned()));
    }

    if let Some(base) = resolve_base_dir(caller_cwd) {
        return Ok(Some(base.to_string_lossy().into_owned()));
    }
    Ok(home_dir()
        .map(|path| normalize_lexical_path(&path))
        .filter(|path| {
            is_allowed_local_absolute_path(path)
                && std::fs::metadata(path).is_ok_and(|meta| meta.is_dir())
        })
        .map(|path| path.to_string_lossy().into_owned()))
}

fn main_webview(webview: &Webview) -> Result<(), &'static str> {
    (webview.label() == "main").then_some(()).ok_or(UNAVAILABLE)
}

async fn serve(app: AppHandle, identity: Identity, mut listener: Listener) {
    while let Ok(mut stream) = listener.accept().await {
        let started = Instant::now();
        let Ok(peer_pid) = client_pid(&stream) else {
            continue;
        };
        let _ = timeout_at(
            started + CREATE_DEADLINE,
            respond(&app, &mut stream, peer_pid, identity, started),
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
    started: Instant,
) -> Option<()> {
    let initial_deadline = started + DEADLINE;
    let helper = installed_helper()?;
    let pty = app.state::<PtyManager>();
    let catalog = installed::catalog();
    let origin = origin::resolve(peer_pid, identity, &helper, &pty, &catalog)?;
    if Instant::now() >= initial_deadline {
        return None;
    }
    let frame = timeout_at(initial_deadline, read_frame(stream, MAX_REQUEST))
        .await
        .ok()?
        .ok()?;
    let request = Request::parse(&frame)?;
    if let Request::AgentHook {
        provider,
        event,
        identity: hook,
    } = request
    {
        let payload = provider_event::ProviderEvent::from_hook(&origin, provider, event, hook)?;
        let hook_deadline = started + HOOK_DEADLINE;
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
    let deadline = started + request.deadline();
    timeout_at(deadline, async {
        let broker = app.state::<TerminalMcp>();
        let (mut ticket, response) = broker.begin(origin.session, &request)?;
        app.emit_to(
            EventTarget::webview_window("main"),
            "terminal-mcp-query",
            &ticket.query,
        )
        .ok()?;
        let guard_changes = if ticket.is_control {
            &mut ticket.access_changes
        } else {
            &mut ticket.changes
        };
        let result = tokio::select! {
            biased;
            _ = guard_changes.changed() => return None,
            result = response => result.ok()?,
        };
        let validated = validate_result(&request, origin.session, &result)?;
        let mut data = ResponseBuffer(Vec::new());
        serde_json::to_writer(&mut data, &result).ok()?;
        if !panes_live(app, &validated).await {
            return None;
        }
        if !same_origin(peer_pid, identity, &helper, &pty, &catalog, &origin)
            || Instant::now() >= deadline
            || guard_changes.has_changed().ok()?
        {
            return None;
        }
        tokio::select! {
            biased;
            _ = guard_changes.changed() => return None,
            written = write_frame(stream, &data.0) => written.ok()?,
        }
        let acknowledged = tokio::select! {
            biased;
            _ = guard_changes.changed() => return None,
            read = stream.read_u8() => read.ok()?,
        };
        if acknowledged != ACK
            || !panes_live(app, &validated).await
            || !same_origin(peer_pid, identity, &helper, &pty, &catalog, &origin)
            || Instant::now() >= deadline
            || guard_changes.has_changed().ok()?
        {
            return None;
        }
        tokio::select! {
            biased;
            _ = guard_changes.changed() => return None,
            written = stream.write_u8(RELEASE) => written.ok()?,
        }
        (stream.read_u8().await.ok()? == ACK).then_some(())
    })
    .await
    .ok()?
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

enum ValidatedResult<'a> {
    Panes {
        panes: &'a [Value],
        local_only: bool,
    },
    ControlError,
}

fn is_control_error(result: &Value) -> bool {
    let Some(object) = result.as_object() else {
        return false;
    };
    if object.len() != 1 {
        return false;
    }
    object
        .get("error")
        .and_then(Value::as_str)
        .is_some_and(|message| CONTROL_ERRORS.contains(&message))
}

fn validate_result<'a>(
    request: &Request,
    caller: Uuid,
    result: &'a Value,
) -> Option<ValidatedResult<'a>> {
    if request.is_control() && is_control_error(result) {
        return Some(ValidatedResult::ControlError);
    }
    let (results, local_only) = match request {
        Request::ListTerminals {} if result.as_object()?.len() == 1 => {
            let terminals = result["terminals"].as_array()?;
            if terminals.len() > MAX_TERMINALS {
                return None;
            }
            (terminals.as_slice(), false)
        }
        Request::ReadTerminal { .. } => {
            if result["text"].as_str()?.len() > 32 * 1024 || !result["truncated"].is_boolean() {
                return None;
            }
            (std::slice::from_ref(result), false)
        }
        Request::CreateTerminal { .. } => {
            let shell = result.get("shell")?.as_str()?;
            if shell.is_empty() || shell.len() > MAX_SHELL_BYTES {
                return None;
            }
            (std::slice::from_ref(result), true)
        }
        Request::MoveTerminal { .. } => {
            let position = result.get("position")?.as_u64()?;
            let split = result.get("split")?.as_str()?;
            if position > MAX_TERMINALS as u64
                || !matches!(split, "none" | "horizontal" | "vertical")
            {
                return None;
            }
            (std::slice::from_ref(result), false)
        }
        Request::WriteTerminal { .. } => (std::slice::from_ref(result), true),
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
            Request::CreateTerminal { .. } if pane.as_object()?.len() != 6 || id == caller => {
                return None
            }
            Request::MoveTerminal { handle, .. }
                if pane.as_object()?.len() != 7 || id != handle.unwrap_or(caller) =>
            {
                return None
            }
            Request::WriteTerminal { handle, .. }
                if pane.as_object()?.len() != 5 || id != *handle || id == caller =>
            {
                return None
            }
            _ => {}
        }
    }
    Some(ValidatedResult::Panes {
        panes: results,
        local_only,
    })
}

async fn panes_live(app: &AppHandle, validated: &ValidatedResult<'_>) -> bool {
    let ValidatedResult::Panes { panes, local_only } = validated else {
        return true;
    };
    let pty = app.state::<PtyManager>();
    let ssh = app.state::<SshTerminalManager>();
    for pane in *panes {
        let Some(handle) = pane["handle"].as_str() else {
            return false;
        };
        if !pty.mcp_session_live(handle) && (*local_only || !ssh.mcp_session_live(handle).await) {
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
        broker.invalidate(epoch, 1, false).unwrap();
        broker.set_enabled(epoch, true).unwrap();
        let (first, _) = broker.begin(caller, &list).unwrap();
        assert!(broker.begin(caller, &list).is_none());
        broker.invalidate(epoch, 2, false).unwrap();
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
        assert!(broker.invalidate(epoch, 99, false).is_none());
        assert!(broker.begin(caller, &list).is_none());
    }

    #[test]
    fn control_gate_fences_mutations_barriers_and_single_use_spawn() {
        let broker = TerminalMcp::default();
        let caller = Uuid::new_v4();
        let create = Request::CreateTerminal {
            cwd: None,
            shell: None,
            title: None,
            command: None,
            focus: false,
            split: None,
        };
        let mv = Request::MoveTerminal {
            handle: None,
            position: Some(0),
            direction: None,
            before: None,
            after: None,
            split: None,
            swap_panes: false,
        };
        broker.ready.store(true, Ordering::Release);
        let epoch = broker.state.lock().unwrap().epoch;
        broker.invalidate(epoch, 1, false).unwrap();
        broker.set_enabled(epoch, true).unwrap();

        // Control tools fail closed until allow_control is explicitly enabled.
        assert!(broker.begin(caller, &create).is_none());
        assert!(broker.begin(caller, &mv).is_none());

        broker.set_allow_control(epoch, true).unwrap();
        let (ticket, _rx) = broker.begin(caller, &create).unwrap();
        // Single-use spawn authorization: first call succeeds, second is refused.
        assert!(broker
            .begin_spawn(epoch, ticket.query.request_id, 1)
            .is_some());
        assert!(broker
            .begin_spawn(epoch, ticket.query.request_id, 1)
            .is_none());
        assert!(broker.begin_spawn(epoch, Uuid::new_v4(), 1).is_none());

        // Non-barrier topology invalidation updates revision without aborting an active CreateTerminal.
        broker.invalidate(epoch, 2, false).unwrap();
        assert!(!ticket.access_changes.has_changed().unwrap());
        assert!(broker
            .confirm_spawn(epoch, ticket.query.request_id, 1)
            .is_some());

        // Barrier invalidation immediately aborts active control operations and notifies access_changes.
        broker.invalidate(epoch, 3, true).unwrap();
        assert!(ticket.access_changes.has_changed().unwrap());
        assert!(broker
            .confirm_spawn(epoch, ticket.query.request_id, 1)
            .is_none());
        assert!(broker
            .reply(ticket.query.request_id, 1, Value::Null)
            .is_none());
        drop(ticket);

        // Disabling allow_control also aborts pending CreateTerminal immediately.
        let (ticket2, _rx2) = broker.begin(caller, &create).unwrap();
        broker.set_allow_control(epoch, false).unwrap();
        assert!(ticket2.access_changes.has_changed().unwrap());
        assert!(broker
            .begin_spawn(epoch, ticket2.query.request_id, 3)
            .is_none());
        drop(ticket2);

        // MoveTerminal cannot invoke begin_spawn, and barrier invalidation aborts it too.
        broker.set_allow_control(epoch, true).unwrap();
        let (move_ticket, _rx) = broker.begin(caller, &mv).unwrap();
        assert!(broker
            .begin_spawn(epoch, move_ticket.query.request_id, 3)
            .is_none());
        broker.invalidate(epoch, 4, true).unwrap();
        assert!(move_ticket.access_changes.has_changed().unwrap());
        assert!(broker
            .reply(move_ticket.query.request_id, 3, Value::Null)
            .is_none());
        drop(move_ticket);

        let (move_ticket2, _rx2) = broker.begin(caller, &mv).unwrap();
        assert!(broker
            .reply(move_ticket2.query.request_id, 4, Value::Null)
            .is_some());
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
        assert!(validate_result(
            &Request::ListTerminals {},
            caller,
            &json!({"error": ERR_CREATE_FAILED})
        )
        .is_none());
        let mut read = own.clone();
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

        // CreateTerminal: must be non-self + shell or allowlisted error.
        let create_req = Request::CreateTerminal {
            cwd: None,
            shell: None,
            title: None,
            command: None,
            focus: false,
            split: None,
        };
        let created = json!({
            "handle": other, "title": "Dev", "agent": null,
            "status": "idle", "isSelf": false, "shell": "pwsh",
        });
        assert!(validate_result(&create_req, caller, &created).is_some());
        let mut created_self = created.clone();
        created_self["handle"] = json!(caller);
        created_self["isSelf"] = json!(true);
        assert!(validate_result(&create_req, caller, &created_self).is_none());
        assert!(matches!(
            validate_result(&create_req, caller, &json!({"error": ERR_UNKNOWN_SHELL})),
            Some(ValidatedResult::ControlError)
        ));
        assert!(
            validate_result(&create_req, caller, &json!({"error": "Unlisted error"})).is_none()
        );

        // MoveTerminal: handle matches target (or caller when omitted), bounded position & split.
        let move_req = Request::MoveTerminal {
            handle: None,
            position: Some(0),
            direction: None,
            before: None,
            after: None,
            split: None,
            swap_panes: false,
        };
        let moved = json!({
            "handle": caller, "title": "Synthetic", "agent": null,
            "status": "idle", "isSelf": true, "position": 0, "split": "none",
        });
        assert!(validate_result(&move_req, caller, &moved).is_some());
        let mut bad_split = moved.clone();
        bad_split["split"] = json!("diagonal");
        assert!(validate_result(&move_req, caller, &bad_split).is_none());

        // WriteTerminal: must match requested non-self handle or allowlisted error.
        let write_req = Request::WriteTerminal {
            handle: other,
            text: Some("echo hi".into()),
            submit: Some(true),
            key: None,
        };
        let written = json!({
            "handle": other, "title": "Worker", "agent": null,
            "status": "idle", "isSelf": false,
        });
        assert!(validate_result(&write_req, caller, &written).is_some());
        assert!(validate_result(&write_req, caller, &own).is_none());
    }

    #[test]
    fn resolve_mcp_cwd_handles_absolute_relative_and_missing_directories() {
        let base = std::env::temp_dir().join(format!("oterm-mcp-cwd-{}", Uuid::new_v4()));
        let child = base.join("sub");
        std::fs::create_dir_all(&child).unwrap();
        let base_str = base.to_string_lossy().into_owned();
        let child_str = child.to_string_lossy().into_owned();

        let inherited = resolve_mcp_cwd(None, Some(&base_str)).unwrap();
        assert_eq!(inherited.as_deref(), Some(base_str.as_str()));

        let rel = resolve_mcp_cwd(Some("sub"), Some(&base_str)).unwrap();
        assert_eq!(
            rel.as_deref().map(Path::new),
            Some(normalize_lexical_path(&child).as_path())
        );

        let abs = resolve_mcp_cwd(Some(&child_str), None).unwrap();
        assert_eq!(
            abs.as_deref().map(Path::new),
            Some(normalize_lexical_path(&child).as_path())
        );

        assert_eq!(
            resolve_mcp_cwd(Some("does-not-exist"), Some(&base_str)),
            Err(ERR_INVALID_CWD)
        );
        assert_eq!(resolve_mcp_cwd(Some("sub"), None), Err(ERR_INVALID_CWD));
        assert_eq!(
            resolve_mcp_cwd(Some("~//etc"), Some(&base_str)),
            Err(ERR_INVALID_CWD)
        );

        #[cfg(windows)]
        {
            for unsafe_path in [
                r"\Windows",
                r"C:relative",
                r"~/C:relative",
                r"~\C:\Windows",
                r"~/C:/Windows",
                r"\\attacker.invalid\share",
                r"\\?\C:\Windows",
                r"\\.\pipe\oterm",
            ] {
                assert_eq!(
                    resolve_mcp_cwd(Some(unsafe_path), Some(&base_str)),
                    Err(ERR_INVALID_CWD),
                    "{unsafe_path}"
                );
            }
            assert_eq!(
                resolve_mcp_cwd(Some("sub"), Some(r"\\attacker.invalid\share")),
                Err(ERR_INVALID_CWD)
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}
