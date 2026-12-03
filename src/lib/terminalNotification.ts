import type { CliAgentId } from "./terminalAgentMode";
import { createCoalescedMaxWaitScheduler } from "./terminalScreenCapture";

export type TerminalNotificationKind =
  | "needs_approval"
  | "needs_input"
  | "blocked"
  | "done"
  | "ready"
  | "explicit"
  | "output";

export interface TerminalNotificationPayload {
  kind: TerminalNotificationKind;
  occurrenceId?: number;
  completedAgentId?: CliAgentId | null;
}

export interface PaneVisibilityContext {
  paneActive: boolean;
  tabActive: boolean;
  /** False when AgentsView or another tool window covers the terminal surface. */
  terminalSurfaceVisible?: boolean;
  /** True when the OS application window currently has focus. */
  windowFocused?: boolean;
  /** True when the document/window is visible (not minimized/hidden). */
  windowVisible?: boolean;
}

export interface NotificationFocusContext extends PaneVisibilityContext {
  activeAgentId: CliAgentId | null;
  awaitingOutputSinceFocus: boolean;
}

export function isPaneTrulyVisible(ctx: PaneVisibilityContext): boolean {
  return (
    ctx.paneActive &&
    ctx.tabActive &&
    (ctx.terminalSurfaceVisible ?? true) &&
    (ctx.windowFocused ?? true) &&
    (ctx.windowVisible ?? true)
  );
}

export function isPaneFocused(ctx: PaneVisibilityContext): boolean {
  return isPaneTrulyVisible(ctx);
}

function isActionableNotificationKind(
  kind: TerminalNotificationKind,
): kind is "needs_approval" | "needs_input" | "blocked" | "done" {
  return (
    kind === "needs_approval" ||
    kind === "needs_input" ||
    kind === "blocked" ||
    kind === "done"
  );
}

export function shouldMarkUnseenFromExplicitSignal(ctx: NotificationFocusContext): boolean {
  return !isPaneTrulyVisible(ctx);
}

export function shouldMarkUnseenFromActionableAgent(ctx: PaneVisibilityContext): boolean {
  return !isPaneTrulyVisible(ctx);
}

export function shouldMarkUnseenFromPrompt(
  ctx: NotificationFocusContext,
  completedAgentId?: CliAgentId | null,
): boolean {
  if (isPaneTrulyVisible(ctx)) return false;
  return Boolean(
    ctx.activeAgentId || completedAgentId || ctx.awaitingOutputSinceFocus,
  );
}

export function shouldMarkUnseenFromOutput(ctx: NotificationFocusContext): boolean {
  if (isPaneTrulyVisible(ctx)) return false;
  // For active agents, turn/screen/provider signals govern notifications — avoid raw output chatter alerts.
  if (ctx.activeAgentId) return false;
  return ctx.awaitingOutputSinceFocus;
}

const DEFAULT_COINCIDENCE_MS = 1500;

interface PaneNotificationLedger {
  lastActionableKey: string | null;
  lastActionableAt: number;
  lastGenericAt: number;
}

/**
 * Coordinates pane OS alert deduplication while ensuring repeated/changed actionable
 * agent occurrences (e.g. Question 1 -> Question 2) notify even while the pane is unread.
 */
export function createNotificationDispatchGuard(options?: {
  now?: () => number;
  coincidenceMs?: number;
}) {
  const now = options?.now ?? (() => Date.now());
  const coincidenceMs = options?.coincidenceMs ?? DEFAULT_COINCIDENCE_MS;
  const ledgerByPane = new Map<string, PaneNotificationLedger>();

  function shouldDispatch(input: {
    paneId: string;
    alreadyUnseen: boolean;
    payload: TerminalNotificationPayload;
  }): boolean {
    const t = now();
    const ledger = ledgerByPane.get(input.paneId) ?? {
      lastActionableKey: null,
      lastActionableAt: 0,
      lastGenericAt: 0,
    };

    if (isActionableNotificationKind(input.payload.kind)) {
      const key = `${input.payload.kind}:${input.payload.occurrenceId ?? 0}`;
      if (ledger.lastActionableKey === key) {
        return false;
      }
      const coalescedWithRecentGeneric =
        ledger.lastGenericAt > 0 &&
        ledger.lastActionableAt < ledger.lastGenericAt &&
        t - ledger.lastGenericAt < coincidenceMs;
      ledger.lastActionableKey = key;
      ledger.lastActionableAt = t;
      ledgerByPane.set(input.paneId, ledger);
      if (coalescedWithRecentGeneric) {
        return false;
      }
      return true;
    }

    // Generic BEL / OSC / shell output notification:
    // suppress if an actionable agent notification just fired for the same moment.
    if (ledger.lastActionableAt > 0 && t - ledger.lastActionableAt < coincidenceMs) {
      return false;
    }

    // Preserve unrelated shell / explicit notifications; avoid spamming if already unseen.
    if (input.alreadyUnseen) {
      return false;
    }

    ledger.lastGenericAt = t;
    ledgerByPane.set(input.paneId, ledger);
    return true;
  }

  function clearPane(paneId: string) {
    ledgerByPane.delete(paneId);
  }

  function resetAll() {
    ledgerByPane.clear();
  }

  return {
    shouldDispatch,
    clearPane,
    resetAll,
  };
}

