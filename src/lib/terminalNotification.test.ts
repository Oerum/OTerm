import { describe, expect, it, vi } from "vitest";
import { createAgentTurnTracker, type LiveScreenSnapshot } from "./agentTurnTracker";
import { buildTerminalNotificationContent } from "./systemNotification";
import type { CliAgentId } from "./terminalAgentMode";
import {
  createExplicitSignalCoalescer,
  createNotificationDispatchGuard,
  isPaneFocused,
  isPaneTrulyVisible,
  shouldMarkUnseenFromActionableAgent,
  shouldMarkUnseenFromExplicitSignal,
  shouldMarkUnseenFromOutput,
  shouldMarkUnseenFromPrompt,
  type TerminalNotificationPayload,
} from "./terminalNotification";

const visible = {
  paneActive: true,
  tabActive: true,
  terminalSurfaceVisible: true,
  windowFocused: true,
  windowVisible: true,
  activeAgentId: null,
  awaitingOutputSinceFocus: false,
};

const unfocusedPane = {
  ...visible,
  paneActive: false,
};

describe("isPaneTrulyVisible", () => {
  it("requires pane active, tab active, terminal surface visible, OS window focused, and window visible", () => {
    expect(isPaneTrulyVisible(visible)).toBe(true);
    expect(isPaneFocused(visible)).toBe(true);
    expect(isPaneTrulyVisible({ ...visible, paneActive: false })).toBe(false);
    expect(isPaneTrulyVisible({ ...visible, tabActive: false })).toBe(false);
    expect(isPaneTrulyVisible({ ...visible, terminalSurfaceVisible: false })).toBe(false);
    expect(isPaneTrulyVisible({ ...visible, windowFocused: false })).toBe(false);
    expect(isPaneTrulyVisible({ ...visible, windowVisible: false })).toBe(false);
  });
});

describe("shouldMarkUnseenFromExplicitSignal & actionable agent", () => {
  it("marks unseen when selected pane is blurred or covered by tool window", () => {
    expect(shouldMarkUnseenFromExplicitSignal(unfocusedPane)).toBe(true);
    expect(shouldMarkUnseenFromExplicitSignal({ ...visible, windowFocused: false })).toBe(true);
    expect(shouldMarkUnseenFromActionableAgent({ ...visible, windowVisible: false })).toBe(true);
    expect(shouldMarkUnseenFromActionableAgent({ ...visible, terminalSurfaceVisible: false })).toBe(
      true,
    );
  });

  it("does not mark unseen when truly visible", () => {
    expect(shouldMarkUnseenFromExplicitSignal(visible)).toBe(false);
    expect(shouldMarkUnseenFromActionableAgent(visible)).toBe(false);
  });
});

describe("shouldMarkUnseenFromPrompt", () => {
  it("marks unseen when agent active, completed, or awaiting output while not visible", () => {
    expect(shouldMarkUnseenFromPrompt({ ...unfocusedPane, activeAgentId: "claude" })).toBe(true);
    expect(shouldMarkUnseenFromPrompt({ ...unfocusedPane, awaitingOutputSinceFocus: true })).toBe(
      true,
    );
    expect(shouldMarkUnseenFromPrompt(unfocusedPane, "cursor")).toBe(true);
    expect(shouldMarkUnseenFromPrompt(unfocusedPane)).toBe(false);
    expect(shouldMarkUnseenFromPrompt({ ...visible, activeAgentId: "claude" })).toBe(false);
  });
});

describe("shouldMarkUnseenFromOutput", () => {
  it("marks unseen for non-agent shell awaiting output, never raw chatter for active agents", () => {
    expect(
      shouldMarkUnseenFromOutput({ ...unfocusedPane, awaitingOutputSinceFocus: true }),
    ).toBe(true);
    expect(
      shouldMarkUnseenFromOutput({
        ...unfocusedPane,
        activeAgentId: "codex",
        awaitingOutputSinceFocus: true,
      }),
    ).toBe(false);
    expect(shouldMarkUnseenFromOutput(unfocusedPane)).toBe(false);
  });
});

