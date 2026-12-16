import type { UnlistenFn } from "@tauri-apps/api/event";
import type {
  ShellProfile,
  TerminalTabGroup,
  WorkspacePane,
  WorkspaceTab,
  WorkspaceTerminalTab,
} from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import { toMcpTerminalStatus } from "./agentStatus";
import { isDefaultTabTitle, shellLabelFor } from "./sidebarEntries";
import {
  canCallerAccessTargetScope,
  collectUnambiguousGroupIds,
  resolveTabGroupScope,
  type ResolvedTabGroupScope,
} from "./terminalGroupScope";
import {
  getTerminalMcpEpoch,
  invalidateTerminalMcpBackend,
  listenTerminalMcpQuery,
  replyTerminalMcp,
  setTerminalMcpAllowControlBackend,
  setTerminalMcpEnabledBackend,
  type TerminalMcpControlKey,
  type TerminalMcpCreateParams,
  type TerminalMcpCreateResult,
  type TerminalMcpListResult,
  type TerminalMcpMoveDirection,
  type TerminalMcpMoveParams,
  type TerminalMcpMoveResult,
  type TerminalMcpQueryEvent,
  type TerminalMcpReadResult,
  type TerminalMcpReplyPayload,
  type TerminalMcpReplyResult,
  type TerminalMcpSplitDirection,
  type TerminalMcpTerminalSummary,
  type TerminalMcpWriteParams,
  type TerminalMcpWriteResult,
} from "./terminalMcpApi";
import type { ViewportCaptureResult } from "./terminalScreenCapture";

/** Matches the native broker validation cap (512); overflow returns explicit unavailable (null). */
export const MCP_MAX_TERMINALS = 512;
const MCP_MAX_TITLE_LENGTH = 120;

export const MCP_CONTROL_ERRORS = {
  UNKNOWN_SHELL: "Unknown shell profile",
  INVALID_CWD: "Working directory does not exist",
  TAB_ALREADY_SPLIT: "Cannot split a tab that already has two panes",
  MAX_TERMINALS: "Maximum terminal limit reached",
  CREATE_FAILED: "Failed to create terminal",
  DIFFERENT_GROUP: "Anchor terminal is in a different group",
  NOT_SPLIT_TAB: "Terminal is not in a split tab",
  WRITE_SELF: "Cannot write to your own terminal",
  WRITE_SSH: "Cannot write to an SSH terminal",
  WRITE_BUSY: "Target terminal is busy or has unsent input",
  WRITE_FAILED: "Failed to write to terminal",
} as const;
/**
 * Fail-closed drain window after losing a previously operational native gate without a confirmed
 * invalidation/disable. Native enforces a hard 2s `DEADLINE` on read requests and 10s
 * `CREATE_DEADLINE` on control requests (`src-tauri/terminal-mcp/src/lib.rs`,
 * `src-tauri/src/terminal_mcp/mod.rs`); adding 250ms timer/IPC margin ensures any retained
 * staged reply or in-flight control request is guaranteed dead before commit.
 */
export const MCP_FAIL_CLOSED_DRAIN_MS = 2250;
export const MCP_CONTROL_FAIL_CLOSED_DRAIN_MS = 10250;

export interface McpWorkspaceSnapshot {
  tabs: readonly WorkspaceTab[];
  groups: readonly TerminalTabGroup[];
  shells: readonly ShellProfile[];
  mountedTabIds: ReadonlySet<string>;
}

export type TerminalMcpPaneWriteInput =
  | { text: string; submit: boolean; key?: undefined }
  | { key: TerminalMcpControlKey; text?: undefined; submit?: undefined };

export interface MountedPaneMcpAccess {
  /** Returns the currently live session UUID for this mounted pane, or null if not live/ready. */
  getLiveSessionId(): string | null;
  /** Synchronously captures the currently displayed xterm viewport; no mount/focus/scroll. */
  readViewportScreen(): ViewportCaptureResult | null;
  /** Returns the pane's current xterm dimensions when mounted. */
  getSize?: () => { cols: number; rows: number } | null;
  /** Writes sanitized text or an allowlisted control key to a local PTY via the pane input queue. */
  writeInput?: (
    expectedSessionId: string,
    input: TerminalMcpPaneWriteInput,
    canWrite?: () => boolean,
  ) => Promise<"ok" | "busy" | "aborted" | "failed">;
}

export type ResolvedAccessibleGroupScope = Exclude<
  ResolvedTabGroupScope,
  { kind: "unresolved" }
>;

export interface TerminalMcpCreateHandlerContext {
  epoch: string;
  requestId: string;
  revision: number;
  callerSessionId: string;
  callerTab: WorkspaceTerminalTab;
  callerPane: WorkspacePane;
  callerScope: ResolvedAccessibleGroupScope;
  callerSize: { cols: number; rows: number } | null;
  create: TerminalMcpCreateParams;
  /** Re-verifies gate, control permission, barrier, and caller's exact live scope before committing UI. */
  canCommit: () => boolean;
  /** Re-verifies gate, control permission, barrier, and caller+created live scope before executing command / finalizing. */
  canFinalize: (createdTabId: string, createdSessionId: string) => boolean;
  /** Registers an idempotent rollback cleanup invoked if native reply fails or access is revoked before delivery. */
  registerRollback: (rollback: () => Promise<void>) => void;
}

export interface TerminalMcpMoveHandlerContext {
  callerSessionId: string;
  targetTab: WorkspaceTerminalTab;
  targetPane: WorkspacePane;
  targetPaneIndex: number;
  targetSessionId: string;
  anchorTab: WorkspaceTerminalTab | null;
  move: TerminalMcpMoveParams;
}

export type TerminalMcpOperationalState =
  | "disabled"
  | "enabling"
  | "enabled"
  | "error";

export interface TerminalMcpBridgeDeps {
  isEnabled: () => boolean;
  isControlAllowed?: () => boolean;
  getWorkspace: () => McpWorkspaceSnapshot;
  getMountedPane: (paneId: string) => MountedPaneMcpAccess | null;
  createTerminal?: (
    ctx: TerminalMcpCreateHandlerContext,
  ) => Promise<TerminalMcpCreateResult | null>;
  moveTerminal?: (
    ctx: TerminalMcpMoveHandlerContext,
  ) => TerminalMcpMoveResult | null;
  getEpoch?: () => Promise<string | null>;
  listenQuery?: (handler: (event: TerminalMcpQueryEvent) => void) => Promise<UnlistenFn>;
  reply?: (payload: TerminalMcpReplyPayload) => Promise<void>;
  setEnabledBackend?: (epoch: string, enabled: boolean) => Promise<void>;
  setAllowControlBackend?: (epoch: string, allowControl: boolean) => Promise<void>;
  invalidateBackend?: (epoch: string, revision: number, barrier?: boolean) => Promise<void>;
  onOperationalStateChange?: (state: TerminalMcpOperationalState, error: string | null) => void;
}