export interface ExplicitSignalCoalescer {
  scheduleScreenInspect(): void;
  scheduleExplicitSignal(): void;
  cancelExplicitSignal(): void;
  cancelAll(): void;
}

/**
 * Cooperatively schedules active-agent BEL/OSC generic notifications on their own bounded
 * deadline independent of aged output-burst sampling:
 * - Ordinary non-agent shell BEL/OSC dispatches immediately.
 * - Earlier output-sampling inspections may discover and promote an actionable state immediately
 *   (cancelling the pending generic fallback), but NEVER consume generic before BEL's own grace.
 * - On BEL's own bounded deadline (trailing debounce capped by maxWait from BEL arrival), the
 *   newest parsed viewport is inspected synchronously first; generic emits only if no actionable
 *   transition cancelled it. Repeated BEL bursts remain strictly bounded by maxWait.
 */
export function createExplicitSignalCoalescer(opts: {
  hasActiveAgent: () => boolean;
  /** Runs live viewport inspection; synchronous actionable dispatch must call `cancelExplicitSignal()`. */
  inspectLiveScreen: () => void;
  /** Emits the generic `explicit` alert only if no actionable transition superseded it. */
  emitGenericExplicit: () => void;
  debounceMs: number;
  maxWaitMs: number;
}): ExplicitSignalCoalescer {
  let pendingExplicit = false;
  let explicitToken = 0;

  const inspectScheduler = createCoalescedMaxWaitScheduler(
    () => {
      // Output-sampling inspections promote actionable states immediately via inspectLiveScreen()
      // (which calls cancelExplicitSignal()), but never consume a pending BEL before its own deadline.
      opts.inspectLiveScreen();
    },
    {
      debounceMs: opts.debounceMs,
      maxWaitMs: opts.maxWaitMs,
    },
  );

  const explicitScheduler = createCoalescedMaxWaitScheduler(
    () => {
      if (!pendingExplicit) return;
      const token = explicitToken;
      // Avoid redundant double-inspect on the same tick while evaluating newest viewport synchronously.
      inspectScheduler.cancel();
      opts.inspectLiveScreen();
      if (!pendingExplicit || explicitToken !== token) return;
      pendingExplicit = false;
      if (!opts.hasActiveAgent()) return;
      opts.emitGenericExplicit();
    },
    {
      debounceMs: opts.debounceMs,
      maxWaitMs: opts.maxWaitMs,
    },
  );

  function scheduleScreenInspect() {
    if (!opts.hasActiveAgent()) return;
    inspectScheduler.schedule();
    if (pendingExplicit) {
      explicitScheduler.schedule();
    }
  }

  function scheduleExplicitSignal() {
    if (!opts.hasActiveAgent()) {
      opts.emitGenericExplicit();
      return;
    }
    if (!pendingExplicit) {
      pendingExplicit = true;
      explicitToken += 1;
    }
    explicitScheduler.schedule();
  }

  function cancelExplicitSignal() {
    pendingExplicit = false;
    explicitToken += 1;
    explicitScheduler.cancel();
  }

  function cancelAll() {
    pendingExplicit = false;
    explicitToken += 1;
    inspectScheduler.cancel();
    explicitScheduler.cancel();
  }

  return {
    scheduleScreenInspect,
    scheduleExplicitSignal,
    cancelExplicitSignal,
    cancelAll,
  };
}