describe("createNotificationDispatchGuard", () => {
  it("dispatches repeated/changed actionable occurrences even while pane is already unread", () => {
    let clock = 1000;
    const guard = createNotificationDispatchGuard({ now: () => clock });

    // First question while pane is unread -> dispatches
    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: false,
        payload: { kind: "needs_input", occurrenceId: 1 },
      }),
    ).toBe(true);

    // Same occurrence re-emitted -> suppressed
    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: true,
        payload: { kind: "needs_input", occurrenceId: 1 },
      }),
    ).toBe(false);

    // Second distinct question while pane is STILL unread -> MUST dispatch!
    clock += 200;
    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: true,
        payload: { kind: "needs_input", occurrenceId: 2 },
      }),
    ).toBe(true);

    // Escalation to needs_approval while still unread -> MUST dispatch!
    clock += 200;
    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: true,
        payload: { kind: "needs_approval", occurrenceId: 3 },
      }),
    ).toBe(true);
  });

  it("suppresses coincident BEL/explicit alert right after an actionable agent alert while preserving unrelated shell alerts", () => {
    let clock = 5000;
    const guard = createNotificationDispatchGuard({ now: () => clock, coincidenceMs: 1500 });

    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: false,
        payload: { kind: "needs_approval", occurrenceId: 1 },
      }),
    ).toBe(true);

    // BEL arriving 100ms later for the same pane is suppressed
    clock += 100;
    expect(
      guard.shouldDispatch({
        paneId: "p1",
        alreadyUnseen: false,
        payload: { kind: "explicit" },
      }),
    ).toBe(false);

    // Unrelated shell pane BEL dispatches immediately
    expect(
      guard.shouldDispatch({
        paneId: "shell-2",
        alreadyUnseen: false,
        payload: { kind: "explicit" },
      }),
    ).toBe(true);

    // Duplicate shell alert while already unseen is suppressed until pane is cleared
    expect(
      guard.shouldDispatch({
        paneId: "shell-2",
        alreadyUnseen: true,
        payload: { kind: "explicit" },
      }),
    ).toBe(false);

    guard.clearPane("shell-2");
    expect(
      guard.shouldDispatch({
        paneId: "shell-2",
        alreadyUnseen: false,
        payload: { kind: "explicit" },
      }),
    ).toBe(true);
  });

  it("coalesces BEL-first followed by actionable screen alert to one notification while retaining distinct repeated questions (R1-10)", () => {
    let clock = 8000;
    const guard = createNotificationDispatchGuard({ now: () => clock, coincidenceMs: 1500 });

    // Standalone BEL arrives first
    expect(
      guard.shouldDispatch({
        paneId: "p-race",
        alreadyUnseen: false,
        payload: { kind: "explicit" },
      }),
    ).toBe(true);

    // 80ms later, debounced screen inspection emits the matching actionable question -> coalesced to ONE alert
    clock += 80;
    expect(
      guard.shouldDispatch({
        paneId: "p-race",
        alreadyUnseen: true,
        payload: { kind: "needs_input", occurrenceId: 1 },
      }),
    ).toBe(false);

    // Distinct repeated question (occurrenceId: 2) 200ms later MUST still notify
    clock += 200;
    expect(
      guard.shouldDispatch({
        paneId: "p-race",
        alreadyUnseen: true,
        payload: { kind: "needs_input", occurrenceId: 2 },
      }),
    ).toBe(true);
  });
});