function sanitizeMcpTitle(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length <= MCP_MAX_TITLE_LENGTH
    ? cleaned
    : cleaned.slice(0, MCP_MAX_TITLE_LENGTH);
}

function looksLikeAbsolutePath(value: string): boolean {
  return (
    /^[a-zA-Z]:(?:[\\/]|$)/.test(value) ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.startsWith("~/") ||
    value.startsWith("~\\")
  );
}

function safeFolderBasename(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === "~" || trimmed === "/" || trimmed === "\\") {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "~" || /^[a-zA-Z]:$/.test(normalized)) {
    return null;
  }
  const parts = normalized.split("/").filter(Boolean);
  if (trimmed.startsWith("\\\\") && parts.length <= 1) {
    return null;
  }
  const last = parts[parts.length - 1];
  if (!last || last === "." || last === ".." || last === "~" || /^[a-zA-Z]:$/.test(last)) {
    return null;
  }
  return last;
}

/**
 * Build a safe display title for MCP responses.
 * Never substitutes raw commands, raw OSC titles, or absolute cwd paths when a default shell title suffices.
 */
export function buildSafeMcpTerminalTitle(
  tab: WorkspaceTerminalTab,
  pane: WorkspacePane,
  paneIndex: number,
  shells: readonly ShellProfile[],
): string {
  const shellLabel = sanitizeMcpTitle(
    shellLabelFor([...shells], pane.shellId),
    "Terminal",
  );
  const splitIndex = tab.panes.length > 1 ? paneIndex + 1 : null;

  let baseTitle: string | null = null;
  const custom = pane.customTitle?.trim();
  if (custom && !looksLikeAbsolutePath(custom)) {
    baseTitle = custom;
  } else if (!isDefaultTabTitle(tab.title, pane.activeAgentId)) {
    const explicitTabTitle = tab.title.trim();
    if (explicitTabTitle && !looksLikeAbsolutePath(explicitTabTitle)) {
      baseTitle = explicitTabTitle;
    }
  } else {
    baseTitle = safeFolderBasename(pane.cwd);
  }

  const resolved = baseTitle ?? shellLabel;
  const composed = splitIndex ? `${resolved} (${splitIndex})` : resolved;
  return sanitizeMcpTitle(composed, shellLabel);
}

interface LiveMountedPaneRecord {
  tab: WorkspaceTerminalTab;
  pane: WorkspacePane;
  paneIndex: number;
  sessionId: string;
  scope: ResolvedTabGroupScope;
  access: MountedPaneMcpAccess;
}

function collectLiveMountedPanes(
  workspace: McpWorkspaceSnapshot,
  getMountedPane: (paneId: string) => MountedPaneMcpAccess | null,
): LiveMountedPaneRecord[] {
  const { validIds } = collectUnambiguousGroupIds(workspace.groups);
  const live: LiveMountedPaneRecord[] = [];

  for (const tab of workspace.tabs) {
    if (!isTerminalTab(tab)) continue;
    if (!workspace.mountedTabIds.has(tab.id)) continue;

    const scope = resolveTabGroupScope(tab, validIds);
    for (let paneIndex = 0; paneIndex < tab.panes.length; paneIndex += 1) {
      const pane = tab.panes[paneIndex]!;
      if (!pane.sessionId) continue;

      const access = getMountedPane(pane.id);
      if (!access) continue;

      const liveSessionId = access.getLiveSessionId();
      if (!liveSessionId || liveSessionId !== pane.sessionId) continue;

      live.push({
        tab,
        pane,
        paneIndex,
        sessionId: liveSessionId,
        scope,
        access,
      });
    }
  }

  return live;
}

function toSummary(
  record: LiveMountedPaneRecord,
  callerSessionId: string,
  shells: readonly ShellProfile[],
): TerminalMcpTerminalSummary {
  return {
    handle: record.sessionId,
    title: buildSafeMcpTerminalTitle(record.tab, record.pane, record.paneIndex, shells),
    agent: record.pane.activeAgentId ?? null,
    status: toMcpTerminalStatus(record.pane),
    isSelf: record.sessionId === callerSessionId,
  };
}

function sameResolvedScope(
  a: ResolvedTabGroupScope,
  b: ResolvedTabGroupScope,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "group" && b.kind === "group") {
    return a.groupId === b.groupId;
  }
  return a.kind === "ungrouped";
}

function countTerminalPanes(workspace: McpWorkspaceSnapshot): number {
  let count = 0;
  for (const tab of workspace.tabs) {
    if (isTerminalTab(tab)) count += tab.panes.length;
  }
  return count;
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === "string";
}

function isOptionalSplit(value: unknown): value is TerminalMcpSplitDirection | null | undefined {
  return value === null || value === undefined || value === "horizontal" || value === "vertical";
}

function isOptionalMoveDirection(
  value: unknown,
): value is TerminalMcpMoveDirection | null | undefined {
  return (
    value === null ||
    value === undefined ||
    value === "up" ||
    value === "down" ||
    value === "top" ||
    value === "bottom"
  );
}

function isOptionalControlKey(
  value: unknown,
): value is TerminalMcpControlKey | null | undefined {
  return (
    value === null ||
    value === undefined ||
    value === "ctrl+c" ||
    value === "ctrl+d" ||
    value === "ctrl+z" ||
    value === "enter" ||
    value === "escape"
  );
}

function isValidCreateParams(raw: unknown): raw is TerminalMcpCreateParams {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Record<string, unknown>;
  return (
    isOptionalString(c.cwd) &&
    isOptionalString(c.shell) &&
    isOptionalString(c.title) &&
    isOptionalString(c.command) &&
    typeof c.focus === "boolean" &&
    isOptionalSplit(c.split)
  );
}

