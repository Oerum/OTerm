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
  setTerminalMcpEnabledBackend,
  type TerminalMcpListResult,
  type TerminalMcpQueryEvent,
  type TerminalMcpReadResult,
  type TerminalMcpReplyPayload,
  type TerminalMcpReplyResult,
  type TerminalMcpTerminalSummary,
} from "./terminalMcpApi";
import type { ViewportCaptureResult } from "./terminalScreenCapture";

/** Matches the native broker validation cap (512); overflow returns explicit unavailable (null). */
export const MCP_MAX_TERMINALS = 512;
const MCP_MAX_TITLE_LENGTH = 120;
/**
 * Fail-closed drain window after losing a previously operational native gate without a confirmed
 * invalidation/disable. Native enforces a hard 2s `DEADLINE` on every broker request
 * (`src-tauri/terminal-mcp/src/lib.rs:18`, `src-tauri/src/terminal_mcp/mod.rs:248-256`);
 * 2250ms adds a modest timer/IPC margin so any retained staged reply is guaranteed dead before commit.
 */
export const MCP_FAIL_CLOSED_DRAIN_MS = 2250;

export interface McpWorkspaceSnapshot {
  tabs: readonly WorkspaceTab[];
  groups: readonly TerminalTabGroup[];
  shells: readonly ShellProfile[];
  mountedTabIds: ReadonlySet<string>;
}

export interface MountedPaneMcpAccess {
  /** Returns the currently live session UUID for this mounted pane, or null if not live/ready. */
  getLiveSessionId(): string | null;
  /** Synchronously captures the currently displayed xterm viewport; no mount/focus/scroll. */
  readViewportScreen(): ViewportCaptureResult | null;
}

export type TerminalMcpOperationalState =
  | "disabled"
  | "enabling"
  | "enabled"
  | "error";

export interface TerminalMcpBridgeDeps {
  isEnabled: () => boolean;
  getWorkspace: () => McpWorkspaceSnapshot;
  getMountedPane: (paneId: string) => MountedPaneMcpAccess | null;
  getEpoch?: () => Promise<string | null>;
  listenQuery?: (handler: (event: TerminalMcpQueryEvent) => void) => Promise<UnlistenFn>;
  reply?: (payload: TerminalMcpReplyPayload) => Promise<void>;
  setEnabledBackend?: (epoch: string, enabled: boolean) => Promise<void>;
  invalidateBackend?: (epoch: string, revision: number) => Promise<void>;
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

function isValidQueryPayload(query: unknown): query is TerminalMcpQueryEvent {
  if (!query || typeof query !== "object") return false;
  const q = query as Record<string, unknown>;
  if (typeof q.requestId !== "string" || q.requestId.length === 0) return false;
  if (typeof q.callerSessionId !== "string" || q.callerSessionId.length === 0) return false;
  if (q.operation !== "list_terminals" && q.operation !== "read_terminal") return false;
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
  return true;
}

/**
 * Coordinates the frontend side of the Terminal MCP wire contract:
 * - Obtains the native broker epoch at init; passes required `epoch` to every `terminal_mcp_set_enabled`
 *   and `terminal_mcp_invalidate` call
 * - Fails closed on backend errors or view disposal, surfacing explicit operational state
 *   (`disabled` | `enabling` | `enabled` | `error`)
 * - Allows explicit user retry (`syncEnabled(true)`) only after any fail-closed drain completes,
 *   resetting/reacquiring a fresh epoch while keeping revision strictly monotonic
 * - Binds queries strictly to the exact current monotonic revision within the epoch
 * - Provides a pre-mutation privacy barrier so native invalidates any staged response before UI commits
 * - Runs group-scope check + mounted live viewport read in one synchronous JS turn
 */
export function createTerminalMcpBridge(deps: TerminalMcpBridgeDeps) {
  const getEpoch = deps.getEpoch ?? getTerminalMcpEpoch;
  const listenQuery = deps.listenQuery ?? listenTerminalMcpQuery;
  const reply = deps.reply ?? replyTerminalMcp;
  const setEnabledBackend = deps.setEnabledBackend ?? setTerminalMcpEnabledBackend;
  const invalidateBackend = deps.invalidateBackend ?? invalidateTerminalMcpBackend;

  let epoch: string | null = null;
  let epochFetched = false;
  let currentRevision = 0;
  let localGateEnabled = false;
  let backendEnabled = false;
  let nativeGatePotentiallyLive = false;
  let desiredEnabled = Boolean(deps.isEnabled());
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
    failClosedDrainPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        nativeGatePotentiallyLive = false;
        failClosedDrainPromise = null;
        resolve();
      }, MCP_FAIL_CLOSED_DRAIN_MS);
    });
  }

  function failClosed(errorMessage?: string): void {
    failedClosed = true;
    localGateEnabled = false;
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
      (localGateEnabled || backendEnabled || desiredEnabled || activeBarrierCount > 0)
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
    const rev = ++currentRevision;
    try {
      await enqueueBackendOp(async (ep) => {
        await invalidateBackend(ep, rev);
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
        if (!shouldEnable) {
          localGateEnabled = false;
          backendEnabled = false;
          await setEnabledBackend(ep, false);
          nativeGatePotentiallyLive = false;
          setOperationalState("disabled", null);
          return;
        }
        nativeGatePotentiallyLive = true;
        await setEnabledBackend(ep, true);
        if (disposed || failedClosed || explicitOptInSynced || startSeq !== syncSeq) return;
        backendEnabled = true;
        localGateEnabled = true;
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
      if (failedClosed) {
        desiredEnabled = false;
        localGateEnabled = false;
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
          await invalidateBackend(ep, rev);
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
      nativeGatePotentiallyLive = true;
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
      applied = true;
      setOperationalState("enabled", null);
    });
    return applied && !disposed && !failedClosed && mySeq === syncSeq;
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
    disposed = true;
    desiredEnabled = false;
    localGateEnabled = false;
    operationalState = "disabled";
    lastError = null;
    const stop = unlisten;
    unlisten = null;
    stop?.();
    const rev = ++currentRevision;
    if (epoch && !failedClosed && (backendEnabled || activeBarrierCount > 0)) {
      void enqueueBackendOp(
        async (ep) => {
          await setEnabledBackend(ep, false);
          backendEnabled = false;
          nativeGatePotentiallyLive = false;
          await invalidateBackend(ep, rev);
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