describe("createExplicitSignalCoalescer sender-to-dispatch integration (I7)", () => {
  function screen(lines: string[]): LiveScreenSnapshot {
    return {
      lines,
      cursorY: Math.max(0, lines.length - 1),
      cursorX: 0,
      rows: 24,
      cols: 120,
      bufferType: "normal",
    };
  }

  function createHarness(initialAgent: CliAgentId | null = "codex") {
    let activeAgentId: CliAgentId | null = initialAgent;
    let paneVisible = false;
    let alreadyUnseen = false;
    let currentScreen = screen([
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const tracker = createAgentTurnTracker({ now: () => Date.now() });
    const guard = createNotificationDispatchGuard({ now: () => Date.now() });
    const dispatched: Array<{ payload: TerminalNotificationPayload; body: string }> = [];

    if (activeAgentId) {
      tracker.onSessionStart();
      tracker.onAgentChanged(activeAgentId);
      tracker.onScreenSnapshot(currentScreen);
    }

    const emitNotification = (payload: TerminalNotificationPayload) => {
      const ctx = {
        paneActive: paneVisible,
        tabActive: true,
        terminalSurfaceVisible: true,
        windowFocused: true,
        windowVisible: true,
        activeAgentId,
        awaitingOutputSinceFocus: false,
      };
      if (isPaneTrulyVisible(ctx)) return;
      const wasUnseen = alreadyUnseen;
      alreadyUnseen = true;
      if (!guard.shouldDispatch({ paneId: "pane-1", alreadyUnseen: wasUnseen, payload })) {
        return;
      }
      const content = buildTerminalNotificationContent(
        {
          customTitle: null,
          oscTitle: null,
          activeAgentId,
          cwd: "C:\\tmp\\workspace",
          shellId: "pwsh",
        },
        "PowerShell",
        payload,
      );
      dispatched.push({ payload, body: content.body });
    };

    const coalescer = createExplicitSignalCoalescer({
      hasActiveAgent: () => Boolean(activeAgentId),
      inspectLiveScreen: () => {
        const transition = tracker.onScreenSnapshot(currentScreen);
        if (transition.actionableNotification) {
          // Synchronous semantic dispatch MUST cancel pending generic fallback before coalescer checks it.
          coalescer.cancelExplicitSignal();
          emitNotification({
            kind: transition.actionableNotification.kind,
            occurrenceId: transition.actionableNotification.occurrenceId,
            completedAgentId: transition.actionableNotification.agentId,
          });
        }
      },
      emitGenericExplicit: () => {
        emitNotification({ kind: "explicit" });
      },
      debounceMs: 80,
      maxWaitMs: 250,
    });

    return {
      tracker,
      coalescer,
      dispatched,
      setScreen(next: LiveScreenSnapshot) {
        currentScreen = next;
      },
      setVisible(visibleState: boolean) {
        paneVisible = visibleState;
        if (visibleState) {
          alreadyUnseen = false;
          coalescer.cancelExplicitSignal();
          guard.clearPane("pane-1");
        }
      },
      setAgent(next: CliAgentId | null) {
        activeAgentId = next;
        if (!next) coalescer.cancelAll();
      },
    };
  }

  it("prioritizes Codex finished over generic BEL across streaming chunks past 120ms with zero duplicate alert (sIsQDY / cAAuqJ)", () => {
    vi.useFakeTimers();
    try {
      const h = createHarness("codex");
      const workingScreen = screen([
        "› Respond to this synthetic fixture prompt.",
        "• Working (0s • esc to interrupt)",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);
      const finishedScreen = screen([
        "› Respond to this synthetic fixture prompt.",
        "• Synthetic fixture reply completed.",
        "──────── Worked for 8s ────────",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);

      h.tracker.onRealSubmit("keyboard");
      h.setScreen(workingScreen);
      h.coalescer.scheduleScreenInspect();
      vi.advanceTimersByTime(80);
      expect(h.tracker.snapshot().status).toBe("working");

      // Model completes: BEL arrives while reply chunks keep refreshing 80ms debounce past the old 120ms race!
      h.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(60);
      h.coalescer.scheduleScreenInspect();
      vi.advanceTimersByTime(60); // t = 120ms (old generic timer would have fired "Codex needs attention" here!)
      expect(h.dispatched).toEqual([]);
      h.setScreen(finishedScreen);
      h.coalescer.scheduleScreenInspect();
      vi.advanceTimersByTime(80); // t = 200ms: bounded live viewport evaluates FIRST -> Done cancels generic!

      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]).toMatchObject({
        payload: { kind: "done", completedAgentId: "codex" },
        body: "Codex finished · workspace",
      });

      // Advancing further never sends a duplicate generic notification
      vi.advanceTimersByTime(500);
      expect(h.dispatched).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles maxWait cooperative flush, standalone active-agent BEL fallback, ordinary shell BEL, focus cancel, and two independent occurrences", () => {
    vi.useFakeTimers();
    try {
      // 1. Standalone active-agent BEL with no actionable widget -> falls back to generic after inspect
      const agentH = createHarness("codex");
      agentH.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(79);
      expect(agentH.dispatched).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(agentH.dispatched).toHaveLength(1);
      expect(agentH.dispatched[0]).toMatchObject({
        payload: { kind: "explicit" },
        body: "Codex needs attention · workspace",
      });

      // 2. Foreground focus before inspect cancels queued generic alert
      agentH.setVisible(true);
      agentH.setVisible(false);
      agentH.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(40);
      agentH.setVisible(true);
      vi.advanceTimersByTime(300);
      expect(agentH.dispatched).toHaveLength(1);

      // 3. Two independent occurrences while pane stays unread (Question 1 + BEL -> Question 2 + BEL)
      agentH.setVisible(false);
      agentH.tracker.onRealSubmit("keyboard");
      const q1 = screen([
        "Question 1/2: Which build target?",
        "❯ 1. Release",
        "  2. Debug",
        "Enter to select · ↑/↓ to navigate",
      ]);
      const q2 = screen([
        "Question 2/2: Run integration tests?",
        "❯ 1. Yes",
        "  2. No",
        "Enter to select · ↑/↓ to navigate",
      ]);
      // Continuous streaming hits maxWait (250ms) and dispatches Question 1 (no generic)
      agentH.setScreen(q1);
      agentH.coalescer.scheduleExplicitSignal();
      for (let step = 0; step < 5; step += 1) {
        vi.advanceTimersByTime(50);
        agentH.coalescer.scheduleScreenInspect();
      }
      expect(agentH.dispatched).toHaveLength(2);
      expect(agentH.dispatched[1]).toMatchObject({
        payload: { kind: "needs_input" },
        body: "Codex needs input · workspace",
      });

      // Second distinct question + BEL while pane is STILL unread dispatches Question 2 (no generic)
      agentH.setScreen(q2);
      agentH.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(80);
      expect(agentH.dispatched).toHaveLength(3);
      expect(agentH.dispatched[2]).toMatchObject({
        payload: { kind: "needs_input" },
        body: "Codex needs input · workspace",
      });
      expect(agentH.dispatched[2]!.payload.occurrenceId).not.toBe(
        agentH.dispatched[1]!.payload.occurrenceId,
      );

      // 4. Ordinary non-agent shell BEL dispatches immediately with zero wait
      const shellH = createHarness(null);
      shellH.coalescer.scheduleExplicitSignal();
      expect(shellH.dispatched).toHaveLength(1);
      expect(shellH.dispatched[0]).toMatchObject({
        payload: { kind: "explicit" },
        body: "Terminal notification · workspace",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives newly received BEL its own bounded deadline independent of aged output maxWait, handles BEL bursts, and clears all timers on cancel/dispose (I8)", () => {
    vi.useFakeTimers();
    try {
      const codexIdle = screen([
        "› Respond to this synthetic fixture prompt.",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);
      const codexWorking = screen([
        "› Respond to this synthetic fixture prompt.",
        "• Working (0s • esc to interrupt)",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);
      const codexFinished = screen([
        "› Respond to this synthetic fixture prompt.",
        "• Synthetic fixture reply completed.",
        "──────── Worked for 8s ────────",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);

      // 1. Exact I7-aged-streaming-bel race: aged output burst (0..200ms, maxWait at 250ms),
      //    BEL at +235ms, aged inspect at +250ms (still Working -> MUST NOT consume generic!),
      //    reply parsed at +275ms -> semantic Done delivered ONCE at +355ms, zero generic!
      const h = createHarness("codex");
      h.setScreen(codexIdle);
      h.tracker.onScreenSnapshot(codexIdle);
      h.tracker.onRealSubmit("keyboard");
      h.setScreen(codexWorking);

      h.coalescer.scheduleScreenInspect();
      for (let chunk = 0; chunk < 4; chunk += 1) {
        vi.advanceTimersByTime(50);
        h.coalescer.scheduleScreenInspect();
      }
      vi.advanceTimersByTime(35); // t = 235ms: BEL arrives 15ms before aged output maxWait
      h.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(15); // t = 250ms: aged maxWait inspects Working; MUST NOT emit generic!
      expect(h.dispatched).toEqual([]);
      vi.advanceTimersByTime(25); // t = 275ms: reply + Worked for 8s + ready parsed
      h.setScreen(codexFinished);
      h.coalescer.scheduleScreenInspect();
      vi.advanceTimersByTime(300);

      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]).toMatchObject({
        payload: { kind: "done", completedAgentId: "codex" },
        body: "Codex finished · workspace",
      });
      expect(vi.getTimerCount()).toBe(0);

      // 2. Aged output burst + BEL at +235ms when aged +250ms inspect DOES discover Done ->
      //    promotes Done immediately at +250ms and cancels BEL's own deadline (no duplicate generic!)
      const h2 = createHarness("codex");
      h2.setScreen(codexIdle);
      h2.tracker.onScreenSnapshot(codexIdle);
      h2.tracker.onRealSubmit("keyboard");
      h2.setScreen(codexWorking);
      h2.tracker.onScreenSnapshot(codexWorking);
      h2.coalescer.scheduleScreenInspect();
      for (let chunk = 0; chunk < 4; chunk += 1) {
        vi.advanceTimersByTime(50);
        h2.coalescer.scheduleScreenInspect();
      }
      vi.advanceTimersByTime(35); // t = 235ms: BEL arrives 15ms before aged output maxWait
      h2.coalescer.scheduleExplicitSignal();
      h2.setScreen(codexFinished);
      vi.advanceTimersByTime(15); // t = 250ms: aged maxWait discovers Done immediately!
      expect(h2.dispatched).toHaveLength(1);
      expect(h2.dispatched[0]!.payload.kind).toBe("done");
      vi.advanceTimersByTime(500); // BEL's +315ms deadline was cancelled -> zero generic!
      expect(h2.dispatched).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);

      // 3. Aged output burst + BEL at +235ms with NO actionable completion ->
      //    +250ms stays silent; BEL's own +315ms deadline emits ONE generic fallback!
      const h3 = createHarness("codex");
      h3.setScreen(codexWorking);
      h3.coalescer.scheduleScreenInspect();
      for (let chunk = 0; chunk < 4; chunk += 1) {
        vi.advanceTimersByTime(50);
        h3.coalescer.scheduleScreenInspect();
      }
      vi.advanceTimersByTime(35); // t = 235ms: BEL
      h3.coalescer.scheduleExplicitSignal();
      vi.advanceTimersByTime(15); // t = 250ms: aged maxWait MUST NOT consume generic
      expect(h3.dispatched).toEqual([]);
      vi.advanceTimersByTime(64); // t = 314ms: still before BEL's 80ms grace
      expect(h3.dispatched).toEqual([]);
      vi.advanceTimersByTime(1); // t = 315ms: BEL's own deadline fires generic fallback ONCE
      expect(h3.dispatched).toHaveLength(1);
      expect(h3.dispatched[0]).toMatchObject({
        payload: { kind: "explicit" },
        body: "Codex needs attention · workspace",
      });
      expect(vi.getTimerCount()).toBe(0);

      // 4. Repeated BEL burst is strictly bounded by maxWait (250ms) and dispatches at most once
      const h4 = createHarness("codex");
      h4.coalescer.scheduleExplicitSignal();
      for (let i = 0; i < 6; i += 1) {
        vi.advanceTimersByTime(40);
        h4.coalescer.scheduleExplicitSignal();
      }
      expect(h4.dispatched).toEqual([]);
      vi.advanceTimersByTime(10); // t = 250ms: maxWait fires once
      expect(h4.dispatched).toHaveLength(1);
      expect(h4.dispatched[0]!.payload.kind).toBe("explicit");
      vi.advanceTimersByTime(300);
      expect(h4.dispatched).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);

      // 5. Cancel/dispose/agent-exit clears every pending timer cleanly
      const h5 = createHarness("codex");
      h5.coalescer.scheduleScreenInspect();
      h5.coalescer.scheduleExplicitSignal();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      h5.setAgent(null); // invokes cancelAll()
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(500);
      expect(h5.dispatched).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