function isValidMoveParams(raw: unknown): raw is TerminalMcpMoveParams {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Record<string, unknown>;
  const validPosition =
    m.position === null ||
    m.position === undefined ||
    (typeof m.position === "number" &&
      Number.isSafeInteger(m.position) &&
      m.position >= 0 &&
      m.position <= MCP_MAX_TERMINALS);
  return (
    validPosition &&
    isOptionalMoveDirection(m.direction) &&
    isOptionalString(m.before) &&
    isOptionalString(m.after) &&
    isOptionalSplit(m.split) &&
    typeof m.swapPanes === "boolean"
  );
}

function isValidWriteParams(raw: unknown): raw is TerminalMcpWriteParams {
  if (!raw || typeof raw !== "object") return false;
  const w = raw as Record<string, unknown>;
  const hasText = typeof w.text === "string";
  const hasKey = w.key !== null && w.key !== undefined;
  if (hasText === hasKey) return false;
  if (!isOptionalString(w.text) || !isOptionalControlKey(w.key)) return false;
  if (w.submit !== null && w.submit !== undefined && typeof w.submit !== "boolean") {
    return false;
  }
  if (hasKey && w.submit !== null && w.submit !== undefined) return false;
  return true;
}

function isValidQueryPayload(query: unknown): query is TerminalMcpQueryEvent {
  if (!query || typeof query !== "object") return false;
  const q = query as Record<string, unknown>;
  if (typeof q.requestId !== "string" || q.requestId.length === 0) return false;
  if (typeof q.callerSessionId !== "string" || q.callerSessionId.length === 0) return false;
  if (
    q.operation !== "list_terminals" &&
    q.operation !== "read_terminal" &&
    q.operation !== "create_terminal" &&
    q.operation !== "move_terminal" &&
    q.operation !== "write_terminal"
  ) {
    return false;
  }
  if (q.handle !== null && q.handle !== undefined && typeof q.handle !== "string") {
    return false;
  }
  if (
    typeof q.revision !== "number" ||
    !Number.isSafeInteger(q.revision) ||
    q.revision < 0
  ) {
    return false;
  }
  if (q.operation === "create_terminal" && !isValidCreateParams(q.create)) {
    return false;
  }
  if (q.operation === "move_terminal" && !isValidMoveParams(q.move)) {
    return false;
  }
  if (q.operation === "write_terminal") {
    if (typeof q.handle !== "string" || q.handle.trim().length === 0) return false;
    if (!isValidWriteParams(q.write)) return false;
  }
  return true;
}

/**
 * Coordinates the frontend side of the Terminal MCP wire contract:
 * - Obtains the native broker epoch at init; passes required `epoch` to every control and invalidation call
 * - Fails closed on backend errors or view disposal, surfacing explicit operational state
 *   (`disabled` | `enabling` | `enabled` | `error`)
 * - Allows explicit user retry (`syncEnabled(true)`) only after any fail-closed drain completes,
 *   resetting/reacquiring a fresh epoch while keeping revision strictly monotonic
 * - Binds queries strictly to the exact current monotonic revision within the epoch
 * - Provides a pre-mutation privacy barrier so native invalidates any staged response before UI commits
 * - Runs group-scope check + mounted live viewport read in one synchronous JS turn
 * - Gates create/move/write control operations behind the unified `allowControl` permission
 */
export function createTerminalMcpBridge(deps: TerminalMcpBridgeDeps) {
  const getEpoch = deps.getEpoch ?? getTerminalMcpEpoch;
  const listenQuery = deps.listenQuery ?? listenTerminalMcpQuery;
  const reply = deps.reply ?? replyTerminalMcp;
  const setEnabledBackend = deps.setEnabledBackend ?? setTerminalMcpEnabledBackend;
  const setAllowControlBackend =
    deps.setAllowControlBackend ?? setTerminalMcpAllowControlBackend;
  const invalidateBackend = deps.invalidateBackend ?? invalidateTerminalMcpBackend;
  const isControlAllowed = deps.isControlAllowed ?? (() => false);

  let epoch: string | null = null;
  let epochFetched = false;
  let currentRevision = 0;
  let barrierSeq = 0;
  let localGateEnabled = false;
  let localControlAllowed = false;
  let backendEnabled = false;
  let nativeGatePotentiallyLive = false;
  let nativeControlPotentiallyLive = false;
  let desiredEnabled = Boolean(deps.isEnabled());
  let desiredAllowControl = Boolean(isControlAllowed());
  let operationalState: TerminalMcpOperationalState = "disabled";
  let lastError: string | null = null;
  let activeBarrierCount = 0;
  let suppressSyncTopology = false;
  let failedClosed = false;
  let failClosedDrainPromise: Promise<void> | null = null;
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  let initPromise: Promise<string | null> | null = null;
  let startPromise: Promise<void> | null = null;
  let explicitOptInSynced = false;
  let syncSeq = 0;
  let allowControlSeq = 0;
  let backendQueue: Promise<void> = Promise.resolve();

  function formatBackendError(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message.trim().length > 0) {
      return err.message.trim();
    }
    if (typeof err === "string" && err.trim().length > 0) {
      return err.trim();
    }
    return fallback;
  }

  function setOperationalState(
    nextState: TerminalMcpOperationalState,
    nextError: string | null = null,
  ): void {
    if (operationalState === nextState && lastError === nextError) return;
    operationalState = nextState;
    lastError = nextError;
    deps.onOperationalStateChange?.(operationalState, lastError);
  }

  function ensureFailClosedDrain(): void {
    if (!nativeGatePotentiallyLive || failClosedDrainPromise) return;
    const drainMs = nativeControlPotentiallyLive
      ? MCP_CONTROL_FAIL_CLOSED_DRAIN_MS
      : MCP_FAIL_CLOSED_DRAIN_MS;
    failClosedDrainPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        nativeGatePotentiallyLive = false;
        nativeControlPotentiallyLive = false;
        failClosedDrainPromise = null;
        resolve();
      }, drainMs);
    });
  }

  function failClosed(errorMessage?: string): void {
    barrierSeq += 1;
    failedClosed = true;
    localGateEnabled = false;
    localControlAllowed = false;
    backendEnabled = false;
    const stop = unlisten;
    unlisten = null;
    stop?.();
    ensureFailClosedDrain();
    if (!disposed) {
      if (desiredEnabled || operationalState === "enabling" || operationalState === "enabled") {
        setOperationalState(
          "error",
          errorMessage ?? "Terminal MCP backend unavailable",
        );
      } else {
        setOperationalState("disabled", null);
      }
    }
  }

  function hasActiveOrPendingReads(): boolean {
    return (
      !disposed &&
      !failedClosed &&
      epoch !== null &&
      (localGateEnabled ||
        backendEnabled ||
        nativeGatePotentiallyLive ||
        desiredEnabled ||
        activeBarrierCount > 0)
    );
  }

  function enqueueBackendOp(
    op: (activeEpoch: string) => Promise<void>,
    opts?: { allowWhenDisposed?: boolean },
  ): Promise<void> {
    backendQueue = backendQueue.then(async () => {
      const activeEpoch = epoch;
      if (!activeEpoch || failedClosed) return;
      if (disposed && !opts?.allowWhenDisposed) return;
      try {
        await op(activeEpoch);
      } catch (err) {
        failClosed(formatBackendError(err, "Terminal MCP backend operation failed"));
      }
    });
    return backendQueue;
  }

  async function initOnce(): Promise<string | null> {
    if (disposed || failedClosed) return null;
    if (epoch) return epoch;
    if (epochFetched) return null;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      try {
        const stop = await listenQuery(handleQuery);
        if (disposed || failedClosed) {
          stop();
          return null;
        }
        unlisten = stop;

        epochFetched = true;
        const fetched = await getEpoch();
        if (
          disposed ||
          failedClosed ||
          typeof fetched !== "string" ||
          fetched.trim().length === 0
        ) {
          failClosed("Terminal MCP native broker is unavailable");
          return null;
        }
        epoch = fetched.trim();
        return epoch;
      } catch (err) {
        epochFetched = true;
        failClosed(formatBackendError(err, "Failed to initialize Terminal MCP"));
        return null;
      } finally {
        initPromise = null;
      }
    })();

    return initPromise;
  }

  /**
   * Execute group-scope verification + live mounted screen capture strictly synchronously
   * within a single JS turn. Returns `null` for any denied/unknown/stale/overflow/disabled request.
   */
  function evaluateQuerySync(query: TerminalMcpQueryEvent): TerminalMcpReplyResult {
    if (
      disposed ||
      failedClosed ||
      !epoch ||
      !localGateEnabled ||
      operationalState !== "enabled" ||
      activeBarrierCount > 0 ||
      !desiredEnabled ||
      !deps.isEnabled()
    ) {
      return null;
    }

    // Bind strictly to the exact current revision within this epoch (reject stale and future).
    if (query.revision !== currentRevision) {
      return null;
    }
    const snapshotRevision = currentRevision;

    const workspace = deps.getWorkspace();
    const livePanes = collectLiveMountedPanes(workspace, deps.getMountedPane);

    // Caller must be an authenticated LOCAL live mounted PTY with resolved group scope.
    const caller = livePanes.find((record) => record.sessionId === query.callerSessionId);
    if (!caller) return null;
    if (caller.pane.sshEndpointId !== null) return null;
    if (caller.scope.kind === "unresolved") return null;

    if (query.operation === "list_terminals") {
      const eligible = livePanes.filter((target) =>
        canCallerAccessTargetScope(caller.scope, target.scope),
      );

      // Confirm caller itself is included in the visibility-filtered set.
      if (!eligible.some((record) => record.sessionId === query.callerSessionId)) {
        return null;
      }

      // Never silently truncate: expose explicit unavailable (null) on overflow.
      if (eligible.length > MCP_MAX_TERMINALS) {
        return null;
      }

      if (currentRevision !== snapshotRevision) return null;

      const listResult: TerminalMcpListResult = {
        terminals: eligible.map((record) =>
          toSummary(record, query.callerSessionId, workspace.shells),
        ),
      };
      return listResult;
    }

    // Exact null or omitted handle resolves to the authenticated caller; blank strings fail closed.
    let targetHandle: string;
    if (query.handle === null || query.handle === undefined) {
      targetHandle = query.callerSessionId;
    } else {
      targetHandle = query.handle.trim();
      if (targetHandle.length === 0) return null;
    }

    const target = livePanes.find((record) => record.sessionId === targetHandle);
    if (!target) return null;
    if (!canCallerAccessTargetScope(caller.scope, target.scope)) return null;

    const capture = target.access.readViewportScreen();
    if (!capture) return null;

    if (currentRevision !== snapshotRevision) return null;

    const readResult: TerminalMcpReadResult = {
      ...toSummary(target, query.callerSessionId, workspace.shells),
      text: capture.text,
      truncated: capture.truncated,
    };
    return readResult;
  }

  function canRunControlQueryNow(): boolean {
    return (
      !disposed &&
      !failedClosed &&
      epoch !== null &&
      localGateEnabled &&
      localControlAllowed &&
      operationalState === "enabled" &&
      activeBarrierCount === 0 &&
      desiredEnabled &&
      Boolean(deps.isEnabled()) &&
      desiredAllowControl &&
      Boolean(isControlAllowed())
    );
  }

  function resolveAuthorizedCaller(
    livePanes: readonly LiveMountedPaneRecord[],
    callerSessionId: string,
  ): (LiveMountedPaneRecord & { scope: ResolvedAccessibleGroupScope }) | null {
    const caller = livePanes.find((record) => record.sessionId === callerSessionId);
    if (!caller) return null;
    if (caller.pane.sshEndpointId !== null) return null;
    if (caller.scope.kind === "unresolved") return null;
    return caller as LiveMountedPaneRecord & { scope: ResolvedAccessibleGroupScope };
  }

  async function replyAfterQueueFlush(
    query: TerminalMcpQueryEvent,
    result: TerminalMcpReplyResult,
    canSend?: () => boolean,
  ): Promise<boolean> {
    while (!disposed && !failedClosed && epoch) {
      const queued = backendQueue;
      await queued;
      if (backendQueue === queued) break;
    }
    if (disposed || failedClosed) return false;
    const allowed = result === null || !canSend || canSend();
    try {
      await reply({
        requestId: query.requestId,
        revision: query.revision,
        result: allowed ? result : null,
      });
      return allowed;
    } catch {
      return false;
    }
  }

  async function handleCreateQuery(query: TerminalMcpQueryEvent): Promise<void> {
    const activeEpoch = epoch;
    const startBarrierSeq = barrierSeq;
    const createParams = query.create;
    if (
      !activeEpoch ||
      !createParams ||
      !deps.createTerminal ||
      !canRunControlQueryNow() ||
      query.revision !== currentRevision
    ) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    const canSendCreateReply = (): boolean =>
      canRunControlQueryNow() && epoch === activeEpoch && barrierSeq === startBarrierSeq;

    const workspace = deps.getWorkspace();
    const livePanes = collectLiveMountedPanes(workspace, deps.getMountedPane);
    const caller = resolveAuthorizedCaller(livePanes, query.callerSessionId);
    if (!caller) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    if (countTerminalPanes(workspace) >= MCP_MAX_TERMINALS) {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.MAX_TERMINALS },
        canSendCreateReply,
      );
      return;
    }

    if (createParams.split && caller.tab.panes.length >= 2) {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.TAB_ALREADY_SPLIT },
        canSendCreateReply,
      );
      return;
    }

    if (
      createParams.shell &&
      !workspace.shells.some((profile) => profile.id === createParams.shell)
    ) {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.UNKNOWN_SHELL },
        canSendCreateReply,
      );
      return;
    }

    const initialScope = caller.scope;
    const initialCallerTabId = caller.tab.id;
    const canCommit = (): boolean => {
      if (
        !canRunControlQueryNow() ||
        epoch !== activeEpoch ||
        barrierSeq !== startBarrierSeq
      ) {
        return false;
      }
      const latestWorkspace = deps.getWorkspace();
      if (countTerminalPanes(latestWorkspace) >= MCP_MAX_TERMINALS) return false;
      const latestLive = collectLiveMountedPanes(latestWorkspace, deps.getMountedPane);
      const latestCaller = resolveAuthorizedCaller(
        latestLive,
        query.callerSessionId,
      );
      if (!latestCaller) return false;
      if (!sameResolvedScope(initialScope, latestCaller.scope)) return false;
      if (createParams.split) {
        if (latestCaller.tab.id !== initialCallerTabId || latestCaller.tab.panes.length >= 2) {
          return false;
        }
      }
      return true;
    };

    const canFinalize = (createdTabId: string, createdSessionId: string): boolean => {
      if (
        !canRunControlQueryNow() ||
        epoch !== activeEpoch ||
        barrierSeq !== startBarrierSeq
      ) {
        return false;
      }
      const latestWorkspace = deps.getWorkspace();
      const latestLive = collectLiveMountedPanes(latestWorkspace, deps.getMountedPane);
      const latestCaller = resolveAuthorizedCaller(
        latestLive,
        query.callerSessionId,
      );
      if (!latestCaller || !sameResolvedScope(initialScope, latestCaller.scope)) {
        return false;
      }
      const latestCreated = latestLive.find(
        (record) => record.sessionId === createdSessionId && record.tab.id === createdTabId,
      );
      if (
        !latestCreated ||
        latestCreated.pane.sshEndpointId !== null ||
        !sameResolvedScope(initialScope, latestCreated.scope)
      ) {
        return false;
      }
      if (createParams.split && latestCaller.tab.id !== initialCallerTabId) {
        return false;
      }
      return true;
    };

    const rollbackSlot: { fn: (() => Promise<void>) | null } = { fn: null };
    const registerRollback = (fn: () => Promise<void>): void => {
      rollbackSlot.fn = fn;
    };

    let result: TerminalMcpCreateResult | null = null;
    try {
      result = await deps.createTerminal({
        epoch: activeEpoch,
        requestId: query.requestId,
        revision: query.revision,
        callerSessionId: query.callerSessionId,
        callerTab: caller.tab,
        callerPane: caller.pane,
        callerScope: initialScope,
        callerSize: caller.access.getSize?.() ?? null,
        create: createParams,
        canCommit,
        canFinalize,
        registerRollback,
      });
    } catch {
      await rollbackSlot.fn?.().catch(() => {});
      result = { error: MCP_CONTROL_ERRORS.CREATE_FAILED };
    }

    const isSuccessResult = result !== null && !("error" in result);
    if (!canSendCreateReply()) {
      if (isSuccessResult) {
        await rollbackSlot.fn?.().catch(() => {});
      }
      await replyAfterQueueFlush(query, null);
      return;
    }

    const replied = await replyAfterQueueFlush(query, result, canSendCreateReply);
    if (isSuccessResult && !replied) {
      await rollbackSlot.fn?.().catch(() => {});
    }
  }

  async function handleMoveQuery(query: TerminalMcpQueryEvent): Promise<void> {
    const activeEpoch = epoch;
    const startBarrierSeq = barrierSeq;
    const moveParams = query.move;
    if (
      !activeEpoch ||
      !moveParams ||
      !deps.moveTerminal ||
      !canRunControlQueryNow() ||
      query.revision !== currentRevision
    ) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    const canSendMoveReply = (): boolean =>
      canRunControlQueryNow() && epoch === activeEpoch && barrierSeq === startBarrierSeq;

    const workspace = deps.getWorkspace();
    const livePanes = collectLiveMountedPanes(workspace, deps.getMountedPane);
    const caller = resolveAuthorizedCaller(livePanes, query.callerSessionId);
    if (!caller) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    let targetHandle: string;
    if (query.handle === null || query.handle === undefined) {
      targetHandle = query.callerSessionId;
    } else {
      targetHandle = query.handle.trim();
      if (targetHandle.length === 0) {
        await replyAfterQueueFlush(query, null);
        return;
      }
    }

    const target = livePanes.find((record) => record.sessionId === targetHandle);
    if (!target || !canCallerAccessTargetScope(caller.scope, target.scope)) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    let anchorTab: WorkspaceTerminalTab | null = null;
    const anchorHandle = moveParams.before ?? moveParams.after;
    if (anchorHandle !== null && anchorHandle !== undefined) {
      const trimmedAnchor = anchorHandle.trim();
      if (trimmedAnchor.length === 0) {
        await replyAfterQueueFlush(query, null);
        return;
      }
      const anchor = livePanes.find((record) => record.sessionId === trimmedAnchor);
      if (!anchor || !canCallerAccessTargetScope(caller.scope, anchor.scope)) {
        await replyAfterQueueFlush(query, null);
        return;
      }
      if (!sameResolvedScope(target.scope, anchor.scope)) {
        await replyAfterQueueFlush(
          query,
          { error: MCP_CONTROL_ERRORS.DIFFERENT_GROUP },
          canSendMoveReply,
        );
        return;
      }
      anchorTab = anchor.tab;
    }

    if ((moveParams.split !== null || moveParams.swapPanes) && target.tab.panes.length < 2) {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.NOT_SPLIT_TAB },
        canSendMoveReply,
      );
      return;
    }

    let result: TerminalMcpMoveResult | null = null;
    try {
      result = deps.moveTerminal({
        callerSessionId: query.callerSessionId,
        targetTab: target.tab,
        targetPane: target.pane,
        targetPaneIndex: target.paneIndex,
        targetSessionId: target.sessionId,
        anchorTab,
        move: moveParams,
      });
    } catch {
      result = null;
    }

    await replyAfterQueueFlush(query, result, canSendMoveReply);
  }

  async function handleWriteQuery(query: TerminalMcpQueryEvent): Promise<void> {
    const activeEpoch = epoch;
    const startBarrierSeq = barrierSeq;
    const writeParams = query.write;
    if (
      !activeEpoch ||
      !writeParams ||
      !query.handle ||
      !canRunControlQueryNow() ||
      query.revision !== currentRevision
    ) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    const targetHandle = query.handle.trim();
    if (targetHandle.length === 0) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    const workspace = deps.getWorkspace();
    const livePanes = collectLiveMountedPanes(workspace, deps.getMountedPane);
    const caller = resolveAuthorizedCaller(livePanes, query.callerSessionId);
    if (!caller) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    const target = livePanes.find((record) => record.sessionId === targetHandle);
    // Always enforce group scope first so out-of-scope or unknown handles fail closed indistinguishably.
    if (!target || !canCallerAccessTargetScope(caller.scope, target.scope)) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    if (target.sessionId === query.callerSessionId) {
      await replyAfterQueueFlush(query, { error: MCP_CONTROL_ERRORS.WRITE_SELF });
      return;
    }

    if (target.pane.sshEndpointId !== null) {
      await replyAfterQueueFlush(query, { error: MCP_CONTROL_ERRORS.WRITE_SSH });
      return;
    }

    if (!target.access.writeInput) {
      await replyAfterQueueFlush(query, { error: MCP_CONTROL_ERRORS.WRITE_FAILED });
      return;
    }

    const initialCallerScope = caller.scope;
    const canWriteTarget = (): boolean => {
      if (
        !canRunControlQueryNow() ||
        epoch !== activeEpoch ||
        barrierSeq !== startBarrierSeq
      ) {
        return false;
      }
      const latestWorkspace = deps.getWorkspace();
      const latestLive = collectLiveMountedPanes(latestWorkspace, deps.getMountedPane);
      const latestCaller = resolveAuthorizedCaller(latestLive, query.callerSessionId);
      if (!latestCaller || !sameResolvedScope(initialCallerScope, latestCaller.scope)) {
        return false;
      }
      const latestTarget = latestLive.find((record) => record.sessionId === target.sessionId);
      if (
        !latestTarget ||
        latestTarget.sessionId === query.callerSessionId ||
        latestTarget.pane.sshEndpointId !== null
      ) {
        return false;
      }
      return canCallerAccessTargetScope(latestCaller.scope, latestTarget.scope);
    };

    const input: TerminalMcpPaneWriteInput =
      writeParams.key !== null && writeParams.key !== undefined
        ? { key: writeParams.key }
        : { text: writeParams.text ?? "", submit: writeParams.submit !== false };

    let outcome: "ok" | "busy" | "aborted" | "failed";
    try {
      outcome = await target.access.writeInput(target.sessionId, input, canWriteTarget);
    } catch {
      outcome = "failed";
    }

    if (outcome === "aborted" || !canWriteTarget()) {
      await replyAfterQueueFlush(query, null);
      return;
    }

    if (outcome === "busy") {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.WRITE_BUSY },
        canWriteTarget,
      );
      return;
    }
    if (outcome !== "ok") {
      await replyAfterQueueFlush(
        query,
        { error: MCP_CONTROL_ERRORS.WRITE_FAILED },
        canWriteTarget,
      );
      return;
    }

    const latestWorkspace = deps.getWorkspace();
    const latestLive = collectLiveMountedPanes(latestWorkspace, deps.getMountedPane);
    const latestCaller = resolveAuthorizedCaller(latestLive, query.callerSessionId);
    const latestTarget = latestLive.find((record) => record.sessionId === target.sessionId);
    const result: TerminalMcpWriteResult | null =
      latestCaller &&
      sameResolvedScope(initialCallerScope, latestCaller.scope) &&
      latestTarget &&
      latestTarget.pane.sshEndpointId === null &&
      canCallerAccessTargetScope(latestCaller.scope, latestTarget.scope)
        ? toSummary(latestTarget, query.callerSessionId, latestWorkspace.shells)
        : null;

    await replyAfterQueueFlush(query, result, canWriteTarget);
  }

  function handleQuery(rawQuery: TerminalMcpQueryEvent): void {
    if (!isValidQueryPayload(rawQuery)) {
      if (
        rawQuery &&
        typeof rawQuery === "object" &&
        typeof (rawQuery as { requestId?: unknown }).requestId === "string" &&
        typeof (rawQuery as { revision?: unknown }).revision === "number"
      ) {
        void reply({
          requestId: (rawQuery as { requestId: string }).requestId,
          revision: (rawQuery as { revision: number }).revision,
          result: null,
        }).catch(() => {});
      }
      return;
    }

    if (rawQuery.operation === "create_terminal") {
      void handleCreateQuery(rawQuery);
      return;
    }
    if (rawQuery.operation === "move_terminal") {
      void handleMoveQuery(rawQuery);
      return;
    }
    if (rawQuery.operation === "write_terminal") {
      void handleWriteQuery(rawQuery);
      return;
    }

    const result = evaluateQuerySync(rawQuery);
    void reply({
      requestId: rawQuery.requestId,
      revision: rawQuery.revision,
      result,
    }).catch(() => {});
  }

  /**
   * Pre-mutation privacy barrier:
   * - When reads are disabled or unavailable (including web-only) with no active fail-closed drain,
   *   commits immediately with zero native calls.
   * - When reads are active/pending, synchronously closes local queries and bumps revision, awaits native
   *   `terminal_mcp_invalidate` for this epoch (aborting any staged response before RELEASE), then commits
   *   the mutation. If invalidation fails after a previously operational native gate, awaits the shared
   *   fail-closed drain window past native `DEADLINE` (2s) before committing.
   */
  async function runWithMutationBarrier<T>(commit: () => T | Promise<T>): Promise<T> {
    if (failClosedDrainPromise) {
      await failClosedDrainPromise;
    }
    if (!hasActiveOrPendingReads()) {
      return await commit();
    }

    activeBarrierCount += 1;
    barrierSeq += 1;
    const rev = ++currentRevision;
    try {
      await enqueueBackendOp(async (ep) => {
        await invalidateBackend(ep, rev, true);
      });
      if (failClosedDrainPromise) {
        await failClosedDrainPromise;
      }

      let result: T | Promise<T>;
      suppressSyncTopology = true;
      try {
        result = commit();
      } finally {
        suppressSyncTopology = false;
      }

      const resolved = await result;
      // If an async commit (e.g. closing sessions) triggered additional invalidations, wait for them before reopening.
      if (currentRevision !== rev && !disposed && !failedClosed && epoch) {
        await backendQueue;
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
      }
      return resolved;
    } finally {
      activeBarrierCount -= 1;
    }
  }

  /**
   * Ordered boot:
   * 1. Register targeted `terminal-mcp-query` listener and fetch native epoch once.
   * 2. Bump monotonic revision and invalidate native state with `epoch`.
   * 3. Sync `terminal_mcp_set_enabled` with `epoch` so backend becomes operational when opted in.
   */
  function start(): Promise<void> {
    if (disposed || failedClosed) return Promise.resolve();
    if (startPromise) return startPromise;

    const startSeq = syncSeq;
    desiredEnabled = Boolean(deps.isEnabled());
    if (desiredEnabled) {
      setOperationalState("enabling", null);
    }
    startPromise = (async () => {
      const activeEpoch = await initOnce();
      if (!activeEpoch || disposed || failedClosed) return;
      if (explicitOptInSynced || startSeq !== syncSeq) return;

      const rev = ++currentRevision;
      await enqueueBackendOp(async (ep) => {
        if (disposed || failedClosed || explicitOptInSynced || startSeq !== syncSeq) return;
        await invalidateBackend(ep, rev);
        if (disposed || failedClosed || explicitOptInSynced || startSeq !== syncSeq) return;
        const shouldEnable = Boolean(deps.isEnabled());
        desiredEnabled = shouldEnable;
        const shouldAllowControl = Boolean(isControlAllowed());
        desiredAllowControl = shouldAllowControl;
        if (!shouldEnable) {
          localGateEnabled = false;
          localControlAllowed = false;
          backendEnabled = false;
          await setAllowControlBackend(ep, shouldAllowControl);
          await setEnabledBackend(ep, false);
          nativeGatePotentiallyLive = false;
          nativeControlPotentiallyLive = false;
          setOperationalState("disabled", null);
          return;
        }
        await setAllowControlBackend(ep, shouldAllowControl);
        if (disposed || failedClosed || explicitOptInSynced || startSeq !== syncSeq) return;
        nativeGatePotentiallyLive = true;
        if (shouldAllowControl) {
          nativeControlPotentiallyLive = true;
        }
        await setEnabledBackend(ep, true);
        if (disposed || failedClosed || explicitOptInSynced || startSeq !== syncSeq) return;
        backendEnabled = true;
        localGateEnabled = true;
        localControlAllowed = desiredAllowControl;
        setOperationalState("enabled", null);
      });
    })();

    return startPromise;
  }

  /**
   * Ordered opt-in transition with required native epoch:
   * - Disabling: synchronously closes local gate & bumps revision; if reads were active/pending, awaits
   *   native disable + invalidate (or the shared fail-closed drain on unconfirmed native failure) before
   *   resolving so caller commits disabled UI state only once no stale staged reply can still release.
   * - Enabling: if previously failed closed, waits for any active fail-closed drain before resetting
   *   and reacquiring a fresh epoch with strictly monotonic revision; invalidates -> enables backend
   *   -> reports applied `enabled` state (or `error` on failure without activating reads).
   */
  async function syncEnabled(enabled: boolean): Promise<boolean> {
    const next = Boolean(enabled);
    if (disposed) {
      if (!next && failClosedDrainPromise) {
        await failClosedDrainPromise;
      }
      return false;
    }
    explicitOptInSynced = true;
    const mySeq = ++syncSeq;

    if (!next) {
      barrierSeq += 1;
      if (failedClosed) {
        desiredEnabled = false;
        localGateEnabled = false;
        localControlAllowed = false;
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
        if (!disposed && mySeq === syncSeq) {
          setOperationalState("disabled", null);
        }
        return !disposed && mySeq === syncSeq;
      }

      const hadPendingInit = initPromise !== null;
      const needsNativeBarrier = hasActiveOrPendingReads() || hadPendingInit;
      desiredEnabled = false;
      localGateEnabled = false;
      localControlAllowed = false;
      if (!needsNativeBarrier) {
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
        if (!disposed && mySeq === syncSeq) {
          setOperationalState("disabled", null);
        }
        return !disposed && mySeq === syncSeq;
      }
      activeBarrierCount += 1;
      try {
        if (hadPendingInit && !epoch && initPromise) {
          await initPromise;
        }
        if (disposed || failedClosed || !epoch) {
          if (failClosedDrainPromise) {
            await failClosedDrainPromise;
          }
          if (!disposed && mySeq === syncSeq) {
            setOperationalState("disabled", null);
          }
          return !disposed && mySeq === syncSeq;
        }
        const rev = ++currentRevision;
        await enqueueBackendOp(async (ep) => {
          await setEnabledBackend(ep, false);
          backendEnabled = false;
          nativeGatePotentiallyLive = false;
          nativeControlPotentiallyLive = false;
          await invalidateBackend(ep, rev, true);
        });
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
        if (!disposed && mySeq === syncSeq) {
          setOperationalState("disabled", null);
        }
      } finally {
        activeBarrierCount -= 1;
      }
      return !disposed && mySeq === syncSeq;
    }

    desiredEnabled = true;
    setOperationalState("enabling", null);

    // Explicit user retry after a prior backend failure: await any in-progress fail-closed drain
    // before resetting and reacquiring a fresh epoch, keeping revision strictly monotonic so
    // previously protected/staged requests can never be reinstated.
    if (failedClosed) {
      if (failClosedDrainPromise) {
        await failClosedDrainPromise;
      }
      if (disposed || mySeq !== syncSeq || !desiredEnabled) {
        return false;
      }
      failedClosed = false;
      epoch = null;
      epochFetched = false;
      startPromise = null;
      localGateEnabled = false;
      backendEnabled = false;
      currentRevision += 1;
    }

    const activeEpoch = await initOnce();
    if (
      !activeEpoch ||
      disposed ||
      failedClosed ||
      mySeq !== syncSeq ||
      !desiredEnabled
    ) {
      return false;
    }

    const rev = ++currentRevision;
    let applied = false;
    await enqueueBackendOp(async (ep) => {
      if (
        disposed ||
        failedClosed ||
        mySeq !== syncSeq ||
        !desiredEnabled
      ) {
        return;
      }
      await invalidateBackend(ep, rev);
      if (
        disposed ||
        failedClosed ||
        mySeq !== syncSeq ||
        !desiredEnabled
      ) {
        return;
      }
      const shouldAllowControl = Boolean(isControlAllowed());
      desiredAllowControl = shouldAllowControl;
      await setAllowControlBackend(ep, shouldAllowControl);
      if (
        disposed ||
        failedClosed ||
        mySeq !== syncSeq ||
        !desiredEnabled
      ) {
        return;
      }
      nativeGatePotentiallyLive = true;
      if (shouldAllowControl) {
        nativeControlPotentiallyLive = true;
      }
      await setEnabledBackend(ep, true);
      if (
        disposed ||
        failedClosed ||
        mySeq !== syncSeq ||
        !desiredEnabled
      ) {
        return;
      }
      backendEnabled = true;
      localGateEnabled = true;
      localControlAllowed = desiredAllowControl;
      applied = true;
      setOperationalState("enabled", null);
    });
    return applied && !disposed && !failedClosed && mySeq === syncSeq;
  }

  /**
   * Synchronize the unified control permission (`create_terminal`, `move_terminal`, `write_terminal`).
   * Turning off closes the local gate synchronously and awaits native revocation before resolving.
   */
  async function syncAllowControl(allowControl: boolean): Promise<boolean> {
    const next = Boolean(allowControl);
    if (disposed) return false;
    const mySeq = ++allowControlSeq;
    desiredAllowControl = next;

    if (!next) {
      barrierSeq += 1;
      localControlAllowed = false;
      if (failedClosed) {
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
        return !disposed && mySeq === allowControlSeq;
      }
      if (!epoch && initPromise) {
        await initPromise;
      }
      if (mySeq !== allowControlSeq || desiredAllowControl) {
        return false;
      }
      if (disposed || failedClosed || !epoch) {
        if (failClosedDrainPromise) {
          await failClosedDrainPromise;
        }
        return !disposed && mySeq === allowControlSeq;
      }
      await enqueueBackendOp(async (ep) => {
        if (disposed || failedClosed || mySeq !== allowControlSeq || desiredAllowControl) {
          return;
        }
        await setAllowControlBackend(ep, false);
        nativeControlPotentiallyLive = false;
      });
      if (failClosedDrainPromise) {
        await failClosedDrainPromise;
      }
      return !disposed && mySeq === allowControlSeq;
    }

    if (!epoch && initPromise) {
      await initPromise;
    }
    if (disposed || failedClosed || mySeq !== allowControlSeq || !desiredAllowControl) {
      return false;
    }
    if (!epoch) {
      localControlAllowed = localGateEnabled;
      return !disposed && mySeq === allowControlSeq;
    }

    let applied = false;
    await enqueueBackendOp(async (ep) => {
      if (disposed || failedClosed || mySeq !== allowControlSeq || !desiredAllowControl) {
        return;
      }
      if (nativeGatePotentiallyLive || backendEnabled || desiredEnabled) {
        nativeControlPotentiallyLive = true;
      }
      await setAllowControlBackend(ep, true);
      if (disposed || failedClosed || mySeq !== allowControlSeq || !desiredAllowControl) {
        return;
      }
      localControlAllowed = localGateEnabled;
      applied = true;
    });
    return applied && !disposed && !failedClosed && mySeq === allowControlSeq;
  }

  /**
   * Synchronously bump monotonic revision within the active epoch and invalidate
   * in-flight native queries on live group, session, agent, or mount topology changes.
   */
  function invalidateTopology(): number {
    if (suppressSyncTopology) {
      return currentRevision;
    }
    const rev = ++currentRevision;
    if (!disposed && !failedClosed && epoch && (localGateEnabled || backendEnabled || desiredEnabled || activeBarrierCount > 0)) {
      void enqueueBackendOp(async (ep) => {
        await invalidateBackend(ep, rev);
      });
    }
    return rev;
  }

  function dispose(): void {
    if (disposed) return;
    barrierSeq += 1;
    disposed = true;
    desiredEnabled = false;
    localGateEnabled = false;
    localControlAllowed = false;
    operationalState = "disabled";
    lastError = null;
    const stop = unlisten;
    unlisten = null;
    stop?.();
    const rev = ++currentRevision;
    if (
      epoch &&
      !failedClosed &&
      (backendEnabled || nativeGatePotentiallyLive || activeBarrierCount > 0)
    ) {
      void enqueueBackendOp(
        async (ep) => {
          await setEnabledBackend(ep, false);
          backendEnabled = false;
          nativeGatePotentiallyLive = false;
          nativeControlPotentiallyLive = false;
          await invalidateBackend(ep, rev, true);
        },
        { allowWhenDisposed: true },
      );
    }
  }

  function getRevision(): number {
    return currentRevision;
  }

  function getActiveEpoch(): string | null {
    return epoch;
  }

  function isFailedClosed(): boolean {
    return failedClosed;
  }

  function getOperationalState(): TerminalMcpOperationalState {
    return operationalState;
  }

  function getLastError(): string | null {
    return lastError;
  }

  function flushBackendQueue(): Promise<void> {
    return backendQueue;
  }

  return {
    start,
    syncEnabled,
    syncAllowControl,
    invalidateTopology,
    runWithMutationBarrier,
    handleQuery,
    evaluateQuerySync,
    dispose,
    getRevision,
    getActiveEpoch,
    isFailedClosed,
    getOperationalState,
    getLastError,
    flushBackendQueue,
  };
}
