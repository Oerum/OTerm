import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { displayAgentStatus } from "./agentStatus";
import { extractPreFooterAnchor, observeAgyTurnRows, prepareLiveScreenAnalysis, readAgyMenuDisplay } from "./agentBottomWidgetClassifier";
import { captureXtermLiveBottomScreen, getLiveScreenCursorEvidence, type XtermTerminalLike } from "./terminalScreenCapture";
import { observeMenuDisplayFrame } from "./agentStructuralMenu";
import { parseOsc9Payload } from "./terminalOscParser";
import { commandHasAgentPromptArg, readAgyLaunchLiteral } from "./terminalAgentMode";
import {
  createNotificationDispatchGuard,
  isPaneTrulyVisible,
  shouldMarkUnseenFromActionableAgent,
} from "./terminalNotification";
import {
  classifyLiveBottomWidget,
  classifyTerminalInputSubmit,
  createAgentTurnTracker,
  parseTerminalAgentProviderEvent,
  type LiveScreenSnapshot,
} from "./agentTurnTracker";

function screen(lines: string[], bufferType: "normal" | "alternate" = "normal"): LiveScreenSnapshot {
  return {
    lines,
    cursorY: Math.max(0, lines.length - 1),
    cursorX: 0,
    rows: Math.max(24, lines.length),
    cols: 100,
    bufferType,
  };
}

const IDLE_COMPOSER = screen(["──────────────────", "❯ ", "? for shortcuts"]);
const WORKING_BAR = screen(["⠋ Working (4s • esc to interrupt)"]);

function agyProofFixture(rows = 24, scrollback = 220, scrollEvents = true, now = () => 10_000) {
  const term = new Terminal({ allowProposedApi: true, rows, cols: 80, scrollback });
  if (!scrollEvents) Object.defineProperty(term, "onScroll", { value: undefined });
  const tracker = createAgentTurnTracker({ now });
  const write = (text: string) => new Promise<void>((done) => term.write(text, done));
  const viewport = () => captureXtermLiveBottomScreen(term);
  const inspect = () => tracker.onScreenSnapshot(viewport());
  const rule = "─".repeat(70);
  const frame = (body: string[], working = false) => [
    ...body, rule, ">", rule,
    (working ? "esc to cancel" : "? for shortcuts").padEnd(49) + "auto · Gemini 4 Neon · xhigh",
  ].join("\r\n");
  const redraw = (body: string[], working = false) => write("\x1b[2J\x1b[H" + frame(body, working));
  const ready = async (agent: "agy" | "gemini" | "claude" = "agy") => {
    tracker.onAgentChanged(agent);
    await redraw([]);
    expect(inspect().snapshot.status).toBe("idle");
    tracker.onRealSubmit("keyboard");
  };
  const start = async (rows: string[]) => {
    await ready();
    await redraw([...rows, "⣯ Generating..."], true);
    expect(inspect().snapshot.status).toBe("working");
  };
  return { term, tracker, write, frame, redraw, ready, start, viewport, inspect, dispose: () => { tracker.dispose(); term.dispose(); } };
}

describe("classifyTerminalInputSubmit", () => {
  it("keeps literal pasted newlines and digits in a free-text answer until the real Enter", () => {
    const waiting = { currentStatus: "needs_input" as const, hasDraftText: false, isFreeTextQuestion: true };
    const pasted = "\x1b[200~first\rsecond\x1b[201~";
    expect(classifyTerminalInputSubmit("3", waiting)).toBe("none");
    expect(classifyTerminalInputSubmit(pasted, waiting)).toBe("none");
    expect(classifyTerminalInputSubmit(pasted + "\r", waiting)).toBe("wait_response");
    expect(classifyTerminalInputSubmit("3", { ...waiting, isFreeTextQuestion: false })).toBe("wait_response");
    expect(classifyTerminalInputSubmit("\rnext draft", { currentStatus: "idle", hasDraftText: false })).toBe("none");
  });

  it("distinguishes real submits from multiline Enter, arrows, and paste without Enter", () => {
    const idleOpts = { currentStatus: "idle" as const, hasDraftText: true };

    expect(classifyTerminalInputSubmit("\r", idleOpts)).toBe("prompt_submit");
    expect(
      classifyTerminalInputSubmit("fix tests\r", { currentStatus: "idle", hasDraftText: false }),
    ).toBe("prompt_submit");

    expect(classifyTerminalInputSubmit("\x1b\r", idleOpts)).toBe("none");
    expect(classifyTerminalInputSubmit("\n", idleOpts)).toBe("none");
    expect(classifyTerminalInputSubmit("\r", { ...idleOpts, isMultilineOverride: true })).toBe(
      "none",
    );
    expect(classifyTerminalInputSubmit("\r", { currentStatus: "idle", hasDraftText: false })).toBe(
      "none",
    );
    expect(classifyTerminalInputSubmit("\x1b[A", idleOpts)).toBe("none");
    expect(
      classifyTerminalInputSubmit("\x1b[200~line1\rline2\x1b[201~", {
        currentStatus: "idle",
        hasDraftText: false,
      }),
    ).toBe("none");

    expect(classifyTerminalInputSubmit("\x03", idleOpts)).toBe("interrupt");
    // Standalone Escape during active working or active modal widget cancels/interrupts (R1-07)
    expect(
      classifyTerminalInputSubmit("\x1b", { currentStatus: "working", hasDraftText: false }),
    ).toBe("interrupt");
    expect(
      classifyTerminalInputSubmit("\x1b", { currentStatus: "needs_approval", hasDraftText: false }),
    ).toBe("interrupt");
    expect(
      classifyTerminalInputSubmit("\x1b", { currentStatus: "needs_input", hasDraftText: false }),
    ).toBe("interrupt");
    expect(
      classifyTerminalInputSubmit("\x1b", { currentStatus: "idle", hasDraftText: false }),
    ).toBe("none");
    expect(
      classifyTerminalInputSubmit("y", { currentStatus: "needs_approval", hasDraftText: false }),
    ).toBe("wait_response");
    expect(
      classifyTerminalInputSubmit("2", { currentStatus: "needs_input", hasDraftText: false }),
    ).toBe("wait_response");
    expect(
      classifyTerminalInputSubmit("\x1b[B", { currentStatus: "needs_input", hasDraftText: false }),
    ).toBe("none");
  });
});

describe("classifyLiveBottomWidget false-positive suppression", () => {
  it("ignores quoted tool output, diffs, JSON/MCP text, and prose above an idle composer", () => {
    const result = classifyLiveBottomWidget(
      "claude",
      screen([
        "+ Do you want to run this command? [Y/n]",
        '  "prompt": "Allow this tool to run? Yes / No"',
        "⎿ Tool output: permission required for MCP tool",
        "Rate limit exceeded is handled in retry.ts",
        "────────────────────────────────────────────────",
        "❯ ",
        "? for shortcuts",
      ]),
    );
    expect(result?.status).toBe("idle");
  });

  it("ignores quoted approval/question prose while working interrupt bar is active", () => {
    const result = classifyLiveBottomWidget(
      "codex",
      screen([
        "Do you want to run this command?",
        "1. Yes",
        "2. No",
        "⠋ Working (12s • esc to interrupt)",
        "› Queue next message...",
      ]),
    );
    expect(result?.status).toBe("working");
  });

  it("does not trigger needs_input on slash-command popups or Ctrl+D exit prompts", () => {
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "❯ /",
          "❯ /clear   Clear conversation",
          "  /compact Compact context",
          "↑/↓ to navigate · Enter to select",
        ]),
      ),
    ).toBeNull();

    expect(
      classifyLiveBottomWidget(
        "codex",
        screen(["Press Ctrl+D again to exit", "1. Option A", "2. Option B", "Enter to select"]),
      ),
    ).toBeNull();
  });

  it("does not trigger needs_approval from generic permission prose without decision controls", () => {
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "I checked the file permissions and updated the permission check.",
          "Approval required flows are documented in README.md.",
        ]),
      ),
    ).toBeNull();
  });

  it.each(["codex", "claude"] as const)("keeps %s approval decisions tied to active, unquoted punctuated headings", (agent) => {
    expect(classifyLiveBottomWidget(agent, screen(["Run this command?", "Proceed [y/N]"]))?.status).toBe("needs_approval");
    expect(classifyLiveBottomWidget(agent, screen(['"Run this command?" [y/N]']))?.status).not.toBe("needs_approval");
    expect(classifyLiveBottomWidget(agent, screen([
      "Run this command? npm test [y/N]", "• The command has finished.", "─".repeat(60), ">", "─".repeat(60), "? for shortcuts",
    ]))?.status).toBe("idle");
  });

  it("ignores unstructured assistant prose for working and blocked classifiers (R1-08)", () => {
    // Prose mentioning Esc to interrupt above a real idle composer MUST stay idle, NOT working
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "You can press Esc to interrupt a running command.",
          "────────────────────────────────────────────────",
          "❯ ",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");

    // Prose bullet mentioning Esc to interrupt without composer -> null
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen(["• Press Esc to interrupt if a build hangs."]),
      ),
    ).toBeNull();

    // Unstructured assistant sentence describing a fixed fatal error MUST NOT trigger blocked
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen(["I fixed the fatal error in parser.ts and added a unit test."]),
      ),
    ).toBeNull();
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen(["• Rate limit exceeded is handled in retry.ts"]),
      ),
    ).toBeNull();

    // Real structured error chrome still triggers blocked
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen(["Error: Invalid API key", "Run /login to authenticate"]),
      ),
    ).toMatchObject({ status: "blocked", reason: "Authentication required" });
  });
});

describe("createAgentTurnTracker end-to-end and partial provider hook flows", () => {
  it("tracks genuine wait -> resume -> complete without false done on startup spinner, interrupt, or crash", () => {
    let clock = 1000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("claude");

    // Startup spinner without deliberate user action -> green Idle, NEVER teal Done!
    tracker.onScreenSnapshot(WORKING_BAR);
    expect(tracker.snapshot().status).toBe("working");

    clock += 600;
    const startupIdle = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(startupIdle.snapshot.status).toBe("idle");
    expect(startupIdle.snapshot.confirmedCompletion).toBe(false);
    expect(startupIdle.actionableNotification).toBeNull();

    // Real prompt submit -> Working; stale pre-redraw idle ignored within grace window
    tracker.onRealSubmit("keyboard");
    clock += 100;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot.status).toBe("working");

    // Approval prompt widget -> red Needs approval + actionable notification
    clock += 500;
    tracker.onParsedOutput();
    const approval = tracker.onScreenSnapshot(
      screen([
        "Do you want to run this command?",
        "  npm test",
        "❯ 1. Yes",
        "  2. Yes, always allow",
        "  3. No",
        "Enter to select · Esc to cancel",
      ]),
    );
    expect(approval.snapshot.status).toBe("needs_approval");
    expect(approval.snapshot.reason).toBe("Command approval required");
    expect(approval.actionableNotification).toMatchObject({
      kind: "needs_approval",
      agentId: "claude",
      occurrenceId: 1,
    });

    // User answers approval -> Working; stale prompt redraw suppressed briefly
    clock += 200;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    clock += 100;
    expect(
      tracker.onScreenSnapshot(
        screen([
          "Do you want to run this command?",
          "  npm test",
          "❯ 1. Yes",
          "  2. Yes, always allow",
          "  3. No",
          "Enter to select · Esc to cancel",
        ]),
      ).snapshot.status,
    ).toBe("working");

    // Transient bare composer redraw without reply/summary keeps turn Working (R2-01),
    // then genuine provider reply + ready composer completes cleanly -> confirmedCompletion = true (teal Done)
    clock += 600;
    tracker.onParsedOutput();
    const bareMidTurn = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(bareMidTurn.snapshot.status).toBe("working");
    expect(bareMidTurn.actionableNotification).toBeNull();
    const done = tracker.onScreenSnapshot(
      screen(["● Executed command successfully.", "──────────────────", "❯ ", "? for shortcuts"]),
    );
    expect(done.snapshot.status).toBe("idle");
    expect(done.snapshot.confirmedCompletion).toBe(true);
    expect(done.actionableNotification).toMatchObject({ kind: "done", agentId: "claude" });

    // Ctrl+C interrupt returns to green Idle, NEVER teal Done
    clock += 1000;
    tracker.onRealSubmit("composer");
    tracker.onParsedOutput();
    tracker.onInterrupt();
    clock += 600;
    const afterInterrupt = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(afterInterrupt.snapshot.status).toBe("idle");
    expect(afterInterrupt.snapshot.confirmedCompletion).toBe(false);
    expect(afterInterrupt.actionableNotification).toBeNull();

    // Crash resets to unknown, NEVER teal Done
    tracker.onRealSubmit("keyboard");
    const crashed = tracker.onCrash();
    expect(crashed.snapshot.status).toBe("unknown");
    expect(crashed.snapshot.confirmedCompletion).toBe(false);
    expect(crashed.actionableNotification).toBeNull();
  });

  it("handles correlated foreground provider hooks without latching out rendered questions, stale chrome, or continued Stop hooks", () => {
    let clock = 2000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");

    const baseIds = {
      agentId: "claude" as const,
      agentInstanceKey: "inst-claude-1",
      providerSessionKey: "ps-1",
      turnKey: "turn-1",
    };

    // 1. UserPromptSubmit starts work; echoed duplicate is deduplicated; stale idle composer 100ms later ignored
    const started = tracker.onProviderEvent({
      ...baseIds,
      type: "UserPromptSubmit",
      occurrenceKey: "submit-1",
    });
    expect(started.snapshot.status).toBe("working");
    expect(
      tracker.onProviderEvent({
        ...baseIds,
        type: "UserPromptSubmit",
        occurrenceKey: "submit-1",
      }).changed,
    ).toBe(false);
    clock += 100;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot.status).toBe("working");

    // 2. PermissionRequest with stable occurrenceKey fires; duplicate does not re-notify;
    //    coincident provider-attributed OSC permission does not double-notify
    clock += 400;
    const perm = tracker.onProviderEvent({
      ...baseIds,
      type: "PermissionRequest",
      reason: "bash command",
      occurrenceKey: "toolu_01ABC",
    });
    expect(perm.snapshot.status).toBe("needs_approval");
    expect(perm.snapshot.reason).toBe("Command approval required");
    expect(perm.actionableNotification?.kind).toBe("needs_approval");
    expect(
      tracker.onProviderEvent({
        ...baseIds,
        type: "PermissionRequest",
        reason: "bash command",
        occurrenceKey: "toolu_01ABC",
      }).actionableNotification,
    ).toBeNull();

    clock += 100;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("needs_approval");
    const oscDup = tracker.onOscNotification({
      title: "Claude Code",
      body: "Claude needs your permission",
    });
    expect(oscDup.handledAsAgentEvent).toBe(true);
    expect(oscDup.transition.actionableNotification).toBeNull();

    // 3. Another permission hook auto-approves -> after grace window, genuine rendered working bar resumes!
    clock += 500;
    const resumed = tracker.onScreenSnapshot(WORKING_BAR);
    expect(resumed.snapshot.status).toBe("working");

    // 4. Real visible manual question widget MUST still be admitted (no permanent provider latch!)
    clock += 300;
    const question = tracker.onScreenSnapshot(
      screen([
        "Question 1/2: Which migration strategy should we use?",
        "❯ 1. Online backfill",
        "  2. Maintenance window",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(question.snapshot.status).toBe("needs_input");
    expect(question.actionableNotification?.kind).toBe("needs_input");

    // 5. User answers question -> resumes Working
    clock += 200;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    expect(tracker.snapshot().status).toBe("working");

    // 6. Stop hook fires as a stop observation, NOT blind completion — another stop hook continues turn!
    clock += 500;
    const stopObs = tracker.onProviderEvent({ ...baseIds, type: "Stop", occurrenceKey: "stop-1" });
    expect(stopObs.snapshot.status).toBe("working");
    expect(stopObs.actionableNotification).toBeNull();

    // Turn continues via another stop hook -> working bar remains, no false Done!
    clock += 400;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    expect(tracker.snapshot().confirmedCompletion).toBe(false);

    // 7. Final correlated Stop hook + rendered ready idle composer confirms Done ONCE
    clock += 500;
    tracker.onProviderEvent({ ...baseIds, type: "Stop", occurrenceKey: "stop-2" });
    clock += 50;
    const confirmedDone = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(confirmedDone.snapshot.status).toBe("idle");
    expect(confirmedDone.snapshot.confirmedCompletion).toBe(true);
    expect(confirmedDone.actionableNotification?.kind).toBe("done");

    // 8. Late cross-source Stop hook or OSC done emits ZERO duplicate notifications
    clock += 100;
    expect(
      tracker.onProviderEvent({ ...baseIds, type: "Stop", occurrenceKey: "stop-dup" }).actionableNotification,
    ).toBeNull();
    expect(
      tracker.onOscNotification({ title: "Claude", body: "Task complete" }).transition
        .actionableNotification,
    ).toBeNull();
  });

  it("validates wire provider events and rejects delayed, duplicate, uncorroborated, and stale-incarnation hooks", () => {
    // Wire boundary parser validates opaque keys and strips extra prompt/command fields
    expect(
      parseTerminalAgentProviderEvent({
        sessionId: "sess-1",
        agentId: "claude",
        type: "PermissionRequest",
        agentInstanceKey: "inst-1",
        providerSessionKey: "ps-1",
        turnKey: "turn-1",
        occurrenceKey: "toolu_1",
        prompt: "SECRET PROMPT",
        command: "rm -rf /",
      }),
    ).toEqual({
      sessionId: "sess-1",
      agentId: "claude",
      type: "PermissionRequest",
      agentInstanceKey: "inst-1",
      providerSessionKey: "ps-1",
      turnKey: "turn-1",
      occurrenceKey: "toolu_1",
    });
    expect(
      parseTerminalAgentProviderEvent({
        sessionId: "sess-1",
        agentId: "claude",
        type: "Stop",
        agentInstanceKey: "",
        providerSessionKey: "ps-1",
        turnKey: null,
        occurrenceKey: null,
      }),
    ).toBeNull();

    let clock = 3000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");

    // Turn 1 starts with inst-1/turn-1
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-1",
      providerSessionKey: "ps-1",
      turnKey: "turn-1",
      occurrenceKey: "sub-1",
    });

    // Missing occurrenceKey on PermissionRequest is hint only — does NOT interrupt active turn
    expect(
      tracker.onProviderEvent({
        agentId: "claude",
        type: "PermissionRequest",
        agentInstanceKey: "inst-1",
        providerSessionKey: "ps-1",
        turnKey: "turn-1",
        occurrenceKey: null,
      }).snapshot.status,
    ).toBe("working");

    // Missing turnKey on Stop is hint only — does NOT clear or confirm Done on unchanged composer
    tracker.onProviderEvent({
      agentId: "claude",
      type: "Stop",
      agentInstanceKey: "inst-1",
      providerSessionKey: "ps-1",
      turnKey: null,
      occurrenceKey: null,
    });
    clock += 600;
    const unkeyedStopSnap = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(unkeyedStopSnap.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(unkeyedStopSnap.actionableNotification).toBeNull();

    // Start Turn 2 (turn-2); delayed Stop and PermissionRequest from turn-1 MUST NOT alter Turn 2!
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-1",
      providerSessionKey: "ps-1",
      turnKey: "turn-2",
      occurrenceKey: "sub-2",
    });
    expect(
      tracker.onProviderEvent({
        agentId: "claude",
        type: "PermissionRequest",
        agentInstanceKey: "inst-1",
        providerSessionKey: "ps-1",
        turnKey: "turn-1",
        occurrenceKey: "toolu_late",
      }).snapshot.status,
    ).toBe("working");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "Stop",
      agentInstanceKey: "inst-1",
      providerSessionKey: "ps-1",
      turnKey: "turn-1",
      occurrenceKey: "stop_late",
    });
    clock += 100;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot.status).toBe("working");

    // Agent restarts (new incarnation inst-2); delayed events from retired inst-1 MUST NOT alter inst-2!
    tracker.onAgentChanged(null);
    tracker.onAgentChanged("claude");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-2",
      providerSessionKey: "ps-2",
      turnKey: "turn-new",
      occurrenceKey: "sub-new",
    });
    expect(
      tracker.onProviderEvent({
        agentId: "claude",
        type: "PermissionRequest",
        agentInstanceKey: "inst-1",
        providerSessionKey: "ps-1",
        turnKey: "turn-new",
        occurrenceKey: "toolu_old_inst",
      }).snapshot.status,
    ).toBe("working");
  });

  it("never confirms Done on unchanged pre-submit composer redraw/timeout or low-trust OSC (R1-03, R1-07, R1-09)", () => {
    let clock = 5000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");
    tracker.onScreenSnapshot(IDLE_COMPOSER);

    // P3 quiet turn retention: real submit + 700ms (and much later) + parsed redraw + identical
    // pre-submit composer or echoed prompt stays Working (turnActive: true) with ZERO alerts!
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });
    clock += 700;
    tracker.onParsedOutput();
    const noWorkIdle = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(noWorkIdle.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(noWorkIdle.actionableNotification).toBeNull();

    // Even minutes later with prompt echo, prose, and arbitrary OSC progress/text, quiet turn stays Working!
    clock += 120_000;
    tracker.onParsedOutput();
    expect(
      tracker.onScreenSnapshot(
        screen(["❯ explain the architecture", "──────────────────", "❯ ", "? for shortcuts"]),
      ).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(tracker.onOscProgress(1).snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(tracker.onOscProgress(3).snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(tracker.onOscProgress(0).snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(tracker.onOscProgress(2).snapshot).toMatchObject({ status: "working", turnActive: true });
    const afterOscStillWorking = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(afterOscStillWorking.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(afterOscStillWorking.actionableNotification).toBeNull();

    // Quiet turn remains cancellable -> green Idle, NEVER Done
    tracker.onInterrupt();
    const cancelledQuiet = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(cancelledQuiet.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: false,
    });
    expect(cancelledQuiet.actionableNotification).toBeNull();

    // Quiet turn followed much later by genuine work -> ready composer confirms Done cleanly
    tracker.onRealSubmit("keyboard");
    clock += 30_000;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    clock += 500;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
    });
    clock += 500;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    const quietThenWorkedDone = tracker.onScreenSnapshot(
      screen(["● Architecture summary ready.", "──────────────────", "❯ ", "? for shortcuts"]),
    );
    expect(quietThenWorkedDone.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(quietThenWorkedDone.actionableNotification?.kind).toBe("done");

    // R1-09: ordinary/unattributed OSC notifications MUST NOT establish Done, Needs input, or Needs approval
    tracker.onRealSubmit("keyboard");
    const oscBuildDone = tracker.onOscNotification({
      title: "Build",
      body: "Compilation completed",
    });
    expect(oscBuildDone.handledAsAgentEvent).toBe(false);
    expect(oscBuildDone.transition.actionableNotification).toBeNull();
    expect(tracker.snapshot().status).toBe("working");

    const oscQuestion = tracker.onOscNotification({
      title: "Shell",
      body: "Question waiting for your input",
    });
    expect(oscQuestion.handledAsAgentEvent).toBe(false);
    expect(tracker.snapshot().status).toBe("working");

    const oscPerm = tracker.onOscNotification({
      title: "Tool",
      body: "Permission needed",
    });
    expect(oscPerm.handledAsAgentEvent).toBe(false);
    expect(tracker.snapshot().status).toBe("working");

    // Even provider-named OSC alone without live rendered widget cannot establish a semantic state
    const oscProviderAlone = tracker.onOscNotification({
      title: "Claude Code",
      body: "Claude needs your permission",
    });
    expect(oscProviderAlone.handledAsAgentEvent).toBe(false);
    expect(tracker.snapshot().status).toBe("working");

    // R1-07: cancelling active rendered work via Escape -> green Idle, NEVER Done
    clock += 200;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    tracker.onInterrupt();
    clock += 50;
    const cancelled = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(cancelled.snapshot).toMatchObject({ status: "idle", confirmedCompletion: false });
    expect(cancelled.actionableNotification).toBeNull();

    // Local slash command (/help) never flashes Working or emits Done; model-invoking (/compact) promotes on verified work
    tracker.onSlashCommand();
    expect(tracker.snapshot().status).toBe("idle");
    clock += 600;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: false,
    });

    tracker.onSlashCommand();
    clock += 100;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    clock += 500;
    const compactDone = tracker.onScreenSnapshot(
      screen(["● Conversation compacted.", "──────────────────", "❯ ", "? for shortcuts"]),
    );
    expect(compactDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
    expect(compactDone.actionableNotification?.kind).toBe("done");
  });

  it("notifies on change-of-question occurrence even while unread, without re-notifying on arrow moves", () => {
    let clock = 2000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("codex");
    tracker.onRealSubmit("programmatic");

    clock += 500;
    const q1 = tracker.onScreenSnapshot(
      screen([
        "Question 1/2: Which database engine should we use?",
        "❯ 1. PostgreSQL",
        "  2. SQLite",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(q1.snapshot.status).toBe("needs_input");
    const firstOcc = q1.snapshot.occurrenceId;

    clock += 100;
    const q1Moved = tracker.onScreenSnapshot(
      screen([
        "Question 1/2: Which database engine should we use?",
        "  1. PostgreSQL",
        "❯ 2. SQLite",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(q1Moved.snapshot.occurrenceId).toBe(firstOcc);
    expect(q1Moved.actionableNotification).toBeNull();

    clock += 300;
    const q2 = tracker.onScreenSnapshot(
      screen([
        "Question 2/2: Enable TLS for local development?",
        "❯ 1. Yes, self-signed",
        "  2. No, plain HTTP",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(q2.snapshot.status).toBe("needs_input");
    expect(q2.snapshot.occurrenceId).toBeGreaterThan(firstOcc);
    expect(q2.actionableNotification?.kind).toBe("needs_input");
  });

  async function retiringAgyChooser(
    agent: "agy" | "gemini",
    optionCount = 2,
    now = () => 10_000,
    layout: "usual" | "footerless" | "boxed gap" = "usual",
  ) {
    const f = agyProofFixture(24, 220, true, now);
    const scope = { sessionId: "chooser", generation: 1, roleIncarnation: 0 };
    const rail = "─".repeat(70), echo = "> Inspect this build.";
    const labels = optionCount === 2 ? ["Daily", "Weekly"] :
      Array.from({ length: optionCount }, (_, index) => ("Option " + (index + 1)).padEnd(60, "x"));
    const options = labels.map((label, index) => (index + 1) + ". " +
      (layout === "footerless" && index === labels.length - 1 ? '"Enter to select"' : label));
    const footer = "Enter to select · Esc to cancel";
    const title = layout === "footerless" ? "Select a mode:" : layout === "boxed gap" ? 'Select "Daily" 1A:' : 'Select "5 s" timeout:';
    const paint = (heading = title, labels = options, selected = 0, hint = footer, outside = "⣯ Generating...") => {
      const box = (row: string) => "│ " + row.padEnd(66) + " │";
      const choices = labels.map((label, index) => (index === selected ? "❯ " : "  ") + label);
      const body = layout === "boxed gap"
        ? [box(heading), box("Display mode"), box(""), ...choices.map(box), "╰" + "─".repeat(68) + "╯", hint]
        : [heading, rail, ...choices, ...(layout === "footerless" ? [] : [rail, hint])];
      const cursor = layout === "boxed gap" ? "\x1b[" + (6 + selected) + ";7H" : "\x1b[" + (5 + selected) + ";6H";
      return f.write("\x1b[2J\x1b[H" + [echo, outside, ...body].join("\r\n") + cursor);
    };
    try {
      const open = async (inputScope = scope) => {
        f.tracker.onAgentChanged(agent);
        await f.redraw([]);
        await f.write("\x1b[2;3H");
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, inputScope, {
          kind: "prompt", pendingInput: { bytes: "Inspect this build.\r", startingBody: { text: "", caretOffset: 0 } },
        });
        expect(token).not.toBeNull();
        f.tracker.onRealSubmit("keyboard", { agySubmission: { ...inputScope, token } });
        const agyProof = f.tracker.prepareAgyDraftInput(agent, inputScope, { screen: f.viewport(), completeEmpty: true });
        expect(agyProof).toBeDefined();
        const draft = layout === "footerless" ? ["Different first line", "Different second line"] : options;
        f.tracker.onAcknowledgedDraftInput("\x1b[200~" + draft.join("\n") + "\x1b[201~", { ...inputScope, agyProof });
        await paint();
        const first = f.inspect();
        expect(first.actionableNotification?.kind).toBe("needs_input");
        expect(f.tracker.getAcknowledgedDraftState(inputScope.sessionId, inputScope.generation)?.screenMatchLost).toBe(true);
        expect(f.tracker.prepareAgyDraftInput(agent, inputScope)).toBeUndefined();
        return first;
      };
      return { ...f, scope, options, title, footer, paint, open, first: await open() };
    } catch (error) {
      f.dispose();
      throw error;
    }
  }

  it.each(["agy", "gemini"] as const)("keeps %s's chooser occurrence across last-option selection and a boxed gap", async agent => {
    for (const layout of ["footerless", "boxed gap"] as const) {
      const f = await retiringAgyChooser(agent, 2, () => 10_000, layout);
      try {
        const before = f.viewport();
        if (layout === "footerless") await f.paint(f.title, f.options, 1);
        else await f.paint();
        const view = f.viewport();
        const live = classifyLiveBottomWidget(agent, view);
        expect(live?.status).toBe("needs_input");
        if (layout === "boxed gap") expect(view).toEqual(before);
        else expect(live?.fingerprint).toBe(f.first.snapshot.waitFingerprint);
        const stable = f.tracker.onScreenSnapshot(view);
        expect.soft(stable.actionableNotification, layout).toBeNull();
        expect.soft(stable.snapshot.occurrenceId, layout).toBe(1);
        expect(stable.snapshot.waitFingerprint).toBe(live?.fingerprint);
        if (layout === "boxed gap") await f.paint('Select "Weekly" 1A:');
        else await f.paint(f.title, [f.options[0]!, "2. Different option"], 1);
        expect.soft(f.inspect().actionableNotification?.occurrenceId, layout).toBe(2);
        expect.soft(f.inspect().actionableNotification, layout).toBeNull();
      } finally { f.dispose(); }
    }
  });

  it.each(["agy", "gemini"] as const)("tracks %s chooser display changes apart from its live fingerprint", async agent => {
    const f = await retiringAgyChooser(agent, 9);
    try {
      const check = (changed: boolean, label: string) => {
        const view = f.viewport();
        const actual = classifyLiveBottomWidget(agent, view);
        const observed = f.tracker.onScreenSnapshot(view);
        expect.soft(observed.actionableNotification?.kind ?? null, label).toBe(changed ? "needs_input" : null);
        expect(observed.snapshot.waitFingerprint, label).toBe(actual?.fingerprint);
        expect(observed.snapshot.reason, label).toBe(actual?.reason);
        return observed.snapshot.occurrenceId;
      };
      const ids = [f.first.snapshot.occurrenceId, check(false, "identical"), check(false, "identical again")];
      await f.paint('SELECT "5 s" TIMEOUT:', f.options, 1, f.footer, "⣯ Generating... (5 s)");
      ids.push(check(false, "case, selector, caret, outside timer"));
      for (const title of ['Select "5 S" timeout:', 'Select "9 s" timeout:', 'Select "A > B" mode:', 'Select "A B" mode:']) {
        await f.paint(title);
        ids.push(check(true, title), check(false, "repeated " + title));
      }
      const labels = [...f.options];
      labels[8] = "9. A new ninth option";
      await f.paint('Select "A B" mode:', labels);
      ids.push(check(true, "option nine"));
      labels[4] = "5. Value past the legacy character cap";
      await f.paint('Select "A B" mode:', labels);
      ids.push(check(true, "after 240 characters"));
      await f.paint('Select "A B" mode:', labels, 0, f.footer + " · ↑/↓ to navigate");
      ids.push(check(true, "footer"));
      expect(ids).toEqual([1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8]);
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it("keeps chooser equality within the observed text and row roles", () => {
    const footer = "Enter to select · Esc to cancel";
    const compare = (before: readonly string[], after: readonly string[], equal: boolean, label: string, header = "Select a mode:") => {
      const prepare = (choices: readonly string[]) => {
        const lines = [header, ...choices, footer];
        return prepareLiveScreenAnalysis({ ...screen(lines), cols: 1000, cursorX: 6, cursorY: Math.max(1, lines.findIndex(row => row.includes("❯"))),
          wrappedLines: lines.map(() => false) });
      };
      const first = readAgyMenuDisplay(prepare(before));
      const second = first && readAgyMenuDisplay(prepare(after), first);
      expect(first, label).not.toBeNull();
      expect(second, label).not.toBeNull();
      expect.soft(first?.digest === second?.digest, label).toBe(equal);
    };
    const upperRun = "A".repeat(900);
    for (const [before, after, equal] of [
      ["Match user's files.", "MATCH  USER'S FILES.", true],
      ["Match developers' files.", "MATCH  DEVELOPERS' FILES.", true],
      ["Use exact key foo'BAR'", "Use exact key foo'bar'", false],
      ["Use exact key foo'BARS'", "Use exact key foo'bars'", false],
      ['Use the value "A"', 'USE  THE VALUE "A"', true],
      ['Use the value "A"', 'Use the value "a"', false],
      ['Open Main."ts"', 'Open main."ts"', false],
      ["Run Env:`prod`", "Run env:`prod`", false],
      ['Open "Main"."ts" Flag', 'Open "Main"."ts" flag', false],
      ['Map "A""B" Flag', 'MAP "A""B" FLAG', false],
      ['Use developers’"Mode"', 'Use DEVELOPERS’"Mode"', false],
      ['Use cafe\u0301"Mode"', 'USE CAFE\u0301"Mode"', false],
      ['Map: "A",  or "B".', 'MAP:\t"A",\u00a0OR\u00a0"B".', true],
      ['Map "A"- to "B".', 'MAP "A"- TO "B".', true],
      ["Read `a  b`", "Read `a b`", false],
      ["Read 'a  b'", "Read 'a b'", false],
      ['Use "Open', 'USE "Open', false],
      ["Open repo\\Main.ts", "Open repo\\main.ts", false],
      ["Use myValue", "Use myvalue", false],
      ["Use b'a  b'", "Use b'a b'", false],
      ["Use 8'AA BB'", "Use 8'aa bb'", false],
      ["Use b'AA BB", "Use b'aa bb", false],
      ["Use foo'BAR'baz", "Use foo'bar'baz", false],
      ["Use ’a  b'", "Use ’a b'", false],
      ["Use ’FOO", "Use ’foo", false],
      ["Use key A'", "Use key a'", false],
      ["Use br's  keys'", "Use br's keys'", false],
      ["Use b\u0301r's keys", "USE B\u0301R'S KEYS", false],
      ["See he'S ready", "See he's ready", false],
      ['Use custom\'s  "Mode" keys\'', 'Use custom\'s "Mode" keys\'', false],
      ["Use user's and don't erase keys'", "USE USER'S AND DON'T ERASE KEYS'", false],
      ["Use XMLParser and UId", "Use xmlparser and uid", false],
      ["Use cafe\u0301Menu", "Use cafe\u0301menu", false],
      ["Use \u0301mark", "USE \u0301MARK", false],
      ["Don't skip developers' files", "DON'T SKIP DEVELOPERS' FILES", true],
      ["Read the user's and the editor's logs", "READ THE USER'S AND THE EDITOR'S LOGS", true],
      ["I’m sure they’re ready and he's here", "I’M SURE THEY’RE READY AND HE'S HERE", true],
      ["Use APIs and URLs", "USE APIS AND URLS", true],
      ["Open cafe\u0301 menu", "OPEN CAFE\u0301 MENU", true],
      ["Pick 42  17", "PICK 42 17", true],
      ["Use " + upperRun, "USE " + upperRun.toLowerCase(), true],
      ["Use " + upperRun + "\u0301x", "Use " + upperRun.toLowerCase() + "\u0301x", false],
      ["Use b’AA BB’ " + "ordinary ".repeat(18), "Use b’aa bb’ " + "ordinary ".repeat(18), false],
      ["Use " + "word'".repeat(150) + "A", "Use " + "word'".repeat(150) + "a", false],
      ["Match " + "ordinary ".repeat(18) + "words", "MATCH " + "ORDINARY  ".repeat(18) + "WORDS", true],
      ['Match "' + "A".repeat(150) + '"', 'MATCH "' + "A".repeat(150) + '"', false],
    ] as const) compare(["❯ 1. " + before, "  2. Skip"], ["❯ 1. " + after, "  2. Skip"], equal, before);

    compare(["❯ 1. Daily", "    ○ Leave logs", "  2. Weekly"],
      ["❯ 1. Daily", "    Leave logs", "  2. Weekly"], false, "description circle is literal");
    compare(["❯ [ ] [x] Tests", "  [ ] Outputs"], ["❯ [x] [x] Tests", "  [ ] Outputs"], true, "outer checkbox");
    compare(["❯ [ ] [x] Tests", "  [ ] Outputs"], ["❯ [x] [ ] Tests", "  [ ] Outputs"], false, "nested checkbox");
    compare(["❯ ( ) Daily", "  ( ) Weekly"], ["  ( ) Daily", "❯ (x) Weekly"], true, "radio state and navigation");
    compare(["● Daily", "○ Weekly"], ["○ Daily", "● Weekly"], true, "uniform dot navigation");
    for (const [first, second] of [["1. Daily", "2. Weekly"], ["[ ] Daily", "[ ] Weekly"], ["☑ Daily", "☐ Weekly"], ["( ) Daily", "( ) Weekly"]]) {
      compare(["● " + first, "○ " + second], ["○ " + first, "● " + second], true, "marked hollow navigation: " + first);
    }
    compare(["❯ 1. ○ Daily", "  2. Weekly"], ["❯ 1. Daily", "  2. Weekly"], false, "numbered label's literal hollow");
    compare(["❯ app.config", "  ○ main.ts", "  README.md"], ["❯ app.config", "  main.ts", "  README.md"], false, "mixed literal circle");
    compare(["❯ Horizontal", "  ││ Vertical │", "  Dotted"], ["  Horizontal", "❯ ││ Vertical │", "  Dotted"], true, "literal bars while moving");
    compare(["❯ Horizontal", "│   │ Vertical │", "  Dotted"], ["  Horizontal", "│ ❯ │ Vertical │", "  Dotted"], true, "proven cursor behind an isolated rail");
    compare(["❯ Horizontal", "  │ Vertical │", "  Dotted"], ["❯ Horizontal", "  ┃ Vertical ┃", "  Dotted"], false, "unboxed literal bars");
    compare(["│ ❯ 1. Alpha", "│   2. Beta │"], ["│ ❯ 1. Alpha", "│   2. Beta ┃"], false, "left-only frame, numbered literal suffix", "│ Select a mode:");
    compare(["│ ❯ 1. Alpha │", "│   2. Bravo │"], ["│ ❯ 1. Alpha │", "│   2. Bravo ┃"], false, "aligned literal suffixes do not prove a right frame", "│ Select a mode:");
    compare(["❯ 1. Light rule", "     │ Draws light", "  2. Heavy rule"],
      ["❯ 1. Light rule", "     ┃ Draws light", "  2. Heavy rule"], false, "description's literal leading stroke");

    const heavyBox = (row: string) => "┃ " + row.padEnd(50) + " ┃";
    const heavyRule = "━".repeat(54);
    compare([heavyRule, heavyBox("❯ Horizontal"), heavyBox("  │ Vertical │"), heavyRule],
      [heavyRule, heavyBox("  Horizontal"), heavyBox("❯ │ Vertical │"), heavyRule], true, "full heavy frame navigation", heavyBox("Select a mode:"));
    compare([heavyRule, heavyBox("❯ Horizontal"), heavyBox("  Keep Plain"), heavyRule],
      [heavyRule, heavyBox("❯ HORIZONTAL"), heavyBox("  KEEP  PLAIN"), heavyRule], true, "full heavy frame cosmetic repaint", heavyBox("Select a mode:"));
    compare([heavyRule, heavyBox("❯ Horizontal"), heavyBox("  Wide 界"), heavyRule],
      [heavyRule, heavyBox("❯ Horizontal"), heavyBox("  Wide 界").slice(0, -1) + "│", heavyRule], false,
      "unsafe raw lengths do not prove a right frame", heavyBox("Select a mode:"));
  });

  it("binds a wrapped left rail to every physical fragment and its exact projection", async () => {
    const f = agyProofFixture(24, 100, true);
    const title = "│ Select a mode:";
    const footer = "Enter to select · Esc to cancel";
    const bridge = (tail: string, head = "│ Details") => head.padEnd(f.term.cols) + tail;
    const prepare = async (rows: readonly string[], selectedRaw: number) => {
      await f.write("\x1b[2J\x1b[H" + rows.join("\r\n") + "\x1b[" + (selectedRaw + 1) + ";4H");
      return prepareLiveScreenAnalysis(f.viewport());
    };
    const panel = (details: string, move = false, stroke = "│", junction = false) => [
      title, details, ...(junction ? ["├" + "─".repeat(26)] : []),
      move ? "│   1. Alpha" : "│ ❯1. Alpha", stroke + (move ? " ❯2. Beta" : "   2. Beta"), footer,
    ];
    const optionRows = panel("").slice(2, 4);
    const wrappedTitle = bridge("plain details", "│ Question 1/2: Choose a workflow");
    const wrappedOption = bridge("plain details", optionRows[0]!);
    const trailingNote = bridge("plain details", "│      Trailing desc");
    try {
      for (const [id, before, after, active, equal] of [
        ["bridge without a continuation rail", panel(bridge("plain details")), panel(bridge("plain details"), false, "┃"), 3, false],
        ["independent junction after the break", panel(bridge("plain details"), false, "│", true),
          panel(bridge("plain details"), false, "┃", true), 4, true],
        ["repeated rail and ordinary Unicode", panel(bridge("│界 continuation")), panel(bridge("│界 continuation"), true), 3, true],
        ["visible continuation content", panel(bridge("│ continuation")), panel(bridge("┃ continuation")), 3, false],
        ["heading continuation breaks independent support",
          [wrappedTitle, ...optionRows, footer], [wrappedTitle, optionRows[0]!, "┃   2. Beta", footer], 2, false],
        ["option continuation breaks required coverage",
          [title, wrappedOption, optionRows[1]!, footer], [title, wrappedOption, "┃   2. Beta", footer], 1, false],
        ["downward break preserves the external footer rail",
          [title, ...optionRows, trailingNote, "│ " + footer], [title, ...optionRows, trailingNote, "┃ " + footer], 1, false],
      ] as const) {
        const view = await prepare(before, active);
        const updated = await prepare(after, active + Number(id === "repeated rail and ordinary Unicode"));
        const original = readAgyMenuDisplay(view);
        const next = original && readAgyMenuDisplay(updated, original);
        expect(original, id).not.toBeNull();
        expect(next, id).not.toBeNull();
        expect.soft(original?.digest === next?.digest, id).toBe(equal);
      }

      const readLeft = (view: ReturnType<typeof prepareLiveScreenAnalysis>) =>
        observeMenuDisplayFrame(view.logicalEntries, view.analysis.menu!.startIdx, view.analysis, undefined, view.screen)?.left ?? null;
      for (const [suffix, expected] of [["界 text", true], [" text", true], ["\u0338 text", false], ["\u0301 text", false],
        ["\ufe0f text", false], ["\u200d text", false], ["", true]] as const) {
        const view = await prepare(panel(bridge("│" + suffix)), 3);
        expect(view.analysis.menu, suffix).not.toBeNull();
        expect(view.screen.wrappedLines?.[2], suffix).toBe(true);
        expect(view.screen.lines[2], suffix).toBe("│" + suffix);
        expect.soft(readLeft(view) !== null, JSON.stringify(suffix)).toBe(expected);
      }

      const view = await prepare(panel(bridge("│ exact continuation")), 3);
      const i = view.logicalEntries.findIndex(row => row.startRawIdx < row.endRawIdx);
      const entry = view.logicalEntries[i]!;
      expect(entry.text).toBe(bridge("│ exact continuation"));
      expect.soft(readLeft(view)).not.toBeNull();
      const projection = (changes: Partial<typeof entry>) => ({
        ...view, logicalEntries: view.logicalEntries.map((row, idx) => idx === i ? { ...row, ...changes } : row),
      });
      const changePhysical = (text: string) => ({
        ...view, screen: { ...view.screen, lines: view.screen.lines.map((value, idx) => idx === entry.endRawIdx ? text : value) },
      });
      expect.soft(readLeft(changePhysical("│ other continuation"))).toBeNull();
      expect.soft(readLeft(changePhysical(" │ exact continuation"))).toBeNull();
      expect.soft(readLeft(changePhysical(""))).toBeNull();
      expect.soft(readLeft(projection({ text: entry.text.replace("exact", "other") }))).toBeNull();
      expect.soft(readLeft(projection({ endRawIdx: view.screen.lines.length }))).toBeNull();
      expect.soft(readLeft({ ...view, screen: { ...view.screen, wrappedLines: undefined } })).toBeNull();
      expect.soft(readLeft({ ...view, screen: { ...view.screen,
        wrappedLines: view.screen.wrappedLines!.map((flag, idx) => idx === entry.endRawIdx ? false : flag),
      } })).toBeNull();
    } finally { f.dispose(); }
  });

  it("uses only independent frame evidence for a selected singleton chooser", async () => {
    const f = agyProofFixture(24, 100, true);
    const title = "Select a language:";
    const footer = "Enter to select · Esc to cancel";
    const box = (row: string, rail = "│") => rail + " " + row.padEnd(40) + " " + rail;
    const rule = "├" + "─".repeat(42) + "┤";
    const heavy = "━".repeat(44);
    const full = (option: string) => [box(title), rule, box(option), rule, footer];
    const cornerless = (option: string) => [box(title, "┃"), heavy, box(option, "┃"), heavy, footer];
    const left = (option: string) => ["│ " + title, "│ " + option, footer];
    const ended = (hint: string) => ["╭" + "─".repeat(42) + "╮", box(title), box("❯ English"), box(hint), "╰" + "─".repeat(42) + "╯"];
    const aligned = (option: string, stroke = "│") => [box(title), rule, "│ " + option + "\x1b[44G" + stroke, rule, footer];
    const prepare = async (rows: readonly string[], cursorX = 4) => {
      const selected = rows.findIndex(row => row.includes("❯"));
      await f.write("\x1b[2J\x1b[H" + rows.join("\r\n") + "\x1b[" + (selected + 1) + ";" + (cursorX + 1) + "H");
      return prepareLiveScreenAnalysis(f.viewport());
    };
    try {
      for (const [id, a, b, same] of [
        ["full", full("❯ English"), full("❯ ENGLISH"), true],
        ["heavy cornerless", cornerless("❯ Horizontal"), cornerless("❯ HORIZONTAL"), true],
        ["left header", left("❯ Match all files"), left("❯ MATCH  ALL FILES"), true],
        ["rounded boxed footer", ended(footer), ended(footer.toUpperCase()), true],
        ["compact selected slot", full("❯English"), full("❯ English"), true],
        ["quoted exterior", full('❯ Use the value "A"'), full('❯ USE  THE VALUE "A"'), true],
        ["quoted literal", full('❯ Use the value "A"'), full('❯ USE THE VALUE "a"'), false],
        ["genuine rename", full("❯ English"), full("❯ French"), false],
        ["left-only literal suffix", left("❯ English │"), left("❯ English ┃"), false],
        ["unboxed literal", [title, rule, "❯ │ English │", rule, footer], [title, rule, "❯ │ English ┃", rule, footer], false],
        ["aligned wide trailing edge", aligned("❯ Alphé 界"), aligned("❯ ALPHÉ 界"), true],
        ["aligned combining trailing edge", aligned("❯ Cafe\u0301"), aligned("❯ CAFE\u0301"), true],
        ["ragged physical edge", aligned("❯ Cafe\u0301"), [box(title), rule, "│ ❯ Cafe\u0301\x1b[45G┃", rule, footer], false],
      ] as const) {
        const one = await prepare(a);
        const two = await prepare(b);
        expect(one.analysis.displayRoles, id).toMatchObject({ kind: "flat", first: one.analysis.displayRoles?.last });
        const first = readAgyMenuDisplay(one);
        const second = first && readAgyMenuDisplay(two, first);
        expect(first, id).not.toBeNull();
        expect(second, id).not.toBeNull();
        expect.soft(first?.digest === second?.digest, id).toBe(same);
      }
      const normal = await prepare(aligned("❯ Alphé 界"));
      const before = readAgyMenuDisplay(normal)?.digest;
      await f.write("\x1b[5;1H" + footer.padEnd(f.term.cols));
      const pendingWrap = f.viewport();
      expect(pendingWrap.cursorX).toBe(f.term.cols);
      expect.soft(readAgyMenuDisplay(prepareLiveScreenAnalysis(pendingWrap))?.digest).toBe(before);
      expect(readAgyMenuDisplay(await prepare([title, footer]))).toBeNull();
    } finally { f.dispose(); }
  });

  it("compares adjacent retained-rail control slots without replacing the actual display digest", async () => {
    const f = agyProofFixture();
    const title = "│\u0338 Question 1/2: Pick a separator";
    const footer = "Enter to select · Esc to cancel";
    const prepare = async (rows: readonly string[], cursorX = 4) => {
      const selected = rows.findIndex(row => row.includes("❯") || row.includes("●"));
      await f.write("\x1b[2J\x1b[H" + rows.join("\r\n") + "\x1b[" + (selected + 1) + ";" + (cursorX + 1) + "H");
      const view = prepareLiveScreenAnalysis(f.viewport());
      expect(view.analysis.menu, rows.join("\n")).not.toBeNull();
      return view;
    };
    const rows = (a: string, b: string) => [title, a + "1. English", b + "2. German", footer];
    const A = rows("│ ❯", "│   "), B = rows("│   ", "│ ❯"), C = rows("│  ❯", "│  ");
    try {
      const previous = readAgyMenuDisplay(await prepare(A))!;
      expect(previous).not.toBeNull();
      expect(previous.matchesPrevious).toBeUndefined();
      const b = await prepare(B);
      const next = readAgyMenuDisplay(b, previous)!;
      expect(next.digest).toBe(readAgyMenuDisplay(b)?.digest);
      expect.soft(next.digest, "A/B strict digest").not.toBe(previous.digest);
      expect.soft(next.matchesPrevious, "A/B genuine navigation").toBe(true);
      const c = await prepare(C);
      expect.soft(readAgyMenuDisplay(c, next)?.matchesPrevious, "B/C genuine navigation").toBe(true);
      expect.soft(readAgyMenuDisplay(c, previous)?.matchesPrevious, "A/C stationary prefix edit").toBe(false);
      expect.soft(readAgyMenuDisplay(b, { ...previous, selectedSlot: null })?.matchesPrevious, "missing prior slot").toBe(false);
      expect.soft(readAgyMenuDisplay({ ...b, screen: { ...b.screen, wrappedLines: undefined } }, previous)?.matchesPrevious,
        "unproven current hard flags").toBe(false);
      const nudged = { ...b, logicalEntries: b.logicalEntries.map(row =>
        row.startRawIdx === 1 ? { ...row, text: row.text.replace("   ", "    ") } : row) };
      expect.soft(readAgyMenuDisplay(nudged, previous)?.matchesPrevious, "synthetic former slot projection").toBe(false);
      for (const [id, after] of [
        ["semantic label during navigation", [B[0]!, B[1]!, "│ ❯2. French", footer]],
        ["literal rail during navigation", [B[0]!, "┃   1. English", B[2]!, footer]],
        ["non-ASCII gap", [B[0]!, B[1]!, "│ ❯\u00a02. German", footer]],
        ["incompatible winner group", [B[0]!, "│   [ ] English", "│ ❯ [ ] German", footer]],
      ] as const) {
        expect.soft(readAgyMenuDisplay(await prepare(after), previous)?.matchesPrevious, id).toBe(false);
      }

      for (const [kind, labels] of [
        ["flat", ["English", "German"]], ["numbered", ["1. English", "2. German"]],
        ["checkbox", ["[ ] English", "[ ] German"]], ["radio", ["( ) English", "( ) German"]],
      ] as const) for (const hollow of [false, true]) {
        const active = hollow ? kind === "flat" ? "● " : "●" : "❯";
        const passive = hollow ? "○  " : "  ";
        const frame = (selected: number) => [title, ...labels.map((label, i) =>
          "│ " + (i === selected ? active : passive) + label), footer];
        const firstView = await prepare(frame(0));
        const secondView = await prepare(frame(1));
        expect(firstView.analysis.displayRoles?.kind).toBe(kind);
        const first = readAgyMenuDisplay(firstView)!;
        const second = readAgyMenuDisplay(secondView, first)!;
        expect(second.digest).toBe(readAgyMenuDisplay(secondView)?.digest);
        expect.soft(second.matchesPrevious, kind + (hollow ? " hollow" : " blank")).toBe(true);
      }
    } finally { f.dispose(); }
  });

  it("binds a previously visible hollow chooser slot to its own prefix", async () => {
    const f = agyProofFixture();
    const prepare = async (rows: readonly string[], selected: number) => {
      await f.write("\x1b[2J\x1b[H" + ["Question 1/2: Pick a separator", ...rows, "Enter to select · Esc to cancel"].join("\r\n") +
        "\x1b[" + (2 + selected) + ";3H");
      return prepareLiveScreenAnalysis(f.viewport());
    };
    try {
      for (const [kind, labels, active] of [
        ["numbered", ["1. English", "2. German"], "❯"],
        ["checkbox", ["[ ] English", "[ ] German"], "❯"],
        ["radio", ["( ) English", "( ) German"], "❯"],
        ["flat", ["English", "German"], "●"],
      ] as const) {
        for (const [name, before, after, selected, matches] of [
          ["shrinks", ["│ ❯ ", "│  ○ "], ["│ ○  ", "│ ❯ "], 0, false],
          ["grows", ["│ ❯ ", "│ ○  "], ["│ ○ ", "│  ❯  "], 0, false],
          ["reverse shrink", ["│ ○  ", "│ ❯ "], ["│ ❯ ", "│  ○ "], 1, false],
          ["reverse grow", ["│ ○ ", "│  ❯  "], ["│ ❯ ", "│ ○  "], 1, false],
          ["uneven stable", ["│ ❯  ", "│  ○ "], ["│ ○ ", "│  ❯  "], 0, true],
          ["uneven stable reverse", ["│ ○ ", "│  ❯  "], ["│ ❯  ", "│  ○ "], 1, true],
        ] as const) {
          const render = (prefixes: readonly string[]) => prefixes.map((prefix, i) => prefix.replace("❯", active) + labels[i]);
          const a = await prepare(render(before), selected);
          const b = await prepare(render(after), 1 - selected);
          expect(a.analysis.displayRoles?.kind).toBe(kind);
          expect(b.analysis.displayRoles?.kind).toBe(kind);
          const first = readAgyMenuDisplay(a)!;
          const next = readAgyMenuDisplay(b, first)!;
          expect(next.digest).toBe(readAgyMenuDisplay(b)?.digest);
          expect(next.digest).not.toBe(first.digest);
          expect.soft(next.matchesPrevious, kind + " " + name).toBe(matches);
        }
      }

      const mixed = (prefixes: readonly string[]) => prefixes.map((prefix, i) => prefix + (i + 1) + ". Choice " + i);
      const a = await prepare(mixed(["│ ❯ ", "│  ○ ", "│     ", "│  ○ "]), 0);
      const b = await prepare(mixed(["│   ", "│  ❯  ", "│     ", "│  ○ "]), 1);
      const c = await prepare(mixed(["│   ", "│  ○ ", "│   ❯  ", "│  ○ "]), 2);
      const last = await prepare(mixed(["│   ", "│  ○ ", "│     ", "│  ❯  "]), 3);
      const shifted = await prepare(mixed(["│ ○  ", "│ ❯ ", "│     ", "│  ○ "]), 1);
      const first = readAgyMenuDisplay(a)!;
      const next = readAgyMenuDisplay(b, first)!;
      expect(next.digest).not.toBe(first.digest);
      expect(next.matchesPrevious).toBe(true);
      expect(readAgyMenuDisplay(last, first)?.matchesPrevious).toBe(true);
      expect(readAgyMenuDisplay(c, next)?.matchesPrevious).toBe(true);
      expect(readAgyMenuDisplay(shifted, first)?.digest).not.toBe(first.digest);
      expect.soft(readAgyMenuDisplay(shifted, first)?.matchesPrevious, "mixed group shifted hollow").toBe(false);
    } finally { f.dispose(); }
  });

  it("preserves modified hard rail content across chooser roles", async () => {
    const f = agyProofFixture();
    const title = "Question 1/2: Pick a separator", head = "│ " + title;
    const footer = "Enter to select · Esc to cancel", divider = "━".repeat(43), junction = "├" + "─".repeat(42);
    const opt = "│ ❯ 1. Alpha", next = (stroke: string) => stroke + "   2. Beta";
    try {
      for (const [name, build, same] of [
        ["heading", (stroke: string) => ["│\u0338 " + title, opt, next(stroke), footer], false],
        ["bridge", (stroke: string) => [head, "│\u0301 NOTE", divider, opt, next(stroke), footer], false],
        ["inactive flat label", (stroke: string) => [head, stroke + "\u0338 Archive", "│ ❯ Browse", footer], false],
        ["footer", (stroke: string) => [head, opt, next("│"), stroke + "\u0301 " + footer], false],
        ["closer independent junction", (stroke: string) => [head, "│\u0338 NOTE", junction, opt, next(stroke), footer], true],
        ["one-option modified heading", (stroke: string) => ["│\u0338 " + title, stroke + " ❯ English", footer], false],
      ] as const) {
        const display = async (stroke: string) => {
          const lines = build(stroke);
          await f.write("\x1b[2J\x1b[H" + lines.join("\r\n") + "\x1b[" + (lines.findIndex(row => row.includes("❯")) + 1) + ";5H");
          const sample = f.viewport();
          expect(classifyLiveBottomWidget("agy", sample)?.status, name).toBe("needs_input");
          return readAgyMenuDisplay(prepareLiveScreenAnalysis(sample));
        };
        const before = await display("│");
        const after = await display("┃");
        expect(before, name).not.toBeNull();
        expect(after, name).not.toBeNull();
        expect.soft(before?.digest === after?.digest, name).toBe(same);
      }
    } finally { f.dispose(); }
  });

  it("uses physical chooser rails and independently owned navigation slots", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 70 });
    const esc = "\x1b[";
    const column = 42;
    const footer = "Enter to select · Esc to cancel";
    const header = "Select an option:";
    const rail = "├" + "─".repeat(column - 1) + "┤";
    const heavy = "━".repeat(column + 1);
    const at = (row: number, x: number) => esc + (row + 1) + ";" + (x + 1) + "H";
    const edge = (text: string, physical = true, glyph = "│") => physical
      ? text + esc + (column + 1) + "G" + glyph : text.padEnd(column) + glyph;
    type Scene = { lines: string[]; active: number };
    const framed = (labels: string[], selected = 0, physical = true, glyph = "│", trailing = ""): Scene => ({
      active: 2 + selected,
      lines: [edge("│ " + header), rail, ...labels.map((v, i) =>
        edge("│ " + (i === selected ? "❯" : " ".repeat(i)) + (i + 1) + ". " + v, physical, i === 1 ? glyph : "│") + trailing),
      rail, footer],
    });
    const flat = (one: string, two: string, selected = 0): Scene => ({
      active: 2 + selected, lines: [header, heavy, one, two, heavy, footer],
    });
    const cornerless = (glyph: string, broken: boolean): Scene => ({
      active: 3, lines: [edge("│ " + header), edge(broken ? "  Status note" : "│ Status note"), heavy,
        edge("│ ❯1. Alpha"), edge("│  2. Beta", true, glyph), heavy, footer],
    });
    const independentRight = (second: string): Scene => ({
      active: 2, lines: [header, "─".repeat(column) + "┤", edge("❯ Alphé"), edge(second),
        "─".repeat(column) + "╯", footer],
    });
    const paint = (scene: Scene) => new Promise<void>(resolve => term.write(esc + "2J" + esc + "H" +
      scene.lines.map((line, i) => at(i, 0) + line).join("") + at(scene.active, 4), resolve));
    const prepare = async (scene: Scene) => {
      await paint(scene);
      return prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(term));
    };
    try {
      for (const [id, before, after, equal] of [
        ["precomposed aligned", framed(["Alphé", "Bravé"]), framed(["Alphé", "Bravé"], 1), true],
        ["wide aligned", framed(["Al界", "Br界"]), framed(["Al界", "Br界"], 1), true],
        ["decomposed aligned", framed(["Ale\u0301", "Bre\u0301"]), framed(["Ale\u0301", "Bre\u0301"], 1), true],
        ["wide inner literal stroke", framed(["Al界", "Br界│"]), framed(["Al界", "Br界┃"], 1), false],
        ["wide ragged stroke", framed(["Al界", "Br界"], 0, false), framed(["Al界", "Br界"], 0, false, "┃"), false],
        ["decomposed ragged stroke", framed(["Ale\u0301", "Bre\u0301"], 0, false), framed(["Ale\u0301", "Bre\u0301"], 0, false, "┃"), false],
        ["mixed literal circle deletion", flat("● Horizontal", "  │ ○ Symbolic"), flat("● Horizontal", "  │   Symbolic"), false],
        ["mixed literal circle navigation", flat("● Horizontal", "  │ ○ Symbolic"), flat("  Horizontal", "● │ ○ Symbolic", 1), true],
        ["outer flat control before literal bar", flat("● │ First", "○ │ Second"), flat("○ │ First", "● │ Second", 1), true],
        ["unproved common rail controls", flat("│ ● Horizontal", "│ ○ Symbolic"), flat("│ ○ Horizontal", "│ ● Symbolic", 1), true],
        ["unequal gaps in common rail controls", flat("│ ● Horizontal", "│  ○ Symbolic"), flat("│ ○ Horizontal", "│  ● Symbolic", 1), true],
        ["common rail literal stroke", flat("│ ● Horizontal", "│  ○ Symbolic │"), flat("│ ● Horizontal", "│  ○ Symbolic ┃"), false],
        ["disconnected cornerless rail", cornerless("│", true), cornerless("┃", true), false],
        ["connected cornerless rail", cornerless("│", false), cornerless("┃", false), true],
        ["independent right rail", independentRight("  Bravé"), independentRight("  BRAVÉ"), true],
        ["written trailing blanks", framed(["Alphé", "Bravé"], 0, true, "│", " \u00a0"),
          framed(["Alphé", "Bravé"], 1, true, "│", " \u00a0"), true],
      ] as const) {
        const firstView = await prepare(before);
        const secondView = await prepare(after);
        const first = readAgyMenuDisplay(firstView);
        const second = first && readAgyMenuDisplay(secondView, first);
        expect(first, id).not.toBeNull();
        expect(second, id).not.toBeNull();
        expect(secondView.analysis.displayRoles?.kind, id).toBe(firstView.analysis.displayRoles?.kind);
        expect.soft(first?.digest === second?.digest, id).toBe(equal);
      }

      const scene = framed(["Al界", "Br界"]);
      await paint(scene);
      const current = captureXtermLiveBottomScreen(term);
      const liveDigest = readAgyMenuDisplay(prepareLiveScreenAnalysis(current))?.digest;
      const footerRow = scene.lines.length - 1;
      await new Promise<void>(resolve => term.write(at(footerRow, 0) + footer.padEnd(term.cols), resolve));
      const pendingWrap = captureXtermLiveBottomScreen(term);
      expect(pendingWrap.cursorX).toBe(term.cols);
      expect(pendingWrap.lines).toEqual(current.lines);
      expect.soft(readAgyMenuDisplay(prepareLiveScreenAnalysis(pendingWrap))?.digest, "pending-wrap footer caret").toBe(liveDigest);
      await paint(scene);
      const active = term.buffer.active;
      const counts = { lines: 0, cells: 0 };
      let uncertainty: "none" | "missing" | "concealed" | "invalid width" | "unknown wrap" = "none";
      const monitored: XtermTerminalLike = {
        rows: term.rows, cols: term.cols,
        buffer: { active: {
          type: active.type, viewportY: active.viewportY, baseY: active.baseY, length: active.length,
          cursorY: active.cursorY, cursorX: active.cursorX,
          getNullCell: () => active.getNullCell(),
          getLine(y) {
            counts.lines += 1;
            const line = active.getLine(y);
            if (!line) return undefined;
            return {
              length: line.length,
              isWrapped: y === 3 && uncertainty === "unknown wrap" ? undefined : line.isWrapped,
              getCell(x) {
                counts.cells += 1;
                const cell = line.getCell(x);
                if (!cell || uncertainCell(y, x, uncertainty, "missing")) return undefined;
                if (uncertainCell(y, x, uncertainty, "concealed")) {
                  return { getChars: () => cell.getChars(), getWidth: () => cell.getWidth(), isInvisible: () => 1 };
                }
                if (uncertainCell(y, x, uncertainty, "invalid width")) {
                  return { getChars: () => cell.getChars(), getWidth: () => 3, isInvisible: () => 0 };
                }
                return cell;
              },
            };
          },
        } },
      };
      function uncertainCell(y: number, x: number, mode: string, expected: string) {
        return y === 3 && x === term.cols - 1 && mode === expected;
      }
      const fresh = captureXtermLiveBottomScreen(monitored);
      expect(fresh).toEqual(captureXtermLiveBottomScreen(term));
      expect(counts).toEqual({ lines: term.rows, cells: term.rows * term.cols });
      const prepared = prepareLiveScreenAnalysis(fresh);
      const digest = readAgyMenuDisplay(prepared)?.digest;
      expect(digest).toBeDefined();
      const unverified = readAgyMenuDisplay(prepareLiveScreenAnalysis({ ...fresh }))?.digest;
      expect(unverified).toBeDefined();
      expect.soft(unverified).not.toBe(digest);
      const optionRaw = 3;
      const raw = fresh.lines[optionRaw]!;
      fresh.lines[optionRaw] = raw.slice(0, -1) + "┃";
      const edited = prepareLiveScreenAnalysis(fresh);
      expect.soft(readAgyMenuDisplay(edited)?.digest).toBe(readAgyMenuDisplay(prepareLiveScreenAnalysis({ ...fresh }))?.digest);
      fresh.lines[optionRaw] = raw;
      const modifiedProjection = { ...prepared, logicalEntries: prepared.logicalEntries.map(row =>
        row.startRawIdx === optionRaw ? { ...row, text: row.text.slice(0, -1) + "┃" } : row) };
      expect.soft(readAgyMenuDisplay(modifiedProjection)?.digest).not.toBe(digest);
      fresh.wrappedLines![optionRaw + 1] = true;
      expect.soft(readAgyMenuDisplay(prepared)?.digest).toBe(unverified);
      fresh.wrappedLines![optionRaw + 1] = false;
      fresh.baseY = 1;
      expect.soft(readAgyMenuDisplay(prepareLiveScreenAnalysis(fresh))?.digest).toBe(unverified);
      fresh.baseY = 0;
      for (const mode of ["missing", "concealed", "invalid width", "unknown wrap"] as const) {
        uncertainty = mode;
        const capture = captureXtermLiveBottomScreen(monitored);
        expect(capture.lines, mode).toEqual(fresh.lines);
        expect.soft(readAgyMenuDisplay(prepareLiveScreenAnalysis(capture))?.digest, mode).toBe(unverified);
      }
    } finally {
      term.dispose();
    }
  });

  it.each(["response", "new prompt", "interrupt"] as const)("bounds chooser redraw suppression after %s", async action => {
    for (const changed of [false, true]) {
      let clock = 10_000;
      const f = await retiringAgyChooser("agy", 2, () => clock);
      try {
        if (action === "interrupt") f.tracker.onInterrupt();
        else f.tracker.onRealSubmit("keyboard", { isWaitResponse: action === "response" });
        clock += 100;
        const stale = f.inspect();
        expect.soft(stale.actionableNotification, "stale frame").toBeNull();
        expect.soft(stale.snapshot.status).toBe(action === "interrupt" ? "needs_input" : "working");
        if (action === "interrupt") {
          expect(stale.snapshot.waitFingerprint).toBe(classifyLiveBottomWidget("agy", f.viewport())?.fingerprint);
        }
        if (changed) await f.paint('Select "9 s" timeout:');
        else clock += 350;
        const fresh = f.inspect();
        expect.soft(fresh.actionableNotification?.occurrenceId).toBe(f.first.snapshot.occurrenceId + 1);
        expect.soft(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each([
    ["interrupt", "interrupt", "unchanged", 200],
    ["response", "interrupt", "unchanged", 200],
    ["interrupt", "response", "unchanged", 200],
    ["response", "response", "unchanged", 200],
    ["interrupt", "interrupt", "changed", 200],
    ["interrupt", "interrupt", "unobserved", 200],
    ["interrupt", "new prompt", "unchanged", 200],
    ["interrupt", "interrupt", "unchanged", 460],
  ] as const)("keeps the first chooser deadline for %s then %s on a %s display at %i ms", async (first, second, display, offset) => {
    let clock = 10_000;
    const f = await retiringAgyChooser("gemini", 2, () => clock);
    try {
      const input = (action: "interrupt" | "response" | "new prompt") => action === "interrupt"
        ? f.tracker.onInterrupt() : f.tracker.onRealSubmit("keyboard", { isWaitResponse: action === "response" });
      input(first);
      clock += 50;
      expect(f.inspect().actionableNotification).toBeNull();
      if (display === "unobserved") {
        await f.write("\x1b[2J\x1b[HNo chooser.");
        expect(f.inspect().actionableNotification).toBeNull();
      }
      clock = 10_000 + offset;
      input(second);
      if (display === "changed") await f.paint('Select "9 s" timeout:');
      else if (display === "unobserved") await f.paint();
      const expectedStatus = first === "interrupt" && second === "interrupt" ? "needs_input" : "working";
      if (display === "unchanged" && second !== "new prompt" && offset < 450) {
        const stale = f.inspect();
        expect(stale.actionableNotification).toBeNull();
        expect(stale.snapshot.status).toBe(expectedStatus);
        clock = 10_450;
      }
      expect(f.inspect().actionableNotification?.occurrenceId).toBe(2);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each(["working", "null display", "resize", "clipping", "buffer round trip", "terminal", "slash", "role"] as const)(
    "starts a new occurrence after chooser proof breaks on %s",
    async boundary => {
      const f = await retiringAgyChooser("gemini");
      try {
        expect.soft(f.inspect().actionableNotification).toBeNull();
        if (boundary === "working") {
          await f.redraw(["⣯ Generating..."], true);
          expect(f.inspect().snapshot.status).toBe("working");
        } else if (boundary === "null display") {
          await f.write("\x1b[2J\x1b[HUnrelated text.");
          expect(f.inspect().actionableNotification).toBeNull();
        } else if (boundary === "resize") {
          f.term.resize(79, 24);
          f.term.resize(80, 24);
        } else if (boundary === "clipping") {
          await f.write("\x1b[24;1H" + "\r\n".repeat(10));
          expect(f.viewport().baseY).toBe(10);
        } else if (boundary === "terminal") {
          const replacement = agyProofFixture();
          try {
            await replacement.write(f.viewport().lines.join("\r\n") + "\x1b[5;6H");
            expect(f.tracker.onScreenSnapshot(replacement.viewport()).actionableNotification?.occurrenceId)
              .toBe(f.first.snapshot.occurrenceId + 1);
            expect(f.tracker.onScreenSnapshot(replacement.viewport()).actionableNotification).toBeNull();
          } finally { replacement.dispose(); }
          return;
        } else if (boundary === "buffer round trip") await f.write("\x1b[?1049h\x1b[?1049l");
        else if (boundary === "slash") f.tracker.onSlashCommand();
        else f.tracker.onAgentChanged("agy");
        await f.paint();
        const fresh = f.inspect();
        expect.soft(fresh.actionableNotification?.occurrenceId).toBe(f.first.snapshot.occurrenceId + 1);
        expect.soft(f.inspect().actionableNotification).toBeNull();
      } finally { f.dispose(); }
    },
  );

  it("reacquires a chooser display only from a new session's retiring draft", async () => {
    const f = await retiringAgyChooser("gemini");
    try {
      f.tracker.onSessionStart();
      const scope = { ...f.scope, sessionId: "replacement", generation: 2 };
      const fresh = await f.open(scope);
      expect(fresh.actionableNotification?.occurrenceId).toBe(1);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.paint('Select "9 s" timeout:');
      expect(f.inspect().actionableNotification?.occurrenceId).toBe(2);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("requires rendered approval widget rather than OSC alone, and corroborates subsequent matching OSC without duplicate alerts", () => {
    let clock = 4000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("agy");
    tracker.onRealSubmit("keyboard");

    clock += 300;
    // Live rendered approval widget establishes Needs approval
    const fromScreen = tracker.onScreenSnapshot(
      screen([
        "Do you want to run this command?",
        "❯ 1. Yes",
        "  2. No",
        "Enter to confirm",
      ]),
    );
    expect(fromScreen.snapshot.status).toBe("needs_approval");
    const occ = fromScreen.snapshot.occurrenceId;

    // Coincident provider-attributed OSC is absorbed without double-notifying
    clock += 100;
    const fromOsc = tracker.onOscNotification({
      title: "Agy",
      body: "Approval requested for shell command",
    });
    expect(fromOsc.handledAsAgentEvent).toBe(true);
    expect(fromOsc.transition.snapshot.occurrenceId).toBe(occ);
    expect(fromOsc.transition.actionableNotification).toBeNull();
  });

  it("never shows false Done after failed Codex startup (SUN_LEN / nonzero exit) and typing while detection is clearing, while preserving real Codex turns and request_user_input", () => {
    let clock = 6000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    // Default Codex startup fails with SUN_LEN and returns to shell prompt; no provider request or TUI composer
    const errorScreen = screen([
      "Error: app server did not become ready",
      "path must be shorter than SUN_LEN",
      "PS C:\\Users\\dev\\oterm> ",
    ]);
    expect(classifyLiveBottomWidget("codex", errorScreen)).toBeNull();
    expect(tracker.onScreenSnapshot(errorScreen).snapshot.status).toBe("unknown");

    // Even if output mentions /help above a PowerShell prompt, PS prompt is never an agent idle composer
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen(["Run /help for details", "PS C:\\Users\\dev\\oterm> "]),
      ),
    ).toBeNull();

    // User types at shell prompt while native agent detection is still clearing, then agent disappears / shell prompt returns
    tracker.onRealSubmit("keyboard");
    tracker.onParsedOutput();
    const disappeared = tracker.onAgentChanged(null, { cleanExit: false });
    expect(disappeared.snapshot.status).toBe("unknown");
    expect(disappeared.snapshot.confirmedCompletion).toBe(false);
    expect(disappeared.actionableNotification).toBeNull();

    // Even if cleanExit: true were passed without any confirmed turn work, never invent Done
    tracker.onAgentChanged("codex");
    tracker.onRealSubmit("keyboard");
    const unconfirmedExit = tracker.onAgentChanged(null, { cleanExit: true });
    expect(unconfirmedExit.snapshot.status).toBe("unknown");
    expect(unconfirmedExit.snapshot.confirmedCompletion).toBe(false);
    expect(unconfirmedExit.actionableNotification).toBeNull();

    // Preserved real case 1: one-shot `codex "fix test"` with explicit clean exit code 0 -> Done
    tracker.onAgentChanged("codex", { hasInitialPromptArg: true });
    const oneShotDone = tracker.onAgentChanged(null, { cleanExit: true });
    expect(oneShotDone.snapshot.status).toBe("idle");
    expect(oneShotDone.snapshot.confirmedCompletion).toBe(true);
    expect(oneShotDone.actionableNotification?.kind).toBe("done");

    // Preserved real case 2: foreground `codex --no-daemon` local stub: Idle -> Working -> Done & request_user_input -> Needs input
    tracker.onAgentChanged("codex");
    const codexIdle = screen(["──────────────────", "› ", "? for shortcuts · 98% context left"]);
    expect(tracker.onScreenSnapshot(codexIdle).snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: false,
    });
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot().status).toBe("working");
    clock += 500;
    tracker.onParsedOutput();
    const codexQuestion = tracker.onScreenSnapshot(
      screen([
        "Question 1/1: Choose target environment",
        "❯ 1. Staging",
        "  2. Production",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(codexQuestion.snapshot.status).toBe("needs_input");
    clock += 200;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    clock += 500;
    tracker.onParsedOutput();
    expect(tracker.onScreenSnapshot(codexIdle).snapshot.status).toBe("working");
    const codexDone = tracker.onScreenSnapshot(
      screen([
        "• Switched target environment to Staging.",
        "──────────────────",
        "› ",
        "? for shortcuts · 98% context left",
      ]),
    );
    expect(codexDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
    expect(codexDone.actionableNotification?.kind).toBe("done");
  });

  it("classifies fresh Codex 0.172 square-marked quota error above ready composer as Blocked without breaking quoted prose, stale errors, or newer turns", () => {
    let clock = 9000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("codex");

    const codexReady = ["> Ask Codex to do anything", "? for shortcuts"];
    const quotaScreen = screen([
      "› fix the tests",
      "■ Quota exceeded. Check your plan and billing details.",
      ...codexReady,
    ]);

    // Real 429 quota error during a turn -> Blocked (never Done/Idle)
    tracker.onRealSubmit("keyboard");
    clock += 500;
    tracker.onParsedOutput();
    const blocked = tracker.onScreenSnapshot(quotaScreen);
    expect(blocked.snapshot).toMatchObject({
      status: "blocked",
      reason: "Quota exceeded",
      confirmedCompletion: false,
    });
    expect(blocked.actionableNotification?.kind).toBe("blocked");

    // Bare Enter/Esc on blocked empty composer does not fabricate work; real prompt resumes Working
    expect(
      classifyTerminalInputSubmit("\r", { currentStatus: "blocked", hasDraftText: false }),
    ).toBe("none");
    expect(
      classifyTerminalInputSubmit("retry\r", { currentStatus: "blocked", hasDraftText: false }),
    ).toBe("prompt_submit");

    // Quoted / ordinary assistant text mentioning the same message above composer -> Idle, NOT Blocked
    for (const nonErrorLines of [
      ['• The API returned: "■ Quota exceeded. Check your plan and billing details."', ...codexReady],
      ["+ ■ Quota exceeded. Check your plan and billing details.", ...codexReady],
      ["Quota exceeded. Check your plan and billing details.", ...codexReady],
    ]) {
      expect(classifyLiveBottomWidget("codex", screen(nonErrorLines))?.status).toBe("idle");
    }

    // Active working widget takes precedence over an older error still on screen
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([
          "■ Quota exceeded. Check your plan and billing details.",
          "⠋ Working (2s • esc to interrupt)",
        ]),
      )?.status,
    ).toBe("working");

    // Newly submitted turn succeeds after stale earlier error (with observed work) -> Working -> Done (not Blocked)
    clock += 300;
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot().status).toBe("working");
    clock += 100;
    expect(tracker.onScreenSnapshot(quotaScreen).snapshot.status).toBe("working");
    clock += 100;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");

    clock += 500;
    const recovered = tracker.onScreenSnapshot(
      screen([
        "■ Quota exceeded. Check your plan and billing details.",
        "› retry now",
        "• All tests pass.",
        ...codexReady,
      ]),
    );
    expect(recovered.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
    expect(recovered.actionableNotification?.kind).toBe("done");
  });

  it("classifies both Agy 1.5.20 first-run wizard steps (color scheme Needs input, consent Needs approval) with precedence and no false Done", () => {
    let clock = 10000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    // Even with `-i` prompt launch, an active first-run wizard must retain precedence over background completion!
    tracker.onAgentChanged("agy", { hasInitialPromptArg: true });

    const step1Dark = screen([
      "Welcome to Antigravity CLI",
      "Choose your color scheme",
      "❯ Dark",
      "  Light",
      "  System",
      "[Next]",
      "↑/↓ Navigate · enter Confirm",
    ]);
    const step1Light = screen([
      "Welcome to Antigravity CLI",
      "Choose your color scheme",
      "  Dark",
      "❯ Light",
      "  System",
      "[Next]",
      "↑/↓ Navigate · enter Confirm",
    ]);
    const step2Checked = screen([
      "Terms of Service & Data Use",
      "> [x] Yes, I agree to help improve Antigravity CLI by allowing diagnostic data collection",
      "[Previous]  [Done]",
      "↑/↓ Navigate · enter Toggle",
    ]);
    const step2Unchecked = screen([
      "Terms of Service & Data Use",
      "> [ ] Yes, I agree to help improve Antigravity CLI by allowing diagnostic data collection",
      "[Previous]  [Done]",
      "↑/↓ Navigate · enter Toggle",
    ]);

    // Step 1: Color scheme chooser -> startup Needs input (isSetupConsent: true)
    const classified1 = classifyLiveBottomWidget("agy", step1Dark);
    expect(classified1).toMatchObject({
      status: "needs_input",
      reason: "Setup selection required",
      isSetupConsent: true,
    });
    expect(classified1?.fingerprint).toBe(classifyLiveBottomWidget("agy", step1Light)?.fingerprint);

    const s1 = tracker.onScreenSnapshot(step1Dark);
    expect(s1.snapshot).toMatchObject({ status: "needs_input", confirmedCompletion: false });
    expect(s1.actionableNotification?.kind).toBe("needs_input");

    // Arrow move inside Step 1 does NOT re-notify
    clock += 100;
    expect(tracker.onScreenSnapshot(step1Light).actionableNotification).toBeNull();

    // Even if background output prints working/ready lines above Step 1, active wizard retains precedence
    expect(
      classifyLiveBottomWidget(
        "agy",
        screen([
          "⠋ Working (2s • esc to interrupt)",
          "Choose your color scheme",
          "❯ Dark",
          "  Light",
          "[Next]",
          "↑/↓ Navigate · enter Confirm",
        ]),
      )?.status,
    ).toBe("needs_input");

    // Step 2: Consent screen -> startup Needs approval (isSetupConsent: true), toggling checkbox keeps fingerprint
    const classified2 = classifyLiveBottomWidget("agy", step2Checked);
    expect(classified2).toMatchObject({
      status: "needs_approval",
      reason: "Consent approval required",
      isSetupConsent: true,
    });
    expect(classified2?.fingerprint).toBe(classifyLiveBottomWidget("agy", step2Unchecked)?.fingerprint);

    clock += 200;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    clock += 500;
    const s2 = tracker.onScreenSnapshot(step2Checked);
    expect(s2.snapshot).toMatchObject({ status: "needs_approval", confirmedCompletion: false });
    expect(s2.actionableNotification?.kind).toBe("needs_approval");

    // Toggling consent checkbox does not re-notify; exiting without consenting NEVER emits Done
    clock += 100;
    expect(tracker.onScreenSnapshot(step2Unchecked).actionableNotification).toBeNull();
    const exitedWithoutConsent = tracker.onAgentChanged(null, { cleanExit: true });
    expect(exitedWithoutConsent.snapshot).toMatchObject({
      status: "unknown",
      confirmedCompletion: false,
    });
    expect(exitedWithoutConsent.actionableNotification).toBeNull();

    // Negative prose mentioning wizard words must NOT match
    expect(
      classifyLiveBottomWidget(
        "agy",
        screen([
          "• The onboarding wizard asks you to choose your color scheme and click [Next].",
          "• Then review Terms of Service & Data Use with [Previous] and [Done].",
        ]),
      ),
    ).toBeNull();
  });

  it("classifies Claude Code 2.1.220 workspace trust dialog (plain, ASCII >, Unicode ❯) as Needs approval without turning consent into Done", () => {
    let clock = 12000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");

    const buildTrustScreen = (opt1: string, opt2 = "2. No, exit") =>
      screen([
        "Accessing workspace:",
        "C:\\Users\\dev\\oterm",
        "Quick safety check: Is this a project you created or one you trust?",
        opt1,
        opt2,
        "Enter to confirm · Esc to cancel",
      ]);

    // Plain numbered, ASCII >, and Unicode ❯ all classify as Needs approval with matching fingerprint
    const plain = classifyLiveBottomWidget("claude", buildTrustScreen("1. Yes, I trust this folder"));
    const ascii = classifyLiveBottomWidget("claude", buildTrustScreen("> 1. Yes, I trust this folder"));
    const unicode = classifyLiveBottomWidget("claude", buildTrustScreen("❯ 1. Yes, I trust this folder"));
    const asciiMoved = classifyLiveBottomWidget(
      "claude",
      buildTrustScreen("1. Yes, I trust this folder", "> 2. No, exit"),
    );
    expect(plain).toMatchObject({ status: "needs_approval", reason: "Workspace approval required", isSetupConsent: true });
    expect(ascii).toMatchObject({ status: "needs_approval", reason: "Workspace approval required", isSetupConsent: true });
    expect(unicode).toMatchObject({ status: "needs_approval", reason: "Workspace approval required", isSetupConsent: true });
    expect(ascii?.fingerprint).toBe(asciiMoved?.fingerprint);

    // Negative quoted diff example is ignored
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "+ Quick safety check: Is this a project you created or one you trust?",
          "+ 1. Yes, I trust this folder",
          "+ 2. No, exit",
        ]),
      ),
    ).toBeNull();

    // Tracker enters Needs approval -> user confirms trust -> lands in green Idle (NEVER Done!)
    const trustPrompt = tracker.onScreenSnapshot(buildTrustScreen("> 1. Yes, I trust this folder"));
    expect(trustPrompt.snapshot).toMatchObject({ status: "needs_approval", confirmedCompletion: false });
    expect(trustPrompt.actionableNotification?.kind).toBe("needs_approval");

    clock += 200;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    clock += 500;
    tracker.onParsedOutput();
    const afterConsentIdle = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(afterConsentIdle.snapshot).toMatchObject({ status: "idle", confirmedCompletion: false });
    expect(afterConsentIdle.actionableNotification).toBeNull();

    // Real subsequent prompt with observed working state still completes cleanly to Done
    clock += 300;
    tracker.onRealSubmit("keyboard");
    clock += 100;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    clock += 500;
    expect(tracker.onScreenSnapshot(IDLE_COMPOSER).snapshot.status).toBe("working");
    const realDone = tracker.onScreenSnapshot(
      screen(["✻ Crunched for 3s", "──────────────────", "❯ ", "? for shortcuts"]),
    );
    expect(realDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
    expect(realDone.actionableNotification?.kind).toBe("done");
  });

  it("classifies authentic Codex bulleted working chrome narrowly while preserving negative bullet prose", () => {
    let clock = 15000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("codex");

    const codexIdle = screen(["──────────────────", "> Ask Codex to do anything", "? for shortcuts"]);
    const codexBulletWorking = screen([
      "• Working (4 s • esc to interrupt)",
      "──────────────────",
      "> Ask Codex to do anything",
      "? for shortcuts",
    ]);
    const codexBulletWorkingCompact = screen(["• Working (12s • esc to interrupt)"]);

    expect(classifyLiveBottomWidget("codex", codexBulletWorking)?.status).toBe("working");
    expect(classifyLiveBottomWidget("codex", codexBulletWorkingCompact)?.status).toBe("working");

    // Negative bullet prose & quoted diffs MUST NOT match working
    expect(
      classifyLiveBottomWidget("codex", screen(["• Press Esc to interrupt if a build hangs."])),
    ).toBeNull();
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([
          "• Working on the unit tests next.",
          "──────────────────",
          "> Ask Codex to do anything",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([
          "+ • Working (4 s • esc to interrupt)",
          "──────────────────",
          "> Ask Codex to do anything",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");

    // Full quiet -> authentic Codex bullet working -> ready composer transition confirms Done ONCE
    tracker.onScreenSnapshot(codexIdle);
    tracker.onRealSubmit("keyboard");
    clock += 2000;
    expect(tracker.onScreenSnapshot(codexIdle).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    clock += 200;
    expect(tracker.onScreenSnapshot(codexBulletWorking).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
    });
    clock += 4000;
    const done = tracker.onScreenSnapshot(
      screen(["• All checks passed.", "──────────────────", "> Ask Codex to do anything", "? for shortcuts"]),
    );
    expect(done.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(done.actionableNotification?.kind).toBe("done");
  });

  it("classifies Claude 2.1.220 whimsical spinner + mixed mode/interrupt/agent footer as working vs completed summary + shortcuts as idle", () => {
    let clock = 18000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");

    const claudeIdle = screen([
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "? for shortcuts",
    ]);
    const claudeWorkingMixedFooter = screen([
      "· Caramelizing…",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "manual mode on · esc to interrupt · ← for agents",
    ]);
    const claudeWorkingSpinnerOnly = screen([
      "· Caramelizing…",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
    ]);
    const claudeCompleted = screen([
      "✻ Crunched for 4s",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "? for shortcuts",
    ]);
    const claudeIdleManualModeFooter = screen([
      "✻ Crunched for 4s",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "manual mode on · ? for shortcuts · ← for agents",
    ]);

    expect(classifyLiveBottomWidget("claude", claudeWorkingMixedFooter)?.status).toBe("working");
    expect(classifyLiveBottomWidget("claude", claudeWorkingSpinnerOnly)?.status).toBe("working");
    expect(classifyLiveBottomWidget("claude", claudeCompleted)?.status).toBe("idle");
    expect(classifyLiveBottomWidget("claude", claudeIdleManualModeFooter)?.status).toBe("idle");

    // Quoted/echoed whimsical line or prose above an idle `? for shortcuts` composer stays idle
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "· Caramelizing…",
          "────────────────────────────────────────────────",
          "> ",
          "────────────────────────────────────────────────",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");
    expect(
      classifyLiveBottomWidget(
        "claude",
        screen([
          "Note: press esc to interrupt · then inspect logs",
          "────────────────────────────────────────────────",
          "> ",
          "────────────────────────────────────────────────",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");

    // Full lifecycle: idle -> submit -> quiet -> Claude 2.1.220 working -> ✻ Crunched for 4s -> Done ONCE
    tracker.onScreenSnapshot(claudeIdle);
    tracker.onRealSubmit("keyboard");
    clock += 1500;
    expect(tracker.onScreenSnapshot(claudeIdle).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    clock += 300;
    expect(tracker.onScreenSnapshot(claudeWorkingMixedFooter).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
    });
    clock += 4000;
    const completed = tracker.onScreenSnapshot(claudeCompleted);
    expect(completed.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(completed.actionableNotification?.kind).toBe("done");
  });

  it("classifies Agy 1.5.20 tall 17+ line split-column theme preview via footer-gated viewport scan without matching stale/prose screens", () => {
    let clock = 21000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("agy");

    const buildTallThemePreview = (
      selected: "Dark" | "Light",
      includeNextButton: boolean,
    ): LiveScreenSnapshot =>
      screen([
        "Welcome to Antigravity CLI",
        "Choose your color scheme",
        "╭──────────────────┬────────────────────────────────────────────╮",
        `│ ${selected === "Dark" ? "❯" : " "} Dark           │  Theme preview (${selected})               │`,
        `│ ${selected === "Light" ? "❯" : " "} Light          │  function greet(user: string) {          │`,
        "│   Monokai        │    const label = `hello ${user}`;          │",
        "│   Dracula        │    + added diff line                       │",
        "│   Solarized      │    - removed diff line                     │",
        "│   Nord           │    if (label.length > 0) {                 │",
        "│   Tokyo Night    │      return label.trim();                  │",
        "│   Catppuccin     │    }                                       │",
        "│   Gruvbox        │    // Preview line 09                      │",
        "│   One Dark       │    // Preview line 10                      │",
        "│   ANSI           │    // Preview line 11                      │",
        "│                  │    // Preview line 12                      │",
        "│                  │    // Preview line 13                      │",
        "│                  │    // Preview line 14                      │",
        "│                  │    // Preview line 15                      │",
        "│                  │    // Preview line 16                      │",
        "│                  │    // Preview line 17                      │",
        "╰──────────────────┴────────────────────────────────────────────╯",
        ...(includeNextButton ? ["[Next]"] : []),
        "↑/↓ Navigate · enter Confirm",
      ]);

    const darkWithNext = buildTallThemePreview("Dark", true);
    const lightWithNext = buildTallThemePreview("Light", true);
    const darkFooterOnly = buildTallThemePreview("Dark", false);

    const cDark = classifyLiveBottomWidget("agy", darkWithNext);
    const cLight = classifyLiveBottomWidget("agy", lightWithNext);
    expect(cDark).toMatchObject({
      status: "needs_input",
      reason: "Setup selection required",
      isSetupConsent: true,
    });
    // Arrow navigation updates preview text without re-notifying
    expect(cDark?.fingerprint).toBe(cLight?.fingerprint);
    expect(classifyLiveBottomWidget("agy", darkFooterOnly)).toMatchObject({
      status: "needs_input",
      reason: "Setup selection required",
      isSetupConsent: true,
    });

    const first = tracker.onScreenSnapshot(darkWithNext);
    expect(first.snapshot).toMatchObject({ status: "needs_input", confirmedCompletion: false });
    expect(first.actionableNotification?.kind).toBe("needs_input");
    clock += 100;
    expect(tracker.onScreenSnapshot(lightWithNext).actionableNotification).toBeNull();

    // Stale tall wizard lines above a newer live idle composer MUST NOT match wizard
    expect(
      classifyLiveBottomWidget(
        "agy",
        screen([
          ...darkWithNext.lines,
          "────────────────────────────────────────────────",
          "❯ ",
          "? for shortcuts",
        ]),
      )?.status,
    ).toBe("idle");

    // Non-control prose lacking current bottom navigation/confirm controls MUST NOT match
    expect(
      classifyLiveBottomWidget(
        "agy",
        screen([
          "Choose your color scheme",
          "• Dark theme is recommended for low-light rooms.",
          "• Light theme works well outdoors.",
          "Done reading docs.",
        ]),
      ),
    ).toBeNull();
  });

  it("classifies Codex native Hooks Review startup chooser as Needs approval setup gate without phantom Working/Done, then correlates subsequent UserPromptSubmit+Stop into one unseen Done", () => {
    let clock = 25000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    const buildHooksReview = (selectedIndex: 0 | 1 | 2) =>
      screen([
        "Hooks need review",
        "2 hooks are new or changed.",
        "Hooks can run outside the sandbox after you trust them.",
        `${selectedIndex === 0 ? "❯" : " "} Review hooks`,
        `${selectedIndex === 1 ? "❯" : " "} Trust all and continue`,
        `${selectedIndex === 2 ? "❯" : " "} Continue without trusting (hooks won’t run)`,
        "enter confirm · esc skip",
      ]);

    const codexReady = screen([
      "──────────────────",
      "> Ask Codex to do anything",
      "? for shortcuts",
    ]);

    // Real Codex startup chooser classifies as Needs approval with setup-consent gate
    const hooksReview0 = classifyLiveBottomWidget("codex", buildHooksReview(0));
    const hooksReview1 = classifyLiveBottomWidget("codex", buildHooksReview(1));
    expect(hooksReview0).toMatchObject({
      status: "needs_approval",
      reason: "Hook approval required",
      isSetupConsent: true,
    });
    expect(hooksReview0?.fingerprint).toBe(hooksReview1?.fingerprint);

    // Negative prose, quoted diffs, and stale modal above live composer MUST NOT match
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([
          '• Codex shows "Hooks need review" with "Trust all and continue".',
        ]),
      ),
    ).toBeNull();
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([
          "+ Hooks need review",
          "+ Trust all and continue",
          "+ Continue without trusting (hooks won't run)",
          "+ enter confirm · esc skip",
        ]),
      ),
    ).toBeNull();
    expect(
      classifyLiveBottomWidget(
        "codex",
        screen([...buildHooksReview(1).lines, ...codexReady.lines]),
      )?.status,
    ).toBe("idle");

    // 1. Startup chooser enters Needs approval once; arrow move does not re-notify
    const shown = tracker.onScreenSnapshot(buildHooksReview(0));
    expect(shown.snapshot).toMatchObject({
      status: "needs_approval",
      confirmedCompletion: false,
      turnActive: false,
    });
    expect(shown.actionableNotification?.kind).toBe("needs_approval");

    clock += 100;
    expect(tracker.onScreenSnapshot(buildHooksReview(1)).actionableNotification).toBeNull();

    // 2. Pressing Enter on 'Trust all and continue' stays startup (never Working, never Done!)
    expect(
      classifyTerminalInputSubmit("\r", {
        currentStatus: tracker.snapshot().status,
        hasDraftText: false,
      }),
    ).toBe("wait_response");
    clock += 100;
    const afterEnter = tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    expect(afterEnter.snapshot).toMatchObject({
      status: "unknown",
      confirmedCompletion: false,
      turnActive: false,
    });
    expect(afterEnter.actionableNotification).toBeNull();

    // Even when the chooser disappears and ready composer renders -> green Idle, NEVER phantom Done!
    clock += 500;
    const afterSetupReady = tracker.onScreenSnapshot(codexReady);
    expect(afterSetupReady.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: false,
      turnActive: false,
    });
    expect(afterSetupReady.actionableNotification).toBeNull();
    expect(displayAgentStatus(afterSetupReady.snapshot.status, false, afterSetupReady.snapshot.confirmedCompletion)).toBe(
      "idle",
    );

    // 3. Ordinary generic startup selection (needs_input before any deliberate turn) also goes
    //    through the setup gate and cannot fabricate Working or Done when its widget disappears
    clock += 200;
    const genericStartup = tracker.onScreenSnapshot(
      screen([
        "Select startup mode",
        "❯ 1. Standard",
        "  2. Fast",
        "Enter to select · ↑/↓ to navigate",
      ]),
    );
    expect(genericStartup.snapshot).toMatchObject({
      status: "needs_input",
      confirmedCompletion: false,
      turnActive: false,
    });
    clock += 100;
    const genericPick = tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    expect(genericPick.snapshot).toMatchObject({
      status: "unknown",
      confirmedCompletion: false,
      turnActive: false,
    });
    clock += 500;
    const genericReady = tracker.onScreenSnapshot(codexReady);
    expect(genericReady.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: false,
      turnActive: false,
    });
    expect(genericReady.actionableNotification).toBeNull();

    // 4. Subsequent real UserPromptSubmit + Stop with its own turnKey goes Working -> unseen Done ONCE,
    //    and non-visible UI focus states (unfocused window / background tab / overlay) do not erase it prematurely
    const turnIds = {
      agentId: "codex" as const,
      agentInstanceKey: "inst-codex-1",
      providerSessionKey: "ps-codex-1",
      turnKey: "turn-codex-1",
    };
    clock += 300;
    const started = tracker.onProviderEvent({
      ...turnIds,
      type: "UserPromptSubmit",
      occurrenceKey: "sub-codex-1",
    });
    expect(started.snapshot).toMatchObject({
      status: "working",
      confirmedCompletion: false,
      turnActive: true,
    });

    clock += 800;
    const stopped = tracker.onProviderEvent({
      ...turnIds,
      type: "Stop",
      occurrenceKey: "stop-codex-1",
    });
    expect(stopped.snapshot.status).toBe("working");
    expect(stopped.actionableNotification).toBeNull();

    clock += 100;
    const completed = tracker.onScreenSnapshot(codexReady);
    expect(completed.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(completed.actionableNotification).toMatchObject({
      kind: "done",
      agentId: "codex",
      occurrenceId: completed.snapshot.occurrenceId,
    });

    // Duplicate Stop / ready redraw stays idempotent (zero duplicate Done alerts)
    clock += 100;
    expect(
      tracker.onProviderEvent({
        ...turnIds,
        type: "Stop",
        occurrenceKey: "stop-codex-dup",
      }).actionableNotification,
    ).toBeNull();
    const redrawAfterDone = tracker.onScreenSnapshot(codexReady);
    expect(redrawAfterDone.changed).toBe(false);
    expect(redrawAfterDone.actionableNotification).toBeNull();

    // Unseen Done stays visible while unfocused, covered by an overlay, or in a background tab;
    // dispatch guard alerts once and does not clear until genuinely visible & focused
    const dispatchGuard = createNotificationDispatchGuard({ now: () => clock });
    const backgroundStates = [
      { paneActive: true, tabActive: true, terminalSurfaceVisible: true, windowFocused: false, windowVisible: true },
      { paneActive: true, tabActive: false, terminalSurfaceVisible: true, windowFocused: true, windowVisible: true },
      { paneActive: true, tabActive: true, terminalSurfaceVisible: false, windowFocused: true, windowVisible: true },
    ];
    for (const ctx of backgroundStates) {
      expect(isPaneTrulyVisible(ctx)).toBe(false);
      expect(shouldMarkUnseenFromActionableAgent(ctx)).toBe(true);
      expect(
        displayAgentStatus(completed.snapshot.status, isPaneTrulyVisible(ctx), completed.snapshot.confirmedCompletion),
      ).toBe("done");
    }
    expect(
      dispatchGuard.shouldDispatch({
        paneId: "codex-pane",
        alreadyUnseen: false,
        payload: {
          kind: "done",
          occurrenceId: completed.snapshot.occurrenceId,
          completedAgentId: "codex",
        },
      }),
    ).toBe(true);
    expect(
      dispatchGuard.shouldDispatch({
        paneId: "codex-pane",
        alreadyUnseen: true,
        payload: {
          kind: "done",
          occurrenceId: completed.snapshot.occurrenceId,
          completedAgentId: "codex",
        },
      }),
    ).toBe(false);
  });

  it("rejects unsolicited unkeyed/foreign PermissionRequest and Stop hooks from self-binding to uncorrelated local turns, including across same-session turn changes (I6)", () => {
    let clock = 30000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    const codexReady = screen([
      "──────────────────",
      "> Ask Codex to do anything",
      "? for shortcuts",
    ]);
    tracker.onScreenSnapshot(codexReady);

    const parseWire = (raw: Record<string, unknown>) => {
      const parsed = parseTerminalAgentProviderEvent(raw);
      expect(parsed).not.toBeNull();
      return parsed!;
    };

    // 1. Local keyboard submit with NO provider UserPromptSubmit (boundIncarnation === null, activeTurnKey === null)
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // Unkeyed PermissionRequest carrying stable occurrenceKey MUST NOT self-bind or emit Needs approval
    clock += 200;
    const unkeyedPerm = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "PermissionRequest",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: null,
        occurrenceKey: "occ-unkeyed-1",
      }),
    );
    expect(unkeyedPerm.snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(unkeyedPerm.actionableNotification).toBeNull();

    // Foreign-keyed PermissionRequest while activeTurnKey === null MUST NOT self-bind or emit
    clock += 100;
    const foreignPerm = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "PermissionRequest",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-foreign-1",
        occurrenceKey: "occ-foreign-1",
      }),
    );
    expect(foreignPerm.snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(foreignPerm.actionableNotification).toBeNull();

    // Delayed authenticated Stop with unbound foreign turnKey + identical old ready at +750ms MUST NOT confirm Done
    clock += 450;
    const foreignStop = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-foreign-1",
        occurrenceKey: "stop-foreign-1",
      }),
    );
    expect(foreignStop.snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(foreignStop.actionableNotification).toBeNull();

    const stillQuiet = tracker.onScreenSnapshot(codexReady);
    expect(stillQuiet.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(stillQuiet.actionableNotification).toBeNull();

    // 2. Positive matched Turn 1 on live incarnation inst-codex-a (echoed UserPromptSubmit > 1500ms after keyboard submit still attaches structurally!)
    clock += 1500; // +2250ms since keyboard submit
    const boundSubmit1 = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-1",
        occurrenceKey: "sub-1",
      }),
    );
    expect(boundSubmit1.snapshot).toMatchObject({ status: "working", turnActive: true });

    const matchedPerm1 = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "PermissionRequest",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-1",
        occurrenceKey: "occ-t1-1",
      }),
    );
    expect(matchedPerm1.snapshot.status).toBe("needs_approval");
    expect(matchedPerm1.actionableNotification?.kind).toBe("needs_approval");
    // Duplicate same occurrence produces no alert
    expect(
      tracker.onProviderEvent(
        parseWire({
          sessionId: "sess-codex-1",
          agentId: "codex",
          type: "PermissionRequest",
          agentInstanceKey: "inst-codex-a",
          providerSessionKey: "ps-codex-a",
          turnKey: "turn-1",
          occurrenceKey: "occ-t1-1",
        }),
      ).actionableNotification,
    ).toBeNull();

    clock += 100;
    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    clock += 200;
    tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-1",
        occurrenceKey: "stop-t1",
      }),
    );
    clock += 50;
    const done1 = tracker.onScreenSnapshot(codexReady);
    expect(done1.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(done1.actionableNotification?.kind).toBe("done");

    // 3. Same-session Turn 2 via keyboard submit (incarnation already bound, but activeTurnKey is null until Turn 2 submit hook arrives!)
    clock += 1; // Immediately (1ms later) — no timer suppression for distinct turns
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // Stale Turn 1, unkeyed, and foreign PermissionRequest/Stop MUST ALL be rejected while Turn 2 is unbound
    for (const staleOrForeign of [
      { type: "PermissionRequest", turnKey: "turn-1", occurrenceKey: "occ-stale" },
      { type: "PermissionRequest", turnKey: null, occurrenceKey: "occ-unkeyed-2" },
      { type: "PermissionRequest", turnKey: "turn-other", occurrenceKey: "occ-other" },
      { type: "Stop", turnKey: "turn-1", occurrenceKey: "stop-stale" },
      { type: "Stop", turnKey: "turn-other", occurrenceKey: "stop-other" },
    ] as const) {
      const res = tracker.onProviderEvent(
        parseWire({
          sessionId: "sess-codex-1",
          agentId: "codex",
          agentInstanceKey: "inst-codex-a",
          providerSessionKey: "ps-codex-a",
          ...staleOrForeign,
        }),
      );
      expect(res.snapshot).toMatchObject({ status: "working", turnActive: true });
      expect(res.actionableNotification).toBeNull();
    }
    clock += 750;
    expect(tracker.onScreenSnapshot(codexReady).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });

    // Now Turn 2's real UserPromptSubmit attaches turn-2; matched PermissionRequest + Stop + Ready complete Turn 2 ONCE
    tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-2",
        occurrenceKey: "sub-2",
      }),
    );
    const matchedPerm2 = tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "PermissionRequest",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-2",
        occurrenceKey: "occ-t2-1",
      }),
    );
    expect(matchedPerm2.snapshot.status).toBe("needs_approval");
    expect(matchedPerm2.actionableNotification?.kind).toBe("needs_approval");

    tracker.onRealSubmit("keyboard", { isWaitResponse: true });
    tracker.onProviderEvent(
      parseWire({
        sessionId: "sess-codex-1",
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "inst-codex-a",
        providerSessionKey: "ps-codex-a",
        turnKey: "turn-2",
        occurrenceKey: "stop-t2",
      }),
    );
    const done2 = tracker.onScreenSnapshot(codexReady);
    expect(done2.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(done2.actionableNotification?.kind).toBe("done");
    expect(done2.snapshot.occurrenceId).toBeGreaterThan(done1.snapshot.occurrenceId);
  });

  it("replays real codex-hookdone-0fgkZ7 timeline without false +944ms Done and emits exactly one Done across both Ready-before-Stop and Stop-before-Ready orders (I6)", () => {
    const t0 = 1796055110797;
    let clock = t0;
    const tracker = createAgentTurnTracker({ now: () => clock });
    const dispatchGuard = createNotificationDispatchGuard({ now: () => clock });
    const dispatchedDone: number[] = [];

    const recordTransition = (transition: ReturnType<typeof tracker.onScreenSnapshot>) => {
      if (transition.actionableNotification?.kind === "done") {
        const ok = dispatchGuard.shouldDispatch({
          paneId: "codex-hookdone",
          alreadyUnseen: dispatchedDone.length > 0,
          payload: {
            kind: "done",
            occurrenceId: transition.actionableNotification.occurrenceId,
            completedAgentId: transition.actionableNotification.agentId,
          },
        });
        if (ok) dispatchedDone.push(clock - t0);
      }
      return transition;
    };

    const codexPrepWorking = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Working (0s • esc to interrupt) · Running 1 hook",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexWorking = (sec: number) =>
      screen([
        "› Respond to this synthetic fixture prompt.",
        `• Working (${sec} s • esc to interrupt)`,
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace",
        "← for agents · ? for shortcuts",
      ]);
    const codexReady = screen([
      "› Respond to this synthetic fixture prompt.",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);

    tracker.onSessionStart();
    tracker.onAgentChanged("codex");
    tracker.onScreenSnapshot(codexReady);

    // +0ms: one human physical submit
    recordTransition(tracker.onRealSubmit("keyboard"));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +418ms: pre-hook/initial Working indicator with hook badge
    clock = t0 + 418;
    recordTransition(tracker.onScreenSnapshot(codexPrepWorking));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +883ms: correlated UserPromptSubmit binds live turnKey f3937a3d4a7d
    clock = t0 + 883;
    recordTransition(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "624aedf9282e",
        providerSessionKey: "ps-codex-0fgkZ7",
        turnKey: "f3937a3d4a7d",
        occurrenceKey: "sub-f3937a3d4a7d",
      }),
    );
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +944ms: transient pre-inference ready composer frame while model begins at +941ms
    // MUST NOT retire turnKey, MUST NOT emit false Done or notification!
    clock = t0 + 944;
    const at944 = recordTransition(tracker.onScreenSnapshot(codexReady));
    expect(at944.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(at944.actionableNotification).toBeNull();
    expect(dispatchedDone).toEqual([]);

    // +1199ms: Working again while model computes
    clock = t0 + 1199;
    recordTransition(tracker.onScreenSnapshot(codexWorking(1)));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // Intermediate second transient Ready -> Working inside the same bound turn BEFORE Stop
    clock = t0 + 4500;
    const midReady = recordTransition(tracker.onScreenSnapshot(codexReady));
    expect(midReady.snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(midReady.actionableNotification).toBeNull();

    clock = t0 + 5000;
    recordTransition(tracker.onScreenSnapshot(codexWorking(5)));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +9620ms: actual model finishes, screen shows ready composer 269ms BEFORE matching Stop
    clock = t0 + 9620;
    const at9620 = recordTransition(tracker.onScreenSnapshot(codexReady));
    expect(at9620.snapshot).toMatchObject({ status: "working", turnActive: true });
    expect(at9620.actionableNotification).toBeNull();
    expect(dispatchedDone).toEqual([]);

    // +9889ms: matching correlated Stop arrives -> confirms Done ONCE!
    clock = t0 + 9889;
    const at9889 = recordTransition(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "624aedf9282e",
        providerSessionKey: "ps-codex-0fgkZ7",
        turnKey: "f3937a3d4a7d",
        occurrenceKey: "stop-f3937a3d4a7d",
      }),
    );
    expect(at9889.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(at9889.actionableNotification?.kind).toBe("done");
    expect(dispatchedDone).toEqual([9889]);

    // Trailing ready redraw and duplicate Stop emit ZERO extra alerts
    clock = t0 + 10000;
    expect(recordTransition(tracker.onScreenSnapshot(codexReady)).actionableNotification).toBeNull();
    expect(
      recordTransition(
        tracker.onProviderEvent({
          agentId: "codex",
          type: "Stop",
          agentInstanceKey: "624aedf9282e",
          providerSessionKey: "ps-codex-0fgkZ7",
          turnKey: "f3937a3d4a7d",
          occurrenceKey: "stop-dup",
        }),
      ).actionableNotification,
    ).toBeNull();
    expect(dispatchedDone).toEqual([9889]);

    // Distinct second turn immediately afterward (+1ms) with Stop-before-Ready order produces Done #2!
    clock = t0 + 10001;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "624aedf9282e",
      providerSessionKey: "ps-codex-0fgkZ7",
      turnKey: "turn-second-2",
      occurrenceKey: "sub-2",
    });
    clock += 100;
    const stopFirst = recordTransition(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "624aedf9282e",
        providerSessionKey: "ps-codex-0fgkZ7",
        turnKey: "turn-second-2",
        occurrenceKey: "stop-2",
      }),
    );
    expect(stopFirst.snapshot.status).toBe("working");
    expect(stopFirst.actionableNotification).toBeNull();

    clock += 50;
    const readyAfterStop = recordTransition(tracker.onScreenSnapshot(codexReady));
    expect(readyAfterStop.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(readyAfterStop.actionableNotification?.kind).toBe("done");
    expect(dispatchedDone).toHaveLength(2);
  });

  it("distinguishes Codex pre-inference hook/preparation chrome from real model working chrome and ordinary prose (I6)", () => {
    // Combined same-row Working + Running [N] hook[s] variants (exact installed Codex 0.172 layout from lqyLlF)
    const combinedVariants = [
      "• Working (0s • esc to interrupt) · Running 1 hook",
      "• Working (0s • esc to interrupt)        Running 1 hook",
      "• Working (0s • esc to interrupt) • Running 2 hooks",
      "• Working (0s • esc to interrupt · Running 1 hook)",
      "• Working (0s • esc to interrupt) (Running UserPromptSubmit hook)",
      "Working (0s • esc to interrupt) · Running 1 hook",
      "• Running 1 hook (0s • esc to interrupt)",
    ];
    for (const statusRow of combinedVariants) {
      const classified = classifyLiveBottomWidget(
        "codex",
        screen([
          "› Respond to this synthetic fixture prompt.",
          statusRow,
          "› Ask Codex to do anything",
          "fixture default · ~\\workspace",
          "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
        ]),
      );
      expect(classified).toMatchObject({
        status: "working",
        reason: "Running",
        isPreparationWork: true,
      });
    }

    // Adjacent hook badge line paired with Working stripe
    for (const hookLine of ["  Running 1 hook", "└ Running 1 hook", "• Running UserPromptSubmit hook"]) {
      const classified = classifyLiveBottomWidget(
        "codex",
        screen([
          "› Respond to this synthetic fixture prompt.",
          "• Working (0s • esc to interrupt)",
          hookLine,
          "› Ask Codex to do anything",
          "fixture default · ~\\workspace",
          "← for agents · ? for shortcuts",
        ]),
      );
      expect(classified).toMatchObject({
        status: "working",
        reason: "Running",
        isPreparationWork: true,
      });
    }

    // Real model working stripe WITHOUT hook badge (from codex-done-2HCKXJ foreground-working.png)
    const realModelWorking = classifyLiveBottomWidget(
      "codex",
      screen([
        "› Respond to this synthetic fixture prompt.",
        "• Working (0s • esc to interrupt)",
        "› Ask Codex to do anything",
        "fixture default · ~\\workspace · Respond to this ...",
        "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
      ]),
    );
    expect(realModelWorking).toMatchObject({ status: "working", reason: "Running" });
    expect(realModelWorking?.isPreparationWork).toBeUndefined();

    // Negative: quoted / assistant prose mentioning "Running 1 hook" above the composer stays Idle
    for (const proseLine of [
      "• I checked Running 1 hook in the logs and resolved it.",
      "• Note: Running 1 hook while working (0s • esc to interrupt) is expected in tests.",
      "+ Running 1 hook",
    ]) {
      const classified = classifyLiveBottomWidget(
        "codex",
        screen([
          "› Respond to this synthetic fixture prompt.",
          proseLine,
          "› Ask Codex to do anything",
          "fixture default · ~\\workspace",
          "← for agents · ? for shortcuts",
        ]),
      );
      expect(classified).toMatchObject({ status: "idle", reason: "Ready" });
    }
  });

  it("replays real codex-hookdone-FOd4tc & lqyLlF pre-bind order (transient ready BEFORE UserPromptSubmit) with zero premature Done and exactly one post-model Done (I6)", () => {
    const t0 = 1796055532435;
    let clock = t0;
    const tracker = createAgentTurnTracker({ now: () => clock });
    const dispatchGuard = createNotificationDispatchGuard({ now: () => clock });
    const dispatchedDone: number[] = [];

    const record = (transition: ReturnType<typeof tracker.onScreenSnapshot>) => {
      if (transition.actionableNotification?.kind === "done") {
        const ok = dispatchGuard.shouldDispatch({
          paneId: "codex-hookdone-prebind",
          alreadyUnseen: dispatchedDone.length > 0,
          payload: {
            kind: "done",
            occurrenceId: transition.actionableNotification.occurrenceId,
            completedAgentId: transition.actionableNotification.agentId,
          },
        });
        if (ok) dispatchedDone.push(clock - t0);
      }
      return transition;
    };

    const hooksSetup = screen([
      "Hooks need review",
      "2 hooks are new or changed.",
      "Hooks can run outside the sandbox after you trust them.",
      "› 1. Review hooks",
      "  2. Trust all and continue",
      "  3. Continue without trusting (hooks won't run)",
      "enter confirm · esc skip",
    ]);
    const codexOldReady = screen([
      ">_ OpenAI Codex (v0.172.0)",
      "› Respond to this synthetic fixture prompt.",
      "› Ask Codex to do anything",
      "fixture default · ~\\AppData\\Local\\Temp\\oterm-agent-p1-04df72bf\\p3-gui\\codex-hookdone-FOd4tc\\workspace",
      "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
    ]);
    const codexHookPrepCombined = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Working (0s • esc to interrupt) · Running 1 hook",
      "› Ask Codex to do anything",
      "fixture default · ~\\AppData\\Local\\Temp\\oterm-agent-p1-04df72bf\\p3-gui\\codex-hookdone-FOd4tc\\workspace",
      "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
    ]);
    const codexHookPrepAdjacent = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Working (0s • esc to interrupt)",
      "  Running 1 hook",
      "› Ask Codex to do anything",
      "fixture default · ~\\AppData\\Local\\Temp\\oterm-agent-p1-04df72bf\\p3-gui\\codex-hookdone-FOd4tc\\workspace",
      "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
    ]);
    const codexModelWorking = (sec: number) =>
      screen([
        "› Respond to this synthetic fixture prompt.",
        `• Working (${sec}s • esc to interrupt)`,
        "› Ask Codex to do anything",
        "fixture default · ~\\AppData\\Local\\Temp\\oterm-agent-p1-04df72bf\\p3-gui\\codex-hookdone-FOd4tc\\workspace",
        "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
      ]);
    const codexFinishedReady = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Synthetic fixture reply completed.",
      "› Ask Codex to do anything",
      "fixture default · ~\\AppData\\Local\\Temp\\oterm-agent-p1-04df72bf\\p3-gui\\codex-hookdone-FOd4tc\\workspace",
      "← for agents · ? for shortcuts",
    ]);

    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    // Startup Hooks Trust chooser stays in setup gate and produces zero Done
    clock = t0 - 6100;
    const setup = record(tracker.onScreenSnapshot(hooksSetup));
    expect(setup.snapshot.status).toBe("needs_approval");
    clock = t0 - 2000;
    record(tracker.onRealSubmit("keyboard", { isWaitResponse: true }));
    clock = t0 - 1800;
    const postSetupReady = record(tracker.onScreenSnapshot(codexOldReady));
    expect(postSetupReady.snapshot).toMatchObject({ status: "idle", confirmedCompletion: false, turnActive: false });
    expect(dispatchedDone).toEqual([]);

    // +0ms: single human prompt submission
    clock = t0;
    record(tracker.onRealSubmit("keyboard"));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +419ms: pre-inference hook/preparation chrome (combined row + adjacent row) -> visual Working, NOT model work
    clock = t0 + 419;
    const prep1 = record(tracker.onScreenSnapshot(codexHookPrepCombined));
    expect(prep1.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    clock = t0 + 600;
    const prep2 = record(tracker.onScreenSnapshot(codexHookPrepAdjacent));
    expect(prep2.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

    // +940ms: transient pre-inference ready frame arrives 64ms BEFORE UserPromptSubmit (+1004ms)
    // MUST retain Working with ZERO premature Done and ZERO notification!
    clock = t0 + 940;
    const at940 = record(tracker.onScreenSnapshot(codexOldReady));
    expect(at940.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(at940.actionableNotification).toBeNull();
    expect(dispatchedDone).toEqual([]);

    // +1004ms: authenticated UserPromptSubmit reaches renderer and attaches turn f2f0f7b8cf6a cleanly
    clock = t0 + 1004;
    const at1004 = record(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "5343a6b59745",
        providerSessionKey: "ps-codex-FOd4tc",
        turnKey: "f2f0f7b8cf6a",
        occurrenceKey: "sub-f2f0f7b8cf6a",
      }),
    );
    expect(at1004.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(at1004.actionableNotification).toBeNull();

    // +1167ms: real model working stripe WITHOUT hook badge
    clock = t0 + 1167;
    record(tracker.onScreenSnapshot(codexModelWorking(1)));
    expect(tracker.snapshot()).toMatchObject({ status: "working", turnActive: true });

    // +9793ms: genuine post-model ready frame with fresh reply (model completed at +9585ms)
    // completes cleanly once; trailing matching Stop at +9962ms stays idempotent (zero duplicate Done!)
    clock = t0 + 9793;
    const at9793 = record(tracker.onScreenSnapshot(codexFinishedReady));
    expect(at9793.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(at9793.actionableNotification?.kind).toBe("done");
    expect(dispatchedDone).toEqual([9793]);

    // +9962ms: matching correlated Stop arrives afterward -> idempotent, zero duplicate Done
    clock = t0 + 9962;
    const at9962 = record(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "5343a6b59745",
        providerSessionKey: "ps-codex-FOd4tc",
        turnKey: "f2f0f7b8cf6a",
        occurrenceKey: "stop-f2f0f7b8cf6a",
      }),
    );
    expect(at9962.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(at9962.actionableNotification).toBeNull();
    expect(dispatchedDone).toEqual([9793]);

    // Also verify pre-bind protection when a plain 0s Working frame briefly flickers before the hook badge appears,
    // followed by bare Ready before Stop (waiting for Stop) and fresh reply on Turn 2
    clock = t0 + 11000;
    record(tracker.onRealSubmit("keyboard"));
    clock = t0 + 11200;
    record(tracker.onScreenSnapshot(codexModelWorking(0)));
    clock = t0 + 11400;
    record(tracker.onScreenSnapshot(codexHookPrepCombined));
    clock = t0 + 11900;
    const preBindReady2 = record(tracker.onScreenSnapshot(codexOldReady));
    expect(preBindReady2.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(preBindReady2.actionableNotification).toBeNull();
    clock = t0 + 11950;
    record(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "5343a6b59745",
        providerSessionKey: "ps-codex-FOd4tc",
        turnKey: "turn-prebind-2",
        occurrenceKey: "sub-prebind-2",
      }),
    );
    clock = t0 + 12300;
    record(tracker.onScreenSnapshot(codexModelWorking(1)));
    clock = t0 + 13000;
    // Identical stale Turn 1 reply still on screen before Turn 2 answers MUST stay Working!
    const staleTurn1Reply = record(tracker.onScreenSnapshot(codexFinishedReady));
    expect(staleTurn1Reply.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(staleTurn1Reply.actionableNotification).toBeNull();
    clock = t0 + 13100;
    const done2 = record(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "5343a6b59745",
        providerSessionKey: "ps-codex-FOd4tc",
        turnKey: "turn-prebind-2",
        occurrenceKey: "stop-prebind-2",
      }),
    );
    expect(done2.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(done2.actionableNotification?.kind).toBe("done");
  });

  it("preserves short no-hook Codex and Claude turns, never swallows a genuine subsequent UserPromptSubmit turn, handles startup/cancelled hook prep, and keeps Claude unkeyed-Stop fallback (I6)", () => {
    let clock = 40000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    const codexReady = screen(["──────────────────", "> Ask Codex to do anything", "? for shortcuts"]);
    const codexWorking = screen([
      "• Working (0s • esc to interrupt)",
      "──────────────────",
      "> Ask Codex to do anything",
      "? for shortcuts",
    ]);
    const codexHookPrep = screen([
      "• Working (0s • esc to interrupt) · Running 1 hook",
      "──────────────────",
      "> Ask Codex to do anything",
      "? for shortcuts",
    ]);

    // 0. Startup hook preparation without any user submit shows visual Working then settles to Idle without Done
    tracker.onScreenSnapshot(codexReady);
    clock += 50;
    const startupHook = tracker.onScreenSnapshot(codexHookPrep);
    expect(startupHook.snapshot).toMatchObject({ status: "working", turnActive: false, confirmedCompletion: false });
    clock += 200;
    const afterStartupHook = tracker.onScreenSnapshot(codexReady);
    expect(afterStartupHook.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: false });
    expect(afterStartupHook.actionableNotification).toBeNull();

    // 1. Short real no-hook Codex turn (200ms) holds across bare composer and completes ONCE on fresh reply
    clock += 100;
    tracker.onRealSubmit("keyboard");
    clock += 80;
    tracker.onScreenSnapshot(codexWorking);
    clock += 120;
    expect(tracker.onScreenSnapshot(codexReady).snapshot).toMatchObject({
      status: "working",
      confirmedCompletion: false,
      turnActive: true,
    });
    const codexFirstDoneFrame = screen([
      "• First short answer.",
      "─ Worked for 2s ─",
      "› ",
      "? for shortcuts · 98% context left",
    ]);
    const firstDone = tracker.onScreenSnapshot(codexFirstDoneFrame);
    expect(firstDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(firstDone.actionableNotification?.kind).toBe("done");

    // Repeated idle redraw stays idempotent
    clock += 80;
    expect(tracker.onScreenSnapshot(codexFirstDoneFrame).changed).toBe(false);

    // 2. A genuine subsequent provider-submitted turn (no local keyboard submit) MUST NOT be swallowed!
    clock += 500;
    const nextProviderSubmit = tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-subsequent",
      providerSessionKey: "ps-subsequent",
      turnKey: "turn-genuine-next",
      occurrenceKey: "sub-genuine-next",
    });
    expect(nextProviderSubmit.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    clock += 300;
    tracker.onScreenSnapshot(codexWorking);
    clock += 300;
    expect(tracker.onScreenSnapshot(codexReady).snapshot).toMatchObject({ status: "working", turnActive: true });
    clock += 100;
    const nextProviderDone = tracker.onProviderEvent({
      agentId: "codex",
      type: "Stop",
      agentInstanceKey: "inst-subsequent",
      providerSessionKey: "ps-subsequent",
      turnKey: "turn-genuine-next",
      occurrenceKey: "stop-genuine-next",
    });
    expect(nextProviderDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(nextProviderDone.actionableNotification?.kind).toBe("done");
    expect(nextProviderDone.snapshot.occurrenceId).toBeGreaterThan(firstDone.snapshot.occurrenceId);

    // Duplicate replay of already-completed turnKey is still rejected
    expect(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "UserPromptSubmit",
        agentInstanceKey: "inst-subsequent",
        providerSessionKey: "ps-subsequent",
        turnKey: "turn-genuine-next",
        occurrenceKey: "sub-genuine-next-dup",
      }).changed,
    ).toBe(false);

    // 3. Immediately (+1ms) a genuinely distinct second no-hook keyboard turn still produces Done #3!
    clock += 1;
    tracker.onRealSubmit("keyboard");
    tracker.onScreenSnapshot(codexWorking);
    const secondNoHookDone = tracker.onScreenSnapshot(
      screen([
        "• Second short answer.",
        "─ Worked for 1s ─",
        "› ",
        "? for shortcuts · 97% context left",
      ]),
    );
    expect(secondNoHookDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(secondNoHookDone.actionableNotification?.kind).toBe("done");
    expect(secondNoHookDone.snapshot.occurrenceId).toBeGreaterThan(nextProviderDone.snapshot.occurrenceId);

    // 4. Cancellation during pre-inference hook prep OR during a bound correlated turn clears to Idle without Done
    clock += 100;
    tracker.onRealSubmit("keyboard");
    tracker.onScreenSnapshot(codexHookPrep);
    tracker.onInterrupt();
    const afterPrepCancel = tracker.onScreenSnapshot(codexReady);
    expect(afterPrepCancel.snapshot).toMatchObject({ status: "idle", confirmedCompletion: false, turnActive: false });
    expect(afterPrepCancel.actionableNotification).toBeNull();

    clock += 100;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-subsequent",
      providerSessionKey: "ps-subsequent",
      turnKey: "turn-cancel-3",
      occurrenceKey: "sub-cancel-3",
    });
    tracker.onScreenSnapshot(codexWorking);
    tracker.onInterrupt();
    const afterCancel = tracker.onScreenSnapshot(codexReady);
    expect(afterCancel.snapshot).toMatchObject({ status: "idle", confirmedCompletion: false, turnActive: false });
    expect(afterCancel.actionableNotification).toBeNull();
    expect(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "inst-subsequent",
        providerSessionKey: "ps-subsequent",
        turnKey: "turn-cancel-3",
        occurrenceKey: "stop-cancel-3",
      }).actionableNotification,
    ).toBeNull();

    // 5. Real no-hook Claude short turn (from claude-done-cK24b5 layout) + Claude unkeyed-Stop fallback
    tracker.onAgentChanged(null);
    tracker.onAgentChanged("claude");
    const claudeWorking = screen([
      "* Transfiguring...",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "⏸ manual mode on · esc to interrupt · ← for agents",
    ]);
    const claudeCompleted = screen([
      "✻ Crunched for 4s",
      "────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────",
      "? for shortcuts",
    ]);
    tracker.onRealSubmit("keyboard");
    clock += 100;
    tracker.onScreenSnapshot(claudeWorking);
    clock += 200;
    const claudeNoHookDone = tracker.onScreenSnapshot(claudeCompleted);
    expect(claudeNoHookDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
    expect(claudeNoHookDone.actionableNotification?.kind).toBe("done");

    clock += 100;
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-claude-fb",
      providerSessionKey: "ps-claude-fb",
      turnKey: "prompt-fb-1",
      occurrenceKey: "sub-fb-1",
    });
    clock += 200;
    tracker.onScreenSnapshot(claudeWorking);
    clock += 4000;
    expect(tracker.onScreenSnapshot(claudeCompleted).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
    });
    clock += 100;
    const claudeFallbackDone = tracker.onProviderEvent({
      agentId: "claude",
      type: "Stop",
      agentInstanceKey: "inst-claude-fb",
      providerSessionKey: "ps-claude-fb",
      turnKey: null,
      occurrenceKey: null,
    });
    expect(claudeFallbackDone.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(claudeFallbackDone.actionableNotification?.kind).toBe("done");

    // Claude unkeyed Stop arriving BEFORE ready composer (after post-bind screen work) also completes once
    clock += 100;
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-claude-fb",
      providerSessionKey: "ps-claude-fb",
      turnKey: "prompt-fb-2",
      occurrenceKey: "sub-fb-2",
    });
    tracker.onScreenSnapshot(claudeWorking);
    expect(
      tracker.onProviderEvent({
        agentId: "claude",
        type: "Stop",
        agentInstanceKey: "inst-claude-fb",
        providerSessionKey: "ps-claude-fb",
        turnKey: null,
        occurrenceKey: null,
      }).snapshot.status,
    ).toBe("working");
    const claudeStopFirstDone = tracker.onScreenSnapshot(claudeCompleted);
    expect(claudeStopFirstDone.snapshot).toMatchObject({
      status: "idle",
      confirmedCompletion: true,
      turnActive: false,
    });
    expect(claudeStopFirstDone.actionableNotification?.kind).toBe("done");
  });

  it("completes bound optional UserPromptSubmit-without-Stop turns for Codex (Worked for Ns) and Claude (fresh reply) while holding bare/stale/quoted ready, preserving delayed submit work, ignoring bare OSC Stop-clearing, and blocking stale unkeyed Claude Stop across turns (I7)", () => {
    let clock = 50000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");

    const codexOldReady = screen([
      "› Respond to this synthetic fixture prompt.",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexHookPrep = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Working (0s • esc to interrupt) · Running hook",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexWorking = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Working (3s • esc to interrupt)",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexQuotedOnlyReady = screen([
      "› Respond to this synthetic fixture prompt.",
      "+ • Quoted diff bullet line",
      "arbitrary plain output without provider marker",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexSubmitOnlyDone1 = screen([
      "› Respond to this synthetic fixture prompt.",
      "• Synthetic fixture reply one.",
      "──────── Worked for 9s ────────",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexTurn2PromptEchoOnly = screen([
      "• Synthetic fixture reply one.",
      "──────── Worked for 9s ────────",
      "› Follow-up synthetic prompt two.",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);
    const codexSubmitOnlyDone2 = screen([
      "› Follow-up synthetic prompt two.",
      "• Synthetic fixture reply two.",
      "──────── Worked for 4s ────────",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ]);

    // 1. Codex Submit-only (codex-submit-only-6jh8ef): UserPromptSubmit bound, Stop absent
    tracker.onScreenSnapshot(codexOldReady);
    tracker.onRealSubmit("keyboard");
    clock += 418;
    tracker.onScreenSnapshot(codexHookPrep);
    clock += 557;
    tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "dca72aef2f3f",
      providerSessionKey: "ps-codex-submit-only",
      turnKey: "1c2fd5617f42",
      occurrenceKey: "sub-1",
    });
    // Preflight old composer stays Working
    clock += 60;
    expect(tracker.onScreenSnapshot(codexOldReady).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    // Real model work (no hook badge)
    clock += 1000;
    tracker.onScreenSnapshot(codexWorking);
    // Temporary bare Ready or quoted/plain non-provider lines during inference stay Working indefinitely
    clock += 2000;
    expect(tracker.onScreenSnapshot(codexOldReady).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    clock += 60_000;
    expect(tracker.onScreenSnapshot(codexQuotedOnlyReady).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    // Fresh provider reply + `Worked for 9s` anchored at ready composer completes ONCE without Stop!
    clock += 1000;
    const codexDone1 = tracker.onScreenSnapshot(codexSubmitOnlyDone1);
    expect(codexDone1.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(codexDone1.actionableNotification?.kind).toBe("done");

    // 2. Codex Turn 2 with delayed UserPromptSubmit arriving AFTER non-prep Working:
    //    must preserve actual semantic work evidence, ignore Turn 1 stale reply and Turn 2 prompt echo,
    //    then complete ONCE on Turn 2's own fresh reply + Worked for 4s!
    clock += 500;
    tracker.onRealSubmit("keyboard");
    clock += 300;
    tracker.onScreenSnapshot(codexWorking); // genuine non-prep work BEFORE delayed Submit!
    clock += 300;
    tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "dca72aef2f3f",
      providerSessionKey: "ps-codex-submit-only",
      turnKey: "turn-delayed-2",
      occurrenceKey: "sub-delayed-2",
    });
    // Identical Turn 1 reply still visible OR Turn 2 echoed prompt below Turn 1 reply BOTH stay Working!
    clock += 100;
    expect(tracker.onScreenSnapshot(codexSubmitOnlyDone1).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    clock += 100;
    expect(tracker.onScreenSnapshot(codexTurn2PromptEchoOnly).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    // Fresh Turn 2 reply completes immediately WITHOUT requiring another Working frame after delayed Submit!
    clock += 500;
    const codexDone2 = tracker.onScreenSnapshot(codexSubmitOnlyDone2);
    expect(codexDone2.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(codexDone2.actionableNotification?.kind).toBe("done");
    expect(codexDone2.snapshot.occurrenceId).toBeGreaterThan(codexDone1.snapshot.occurrenceId);

    // 3. Valid keyed Stop MUST NOT be cleared by bare low-trust OSC 9;4 progress or Stop-hook prep chrome,
    //    while genuine non-prep Working after POST_STOP_CONTINUE_MS still supports mid-run continuation.
    clock += 500;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "codex",
      type: "UserPromptSubmit",
      agentInstanceKey: "dca72aef2f3f",
      providerSessionKey: "ps-codex-submit-only",
      turnKey: "turn-stop-osc-3",
      occurrenceKey: "sub-3",
    });
    clock += 200;
    tracker.onScreenSnapshot(codexWorking);
    clock += 200;
    tracker.onProviderEvent({
      agentId: "codex",
      type: "Stop",
      agentInstanceKey: "dca72aef2f3f",
      providerSessionKey: "ps-codex-submit-only",
      turnKey: "turn-stop-osc-3",
      occurrenceKey: "stop-3",
    });
    // Bare OSC 9;4 progress + Stop-hook prep frame >300ms after Stop MUST NOT clear pendingStopCorrelated!
    clock += 500;
    tracker.onOscProgress(3);
    tracker.onScreenSnapshot(codexHookPrep);
    clock += 100;
    const stopSurvivedOsc = tracker.onScreenSnapshot(codexOldReady);
    expect(stopSurvivedOsc.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(stopSurvivedOsc.actionableNotification?.kind).toBe("done");

    // 4. Claude Submit-only + stale unkeyed Stop from Turn A MUST NOT release Turn B using Turn A evidence!
    tracker.onAgentChanged(null);
    tracker.onAgentChanged("claude");
    const claudeIdle = screen(["──────────────────", "❯ ", "? for shortcuts"]);
    const claudeWork = screen(["⠋ Working (4s • esc to interrupt)"]);
    const claudeReplyA = screen(["● Fixture response A completed.", "──────────────────", "❯ ", "? for shortcuts"]);
    const claudeReplyB = screen(["● Fixture response B completed.", "──────────────────", "❯ ", "? for shortcuts"]);

    tracker.onScreenSnapshot(claudeIdle);
    tracker.onRealSubmit("keyboard");
    clock += 250;
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-claude-i7",
      providerSessionKey: "ps-claude-i7",
      turnKey: "claude-turn-A",
      occurrenceKey: "sub-A",
    });
    clock += 750;
    tracker.onScreenSnapshot(claudeWork);
    // Bare Ready stays Working
    clock += 500;
    expect(tracker.onScreenSnapshot(claudeIdle).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    // Fresh reply A completes Turn A ONCE even with missing Stop!
    clock += 5000;
    const claudeDoneA = tracker.onScreenSnapshot(claudeReplyA);
    expect(claudeDoneA.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(claudeDoneA.actionableNotification?.kind).toBe("done");

    // Turn B starts BEFORE Turn A's delayed unkeyed Stop arrives
    clock += 100;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-claude-i7",
      providerSessionKey: "ps-claude-i7",
      turnKey: "claude-turn-B",
      occurrenceKey: "sub-B",
    });
    clock += 300;
    tracker.onScreenSnapshot(claudeWork);
    // Stale Turn A screen still visible + Turn A's delayed unkeyed Stop MUST NOT release Turn B!
    clock += 100;
    expect(tracker.onScreenSnapshot(claudeReplyA).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    const staleUnkeyedStopA = tracker.onProviderEvent({
      agentId: "claude",
      type: "Stop",
      agentInstanceKey: "inst-claude-i7",
      providerSessionKey: "ps-claude-i7",
      turnKey: null,
      occurrenceKey: null,
    });
    expect(staleUnkeyedStopA.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(staleUnkeyedStopA.actionableNotification).toBeNull();
    // Repeating stale Turn A reply after absorbed unkeyed Stop STILL stays Working!
    clock += 100;
    expect(tracker.onScreenSnapshot(claudeReplyA).snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    // Fresh Turn B reply completes Turn B ONCE!
    clock += 1000;
    const claudeDoneB = tracker.onScreenSnapshot(claudeReplyB);
    expect(claudeDoneB.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(claudeDoneB.actionableNotification?.kind).toBe("done");
    expect(claudeDoneB.snapshot.occurrenceId).toBeGreaterThan(claudeDoneA.snapshot.occurrenceId);
  });

  it("completes consecutive identical-reply bound turns (appended rows & scrolled baseY), distinct prompts with identical replies, wrapped multiline replies, and Stop-only final hook prep while rejecting resize/reposition-only (I8)", () => {
    let clock = 60000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("claude");

    const screenAt = (
      lines: string[],
      opts?: { baseY?: number; rows?: number; cols?: number },
    ): LiveScreenSnapshot => ({
      lines,
      baseY: opts?.baseY ?? 0,
      cursorY: Math.max(0, lines.length - 1),
      cursorX: 0,
      rows: opts?.rows ?? 24,
      cols: opts?.cols ?? 100,
      bufferType: "normal",
    });

    const claudeIdleLines = ["──────────────────", "❯ ", "? for shortcuts"];
    const claudeIdle = screenAt(claudeIdleLines);
    const claudeWork = screenAt(["⠋ Working (4s • esc to interrupt)"]);

    // 1. Two successive identical prompts + identical replies with distinct occurrenceKeys (non-scrolling growth)
    tracker.onScreenSnapshot(claudeIdle);
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-same-1",
      occurrenceKey: "occ-same-1",
    });
    tracker.onScreenSnapshot(claudeWork);
    const sameFirst = screenAt(["❯ Reply yes", "● Yes.", ...claudeIdleLines]);
    const doneSame1 = tracker.onScreenSnapshot(sameFirst);
    expect(doneSame1.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(doneSame1.actionableNotification?.kind).toBe("done");

    clock += 200;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-same-2",
      occurrenceKey: "occ-same-2",
    });
    tracker.onScreenSnapshot(claudeWork);
    // Negative: pure resize/reflow OR 1-row banner shift of Turn 1 MUST NOT complete Turn 2!
    expect(
      tracker.onScreenSnapshot(
        screenAt(["❯ Reply yes", "● Yes.", ...claudeIdleLines], { cols: 80 }),
      ).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(
      tracker.onScreenSnapshot(
        screenAt(["⚠ Notice", "❯ Reply yes", "● Yes.", ...claudeIdleLines]),
      ).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

    // Positive: genuinely appended second identical prompt + reply completes Turn 2 ONCE!
    const sameSecond = screenAt(["❯ Reply yes", "● Yes.", "❯ Reply yes", "● Yes.", ...claudeIdleLines]);
    const doneSame2 = tracker.onScreenSnapshot(sameSecond);
    expect(doneSame2.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(doneSame2.actionableNotification?.kind).toBe("done");

    // 2. Identical prompt + reply on a full scrolled viewport (same relative rows, baseY advances 10 -> 12)
    clock += 200;
    tracker.onScreenSnapshot(
      screenAt(["❯ Reply yes", "● Yes.", ...claudeIdleLines], { baseY: 10, rows: 8 }),
    );
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-scroll-3",
      occurrenceKey: "occ-scroll-3",
    });
    tracker.onScreenSnapshot(claudeWork);
    const doneScrolled = tracker.onScreenSnapshot(
      screenAt(["❯ Reply yes", "● Yes.", ...claudeIdleLines], { baseY: 12, rows: 8 }),
    );
    expect(doneScrolled.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(doneScrolled.actionableNotification?.kind).toBe("done");

    // 3. Distinct user prompts returning the exact same reply text (`● Done.`) + horizontal wrap resize rejection
    clock += 200;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-diffprompt-1",
      occurrenceKey: "occ-diffprompt-1",
    });
    tracker.onScreenSnapshot(claudeWork);
    const doneQ1 = tracker.onScreenSnapshot(
      screenAt(["❯ Question one", "● Done with all checks cleanly.", ...claudeIdleLines]),
    );
    expect(doneQ1.actionableNotification?.kind).toBe("done");

    clock += 200;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-diffprompt-2",
      occurrenceKey: "occ-diffprompt-2",
    });
    tracker.onScreenSnapshot(claudeWork);
    // Horizontal wrap reflow of Turn 1's old reply on narrower terminal MUST stay Working!
    expect(
      tracker.onScreenSnapshot(
        screenAt(["❯ Question one", "● Done with all", "  checks cleanly.", ...claudeIdleLines], {
          cols: 60,
        }),
      ).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    // Distinct Question two with identical reply text completes Turn 2 ONCE!
    const doneQ2 = tracker.onScreenSnapshot(
      screenAt(["❯ Question two", "● Done with all checks cleanly.", ...claudeIdleLines]),
    );
    expect(doneQ2.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(doneQ2.actionableNotification?.kind).toBe("done");

    // 4. Long wrapped multiline reply (>14 lines above composer) completes bound Submit-only turn,
    //    and late matching Stop afterward is an idempotent no-op!
    clock += 200;
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-long-5",
      occurrenceKey: "occ-long-5",
    });
    tracker.onScreenSnapshot(claudeWork);
    // Negative: 12 lines of plain unrelated output with no leading assistant marker stays Working!
    expect(
      tracker.onScreenSnapshot(
        screenAt([
          "❯ Include the details",
          ...Array.from({ length: 12 }, (_, i) => `${i + 1}. Plain stdout line`),
          ...claudeIdleLines,
        ]),
      ).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

    const longReply = screenAt([
      "❯ Include the details",
      "● Here are the details.",
      ...Array.from({ length: 10 }, (_, i) => `${i + 1}. More detailed text.`),
      ...claudeIdleLines,
    ]);
    clock += 30_000;
    const doneLong = tracker.onScreenSnapshot(longReply);
    expect(doneLong.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(doneLong.actionableNotification?.kind).toBe("done");
    // Late Stop after completion is a no-op
    expect(
      tracker.onProviderEvent({
        agentId: "claude",
        type: "Stop",
        agentInstanceKey: "inst-i8",
        providerSessionKey: "ps-i8",
        turnKey: "turn-long-5",
        occurrenceKey: "stop-long-5",
      }).actionableNotification,
    ).toBeNull();

    // Negative: blank-line reposition-only of a promptless reply (same baseY=0) MUST stay Working!
    clock += 200;
    tracker.onScreenSnapshot(screenAt(["● Standalone reply.", ...claudeIdleLines]));
    tracker.onRealSubmit("keyboard");
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-i8",
      providerSessionKey: "ps-i8",
      turnKey: "turn-reposition-6",
      occurrenceKey: "occ-reposition-6",
    });
    tracker.onScreenSnapshot(claudeWork);
    expect(
      tracker.onScreenSnapshot(screenAt(["", "", "● Standalone reply.", ...claudeIdleLines])).snapshot,
    ).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

    // 5. Codex Stop-only hook configuration: final Stop-hook prep after substantive model work + reply
    //    MUST NOT erase prior substantive model work!
    tracker.onAgentChanged(null);
    tracker.onAgentChanged("codex");
    const codexIdleLines = [
      "› Respond to this synthetic fixture prompt.",
      "› Ask Codex to do anything",
      "fixture default · ~\\workspace",
      "← for agents · ? for shortcuts",
    ];
    tracker.onScreenSnapshot(screenAt(codexIdleLines));
    tracker.onRealSubmit("keyboard");
    tracker.onScreenSnapshot(
      screenAt([codexIdleLines[0]!, "• Working (4s • esc to interrupt)", ...codexIdleLines.slice(1)]),
    );
    const finalPrep = tracker.onScreenSnapshot(
      screenAt([
        codexIdleLines[0]!,
        "• Synthetic answer.",
        "• Working (9s • esc to interrupt) · Running 1 hook",
        ...codexIdleLines.slice(1),
      ]),
    );
    expect(finalPrep.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    // Unbound Stop stays rejected
    expect(
      tracker.onProviderEvent({
        agentId: "codex",
        type: "Stop",
        agentInstanceKey: "inst-codex-stoponly",
        providerSessionKey: "ps-codex-stoponly",
        turnKey: "turn-unbound",
        occurrenceKey: "stop-unbound",
      }).actionableNotification,
    ).toBeNull();
    clock += 30_000;
    const stopOnlyDone = tracker.onScreenSnapshot(
      screenAt([codexIdleLines[0]!, "• Synthetic answer.", ...codexIdleLines.slice(1)]),
    );
    expect(stopOnlyDone.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(stopOnlyDone.actionableNotification?.kind).toBe("done");
  });

  it("rejects resize-clipped/expanded/reflowed old replies in real @xterm/xterm while completing genuinely appended post-resize replies and preserving focus/minimized controls (I8 resize fix)", async () => {
    const oldTranscript = [
      "❯ Old request",
      "● Old reply, part one.",
      "  First wrapped paragraph",
      "● Old reply, part two.",
      "  Previously completed.",
      "─────────────────────────",
      "❯ ",
      "? for shortcuts",
    ];
    const newTranscript = [
      "❯ New request",
      "● A genuinely fresh reply.",
      "─────────────────────",
      "❯ ",
      "? for shortcuts",
    ];
    const setCurrentLine = (text: string) => `\r\x1b[2K${text}`;
    const write = (xterm: Terminal, input: string) =>
      new Promise<void>((resolve) => xterm.write(input, resolve));

    async function runXtermScenario(opts: {
      initialCols?: number;
      initialRows?: number;
      resizeCols?: number;
      resizeRows?: number;
      resizeBeforeSubmit?: boolean;
      writeNewReply?: boolean;
    }) {
      const xterm = new Terminal({
        allowProposedApi: true,
        rows: opts.initialRows ?? 12,
        cols: opts.initialCols ?? 100,
      });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");

      const inspect = () => {
        const snap = captureXtermLiveBottomScreen(xterm);
        const classified = classifyLiveBottomWidget("claude", snap);
        const transition = tracker.onScreenSnapshot(snap);
        return { classified, transition };
      };

      try {
        await write(xterm, oldTranscript.join("\r\n"));
        inspect();
        if (opts.resizeBeforeSubmit) {
          xterm.resize(opts.resizeCols ?? 100, opts.resizeRows ?? 5);
          inspect();
        }

        tracker.onRealSubmit("keyboard");
        tracker.onProviderEvent({
          agentId: "claude",
          type: "UserPromptSubmit",
          agentInstanceKey: "xterm-resize-inst",
          providerSessionKey: "xterm-resize-session",
          turnKey: "turn-after-resize",
          occurrenceKey: "occ-after-resize",
        });

        await write(xterm, setCurrentLine("⠋ Working (4s • esc to interrupt)"));
        expect(inspect().classified?.status).toBe("working");

        if (!opts.resizeBeforeSubmit) {
          xterm.resize(opts.resizeCols ?? 100, opts.resizeRows ?? 5);
        }

        if (opts.writeNewReply) {
          await write(xterm, `\r\n${newTranscript.join("\r\n")}`);
        } else {
          await write(xterm, setCurrentLine("? for shortcuts"));
        }

        const final = inspect();
        expect(final.classified?.status).toBe("idle");
        return final.transition;
      } finally {
        xterm.dispose();
      }
    }

    // 1. Mid-turn vertical shrink (100x12 -> 100x5) clips old prompt & part 1 -> MUST stay Working (no false Done!)
    const clippedStale = await runXtermScenario({ resizeRows: 5, writeNewReply: false });
    expect(clippedStale.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(clippedStale.actionableNotification).toBeNull();

    // 2. Genuinely new prompt + reply appended after mid-turn vertical shrink -> completes Done ONCE
    const freshAfterResize = await runXtermScenario({ resizeRows: 5, writeNewReply: true });
    expect(freshAfterResize.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(freshAfterResize.actionableNotification?.kind).toBe("done");

    // 3. Genuine new prompt + reply after old screen was already resampled at smaller 100x5 geometry -> completes Done ONCE
    const resampledFresh = await runXtermScenario({
      resizeBeforeSubmit: true,
      resizeRows: 5,
      writeNewReply: true,
    });
    expect(resampledFresh.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(resampledFresh.actionableNotification?.kind).toBe("done");

    // 4. Old clipped viewport sampled at 100x5 before submit with no new reply -> stays Working
    const resampledStale = await runXtermScenario({
      resizeBeforeSubmit: true,
      resizeRows: 5,
      writeNewReply: false,
    });
    expect(resampledStale.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(resampledStale.actionableNotification).toBeNull();

    // 5. Vertical expand mid-turn (100x5 -> 100x12) unclipping older lines of the same reply -> stays Working
    const expandedUnclip = await runXtermScenario({
      initialRows: 5,
      resizeRows: 12,
      writeNewReply: false,
    });
    expect(expandedUnclip.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(expandedUnclip.actionableNotification).toBeNull();

    // 6. Horizontal + vertical shrink (100x12 -> 60x5): stale redraw stays Working, genuine appended reply completes Done ONCE
    const horizShrinkStale = await runXtermScenario({
      resizeCols: 60,
      resizeRows: 5,
      writeNewReply: false,
    });
    expect(horizShrinkStale.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
    expect(horizShrinkStale.actionableNotification).toBeNull();

    const horizShrinkFresh = await runXtermScenario({
      resizeCols: 60,
      resizeRows: 5,
      writeNewReply: true,
    });
    expect(horizShrinkFresh.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(horizShrinkFresh.actionableNotification?.kind).toBe("done");

    // Focus/minimized visibility control: minimized/unfocused pane marks unseen Done, truly visible does not
    const minimizedCtx = { paneActive: true, tabActive: true, terminalSurfaceVisible: true, windowFocused: false, windowVisible: false };
    const focusedCtx = { paneActive: true, tabActive: true, terminalSurfaceVisible: true, windowFocused: true, windowVisible: true };
    expect(shouldMarkUnseenFromActionableAgent(minimizedCtx)).toBe(true);
    expect(shouldMarkUnseenFromActionableAgent(focusedCtx)).toBe(false);
    expect(
      displayAgentStatus(freshAfterResize.snapshot.status, isPaneTrulyVisible(minimizedCtx), freshAfterResize.snapshot.confirmedCompletion),
    ).toBe("done");
  });

  it("uses normal-buffer xterm marker provenance and logical-line isWrapped reconstruction across width shrink, grow, round-trip, soft wraps (mid-word/spaces/CJK/wrapped glyphs), saturated ring-buffer shrink, identical appends, marker disposal, buffer replacement, and alternate screen (I10)", async () => {
    const setCurrentLine = (text: string) => `\r\x1b[2K${text}`;
    const write = (xterm: Terminal, input: string) =>
      new Promise<void>((resolve) => xterm.write(input, resolve));

    const wideTranscript = [
      "Earlier transcript".padEnd(89, "x"),
      "Earlier transcript".padEnd(89, "y"),
      "Earlier transcript".padEnd(89, "z"),
      "❯ Old request asked a sufficiently long question to wrap at the resized width.",
      "● Old reply included ThisIsOneDeliberatelyLongUnbrokenWordForVisualWrap.",
      "  First wrapped paragraph  with   double spaces and 中文边界测试内容。",
      "● Old reply, part two.",
      "  Previously completed.",
      "─────────────────────────",
      "❯ ",
      "? for shortcuts",
    ];
    const freshTranscript = [
      "❯ New request",
      "● A genuinely fresh reply.",
      "─────────────────────",
      "❯ ",
      "? for shortcuts",
    ];

    const startBoundTurn = (tracker: ReturnType<typeof createAgentTurnTracker>, suffix: string) => {
      tracker.onRealSubmit("keyboard");
      tracker.onProviderEvent({
        agentId: "claude",
        type: "UserPromptSubmit",
        agentInstanceKey: "i10-inst",
        providerSessionKey: "i10-session",
        turnKey: `i10-turn-${suffix}`,
        occurrenceKey: `i10-occ-${suffix}`,
      });
    };

    // 1. Width shrink (100 -> 29), repeated stale redraws, round-trip (100 -> 29 -> 100), and width grow (29 -> 100)
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      const inspect = () => {
        const snap = captureXtermLiveBottomScreen(xterm);
        const classified = classifyLiveBottomWidget("claude", snap);
        const transition = tracker.onScreenSnapshot(snap);
        return { snap, classified, transition };
      };
      try {
        await write(xterm, wideTranscript.join("\r\n"));
        const initialEvidence = inspect().classified?.completionEvidence;
        expect(initialEvidence).toBeTruthy();

        startBoundTurn(tracker, "shrink");
        await write(xterm, setCurrentLine("⠋ Working (4s • esc to stop)"));
        expect(inspect().classified?.status).toBe("working");

        // Mid-turn width shrink splits prompt, unbroken word, double spaces, and CJK across rows.
        xterm.resize(29, 24);
        await write(xterm, setCurrentLine("? for shortcuts"));
        const staleShrink = inspect();
        expect(staleShrink.classified?.status).toBe("idle");
        // Canonical logical-line digests remain invariant across mid-word/double-space/CJK soft wraps.
        expect(staleShrink.classified?.completionEvidence?.promptHash).toBe(initialEvidence?.promptHash);
        expect(staleShrink.classified?.completionEvidence?.replyHash).toBe(initialEvidence?.replyHash);
        expect(staleShrink.transition.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(staleShrink.transition.actionableNotification).toBeNull();

        // Repeated stale redraws and round-trip back to 100 cols still stay Working.
        expect(inspect().transition.snapshot.status).toBe("working");
        xterm.resize(100, 24);
        expect(inspect().transition.snapshot.status).toBe("working");

        // Width shrink again, then genuine appended reply completes Done ONCE.
        xterm.resize(29, 24);
        await write(xterm, `\r\n${freshTranscript.join("\r\n")}`);
        const doneAfterShrink = inspect();
        expect(doneAfterShrink.transition.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneAfterShrink.transition.actionableNotification?.kind).toBe("done");

        // Turn 2 starting at narrow width 29 -> mid-turn width GROW (29 -> 100)
        startBoundTurn(tracker, "grow");
        await write(xterm, setCurrentLine("⠋ Working (2s • esc to stop)"));
        expect(inspect().classified?.status).toBe("working");
        xterm.resize(100, 24);
        await write(xterm, setCurrentLine("? for shortcuts"));
        expect(inspect().transition.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        // Identical appended prompt + reply after width grow completes Done ONCE via live marker!
        await write(xterm, `\r\n${freshTranscript.join("\r\n")}`);
        const doneIdenticalAfterGrow = inspect();
        expect(doneIdenticalAfterGrow.transition.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneIdenticalAfterGrow.transition.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }

    // 2. Saturated ring-buffer _reflowSmaller overflow guard (xterm 6 marker shifts too early on capacity shrink)
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 10, cols: 60, scrollback: 5 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm));
      try {
        for (let i = 0; i < 8; i += 1) {
          await write(xterm, `hist-${i} ${"x".repeat(45)}\r\n`);
        }
        const turnLines = ["❯ Old prompt", "● Old reply text.", "────", "❯ ", "? for shortcuts"];
        await write(xterm, turnLines.join("\r\n"));
        inspect();

        // Independently verify xterm 6's raw pre-reflow marker shifts too early on this exact shrink.
        const activeBuf = xterm.buffer.active;
        let oldReplyRow = -1;
        for (let y = activeBuf.baseY; y < activeBuf.length; y += 1) {
          if (activeBuf.getLine(y)?.translateToString(true).includes("● Old reply text.")) {
            oldReplyRow = y;
          }
        }
        const rawProbeMarker = xterm.registerMarker(oldReplyRow - activeBuf.baseY - activeBuf.cursorY);

        startBoundTurn(tracker, "sat-shrink");
        await write(xterm, setCurrentLine("⠋ Working (3s • esc to stop)"));
        expect(inspect().snapshot.status).toBe("working");

        xterm.resize(20, 10);
        let postShrinkReplyRow = -1;
        for (let y = activeBuf.baseY; y < activeBuf.length; y += 1) {
          if (activeBuf.getLine(y)?.translateToString(true).includes("● Old reply text.")) {
            postShrinkReplyRow = y;
          }
        }
        // Raw xterm marker landed strictly earlier than the actual old reply row; tracker MUST NOT false-Done!
        expect(rawProbeMarker.line).toBeLessThan(postShrinkReplyRow);
        rawProbeMarker.dispose();

        await write(xterm, setCurrentLine("? for shortcuts"));
        const staleAtCapacity = inspect();
        expect(staleAtCapacity.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(staleAtCapacity.actionableNotification).toBeNull();

        // Growing back after saturated shrink still keeps unchanged old reply Working.
        xterm.resize(60, 10);
        expect(inspect().snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        // Genuinely appended IDENTICAL prompt + reply at saturated scrollback completes Done ONCE!
        await write(xterm, `\r\n${turnLines.join("\r\n")}`);
        const identicalAtSaturation = inspect();
        expect(identicalAtSaturation.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(identicalAtSaturation.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }

    // 3. Saturated shrink + clipped prompt (rows=4, scrollback=6): stale Working, shrink->submit->expand round-trip Working, fresh append Done
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 12, cols: 100, scrollback: 6 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm));
      try {
        await write(xterm, wideTranscript.join("\r\n"));
        inspect();
        // Pre-submit shrink clips off old bullet completely; expanding mid-turn MUST NOT unclip as a new reply!
        xterm.resize(29, 4);
        inspect();
        startBoundTurn(tracker, "clip-roundtrip");
        await write(xterm, setCurrentLine("⠋ Working (3s • esc to stop)"));
        expect(inspect().snapshot.status).toBe("working");
        xterm.resize(100, 12);
        await write(xterm, setCurrentLine("? for shortcuts"));
        expect(inspect().snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        // Shrink back to 29x4 and append a genuinely fresh reply whose prompt scrolls above baseY -> Done ONCE!
        xterm.resize(29, 4);
        await write(xterm, `\r\n${freshTranscript.join("\r\n")}`);
        const doneClippedFresh = inspect();
        expect(doneClippedFresh.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneClippedFresh.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }

    // 4. Soft-wrapped continuation starting with a bullet/prompt glyph (`● ` / `❯ `) NEVER impersonates a new reply or prompt
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 5, cols: 20 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      try {
        // Exactly 20 columns before `● fake reply` so `● fake reply` starts at column 0 of a wrapped row!
        await write(
          xterm,
          [
            "Plain prose padded..",
            "12345678901234567890● fake reply text",
            "────────────────────",
            "❯ ",
            "? for shortcuts",
          ].join("\r\n"),
        );
        // 4a. Unclipped: wrapped continuation merges onto logical line 0 -> NOT a reply bullet!
        const unclippedSnap = captureXtermLiveBottomScreen(xterm);
        expect(unclippedSnap.wrappedLines?.[1]).toBe(true);
        expect(unclippedSnap.lines[1]?.startsWith("● fake reply")).toBe(true);
        const unclippedClassified = classifyLiveBottomWidget("claude", unclippedSnap);
        expect(unclippedClassified?.status).toBe("idle");
        expect(unclippedClassified?.completionEvidence).toBeUndefined();

        // 4b. Clipped at baseY (rows=4): row 0 of live viewport is the wrapped continuation (`isWrapped: true`)!
        xterm.resize(20, 4);
        const clippedSnap = captureXtermLiveBottomScreen(xterm);
        expect(clippedSnap.wrappedLines?.[0]).toBe(true);
        expect(clippedSnap.lines[0]?.startsWith("● fake reply")).toBe(true);
        const clippedClassified = classifyLiveBottomWidget("claude", clippedSnap);
        expect(clippedClassified?.status).toBe("idle");
        expect(clippedClassified?.completionEvidence).toBeUndefined();
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }

    // 5. Mid-stream resize (new reply already streaming above Working before resize) completes cleanly
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm));
      try {
        await write(xterm, wideTranscript.join("\r\n"));
        inspect();
        startBoundTurn(tracker, "midstream");
        await write(
          xterm,
          `\r\n${["❯ New midstream prompt", "● Streaming answer before resize.", "─────────────────────", "❯ ", "⠋ Working (2s • esc to stop)"].join("\r\n")}`,
        );
        expect(inspect().snapshot.status).toBe("working");
        xterm.resize(29, 24);
        await write(xterm, setCurrentLine("? for shortcuts"));
        const doneMidstream = inspect();
        expect(doneMidstream.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneMidstream.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }

    // 6. CSI 2J marker disposal after resize, terminal/buffer replacement, and explicit marker disposal on session end
    {
      const xterm1 = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const xterm2 = new Terminal({ allowProposedApi: true, rows: 24, cols: 29 });
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      try {
        await write(xterm1, wideTranscript.join("\r\n"));
        tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm1));
        expect(xterm1.markers.length).toBe(1);

        startBoundTurn(tracker, "csi2j");
        await write(xterm1, setCurrentLine("⠋ Working (2s • esc to stop)"));
        tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm1));
        xterm1.resize(29, 24);

        // CSI 2J wipes normal screen & disposes xterm markers; redrawing old reply MUST stay Working!
        await write(xterm1, `\x1b[2J\x1b[H${wideTranscript.join("\r\n")}`);
        expect(xterm1.markers.length).toBe(0); // baseline marker was disposed by CSI 2J
        const staleAfterClear = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm1));
        expect(xterm1.markers.length).toBe(1); // only new idleAnchor marker retained
        expect(staleAfterClear.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        // Redrawing genuinely new prompt+reply after CSI 2J completes Done ONCE via projected same-size baseline!
        await write(xterm1, `\x1b[2J\x1b[H${freshTranscript.join("\r\n")}`);
        const doneAfterClear = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm1));
        expect(doneAfterClear.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneAfterClear.actionableNotification?.kind).toBe("done");

        // Replacing terminal with a different-width terminal never uses prior coordinates for proof.
        startBoundTurn(tracker, "replace-term");
        await write(xterm1, setCurrentLine("⠋ Working (2s • esc to stop)"));
        tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm1));
        await write(xterm2, freshTranscript.join("\r\n"));
        const replacedWidthBlocked = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm2));
        expect(replacedWidthBlocked.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        // Session end / dispose cleans up all live markers (zero leaks).
        tracker.onSessionEnd();
        expect(xterm1.markers.length).toBe(0);
        expect(xterm2.markers.length).toBe(0);
      } finally {
        tracker.dispose();
        xterm1.dispose();
        xterm2.dispose();
      }
    }

    // 7. Alternate screen buffer: never registers markers while active, rejects truncated stale redraws, completes distinct fresh reply, and survives normal -> alt -> resize -> normal
    {
      const xterm = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const registerSpy = vi.spyOn(xterm, "registerMarker");
      const tracker = createAgentTurnTracker({ now: () => 60000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("claude");
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm));
      try {
        // Enter alternate buffer
        await write(xterm, `\x1b[?1049h${wideTranscript.join("\r\n")}`);
        expect(xterm.buffer.active.type).toBe("alternate");
        inspect();
        expect(registerSpy).not.toHaveBeenCalled();

        startBoundTurn(tracker, "alt");
        await write(xterm, setCurrentLine("⠋ Working (2s • esc to stop)"));
        expect(inspect().snapshot.status).toBe("working");
        xterm.resize(29, 24);
        await write(xterm, setCurrentLine("? for shortcuts"));
        // Truncated old alt-buffer lines MUST stay Working!
        expect(inspect().snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(registerSpy).not.toHaveBeenCalled();

        // Genuinely distinct new prompt + reply rendered in alt buffer completes Done ONCE!
        await write(xterm, `\x1b[2J\x1b[H${freshTranscript.join("\r\n")}`);
        const doneAlt = inspect();
        expect(doneAlt.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneAlt.actionableNotification?.kind).toBe("done");
        expect(registerSpy).not.toHaveBeenCalled();

        // Exit back to normal buffer, run normal -> alt -> resize -> normal round-trip
        await write(xterm, `\x1b[?1049l\x1b[2J\x1b[H${wideTranscript.join("\r\n")}`);
        xterm.resize(100, 24);
        await write(xterm, `\x1b[2J\x1b[H${wideTranscript.join("\r\n")}`);
        inspect();
        expect(registerSpy).toHaveBeenCalled();

        startBoundTurn(tracker, "normal-via-alt");
        await write(xterm, setCurrentLine("⠋ Working (2s • esc to stop)"));
        expect(inspect().snapshot.status).toBe("working");
        await write(xterm, "\x1b[?1049hModal screen\r\n");
        xterm.resize(29, 24);
        await write(xterm, "\x1b[?1049l");
        await write(xterm, setCurrentLine("? for shortcuts"));
        expect(inspect().snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });

        await write(xterm, `\r\n${freshTranscript.join("\r\n")}`);
        const doneAfterAltReturn = inspect();
        expect(doneAfterAltReturn.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(doneAfterAltReturn.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }
  });

  it("holds unbound active turns across transient bare/stale Ready redraws and ignores low-trust OSC 9;4 from idle/wait/blocked states (R2-01, R2-04)", () => {
    let clock = 70000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("claude");

    const priorDoneFrame = screen([
      "❯ first prompt",
      "● First reply.",
      "✻ Crunched for 3s",
      "──────────────────",
      "❯ ",
      "? for shortcuts",
    ]);
    const freshDoneFrame = screen([
      "❯ second prompt",
      "● Second reply.",
      "✻ Crunched for 5s",
      "──────────────────",
      "❯ ",
      "? for shortcuts",
    ]);

    // R2-04: OSC 9;4 progress from unknown or idle NEVER starts a turn or flips to working
    expect(tracker.onOscProgress(1).snapshot).toMatchObject({ status: "unknown", turnActive: false });
    expect(tracker.onOscProgress(3).snapshot).toMatchObject({ status: "unknown", turnActive: false });
    expect(tracker.onScreenSnapshot(priorDoneFrame).snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: false,
    });
    expect(tracker.onOscProgress(1).snapshot).toMatchObject({ status: "idle", turnActive: false });
    expect(tracker.onOscProgress(3).snapshot).toMatchObject({ status: "idle", turnActive: false });

    // R2-01: Unbound turn: Working -> transient bare composer -> stale prior reply -> Working -> fresh reply
    tracker.onRealSubmit("keyboard");
    clock += 200;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    clock += 250;
    const bareMidTurn = tracker.onScreenSnapshot(IDLE_COMPOSER);
    expect(bareMidTurn.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(bareMidTurn.actionableNotification).toBeNull();
    clock += 250;
    const stalePriorFrame = tracker.onScreenSnapshot(priorDoneFrame);
    expect(stalePriorFrame.snapshot).toMatchObject({
      status: "working",
      turnActive: true,
      confirmedCompletion: false,
    });
    expect(stalePriorFrame.actionableNotification).toBeNull();
    clock += 300;
    expect(tracker.onScreenSnapshot(WORKING_BAR).snapshot.status).toBe("working");
    clock += 600;
    const genuineDone = tracker.onScreenSnapshot(freshDoneFrame);
    expect(genuineDone.snapshot).toMatchObject({
      status: "idle",
      turnActive: false,
      confirmedCompletion: true,
    });
    expect(genuineDone.actionableNotification?.kind).toBe("done");

    // R2-04: OSC 9;4 NEVER overwrites unanswered provider PermissionRequest or screen wait/blocked states even past grace window
    clock += 500;
    tracker.onProviderEvent({
      agentId: "claude",
      type: "UserPromptSubmit",
      agentInstanceKey: "inst-r204",
      providerSessionKey: "ps-r204",
      turnKey: "turn-r204",
      occurrenceKey: "sub-r204",
    });
    const perm = tracker.onProviderEvent({
      agentId: "claude",
      type: "PermissionRequest",
      agentInstanceKey: "inst-r204",
      providerSessionKey: "ps-r204",
      turnKey: "turn-r204",
      occurrenceKey: "perm-r204",
      reason: "command",
    });
    expect(perm.snapshot.status).toBe("needs_approval");
    clock += 1000; // Past POST_PROVIDER_WAIT_GRACE_MS (450ms)
    expect(tracker.onOscProgress(1).snapshot.status).toBe("needs_approval");
    expect(tracker.onOscProgress(3).snapshot.status).toBe("needs_approval");

    // Screen-detected needs_input and blocked also survive arbitrary OSC 9;4
    clock += 500;
    tracker.onInterrupt();
    tracker.onScreenSnapshot(IDLE_COMPOSER);
    tracker.onRealSubmit("keyboard");
    expect(
      tracker.onScreenSnapshot(
        screen([
          "Question 1/1: Select mode",
          "❯ 1. Safe",
          "  2. Fast",
          "Enter to select · ↑/↓ to navigate",
        ]),
      ).snapshot.status,
    ).toBe("needs_input");
    clock += 2000;
    expect(tracker.onOscProgress(1).snapshot.status).toBe("needs_input");
    expect(tracker.onOscProgress(3).snapshot.status).toBe("needs_input");

    expect(
      tracker.onScreenSnapshot(
        screen([
          "❯ run tests",
          "■ Quota exceeded. Check your plan.",
          "──────────────────",
          "❯ ",
          "? for shortcuts",
        ]),
      ).snapshot.status,
    ).toBe("blocked");
    clock += 2000;
    expect(tracker.onOscProgress(1).snapshot.status).toBe("blocked");
    expect(tracker.onOscProgress(3).snapshot.status).toBe("blocked");
  });

  it("preserves full-width composer rule boundaries under real @xterm/xterm soft wraps and recognizes Claude U+002A active spinner narrowly (R2-10, R2-11)", async () => {
    const write = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    async function captureClassification(cols: number, payload: string) {
      const term = new Terminal({ allowProposedApi: true, rows: 16, cols });
      try {
        await write(term, payload);
        const snap = captureXtermLiveBottomScreen(term);
        return { snap, classified: classifyLiveBottomWidget("claude", snap) };
      } finally {
        term.dispose();
      }
    }

    // 1. 80-col startup ready: both hard-terminated and ConPTY auto-wrapped full-width `─` rules classify Idle
    const rule80 = "─".repeat(80);
    const hardStartup80 = await captureClassification(
      80,
      `${rule80}\r\n> \r\n${rule80}\r\n  ? for shortcuts`,
    );
    const softStartup80 = await captureClassification(
      80,
      `${rule80}> \r\n${rule80}  ? for shortcuts`,
    );
    expect(softStartup80.snap.wrappedLines?.[1]).toBe(true);
    expect(softStartup80.snap.wrappedLines?.[3]).toBe(true);
    expect(hardStartup80.classified?.status).toBe("idle");
    expect(softStartup80.classified?.status).toBe("idle");

    // 2. 119-col full 2x3 + bare-spinner counterfactual matrix (R2-codex-amend.json)
    const rule119 = "─".repeat(119);
    const workingCases: Array<[string, string]> = [
      ["hard-002A", `> explain\r\n* Caramelizing…\r\n${rule119}\r\n> \r\n${rule119}\r\n  ⏸ manual mode · esc to interrupt`],
      ["hard-273B", `> explain\r\n✻ Caramelizing…\r\n${rule119}\r\n> \r\n${rule119}\r\n  ⏸ manual mode · esc to interrupt`],
      ["hard-none", `> explain\r\n${rule119}\r\n> \r\n${rule119}\r\n  ⏸ manual mode · esc to interrupt`],
      ["soft-002A", `> explain\r\n* Caramelizing…\r\n${rule119}> \r\n${rule119}  ⏸ manual mode · esc to interrupt`],
      ["soft-273B", `> explain\r\n✻ Caramelizing…\r\n${rule119}> \r\n${rule119}  ⏸ manual mode · esc to interrupt`],
      ["soft-none", `> explain\r\n${rule119}> \r\n${rule119}  ⏸ manual mode · esc to interrupt`],
      ["ASCII-bare-working", `* Caramelizing…\r\n${rule119}\r\n> \r\n${rule119}\r\n  ⏸ manual mode`],
      ["U273B-bare-working", `✻ Caramelizing…\r\n${rule119}\r\n> \r\n${rule119}\r\n  ⏸ manual mode`],
    ];
    for (const [name, payload] of workingCases) {
      const { snap, classified } = await captureClassification(119, payload);
      if (name.startsWith("soft-")) {
        expect(snap.wrappedLines?.some(Boolean), `${name} must exercise real xterm wraps`).toBe(true);
      }
      expect(classified?.status, name).toBe("working");
    }

    // 3. End-to-end 119-col wrapped ConPTY Claude turn: stays Working on `*` + wrapped footer, emits Done ONCE on `✻ Crunched for 4s`
    {
      let clock = 80000;
      const term = new Terminal({ allowProposedApi: true, rows: 16, cols: 119 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onAgentChanged("claude");
        await write(term, `${rule119}> \r\n${rule119}  ? for shortcuts`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("idle");

        tracker.onRealSubmit("keyboard");
        clock += 883;
        await write(
          term,
          `\x1b[2J\x1b[H> hello\r\n* Caramelizing…\r\n${rule119}> \r\n${rule119}  ⏸ manual mode · esc to interrupt`,
        );
        const phase1 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(phase1.snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
        expect(phase1.actionableNotification).toBeNull();

        clock += 217;
        await write(
          term,
          `\x1b[2J\x1b[H> hello\r\n✻ Caramelizing…\r\n${rule119}> \r\n${rule119}  ⏸ manual mode · esc to interrupt`,
        );
        const phase2 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(phase2.snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
        expect(phase2.actionableNotification).toBeNull();

        clock += 8000;
        await write(
          term,
          `\x1b[2J\x1b[H> hello\r\n● OK\r\n✻ Crunched for 4s\r\n${rule119}> \r\n${rule119}  ? for shortcuts`,
        );
        const completed = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(completed.snapshot).toMatchObject({
          status: "idle",
          turnActive: false,
          confirmedCompletion: true,
        });
        expect(completed.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        term.dispose();
      }
    }

    // 4. Negative controls: generic Markdown `*` bullets and soft-wrapped prose `>`/`●` never forge working/completion
    const markdownProse = classifyLiveBottomWidget(
      "claude",
      screen([
        "* Working on the test fixtures next",
        "* Running through edge cases",
        "* Worked for 5s on this item",
        "──────────────────",
        "❯ ",
        "? for shortcuts",
      ]),
    );
    expect(markdownProse?.status).toBe("idle");
    expect(markdownProse?.completionEvidence).toBeUndefined();

    // Soft-wrapped non-rule prose whose wrap lands on `● ` or `> ` MUST NOT forge a reply/prompt marker
    const wrappedProse = await captureClassification(
      24,
      `Plain filler line text!!● not a real bullet\r\n${"─".repeat(24)}> \r\n${"─".repeat(24)}? for shortcuts`,
    );
    expect(wrappedProse.snap.wrappedLines?.[1]).toBe(true);
    expect(wrappedProse.classified?.status).toBe("idle");
    expect(wrappedProse.classified?.completionEvidence).toBeUndefined();
  });

  it("finishes consecutive Agy 1.5.23 turns only after the tool spinner clears and the reply renders", () => {
    const rule = "─".repeat(80);
    const ready = "? for shortcuts                                      auto · Gemini 4 Neon · xhigh";
    const cancel = "esc to cancel                                       auto · Gemini 4 Neon · xhigh";
    const rendered = (lines: string[], footer: string): LiveScreenSnapshot => ({
      ...screen([...lines, rule, ">", rule, footer]),
      cols: 80,
      cursorY: lines.length + 1,
      cursorX: 2,
      baseY: 0,
    });
    const osc = parseOsc9Payload("Antigravity CLI is ready for input");
    if (osc?.kind !== "notification") throw new Error("expected OSC 9 notification");
    let clock = 5_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("agy");
    expect(tracker.onOscNotification({ title: "", body: osc.body }).handledAsAgentEvent).toBe(false);
    tracker.onScreenSnapshot(rendered([], ready));

    const transcript: string[] = [];
    for (const command of ['echo "hello world"', 'echo "goodbye world"']) {
      tracker.onRealSubmit("keyboard");
      const current = [
        ...transcript,
        `> Run the command ${command}. Do not edit any files.`,
        "○ Thought for 7.2s (...)",
        "  I'll run the requested command.",
      ];
      const running = [...current, `● Running (${command}) (ctrl+o to expand)`, "⣯  Running command..."];
      clock += 450;
      expect(tracker.onScreenSnapshot(rendered(running, cancel)).snapshot.status).toBe("working");
      const toolOnly = [...current, `● Ran (${command}) (ctrl+o to expand)`];
      const laterTool = [...toolOnly, "  Intermediate tool result.", '● Ran (echo verify) (ctrl+o to expand)'];
      expect(classifyLiveBottomWidget("agy", rendered(laterTool, ready))?.completionEvidence).toBeUndefined();
      expect(classifyLiveBottomWidget("agy", rendered([
        ...toolOnly, "  Partial output.", "  Request cancelled",
      ], ready))?.completionEvidence).toBeUndefined();
      const hint = tracker.onOscNotification({ title: "", body: osc.body });
      expect(hint.transition.snapshot.status).toBe("working");
      expect(hint.transition.actionableNotification).toBeNull();
      const noReply = tracker.onScreenSnapshot(rendered(toolOnly, ready));
      expect(noReply.snapshot.status).toBe("working");
      expect(noReply.actionableNotification).toBeNull();
      for (const spinner of ["⣯  Running command...", "⠯  Running command..."]) {
        const earlyReady = rendered([...toolOnly, "  The command ran successfully.", spinner], ready);
        expect(classifyLiveBottomWidget("agy", earlyReady)?.status).toBe("working");
        expect(tracker.onScreenSnapshot(earlyReady).actionableNotification).toBeNull();
      }

      transcript.splice(0, transcript.length, ...toolOnly, "  The command ran successfully.");
      const final = rendered(transcript, ready);
      const complete = tracker.onScreenSnapshot(final);
      expect(complete.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(complete.actionableNotification?.kind).toBe("done");
      expect(tracker.onOscNotification({ title: "", body: osc.body }).handledAsAgentEvent).toBe(true);
      expect(tracker.onScreenSnapshot(final).actionableNotification).toBeNull();
    }
  });

  it("completes a plain Agy reply after a tool turn without a new divider", () => {
    const rule = "─".repeat(80);
    const ready = "? for shortcuts                                      auto · Gemini 4 Neon · xhigh";
    const cancel = "esc to cancel                                       auto · Gemini 4 Neon · xhigh";
    const frame = (history: string[], footer = ready) => ({
      ...screen([...history, rule, ">", rule, footer]),
      cols: 80,
      cursorY: history.length + 1,
      cursorX: 2,
    });
    const tracker = createAgentTurnTracker({ now: () => 10_000 });
    tracker.onAgentChanged("agy");
    tracker.onScreenSnapshot(frame([]));
    tracker.onRealSubmit("keyboard");
    const toolPrompt = ["> Run echo hello.", "○ Thought for 1.0s (...)"];
    tracker.onScreenSnapshot(frame([...toolPrompt, "● Running (echo hello) (ctrl+o to expand)", "⣯  Running command..."], cancel));
    const previous = [...toolPrompt, "● Ran (echo hello) (ctrl+o to expand)", "  hello"];
    expect(tracker.onScreenSnapshot(frame(previous)).actionableNotification?.kind).toBe("done");

    tracker.onRealSubmit("keyboard");
    const second = [...previous, "> Reply with hello without a tool."];
    tracker.onScreenSnapshot(frame([...second, "⣯ Generating..."], cancel));
    const stale = tracker.onScreenSnapshot(frame(second));
    expect(stale.snapshot.status).toBe("working");
    expect(stale.actionableNotification).toBeNull();
    const done = tracker.onScreenSnapshot(frame([...second, "  hello"]));
    expect(done.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
    expect(done.actionableNotification?.kind).toBe("done");
  });

  it("completes clipped Agy tool and plain turns through trusted incremental scrolling", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 180 });
    const tracker = createAgentTurnTracker({ now: () => 10_000 });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(70);
    const ready = "? for shortcuts".padEnd(49) + "auto · Gemini 4 Carbon · high";
    const cancel = "esc to cancel".padEnd(49) + "auto · Gemini 4 Carbon · high";
    const frame = (rows: string[], footer: string) => [...rows, rule, ">", rule, footer].join("\r\n");
    const prompt = "> Run echo test.";
    const running = "● Running (echo test) (ctrl+o to expand)";
    const ran = "● Ran (echo test) (ctrl+o to expand)";
    const output = Array.from({ length: 28 }, (_, i) => `  Result line ${i + 1}.`);
    try {
      tracker.onAgentChanged("agy");
      await write(frame([], ready));
      inspect();
      for (const redraw of ["line erase", "partial erase", "plain"]) {
        const useTool = redraw !== "plain";
        tracker.onRealSubmit("keyboard");
        // The spinner and OSC text are intact 1.5.23 capture slices. The Carbon footer and expanded
        // body are fixtures because the recorded response has truncation placeholders.
        const spinner = "⣯  Standard Markdown rendering engines collapse unpunctuated newline-sepa... 21s";
        await write("\x1b[3A\r\x1b[J" + frame([prompt, ...(useTool ? [running] : []), spinner], cancel));
        expect(inspect().snapshot.status).toBe("working");
        const replaceTool = redraw === "partial erase" ? "\x1b[J" : "\x1b[K";
        const replaceSpinner = useTool ? `\x1b[5A\r${replaceTool}${ran}\r\n` : "\x1b[4A\r";
        await write(replaceSpinner + "\x1b[J" + frame(output, cancel));
        expect(inspect().snapshot.status).toBe("working");
        const hint = tracker.onOscNotification({ title: "", body: "Antigravity CLI is ready for input" });
        expect(hint.transition.actionableNotification).toBeNull();
        await write("\r\x1b[K" + ready + "\x1b[2A\r\x1b[2C");
        const visible = captureXtermLiveBottomScreen(term);
        expect(visible.lines.some((line) => [prompt, ran, running].includes(line.trimEnd()))).toBe(false);
        const done = tracker.onScreenSnapshot(visible);
        expect(done.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
        expect(done.actionableNotification?.kind).toBe("done");
        expect(inspect().actionableNotification).toBeNull();
        await write("\x1b[2B");
      }
    } finally {
      tracker.dispose();
      term.dispose();
    }
  });

  it.each([false, true])("verifies the entire clipped wrapped Agy prompt, changed suffix %s", async (changed) => {
    const f = agyProofFixture();
    try {
      await f.start(["> " + "x".repeat(78) + "Original prompt suffix"]);
      expect(f.viewport().wrappedLines?.[1]).toBe(true);
      if (changed) await f.write("\x1b[2;1H\x1b[KDifferent prompt suffix");
      await f.write("\x1b[3;1H\x1b[J" + f.frame(Array.from({ length: 28 }, (_, i) => `  Result line ${i}`)));
      expect(f.viewport().baseY).toBeGreaterThan(1);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(!changed);
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "same echo", true],
    ["gemini", "foreign echo", false],
    ["agy", "absent echo", false],
    ["gemini", "no Working", false],
  ] as const)("requires %s identity acquired around a split Working frame: %s", async (agent, scenario, done) => {
    const f = agyProofFixture();
    const prompt = "> Explain the current result.";
    try {
      await f.ready(agent);
      if (scenario !== "no Working") {
        await f.write("\x1b[2J\x1b[H" + (scenario === "absent echo" ? "" : prompt + "\r\n") + "⣯ Generating...");
        expect(f.inspect().snapshot.status).toBe("working");
      }
      await f.redraw([done || scenario === "no Working" ? prompt : "> Earlier unrelated prompt.", "  Here is the answer."]);
      const observed = f.inspect();
      expect(observed.snapshot.confirmedCompletion).toBe(done);
      expect(observed.actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["different", true],
    ["identical", true],
    ["stale", false],
  ] as const)("binds the echo replacing the next composer top after interruption: %s", async (scenario, done) => {
    const f = agyProofFixture();
    const prior = "> Prompt from the interrupted turn.";
    const current = scenario === "identical" ? prior : "> New submitted prompt.";
    try {
      await f.start([prior]);
      f.tracker.onInterrupt();
      await f.redraw([prior]);
      expect(f.inspect().snapshot.status).toBe("idle");
      f.tracker.onRealSubmit("keyboard");
      await f.write("\x1b[2;1H\x1b[J" + f.frame(["⣯ Generating..."], true));
      expect(f.inspect().snapshot.status).toBe("working");
      await f.write("\x1b[2;1H\x1b[J" + f.frame(done ? [current, "  A new answer."] : ["  Stale answer redraw."]));
      const observed = f.inspect();
      expect(observed.snapshot.confirmedCompletion).toBe(done);
      expect(observed.actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    { words: 320, burst: 0, scrollEvents: true, done: true },
    { words: 320, burst: 0, scrollEvents: true, mutate: true, done: false },
    { words: 1, burst: 24, scrollEvents: false, done: true },
    { words: 1, burst: 100, scrollEvents: true, done: true },
    { words: 1, burst: 100, scrollEvents: false, done: false },
    { words: 1100, burst: 0, scrollEvents: true, done: false },
  ])("acquires a clipped first echo, wrapped words $words, burst $burst, scroll $scrollEvents, changed $mutate", async (test) => {
    const f = agyProofFixture(24, 220, test.scrollEvents);
    try {
      await f.ready();
      const prompt = "> " + "word ".repeat(test.words);
      const output = Array.from({ length: test.burst }, (_, i) => `  Output row ${i}.`);
      // Replace the originally observed top rule with the first physical row of the submitted echo.
      await f.write("\x1b[H\x1b[J" + f.frame([prompt, ...output, "⣯ Generating..."], true));
      const working = f.viewport();
      expect(working.baseY).toBeGreaterThan(0);
      expect(working.lines.some((line) => line.startsWith("> word"))).toBe(false);
      expect(f.inspect().snapshot.status).toBe("working");
      if (test.mutate) {
        // The clipped wrapped prefix stays byte-identical while its last visible row changes.
        await f.write(`\x1b[${20 - working.baseY!};1H\x1b[Kaltered suffix\x1b[${working.cursorY + 1};1H`);
      }
      await f.write("\x1b[4F\x1b[J" + f.frame(["  The current answer."]));
      const observed = f.inspect();
      expect(observed.snapshot.confirmedCompletion).toBe(test.done);
      expect(observed.actionableNotification?.kind === "done").toBe(test.done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    { fence: "```", clipped: true, after: "answer", done: true },
    { fence: "~~~", clipped: false, after: "answer", done: true },
    { fence: "~~~", clipped: true, after: "answer", done: true },
    { fence: "```", clipped: true, after: "running tool", done: false },
    { fence: "~~~", clipped: true, after: "foreign echo", done: false },
  ])("uses the current turn's $fence fence in a clipped=$clipped viewport before $after", async (test) => {
    const f = agyProofFixture();
    const prompt = "> Explain a shell transcript.";
    try {
      await f.start([prompt]);
      const codeBody = test.clipped ? Array.from({ length: 28 }, (_, i) => `  code row ${i}`) : [];
      const following = test.after === "running tool" ? "● Running (echo real) (ctrl+o to expand)"
        : test.after === "foreign echo" ? "> A genuinely different submitted prompt." : "";
      await f.write("\x1b[2;1H\x1b[J" + f.frame([
        `  ${test.fence}text`, ...codeBody,
        "> A quoted prompt in the example.", "● Running (quoted output) (ctrl+o to expand)",
        `  ${test.fence}`, following, "  The explanation is finished.",
      ]));
      expect(Boolean(f.viewport().baseY)).toBe(test.clipped);
      const observed = f.inspect();
      expect(observed.snapshot.confirmedCompletion).toBe(test.done);
      expect(observed.actionableNotification?.kind === "done").toBe(test.done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("uses the next composer boundary below a prior turn's orphaned closing fence", async () => {
    const f = agyProofFixture();
    const prior = "> Show a shell example.";
    try {
      await f.start([prior]);
      await f.redraw([
        prior, "  ```sh", ...Array.from({ length: 14 }, (_, i) => `  echo ${i}`),
        "  ```", "  The shell example is complete.",
      ]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      f.tracker.onRealSubmit("keyboard");
      await f.write("\x1b[3F\x1b[J" + f.frame(["> Show a TypeScript example.", "⣯ Generating..."], true));
      expect(f.inspect().snapshot.status).toBe("working");
      await f.write("\x1b[4F\x1b[J" + f.frame(["  Here is the snippet.", "  ```ts", "  const x = 1;", "  ```"]));
      expect(f.viewport().baseY).toBeGreaterThan(1);
      expect(f.viewport().lines.includes("  ```sh")).toBe(false);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([false, true])("uses a typed composer after cancellation only when the echo actually replaces it: %s", async (submitted) => {
    const f = agyProofFixture();
    const draft = "> Repeat the task.";
    try {
      await f.start([draft]);
      f.tracker.onInterrupt();
      const ready = f.frame([draft, "Request cancelled."]).replace("\r\n>\r\n", `\r\n${draft}\r\n`);
      await f.write("\x1b[2J\x1b[H" + ready);
      expect(f.inspect().snapshot.status).toBe("idle");
      f.tracker.onRealSubmit("keyboard");
      if (submitted) {
        await f.write("\x1b[3;1H\x1b[J" + f.frame([draft, "⣯ Generating..."], true));
        expect(f.inspect().snapshot.status).toBe("working");
        await f.write("\x1b[4F\x1b[J" + f.frame(["  Current answer."]));
      } else {
        await f.write("\x1b[6;1H\x1b[Kesc to cancel");
        expect(f.inspect().snapshot.status).toBe("working");
        await f.write("\x1b[6;1H\x1b[K? for shortcuts");
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(submitted);
    } finally { f.dispose(); }
  });

  it.each([
    ["un-erased", true],
    ["viewport erase", true],
    ["scrollback erase", false],
    ["partial erase", false],
    ["foreign after viewport erase", false],
  ] as const)("validates an ACK-first Agy launch with %s", async (kind, done) => {
    const f = agyProofFixture();
    const context = { sessionId: "session-a", generation: 1, roleIncarnation: 4 };
    const old = "> Echo test.";
    try {
      await f.write([old, "  Earlier answer.", "PS C:\\repo> "].join("\r\n"));
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "launch", literalPrompt: "Echo test." });
      expect(token).not.toBeNull();
      f.tracker.onAgentChanged("agy", { hasInitialPromptArg: true, agySubmission: { ...context, roleIncarnation: 5, token } });
      const body = [kind.startsWith("foreign") ? "> Other task." : old, "⣯ Generating..."];
      if (kind === "un-erased") {
        await f.write("\r\n" + f.frame(body, true));
      } else if (kind === "scrollback erase" || kind === "partial erase") {
        const erase = kind === "scrollback erase" ? "\x1b[3J" : "\x1b[J";
        await f.write("\x1b[H" + erase + f.frame(body, true));
      } else {
        await f.redraw(body, true);
      }
      expect(f.inspect().actionableNotification).toBeNull();
      if (kind === "un-erased") await f.write("\x1b[5;1H\x1b[J" + f.frame(["  Current answer."]));
      else await f.redraw([body[0]!, "  Current answer."]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each(["working", "idle resize"])("stages fresh Ready for a new Agy submit while prior tracker state is %s", async (prior) => {
    const f = agyProofFixture();
    const context = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy", { hasInitialPromptArg: prior === "working" });
      await f.redraw(["> Earlier task.", "  An older answer."]);
      const stale = f.inspect();
      expect(stale.actionableNotification).toBeNull();
      if (prior === "idle resize") f.term.resize(79, 24);
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[3;1H\x1b[J" + f.frame(["> New task.", "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4;1H\x1b[J" + f.frame(["  A new answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
    } finally { f.dispose(); }
  });

  it("caches a structurally Ready composer even when the previous turn cannot complete", async () => {
    const f = agyProofFixture();
    try {
      f.tracker.onAgentChanged("agy", { hasInitialPromptArg: true });
      await f.redraw(["> Earlier task.", "  An older answer."]);
      expect(f.inspect().snapshot.status).toBe("working");
      f.tracker.onRealSubmit("keyboard");
      await f.write("\x1b[3;1H\x1b[J" + f.frame(["> New task.", "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4;1H\x1b[J" + f.frame(["  A new answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
    } finally { f.dispose(); }
  });

  it("keeps an acknowledged Agy slash origin through bare Ready until real Working appears", async () => {
    const f = agyProofFixture();
    const context = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw([]);
      expect(f.inspect().snapshot.status).toBe("idle");
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "slash" });
      expect(token).not.toBeNull();
      f.tracker.onSlashCommand({ ...context, token });
      expect(f.inspect().snapshot.status).toBe("idle");
      await f.redraw(["> /compact", "⣯ Compacting..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      await f.redraw(["> /compact", "  The context is compacted."]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
    } finally { f.dispose(); }
  });

  it.each(["moved", "unmoved", "clipped without frame"])("correlates an acknowledged same-row typed echo only with a %s composer", async (geometry) => {
    const f = agyProofFixture();
    const context = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    const prompt = "> Same typed question.";
    try {
      f.tracker.onAgentChanged("agy");
      const typed = "\x1b[2J\x1b[H" + f.frame([]).replace("\r\n>\r\n", `\r\n${prompt}\r\n`);
      await f.write(typed);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (geometry === "moved") {
        await f.write("\x1b[1;1H\x1b[J\r\n" + f.frame([prompt, "⣯ Generating..."], true));
        f.inspect();
        await f.write("\x1b[3;1H\x1b[J" + f.frame(["  The answer is complete."]));
      } else if (geometry === "unmoved") {
        await f.write("\x1b[4;1H\x1b[Kesc to cancel");
        f.inspect();
        await f.write(typed);
      } else {
        const lines = Array.from({ length: 28 }, (_, i) => `  Output row ${i}.`);
        await f.write("\x1b[3;1H\x1b[J" + ["⣯ Generating...", ...lines].join("\r\n"));
        expect(f.viewport().baseY).toBeGreaterThan(1);
        f.inspect();
        await f.redraw(["  An output line only."]);
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(geometry === "moved");
    } finally { f.dispose(); }
  });

  it.each(["no write attempt", "local slash", "interrupted stage"])("does not confirm unsolicited work after %s", async (scenario) => {
    const f = agyProofFixture();
    const context = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw([]);
      expect(f.inspect().snapshot.status).toBe("idle");
      if (scenario !== "no write attempt") {
        const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, {
          kind: scenario === "local slash" ? "slash" : "prompt",
        });
        expect(token).not.toBeNull();
        if (scenario === "local slash") {
          f.tracker.onSlashCommand({ ...context, token });
          await f.redraw(["  Use /help to display shortcuts."]);
          expect(f.inspect().snapshot.status).toBe("idle");
        } else {
          f.tracker.onInterrupt();
          expect(f.tracker.hasStagedAgySubmission()).toBe(false);
        }
      }
      if (scenario !== "local slash") {
        await f.redraw(["> A displaced prompt.", "⣯ Generating..."], true);
        expect(f.inspect().actionableNotification).toBeNull();
        await f.redraw(["> A displaced prompt.", "  An unrelated answer."]);
      }
      expect(f.inspect().actionableNotification).toBeNull();
      expect(f.tracker.snapshot().confirmedCompletion).toBe(false);
    } finally { f.dispose(); }
  });

  it.each([true, false])("bounds an exact-width clipped echo at the real wrapped composer rule, activity=%s", async (activity) => {
    const f = agyProofFixture();
    try {
      await f.ready();
      const prompt = "> " + "x".repeat(22 * 80 - 2);
      await f.write("\x1b[H\x1b[J" + prompt + f.frame([], true));
      const working = f.viewport();
      expect(working.baseY).toBeGreaterThan(0);
      expect(working.wrappedLines?.[22 - working.baseY!]).toBe(true);
      expect(observeAgyTurnRows(prepareLiveScreenAnalysis(working)).frameTop).toBe(22 - working.baseY!);
      expect(f.inspect().snapshot.status).toBe("working");
      const replaceBelowEcho = (rows: string[], working: boolean) =>
        f.write(`\x1b[${23 - f.term.buffer.active.baseY};1H\x1b[J` + f.frame(rows, working));
      if (activity) {
        await replaceBelowEcho(["⣯ Generating..."], true);
        expect(f.inspect().snapshot.status).toBe("working");
      }
      await replaceBelowEcho(["  Here is the full answer."], false);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(activity);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", false, "before Work"],
    ["agy", true, "after Work"],
    ["agy", true, "after Ready"],
    ["gemini", false, "after Work"],
    ["gemini", true, "before Work"],
    ["gemini", true, "after Ready"],
  ] as const)("tracks %s across saturated scroll, clipped %s, ACK %s", async (agent, clipped, ack) => {
    const f = agyProofFixture(24, 64);
    const context = { sessionId: "ring-test", generation: 1, roleIncarnation: 0 };
    const prompt = "> Inspect the current result.";
    const running = "● Running (echo real) (ctrl+o to expand)";
    const ran = "● Ran (echo real) (ctrl+o to expand)";
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw(Array.from({ length: 110 }, (_, i) => `Finished unrelated line ${i}.`));
      expect(f.viewport().baseY).toBe(64);
      expect(f.inspect().snapshot.status).toBe("idle");
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const submit = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (ack === "before Work") submit();
      await f.write("\x1b[3F\x1b[J" + f.frame([prompt, running, "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      if (ack === "after Work") submit();
      const answer = clipped
        ? Array.from({ length: 38 }, (_, i) => `  The current answer line ${i}.`)
        : ["  Here is the full answer."];
      let scrolls = 0;
      const onScroll = f.term.onScroll(() => { scrolls += 1; });
      const rowReads = vi.spyOn(f.term.buffer.active, "getLine");
      await f.write("\x1b[5F\x1b[K" + ran + "\r\n\x1b[J" + f.frame(answer));
      if (clipped) expect(scrolls).toBeGreaterThan(0);
      expect(rowReads.mock.calls.length).toBeLessThanOrEqual(2 * scrolls);
      rowReads.mockRestore();
      onScroll.dispose();
      expect(f.viewport().baseY).toBe(64);
      expect(f.viewport().lines.includes(prompt)).toBe(!clipped);
      if (ack === "after Ready") {
        expect(f.inspect().actionableNotification).toBeNull();
        submit();
      }
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each(["wrapped echo", "same-row typed draft"])("rebases a saturated %s during acquisition", async (kind) => {
    const f = agyProofFixture(24, 64);
    const context = { sessionId: "ring-test", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw(Array.from({ length: 110 }, (_, i) => `Prior transcript ${i}.`));
      expect(f.viewport().baseY).toBe(64);
      const typed = kind === "same-row typed draft";
      const prompt = typed ? "> A typed task." : "> " + "x".repeat(20 * 80 - 2);
      if (typed) await f.write("\x1b[2F\x1b[K" + prompt + "\x1b[2B\r");
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[" + (typed ? "1" : "3") + "F\x1b[J" +
        f.frame(typed ? ["⣯ Generating..."] : [prompt, "⣯ Generating..."], true));
      if (!typed) expect(f.viewport().wrappedLines?.[0]).toBe(true);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4F\x1b[J" + f.frame(["  Here is the full answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
    } finally { f.dispose(); }
  });

  it.each(["L", "M", "S"])("does not mistake CSI %s and a user scroll for a normal trim", async (operation) => {
    const f = agyProofFixture(24, 64);
    const context = { sessionId: "ring-test", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw(Array.from({ length: 110 }, (_, i) => `Prior transcript ${i}.`));
      f.inspect();
      const before = new Set(f.term.markers);
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const origin = f.term.markers.find((marker) => !before.has(marker) && marker.line >= 64)!;
      const oldOrigin = origin.line;
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[19;1H\x1b[" + operation);
      expect(origin.line).toBe(oldOrigin + (operation === "L" ? 1 : -1));
      const shiftedOrigin = origin.line;
      f.term.scrollLines(-1);
      expect(f.viewport().baseY).toBe(64);
      await f.write(`\x1b[${shiftedOrigin - 64 + 1};1H\x1b[J` + f.frame(["> Repainted task.", "⣯ Generating..."], true));
      f.inspect();
      await f.write("\x1b[4F\x1b[J" + f.frame(["  This stale reply cannot complete."]));
      expect(f.inspect().actionableNotification).toBeNull();
      expect(f.tracker.snapshot().status).toBe("working");
    } finally { f.dispose(); }
  });

  it("fails closed when the owned echo is evicted and completes the next submit at capacity", async () => {
    const f = agyProofFixture(24, 12);
    const context = { sessionId: "ring-test", generation: 1, roleIncarnation: 0 };
    const old = "> The first task.";
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw([]);
      f.inspect();
      const first = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(first).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token: first } });
      await f.write("\x1b[H\x1b[J" + f.frame([old, "⣯ Generating..."], true));
      f.inspect();
      const oldMarker = f.term.markers.find((marker) => marker.line === 0)!;
      expect(oldMarker.isDisposed).toBe(false);
      await f.write("\x1b[4F\x1b[J" + f.frame(Array.from({ length: 74 }, (_, i) => `  Large answer row ${i}.`)));
      expect(f.viewport().baseY).toBe(12);
      expect(oldMarker.isDisposed).toBe(true);
      expect(f.inspect().snapshot.status).toBe("working");

      const second = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(second).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token: second } });
      await f.write("\x1b[3F\x1b[J" + f.frame(["> The next task.", "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4F\x1b[J" + f.frame(["  Here is the new answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("uses a full closed-double-quoted punctuation literal in a verified Agy launch", async () => {
    const f = agyProofFixture();
    const literal = "Show #42 (one): [x] {y} <z> * ? ~ A & B | C; D ^ E.";
    const command = `agy -i "${literal}"`;
    const context = { sessionId: "literal-launch", generation: 1, roleIncarnation: 0 };
    try {
      await f.write("PS C:\\repo> " + command);
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, {
        kind: "launch", literalPrompt: readAgyLaunchLiteral(command),
      });
      expect(token).not.toBeNull();
      f.tracker.onAgentChanged("agy", {
        hasInitialPromptArg: commandHasAgentPromptArg(command),
        agySubmission: { ...context, roleIncarnation: 1, token },
      });
      await f.redraw([`> ${literal}`, "⣯ Generating..."], true);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.redraw([`> ${literal}`, "  Here is the current answer."]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", 64, 0, "intact"], ["gemini", 65, 0, "intact"], ["agy", 80, 15, "intact"],
    ["gemini", 80, 0, "lower text"], ["agy", 80, 0, "lower wrap"],
  ] as const)("checks %s's complete pristine %s-row live suffix at %s with %s", async (agent, height, top, variant) => {
    const f = agyProofFixture(height);
    const context = { sessionId: "tall-ready", generation: 1, roleIncarnation: 0 };
    const prompt = "> Run the current task.";
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(f.frame(Array.from({ length: top }, (_, i) => `Earlier row ${i}.`)));
      f.inspect();
      expect(f.viewport().baseY).toBe(0);
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (variant === "lower text") await f.write("\x1b[71;1HChanged below the composer.");
      if (variant === "lower wrap") {
        await f.write("\x1b[71;1H" + " ".repeat(81));
        expect(f.viewport().wrappedLines?.[71]).toBe(true);
      }
      const reads = vi.spyOn(f.term.buffer.active, "getLine");
      await f.redraw([prompt, "⣯ Generating..."], true);
      expect(reads.mock.calls.every(([row]) => row >= 0 && row < height)).toBe(true);
      reads.mockRestore();
      expect(f.inspect().actionableNotification).toBeNull();
      await f.redraw([prompt, "  The genuine answer."]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(variant === "intact");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("keeps a literal launch from a pristine tall shell viewport", async () => {
    const f = agyProofFixture(80);
    const context = { sessionId: "tall-launch", generation: 1, roleIncarnation: 0 };
    const literal = "Inspect the current fixture.";
    try {
      await f.write(`PS C:\\repo> agy -i "${literal}"`);
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "launch", literalPrompt: literal });
      expect(token).not.toBeNull();
      f.tracker.onAgentChanged("agy", { hasInitialPromptArg: true, agySubmission: { ...context, roleIncarnation: 1, token } });
      await f.redraw([`> ${literal}`, "⣯ Generating..."], true);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.redraw([`> ${literal}`, "  The genuine answer."]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("keeps a proved clipped draft across a tall pristine erase", async () => {
    const f = agyProofFixture(65);
    const context = { sessionId: "tall-clipped-draft", generation: 1, roleIncarnation: 0 };
    const rule = "─".repeat(70);
    const lines = Array.from({ length: 63 }, (_, i) => `Draft row ${i}.`);
    const draft = lines.join("\n");
    const body = lines.map((line, i) => (i === 0 ? "> " : "  ") + line);
    try {
      f.tracker.onAgentChanged("gemini");
      await f.write(f.frame(["Earlier reply A.", "Earlier reply B."]) + "\x1b[2A\r\x1b[1C");
      f.inspect();
      f.tracker.syncAcknowledgedDraft(draft, draft.length, context);
      await f.write("\x1b[1A\r\x1b[J" + [rule, ...body, rule, "? for shortcuts"].join("\r\n") + "\x1b[2A\r\x1b[12C");
      const viewport = f.viewport();
      const base = viewport.baseY!;
      expect(base).toBeGreaterThan(2);
      const proof = f.tracker.readClippedAgyExpectedDraft(viewport, context, draft);
      expect(proof).not.toBeNull();
      const token = f.tracker.stageAgySubmission(viewport, "gemini", context, { kind: "prompt", clippedDraftProof: proof });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.redraw([...body, "⣯ Generating..."], true);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write(`\x1b[${base + body.length - f.viewport().baseY! + 1};1H\x1b[J` + f.frame(["  The genuine answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "unchanged"], ["gemini", "unchanged"], ["agy", "changed"], ["gemini", "unavailable"],
  ] as const)("checks the adjacent offscreen witness for %s at the top live row: %s", async (agent, witness) => {
    const f = agyProofFixture();
    const context = { sessionId: "top-ready", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(Array.from({ length: 42 }, (_, i) => `Prior distinct row ${i}.`).join("\r\n"));
      await f.write("\x1b[H\x1b[J" + f.frame([]));
      const base = f.viewport().baseY!;
      expect(base).toBeGreaterThan(0);
      expect(f.inspect().snapshot.status).toBe("idle");
      const buffer = f.term.buffer.active;
      const get = buffer.getLine.bind(buffer);
      const lines = vi.spyOn(buffer, "getLine");
      if (witness === "unavailable") lines.mockImplementation((row) => row === base - 1 ? undefined : get(row));
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token !== null).toBe(witness !== "unavailable");
      if (witness === "changed") lines.mockImplementation((row) => get(row === base - 1 ? base - 2 : row));
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[3F\x1b[2K" + f.frame(["> Inspect the current task.", "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4F\x1b[2K" + f.frame(["  The real answer is complete."]));
      expect(f.inspect().actionableNotification?.kind === "done").toBe(witness === "unchanged");
      lines.mockRestore();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "at cap", true, 29], ["gemini", "64 authored rows", true, 32],
    ["agy", "evicted", false, 40], ["gemini", "resized", false, 31], ["gemini", "trimmed witness", false, 31],
    ["agy", "foreign generation", false, 31], ["gemini", "foreign session", false, 31],
    ["agy", "missing origin", false, 31], ["gemini", "changed origin", false, 31],
    ["agy", "foreign draft", false, 31], ["gemini", "actual modal", false, 31],
    ["agy", "extra read limit", false, 49],
  ] as const)("stages %s clipped drafts only with the full bounded origin proof: %s", async (agent, proof, allowed, count) => {
    const f = agyProofFixture(24, ["at cap", "evicted", "trimmed witness"].includes(proof) ? 10 : 220);
    const context = { sessionId: "clipped-editor", generation: 1, roleIncarnation: 0 };
    const rule = "─".repeat(70);
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(f.frame(["Earlier reply A.", "Earlier reply B."]) + "\x1b[2A\r\x1b[1C");
      expect(f.inspect().snapshot.status).toBe("idle");
      const earlier = f.term.markers.find((marker) => marker.line === 2)!;
      expect(earlier).toBeDefined();
      const wraps = proof === "64 authored rows" || proof === "extra read limit";
      const lines = Array.from({ length: count }, (_, i) => wraps ? `Draft ${i}.`.padEnd(79, "x") : `Draft ${i}.`);
      const draft = lines.join("\n");
      f.tracker.syncAcknowledgedDraft(draft, draft.length, context);
      await f.write("\x1b[1A\r\x1b[J" + [rule, ...lines.map((line, i) => (i ? "  " : "> ") + line), rule, "? for shortcuts"].join("\r\n") +
        `\x1b[2A\r\x1b[${wraps ? 1 : lines[lines.length - 1]!.length + 2}C`);
      expect(f.viewport().baseY!).toBeGreaterThan(2);
      if (proof === "at cap" || proof === "trimmed witness") expect(f.viewport().baseY).toBe(10);
      expect(earlier.isDisposed).toBe(proof === "evicted");
      if (proof === "trimmed witness") expect(earlier.line).toBe(0);
      if (proof === "missing origin") earlier.dispose();
      if (proof === "resized") f.term.resize(85, 24);
      if (proof === "foreign draft") await f.write("\r\x1b[2K  Different editable draft.\x1b[3C");
      if (proof === "actual modal") {
        await f.write("\r\x1b[JDo you want to run this command?\r\n❯ 1. Yes\r\n  2. No\r\nEnter to select · Esc to cancel");
        expect(classifyLiveBottomWidget(agent, f.viewport())?.status).toBe("needs_approval");
      }

      const screen = f.viewport();
      if (proof === "foreign draft" || proof === "actual modal") {
        expect(earlier.isDisposed).toBe(false);
        expect(f.tracker.readClippedAgyExpectedDraft(screen, context, draft)).toBeNull();
      }
      const buffer = f.term.buffer.active;
      const get = buffer.getLine.bind(buffer);
      const spy = vi.spyOn(buffer, "getLine").mockImplementation((row) => get(proof === "changed origin" && row === 2 ? 1 : row));
      const token = f.tracker.stageAgySubmission(screen, agent, {
        ...context,
        sessionId: proof === "foreign session" ? "other-session" : context.sessionId,
        generation: proof === "foreign generation" ? 2 : context.generation,
      }, { kind: "prompt" });
      const extraRows = new Set(spy.mock.calls.map(([row]) => row).filter((row) => row < screen.baseY!));
      expect(extraRows.size).toBeLessThanOrEqual(65); // readXtermAnchorRow also checks the next row's wrap flag.
      if (proof === "extra read limit") expect(extraRows.size).toBe(65);
      expect(token !== null).toBe(allowed);
      spy.mockRestore();
    } finally { f.dispose(); }
  });

  it.each(["same dispatch", "different snapshot", "different role", "after output"] as const)(
    "shares the clipped draft guard's reads with staging for %s",
    async (handoff) => {
      const f = agyProofFixture();
      const context = { sessionId: "same-write", generation: 1, roleIncarnation: 4 };
      const rule = "─".repeat(70);
      try {
        f.tracker.onAgentChanged("gemini");
        await f.write(f.frame(["Earlier reply A.", "Earlier reply B."]) + "\x1b[2A\r\x1b[1C");
        f.inspect();
        const draft = Array.from({ length: 32 }, (_, i) => `Draft ${i}.`.padEnd(79, "x"));
        const text = draft.join("\n");
        f.tracker.syncAcknowledgedDraft(text, text.length, context);
        await f.write("\x1b[1A\r\x1b[J" + [rule, ...draft.map((line, i) => (i ? "  " : "> ") + line), rule,
          "? for shortcuts"].join("\r\n") + "\x1b[2A\r\x1b[1C");
        const screen = f.viewport();
        const markerCount = f.term.markers.length;
        const spy = vi.spyOn(f.term.buffer.active, "getLine");
        const proof = f.tracker.readClippedAgyExpectedDraft(screen, context, text);
        expect(proof).not.toBeNull();
        const offscreenCalls = () => spy.mock.calls.filter(([row]) => row < screen.baseY!);
        const guardReads = offscreenCalls().length;
        expect(guardReads).toBeGreaterThan(64); // a separate pass would exceed 64 decoded rows
        expect(new Set(offscreenCalls().map(([row]) => row)).size).toBeLessThanOrEqual(65);
        if (handoff === "after output") await f.write("\x1b[K");
        const token = f.tracker.stageAgySubmission(handoff === "different snapshot" ? f.viewport() : screen, "gemini", {
          ...context, roleIncarnation: handoff === "different role" ? 5 : 4,
        }, { kind: "prompt", clippedDraftProof: proof });
        expect(offscreenCalls()).toHaveLength(guardReads);
        expect(token !== null).toBe(handoff === "same dispatch");
        f.tracker.cancelAgySubmission(token);
        expect(f.tracker.hasStagedAgySubmission()).toBe(false);
        expect(f.term.markers).toHaveLength(markerCount);
        spy.mockRestore();
      } finally { f.dispose(); }
    },
  );

  it.each([
    ["agy", "```", 3], ["gemini", "~~~", 3], ["agy", "~~~", 20], ["gemini", "```", 20],
  ] as const)("recovers %s through the ordered %s fence below row %s after ED2", async (agent, fence, opener) => {
    const f = agyProofFixture();
    const prompt = "> Inspect the current task.";
    try {
      await f.ready(agent);
      await f.redraw([prompt, "⣯ Generating..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      const body = [prompt, "● Running (verify) (ctrl+o to expand)",
        ...Array.from({ length: 26 }, (_, i) => `  example ${i}`), prompt, "  This fenced reply is not complete."];
      body[opener] = "  " + fence + "md";
      await f.redraw(body);
      const snapshot = f.viewport();
      expect(snapshot.baseY).toBe(10);
      expect(snapshot.lines.includes(prompt)).toBe(true);
      expect(f.term.buffer.active.getLine(1)?.translateToString(true)).toContain("Running");
      expect(f.tracker.onScreenSnapshot(snapshot).actionableNotification).toBeNull();
      expect(f.tracker.snapshot().status).toBe("working");
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "matched", true], ["gemini", "no reply", false], ["agy", "wrong seam", false],
    ["gemini", "reprinted Running", false], ["agy", "retained cancellation", false],
    ["gemini", "foreign prompt", false], ["agy", "different tool prefix", false],
  ] as const)("requires %s's original ownership before accepting a clipped ED2 echo: %s", async (agent, variant, done) => {
    const f = agyProofFixture();
    const prompt = "> Verify both tools.";
    const first = "● Ran (first) (ctrl+o to expand)";
    const second = "● Ran (second) (ctrl+o to expand)";
    const answer = "  The real answer is complete.";
    try {
      await f.ready(agent);
      await f.redraw([prompt, "● Running (first) (ctrl+o to expand)", second, "⣯ Generating..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      const retained = variant === "retained cancellation" ? ["  Request cancelled"]
        : variant === "foreign prompt" ? ["> A different prompt."] : [];
      await f.write("\x1b[2;1H\x1b[K" + first);
      await f.write("\x1b[4;1H\x1b[J" + f.frame([
        ...retained, ...Array.from({ length: 28 }, (_, i) => `  Verified output ${i}.`), answer,
      ], true));
      const base = f.viewport().baseY!;
      expect(base).toBeGreaterThan(3);
      expect(base).toBeLessThan(64);
      expect(f.inspect().snapshot.status).toBe("working");
      await f.redraw([
        ...(variant === "wrong seam" ? ["unrelated row"] : []), prompt,
        ...(variant === "different tool prefix" ? [second, first]
          : variant === "reprinted Running" ? [first.replace("Ran", "Running"), second] : [first, second]),
        ...(variant === "no reply" ? [] : [answer]),
      ]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("observes %s's outgoing viewport before the ED2 in the same PTY batch", async (agent) => {
    for (const variant of [
      "control", "cancelled", "tool omitted", "tool accounted", "foreign prompt", "gap over budget",
      "retained fence", "post-clear cancellation", "no full clear",
    ]) {
      const f = agyProofFixture();
      const context = { sessionId: "same-batch-erase", generation: 1, roleIncarnation: 0 };
      const prompt = "> Run both tools.";
      const running = (name: string) => `● Running (echo ${name}) (ctrl+o to expand)`;
      const ran = (name: string) => `● Ran (echo ${name}) (ctrl+o to expand)`;
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw([]);
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        await f.redraw([prompt, running("A"), running("B"), "⣯ Generating..."], true);
        expect(f.inspect().actionableNotification).toBeNull();
        const results = Array.from({ length: 112 }, (_, i) => variant === "retained fence" && i === 0
          ? (agent === "agy" ? "  ```md" : "  ~~~md") : `  Result line ${i}`);
        await f.write("\x1b[3;1H\x1b[J" + f.frame([ran("B"), ...results]));
        expect(f.viewport().baseY).toBe(95);
        expect(f.term.buffer.active.getLine(1)?.translateToString(true)).toBe(running("A"));
        expect(f.inspect().actionableNotification).toBeNull();

        const outgoing = variant === "cancelled" ? "  Request cancelled"
          : variant === "foreign prompt" ? "> Another instruction."
            : variant === "tool omitted" || variant === "tool accounted" ? running("C") : null;
        if (variant === "gap over budget") {
          await f.redraw(Array.from({ length: 85 }, (_, i) => `  Suffix repaint ${i}`));
          expect(f.viewport().baseY! - 95).toBeGreaterThan(64);
          expect(f.inspect().actionableNotification).toBeNull();
        }
        const base = f.term.buffer.active.baseY;
        const reads = vi.spyOn(f.term.buffer.active, "getLine");
        const clear = variant === "no full clear" ? "\x1b[H\x1b[J" : "\x1b[2J\x1b[H";
        await f.write((outgoing === null ? "" : "\x1b[H\x1b[2K" + outgoing) + clear + f.frame([
          prompt, ran("A"), ran("B"), ...(variant === "tool accounted" ? [ran("C")] : []),
          ...(variant === "post-clear cancellation" ? ["  Request cancelled"] : []), "  Here is the genuine answer.",
        ]));
        const historicalReads = new Set(reads.mock.calls.map(([row]) => row).filter((row) => row < base));
        expect(historicalReads.size, variant).toBeLessThanOrEqual(65);
        if (variant !== "gap over budget") expect(historicalReads.size, variant).toBeLessThan(12);
        reads.mockRestore();
        expect(f.inspect().actionableNotification, variant).toBeNull();
        f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
        const done = variant === "control" || variant === "tool accounted";
        expect(f.inspect().actionableNotification?.kind === "done", variant).toBe(done);
        expect(f.inspect().actionableNotification, variant).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it("does not read the viewport at ED2 without an owned Agy turn", async () => {
    const f = agyProofFixture();
    try {
      f.tracker.onAgentChanged("agy");
      await f.redraw([]);
      expect(f.inspect().snapshot.status).toBe("idle");
      const reads = vi.spyOn(f.term.buffer.active, "getLine");
      await f.write("\x1b[2J");
      expect(reads).not.toHaveBeenCalled();
      expect(f.term.markers).toHaveLength(0);
      reads.mockRestore();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "plain"], ["gemini", "plain"],
    ["agy", "quote"], ["gemini", "quote"],
    ["agy", "wrapped quote"], ["gemini", "wrapped quote"],
    ["agy", "wrapped authored rule"], ["gemini", "wrapped authored rule"],
  ] as const)("keeps %s's actual clipped composer origin for %s", async (agent, tail) => {
    const f = agyProofFixture();
    const context = { sessionId: "clipped-rails", generation: 1, roleIncarnation: 0 };
    const rule = "─".repeat(70);
    const lines = ["Heading.", ...Array.from({ length: 22 }, (_, i) => `Details ${i}.`),
      tail === "plain" ? "Plain continuation." : "─".repeat(40),
      tail === "wrapped quote" ? "> " + "q".repeat(76) : tail === "wrapped authored rule" ? "─".repeat(78)
        : tail === "quote" ? "> quoted prompt line" : "End."];
    const draft = lines.join("\n");
    const rendered = lines.map((line, i) => (i === 0 ? "> " : "  ") + line);
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(f.frame(["Earlier reply A.", "Earlier reply B."]) + "\x1b[2A\r\x1b[1C");
      f.inspect();
      const marker = f.term.markers.find((candidate) => candidate.line === 2)!;
      expect(marker).toBeDefined();
      f.tracker.syncAcknowledgedDraft(draft, draft.length, context);
      const editor = tail.startsWith("wrapped")
        ? [...rendered.slice(0, -1), rendered[rendered.length - 1]! + "─".repeat(80)] : [...rendered, rule];
      await f.write("\x1b[1A\r\x1b[J" + [rule, ...editor, "? for shortcuts"].join("\r\n") + "\x1b[2A\r\x1b[10C");
      const viewport = f.viewport();
      const prepared = prepareLiveScreenAnalysis(viewport, { acknowledgedDraftLines: lines, agyDraft: true });
      expect(viewport.baseY).toBeGreaterThan(2);
      expect(observeAgyTurnRows(prepared).readyTop).toBeNull();
      expect(extractPreFooterAnchor(viewport, agent)).toEqual({ evidence: null, lastContentEntry: null });
      f.inspect();
      expect(marker.isDisposed).toBe(false);
      const proof = f.tracker.readClippedAgyExpectedDraft(viewport, context, draft);
      expect(proof).not.toBeNull();
      expect(f.tracker.stageAgySubmission(viewport, agent, context, {
        kind: "prompt", prepared, clippedDraftProof: proof,
        pendingInput: { bytes: "extra\r", startingBody: { text: draft, caretOffset: draft.length } },
      })).toBeNull();
      const guarded = f.tracker.stageAgySubmission(viewport, agent, context, { kind: "prompt", prepared, clippedDraftProof: proof });
      expect(guarded).not.toBeNull();
      f.tracker.cancelAgySubmission(guarded);
      expect(f.tracker.stageAgySubmission(viewport, agent, context, { kind: "prompt", prepared, clippedDraftProof: proof })).toBeNull();
      const token = f.tracker.stageAgySubmission(viewport, agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      await f.write("\r\n\x1b[J" + f.frame(["⣯ Generating..."], true) + "\x1b[2A\r\x1b[2C");
      f.inspect();
      await f.write("\x1b[2A\r\x1b[J" + f.frame(["  This is the genuine answer."]));
      expect(f.inspect().actionableNotification).toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("requires %s activity to be an unboxed work row", (agent) => {
    const rule = "─".repeat(60);
    const footer = [rule, ">", rule, "? for shortcuts"];
    for (const genuine of ["⣯ Generating...", "⣯  Inspect the fixture... 8s"]) {
      expect(classifyLiveBottomWidget(agent, screen(["> Run the fixture.", genuine, ...footer]))?.status).toBe("working");
    }
    for (const negative of ["│ ⣯ Generating...", "┃ ⣯ Generating...", "⣯ Generating... ┃", "  ⣯ Generating...",
      "  │ ⣯  Inspect the fixture... 8s", "⣯  Inspect the fixture... 8s │", "  Unrelated outgoing reply."]) {
      const widget = classifyLiveBottomWidget(agent, screen(["> Run the fixture.", negative, ...footer]));
      expect(widget?.status).toBe("idle");
      if (negative.includes("⣯")) expect(widget?.completionEvidence).toBeUndefined();
    }
    const fenced = classifyLiveBottomWidget(agent, screen(["> Run the fixture.", "  ~~~md", "⣯ Generating...", "  ~~~", ...footer]));
    expect(fenced?.status).toBe("idle");
    expect(fenced?.completionEvidence).toBeUndefined();
  });

  it.each(["agy", "gemini"] as const)("requires %s erase work evidence from the status row itself", async (agent) => {
    for (const phase of ["unframed", "pre-echo", "framed echo"]) {
      for (const row of ["⣯ Generating...", "⣯  Inspecting the file... 8s", "│ ⣯ Generating...", "┃ ⣯ Generating...",
        "⣯ Generating... ┃", "  ⣯ Generating...", "Running 1 hook", "~~~md", "  Unrelated outgoing reply."]) {
        const f = agyProofFixture();
        const context = { sessionId: "work-row", generation: 1, roleIncarnation: 0 };
        const previous = "> Earlier task.";
        const prompt = "> Run the current task.";
        try {
          f.tracker.onAgentChanged(agent);
          await f.redraw(phase === "pre-echo" ? [previous] : []);
          f.inspect();
          const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
          expect(token).not.toBeNull();
          if (phase === "pre-echo") {
            await f.redraw([previous, row], true);
            expect(f.inspect().actionableNotification).toBeNull();
            await f.redraw([previous, prompt, "⣯ Generating..."], true);
            expect(f.inspect().actionableNotification).toBeNull();
          } else if (phase === "framed echo") {
            await f.redraw([prompt, row], true);
            expect(f.inspect().actionableNotification).toBeNull();
          } else {
            await f.write("\x1b[2J\x1b[H" + prompt + "\r\n" + row);
            expect(f.inspect().actionableNotification).toBeNull();
          }
          await f.redraw([...(phase === "pre-echo" ? [previous] : []), prompt, "  The genuine answer."]);
          expect(f.inspect().actionableNotification).toBeNull();
          f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
          expect(f.inspect().actionableNotification?.kind === "done", `${phase}: ${row}`).toBe(row.startsWith("⣯") && !row.endsWith("┃"));
          expect(f.inspect().actionableNotification).toBeNull();
        } finally { f.dispose(); }
      }
    }
  });

  it.each(["agy", "gemini"] as const)("counts %s's verified current Running tool with cancel chrome", async (agent) => {
    const prompt = "> Run the current task.";
    const tool = "● Running (echo test) (ctrl+o to expand)";
    const ran = "● Ran (echo test) (ctrl+o to expand)";
    const cases = [
      { rows: [prompt, tool], done: true },
      { rows: [prompt, ran], done: false },
      { rows: [prompt, `│ ${tool}`], done: false },
      { rows: [prompt, `  ${tool}`], done: false },
      { rows: [prompt, "~~~", tool, "~~~"], done: false },
      { rows: [prompt, "> A foreign prompt.", tool], done: false },
      { rows: [prompt, tool, "  Request cancelled."], done: false },
    ];
    for (const { rows, done } of cases) {
      for (const sampled of [true, false]) {
        const f = agyProofFixture();
        const context = { sessionId: "owned-running-tool", generation: 1, roleIncarnation: 0 };
        try {
          f.tracker.onAgentChanged(agent);
          await f.redraw([]);
          expect(f.inspect().snapshot.status).toBe("idle");
          const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
          expect(token).not.toBeNull();
          if (sampled) f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
          await f.redraw(rows, true);
          if (sampled) expect(f.inspect().snapshot.status).toBe("working");
          await f.redraw([prompt, ran, "  Here is the full answer."]);
          if (!sampled) {
            expect(f.inspect().actionableNotification).toBeNull();
            f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
          }
          expect(f.inspect().actionableNotification?.kind === "done", `${sampled}: ${rows.join(" | ")}`).toBe(done);
          expect(f.inspect().actionableNotification).toBeNull();
        } finally {
          f.tracker.dispose();
          expect(f.term.markers).toHaveLength(0);
          f.term.dispose();
        }
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's literal working text separate from a real ready answer", async (agent) => {
    for (const literal of ["  Working (2s)", "  esc to interrupt", "  Running 1 hook", "┃ Running 1 hook", "  ● Ran (echo example) (ctrl+o to expand)"]) {
      for (const answered of [false, true]) {
        const f = agyProofFixture();
        try {
          const prompt = "> Run the current task.";
          await f.ready(agent);
          await f.redraw([prompt, "⣯ Generating...", "Running 1 hook"], true);
          expect(f.inspect().actionableNotification).toBeNull();
          await f.redraw([prompt, "⣯ Generating..."], true);
          expect(f.inspect().snapshot.status).toBe("working");
          await f.redraw([prompt, literal, ...(answered ? ["  The genuine answer."] : [])]);
          expect(f.inspect().actionableNotification?.kind === "done", literal).toBe(answered);
          expect(f.inspect().actionableNotification).toBeNull();
        } finally { f.dispose(); }
      }
    }
  });

  it.each(["agy", "gemini"] as const)("classifies %s activity, preparation and provider errors above short and tall drafts", async (agent) => {
    const f = agyProofFixture(30);
    const rule = "─".repeat(70);
    const prompt = "> Run the current task.";
    const spinner = "⣯ Generating...";
    const reply = "● The genuine assistant reply.";
    const error = "■ Quota exceeded. Check your plan and billing details.";
    const cases = [
      { body: [prompt, spinner], cancelFooter: true, status: "working", prep: false, replyBeforePrep: false },
      { body: [prompt, reply, "Running 1 hook"], cancelFooter: true, status: "working", prep: true, replyBeforePrep: true },
      { body: [prompt, "~~~", reply, "~~~", "Running 1 hook"], cancelFooter: true, status: "working", prep: true, replyBeforePrep: false },
      { body: ["> Earlier task.", spinner, prompt, "  The genuine answer."], cancelFooter: false, status: "idle", prep: false, replyBeforePrep: false },
      { body: [prompt, spinner, ...Array(4).fill("  The current stream output.")], cancelFooter: false, status: "idle", prep: false, replyBeforePrep: false },
      { body: [prompt, error], cancelFooter: false, status: "blocked", prep: false, replyBeforePrep: false },
      { body: [prompt, "~~~", error, "~~~"], cancelFooter: false, status: "idle", prep: false, replyBeforePrep: false },
      { body: [prompt, "  > " + error], cancelFooter: false, status: "idle", prep: false, replyBeforePrep: false },
    ];
    try {
      for (const height of [3, 16]) {
        const draft = Array.from({ length: height }, (_, i) => i === 1 ? error : `Next draft line ${i}.`);
        const editor = draft.map((line, i) => (i === 0 ? "> " : "  ") + line);
        for (const c of cases) {
          const caret = `\x1b[${c.body.length + 1 + height};${editor[height - 1].length + 1}H`;
          await f.write("\x1b[2J\x1b[H" + [...c.body, rule, ...editor, rule, c.cancelFooter ? "esc to cancel" : "? for shortcuts"].join("\r\n") + caret);
          const viewport = f.viewport();
          const prepared = prepareLiveScreenAnalysis(viewport, { acknowledgedDraftLines: draft, agyDraft: true });
          const rows = observeAgyTurnRows(prepared);
          expect(prepared.analysis.matchedAcknowledgedDraft).toBe(true);
          expect(rows.frameTop).toBe(c.body.length);
          const classified = classifyLiveBottomWidget(agent, viewport, prepared, { agyRows: rows });
          expect(classified?.status, `${height}: ${c.body.join(" | ")}`).toBe(c.status);
          expect(Boolean(classified?.isPreparationWork)).toBe(c.prep);
          expect(Boolean(classified?.hasReplyBeforePrep)).toBe(c.replyBeforePrep);
          if (c.cancelFooter && !c.prep) expect(classified?.isFooterOnlyWork).toBeUndefined();
        }
      }
    } finally { f.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("uses %s's acknowledged draft through pre-echo clears only while it is eligible", async (agent) => {
    const ctx = { sessionId: "session-a", generation: 1 };
    const prompt = "> Run the current task.";
    const draft = Array.from({ length: 5 }, (_, i) => `${i + 1}. Draft item ${i + 1}.`);
    const text = draft.join("\n");
    for (const provenance of ["ACK before echo", "lost match", "unretained", "session end", "role change"]) {
      const f = agyProofFixture();
      const state = () => f.tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation);
      const editor = (rows: string[], working: boolean) => f.frame(rows, working).replace("\r\n>\r\n",
        ["", `> ${draft[0]}`, ...draft.slice(1).map(line => `  ${line}`), ""].join("\r\n")) + `\x1b[${rows.length + 2};5H`;
      try {
        await f.ready(agent);
        if (provenance === "ACK before echo") f.tracker.syncAcknowledgedDraft(text, text.length, ctx);
        await f.redraw([prompt, "⣯ Generating..."], true);
        if (provenance === "ACK before echo") {
          expect(state()?.screenMatchLost).toBeUndefined();
        } else {
          f.inspect();
          const acknowledged = provenance === "unretained" ? text + "x".repeat(4096) : text;
          f.tracker.syncAcknowledgedDraft(acknowledged, acknowledged.length, ctx);
          if (provenance === "lost match") {
            f.inspect();
            expect(state()?.screenMatchLost).toBe(true);
          } else if (provenance === "unretained") {
            expect(state()).toMatchObject({ lines: [""], unretained: expect.any(Object) });
          } else {
            if (provenance === "session end") f.tracker.onSessionEnd();
            else f.tracker.onAgentChanged(agent === "agy" ? "gemini" : "agy");
            expect(state()).toBeNull();
          }
        }
        await f.write("\x1b[H\x1b[J" + editor([prompt, "⣯ Generating..."], true));
        await f.write("\x1b[2J\x1b[H" + editor([prompt, "  The answer is complete."], false));
        expect(f.inspect().actionableNotification?.kind === "done", provenance).toBe(provenance === "ACK before echo");
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's single-choice navigation footer outside Working geometry", async (agent) => {
    const rail = "─".repeat(70);
    const prompt = "> Run the current task.";
    for (const footer of ["Enter to select · Esc to cancel", "esc to cancel · Enter to select"]) {
      const f = agyProofFixture();
      try {
        await f.ready(agent);
        await f.redraw([prompt, "⣯ Generating..."], true);
        expect(f.inspect().snapshot.status).toBe("working");
        await f.write("\x1b[2;1H\x1b[J" + ["⣯ Generating...", "Select a mode:", rail, "❯ Default", rail, footer].join("\r\n") + "\x1b[5;5H");
        const viewport = f.viewport();
        const prepared = prepareLiveScreenAnalysis(viewport);
        expect(prepared.analysis.menu?.hasHeader).toBe(true);
        expect(observeAgyTurnRows(prepared).frameTop).toBeNull();
        expect(classifyLiveBottomWidget(agent, viewport, prepared)?.status).toBe("needs_input");
        await f.redraw([prompt, "  The answer is complete."]);
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s activity only after a recognized menu", async (agent) => {
    const f = agyProofFixture();
    const reasoning = "⣯  Evaluating tradeoffs... 2s";
    const menu = ["Run this command? npm test", "▶ 1. Allow once", "  2. Deny", "Enter to select · Esc to cancel"];
    try {
      for (const activity of ["⣯ Generating...", "Running 1 hook", reasoning]) {
        await f.write("\x1b[2J\x1b[H" + ["> Run the current task.", activity, ...menu].join("\r\n"));
        const viewport = f.viewport();
        const prepared = prepareLiveScreenAnalysis(viewport);
        expect(prepared.analysis.menu?.hasHeader).toBe(true);
        expect(classifyLiveBottomWidget(agent, viewport, prepared)?.status, activity).toBe("needs_approval");
      }
      await f.write("\x1b[2J\x1b[H" + ["> Run the current task.", ...menu, reasoning].join("\r\n"));
      const viewport = f.viewport();
      const prepared = prepareLiveScreenAnalysis(viewport);
      expect(prepared.analysis.menu?.hasHeader).toBe(true);
      expect(classifyLiveBottomWidget(agent, viewport, prepared)?.status).toBe("working");
    } finally { f.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("retains %s's privately observed cancellation and ordered tool obligations", async (agent) => {
    const prompt = "> Run the current task.";
    const runningA = "● Running (echo A) (ctrl+o to expand)";
    const ranA = "● Ran (echo A) (ctrl+o to expand)";
    const ranB = "● Ran (echo B) (ctrl+o to expand)";
    const cases = [
      { observed: ["  Request cancelled"], latest: [], framed: false, staged: false, done: false },
      { observed: ["  Request cancelled"], latest: [], framed: true, staged: true, done: false },
      { observed: [runningA, "> A later invalid prompt."], latest: [], framed: true, staged: true, done: false },
      { observed: [runningA, "~~~text"], latest: [ranA], framed: true, staged: false, done: true },
      { observed: [ranA, ranB, "Running 1 hook"], latest: [ranB, ranA], framed: true, staged: false, done: false },
      { observed: [runningA, ranA, "Running 1 hook"], latest: [ranA, ranA], framed: true, staged: true, done: true },
    ];
    for (const { observed, latest, framed, staged, done } of cases) {
      const f = agyProofFixture();
      const context = { sessionId: "private-observation", generation: 1, roleIncarnation: 0 };
      const repaint = (rows: string[], working = false) => f.write("\x1b[H\x1b[J" + f.frame(rows, working));
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw([]);
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        const ack = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
        if (!staged) ack();
        if (framed) await repaint([prompt, ...observed], true);
        else await f.write("\x1b[H\x1b[J" + [prompt, ...observed].join("\r\n"));
        expect(f.inspect().actionableNotification).toBeNull();
        await repaint([prompt, ...latest, "⣯ Generating..."], true);
        expect(f.inspect().actionableNotification).toBeNull();
        await repaint([prompt, ...latest, "  The genuine answer."]);
        if (staged) {
          expect(f.inspect().actionableNotification).toBeNull();
          ack();
        }
        expect(f.inspect().actionableNotification?.kind === "done", observed.join(" | ")).toBe(done);
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("does not attribute %s cancellation-like editor text to the turn", async (agent) => {
    const f = agyProofFixture();
    const context = { sessionId: "still-editing", generation: 1, roleIncarnation: 0 };
    const text = "Inspect the example.\nRequest cancelled";
    const echo = ["> Inspect the example.", "  Request cancelled"];
    const rule = "─".repeat(70);
    try {
      f.tracker.onAgentChanged(agent);
      f.tracker.syncAcknowledgedDraft(text, text.length, context);
      await f.write([rule, ...echo, rule, "? for shortcuts"].join("\r\n") + "\x1b[3;20H");
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[4;1H\x1b[J\x1b[3;20H");
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[H\x1b[J" + f.frame([...echo, "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[H\x1b[J" + f.frame([...echo, "  The genuine answer."]));
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "active", "intact"], ["gemini", "late ACK", "intact"],
    ["agy", "active", "mutation"], ["gemini", "late ACK", "mutation"],
    ["agy", "active", "restore"], ["gemini", "late ACK", "restore"],
    ["agy", "ACK before mutation", "restore"], ["gemini", "late ACK", "before ED2"],
    ["agy", "failed ACK", "intact"], ["gemini", "stale ACK", "intact"],
  ] as const)("keeps %s's skipped erase history live until binding, %s with %s", async (agent, timing, variant) => {
    const f = agyProofFixture();
    const context = { sessionId: "replay-dependency", generation: 1, roleIncarnation: 0 };
    const previous = ["> Earlier task.", "  Earlier answer."];
    const prompt = "> Run the current task.";
    const spinner = "⣯ Generating...";
    const initial = () => f.redraw([...previous, spinner], true);
    const replacePrefix = (rows: string[]) => "\x1b[1;1H" + rows.map((row) => "\x1b[2K" + row).join("\r\n");
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw(previous);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const ack = () => f.tracker.onRealSubmit("keyboard", {
        agySubmission: { ...context, generation: timing === "stale ACK" ? 2 : 1, token },
      });
      if (timing === "active") ack();
      await initial();
      expect(f.inspect().actionableNotification).toBeNull();
      expect(f.inspect().actionableNotification).toBeNull();
      if (timing === "ACK before mutation") ack();
      if (variant !== "intact") {
        const bad = replacePrefix(["> A foreign prompt.", "  Request cancelled"]);
        if (variant === "before ED2") await f.write(bad + "\x1b[2J\x1b[H" + f.frame([...previous, spinner], true));
        else await f.write(bad);
        expect(f.inspect().actionableNotification).toBeNull();
        if (variant === "restore") {
          await f.write(replacePrefix(previous));
          expect(f.inspect().actionableNotification).toBeNull();
        }
      }
      await f.write("\x1b[3;1H\x1b[J" + f.frame([prompt, spinner], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[3;1H\x1b[J" + f.frame([prompt, "  The genuine answer."]));
      if (timing === "failed ACK") f.tracker.cancelAgySubmission(token);
      else if (timing === "late ACK" || timing === "stale ACK") {
        expect(f.inspect().actionableNotification).toBeNull();
        ack();
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(variant === "intact" && timing !== "failed ACK" && timing !== "stale ACK");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each([["agy", false], ["gemini", true]] as const)("rebases %s's unbound replay on normal ring trim, evicted=%s", async (agent, evicted) => {
    const f = agyProofFixture(24, 12);
    const context = { sessionId: "replay-ring-trim", generation: 1, roleIncarnation: 0 };
    const prior = ["> Earlier task.", "  Earlier answer."];
    const spinner = "⣯ Generating...";
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(Array.from({ length: 28 }, (_, i) => `Prior terminal row ${i}.`).join("\r\n"));
      await f.write("\x1b[H\x1b[J" + f.frame(prior));
      f.inspect();
      const base = f.viewport().baseY!;
      expect(base).toBe(4);
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.redraw([...prior, spinner], true);
      expect(f.inspect().actionableNotification).toBeNull();
      const marker = f.term.markers.find((candidate) => candidate.line === base)!;
      expect(marker).toBeDefined();
      const transcript = Array.from({ length: evicted ? 31 : 25 }, (_, i) => `  Work output ${i}.`);
      await f.write("\x1b[3;1H\x1b[J" + f.frame(["> Run the current task.", ...transcript, spinner], true));
      expect(f.viewport().baseY).toBe(12);
      expect(marker.isDisposed).toBe(evicted);
      if (!evicted) expect(marker.line).toBe(base - 1);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4F\x1b[J" + f.frame(["  The genuine answer."]));
      expect(f.inspect().actionableNotification?.kind === "done").toBe(!evicted);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's bound redraw dependency live until independently rebound", async (agent) => {
    for (const mutated of [false, true]) {
      const f = agyProofFixture();
      const context = { sessionId: "bound-replay", generation: 1, roleIncarnation: 0 };
      const prior = ["> Earlier task.", "  Earlier answer."];
      const prompt = "> Run the current task.";
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw(prior);
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
        await f.write("\x1b[3;1H\x1b[J" + f.frame([prompt, "⣯ Generating..."], true));
        expect(f.inspect().actionableNotification).toBeNull();
        await f.redraw([...prior, prompt], true);
        expect(f.inspect().actionableNotification).toBeNull();
        if (mutated) {
          await f.write("\x1b[H\x1b[J" + f.frame(["> Foreign task.", "  Request cancelled", prompt], true));
          expect(f.inspect().actionableNotification).toBeNull();
        }
        await f.write("\x1b[H\x1b[J" + f.frame([...prior, prompt, "  The genuine answer."]));
        expect(f.inspect().actionableNotification?.kind === "done").toBe(!mutated);
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("separates %s's current rendered draft from the receipt after retirement", async (agent) => {
    const scope = { sessionId: "current-draft", generation: 1, roleIncarnation: 0 };
    for (const [scenario, expectedLost] of [
      ["foreign", true], ["verified clear", true], ["uncertain clear", false], ["concealed witness", false], ["concealed gap", false],
      ["resize", false], ["alternate buffer", false], ["incomplete capture", false], ["intact blocked", false],
    ] as const) {
      const f = agyProofFixture();
      const paint = (input: string[], caret: string, prefix: string[] = [], footer?: string) => {
        let frame = f.frame(prefix).replace("\r\n>\r\n", ["", ...input, ""].join("\r\n"));
        if (footer) frame = frame.replace(/\? for shortcuts[^\r\n]*/, footer);
        return f.write("\x1b[H\x1b[J" + frame + `\x1b[${caret}H`);
      };
      try {
        f.tracker.onAgentChanged(agent);
        await paint([">"], "2;3");
        f.inspect();
        const receipt = f.tracker.prepareAgyDraftInput(agent, scope, { screen: f.viewport(), completeEmpty: true });
        expect(receipt).toBeDefined();
        const first = scenario === "intact blocked" ? "1. Allow once\n2. Deny" : "1. Allow once";
        f.tracker.onAcknowledgedDraftInput(`\x1b[200~${first}\x1b[201~`, { ...scope, agyProof: receipt });
        if (scenario === "intact blocked") await paint(["> 1. Allow once", "  2. Deny"], "3;10");
        else {
          const input = ["> 1. Allow once" + (scenario === "concealed witness" ? "\x1b[8mhidden\x1b[0m" : "")];
          if (scenario === "concealed gap") input.push("\x1b[8mhidden\x1b[0m");
          await paint(input, "2;16");
        }
        f.inspect();
        f.inspect();
        expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBeUndefined();
        if (scenario !== "intact blocked") f.tracker.retireAgyDraftReceipt();

        if (scenario === "intact blocked") {
          await paint(["> 1. Allow once", "  2. Deny"], "4;10", ["■ Rate limit exceeded"]);
        } else if (scenario === "verified clear" || scenario === "uncertain clear") {
          await paint([">"], scenario === "verified clear" ? "2;3" : "2;9");
        } else {
          if (scenario === "resize") { f.term.resize(81, 24); f.term.resize(80, 24); }
          if (scenario === "alternate buffer") await f.write("\x1b[?1049h\x1b[?1049l");
          await paint(["> Foreign content"], "2;18");
        }
        const buffer = f.term.buffer.active;
        const row = buffer.baseY + buffer.cursorY;
        const getLine = buffer.getLine.bind(buffer);
        const partial = scenario === "incomplete capture" ? vi.spyOn(buffer, "getLine").mockImplementation(
          y => y === row ? undefined : getLine(y),
        ) : undefined;
        const screen = f.viewport();
        partial?.mockRestore();
        f.tracker.prepareAcknowledgedScreen(screen, agent, scope);
        expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBeUndefined();
        f.tracker.onScreenSnapshot(screen);
        expect.soft(Boolean(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost), scenario)
          .toBe(expectedLost);
        expect(f.tracker.prepareAgyDraftInput(agent, scope)).toBeUndefined();
        if (scenario === "intact blocked") expect(f.tracker.snapshot().status).toBe("blocked");
        if (scenario === "foreign") {
          f.tracker.onAcknowledgedDraftInput("\x1b\r2. Deny", scope);
          await paint(["❯ 1. Allow once", "  2. Deny"], "2;5", [], "Enter to select · Esc to cancel");
          expect.soft(f.tracker.prepareAcknowledgedScreen(f.viewport(), agent, scope).analysis.menu).not.toBeNull();
        }
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("checks %s's substantive text at the correct submit boundary", async (agent) => {
    const scope = { sessionId: "blank-submit", generation: 1, roleIncarnation: 0 };
    for (const [seed, pending, expected] of [
      ["\x1b\r", "Line B\r", true], [" ", "Line B\r", true],
      ["\x1b\r", "\x7f\r", false], ["\x1b\r", null, false],
    ] as const) {
      const f = agyProofFixture();
      try {
        f.tracker.onAgentChanged(agent);
        await f.write(f.frame([]) + "\x1b[2;3H");
        f.inspect();
        const agyProof = f.tracker.prepareAgyDraftInput(agent, scope, { screen: f.viewport(), completeEmpty: true });
        expect(agyProof).toBeDefined();
        f.tracker.onAcknowledgedDraftInput(seed, { ...scope, agyProof });
        expect(f.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
        const screen = f.viewport();
        const prepared = f.tracker.prepareAcknowledgedScreen(screen, agent, scope);
        const token = f.tracker.stageAgySubmission(screen, agent, scope, pending === null
          ? { kind: "prompt", prepared, standaloneEnter: true, confirmEmptyField: () => true }
          : { kind: "prompt", prepared, pendingInput: { bytes: pending, startingBody: null, firstEditOnEmpty: true } });
        expect.soft(token !== null, JSON.stringify([seed, pending])).toBe(expected);
        expect(f.tracker.prepareAgyDraftInput(agent, scope)).toBeUndefined();
        f.tracker.cancelAgySubmission(token);
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it("projects a fresh mixed edit without reading the terminal or minting a receipt", async () => {
    const f = agyProofFixture();
    const scope = { sessionId: "initial-edit-projection", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged("agy");
      await f.write(f.frame([]) + "\x1b[2;3H");
      const before = f.inspect().snapshot;
      const reads = vi.spyOn(f.term.buffer.active, "getLine");
      for (const data of ["\x1b\r\x1b\r", "\x1b[D\x1b\r", "a\x1b\rb"]) {
        expect(f.tracker.canStartAgyDraftWithChunk(data), JSON.stringify(data)).toBe(true);
      }
      for (const data of ["\x1b[D", "\x7f", "a\x7f", "\x1b\r\x7f", "\x1b[A\x1b\r", "a\x1b[A", "a\r",
        "\x1b\r".repeat(64), "a".repeat(4097)]) {
        expect(f.tracker.canStartAgyDraftWithChunk(data), JSON.stringify(data.slice(0, 16))).toBe(false);
      }
      expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)).toBeNull();
      expect(f.tracker.prepareAgyDraftInput("agy", scope)).toBeUndefined();
      expect(f.tracker.snapshot()).toEqual(before);
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
    } finally { f.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("observes 40 verified current-draft replacements for %s", async (agent) => {
    const scope = { sessionId: "replacement-table", generation: 1, roleIncarnation: 0 };
    const first = "1. Allow once", second = "2. Deny";
    const rail = "─".repeat(70);
    let cases = 0;
    for (const preClear of [false, true]) for (const retired of [false, true]) for (const structural of [false, true]) {
      const fields = [
        ["> Different", 0], ["> Different\n  Tail", 0], ["> Different\n  Tail", 1],
        ["> Different\n\n  Tail", 2], [`> ${first}\n  Different tail`, 1],
      ] as const;
      for (const [field, cursor] of fields) {
        const f = agyProofFixture();
        const prefix = preClear ? ["> first", "● Running (npm test) (ctrl+o to expand)"] : [];
        const writeField = (lines: string[], caretRow: number, erase = false) => f.write(
          (erase ? "\x1b[2J\x1b[H" : "\x1b[H\x1b[J") + [...prefix, rail, ...lines, rail, "? for shortcuts"].join("\r\n") +
          `\x1b[${prefix.length + caretRow + 2};${Math.max(3, lines[caretRow]!.length + 1)}H`,
        );
        const lost = () => f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost;
        try {
          f.tracker.onAgentChanged(agent);
          await f.redraw([]);
          f.inspect();
          if (preClear) {
            const token = f.tracker.stageAgySubmission(f.viewport(), agent, scope, {
              kind: "prompt", pendingInput: { bytes: "first\r", startingBody: { text: "", caretOffset: 0 } },
            });
            expect(token).not.toBeNull();
            f.tracker.onRealSubmit("keyboard", { agySubmission: { ...scope, token } });
          }
          await writeField([">"], 0, true);
          f.inspect();
          const proof = f.tracker.prepareAgyDraftInput(agent, scope, { screen: f.viewport(), completeEmpty: true });
          expect(proof).toBeDefined();
          const authored = structural ? [first, second] : [first];
          f.tracker.onAcknowledgedDraftInput(`\x1b[200~${authored.join("\n")}\x1b[201~`, { ...scope, agyProof: proof });
          await writeField(structural ? [`> ${first}`, `  ${second}`] : [`> ${first}`], authored.length - 1);
          f.inspect();
          expect(f.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
          if (retired) f.tracker.retireAgyDraftReceipt();
          await writeField(field.split("\n"), cursor);
          f.tracker.prepareAcknowledgedScreen(f.viewport(), agent, scope);
          expect(lost()).toBeUndefined();
          if (preClear) await writeField([">"], 0, true);
          else f.inspect();
          expect.soft(lost(), `${preClear}/${retired}/${structural}/${field}/${cursor}`).toBe(true);
          cases += 1;
        } finally {
          f.tracker.dispose();
          expect(f.term.markers).toHaveLength(0);
          f.term.dispose();
        }
      }
    }
    expect(cases).toBe(40);
  });

  it("derives private cursor evidence in the existing masked capture pass", async () => {
    const f = agyProofFixture();
    const buffer = f.term.buffer.active;
    const cell = buffer.getNullCell();
    const getChars = cell.getChars.bind(cell);
    const chars = vi.spyOn(cell, "getChars").mockImplementation(() => {
      expect(cell.isInvisible()).toBe(0);
      return getChars();
    });
    const nullCell = vi.spyOn(buffer, "getNullCell").mockReturnValue(cell);
    const getLine = buffer.getLine.bind(buffer);
    const lines = vi.spyOn(buffer, "getLine");
    try {
      await f.write("\x1b[H\x1b[J" + f.frame([]).replace("\r\n>\r\n", "\r\n> \r\n\r\n") + "\x1b[2;3H");
      const clean = f.viewport();
      expect(getLiveScreenCursorEvidence(clean)?.emptyFieldThrough).toBe(3);
      expect(lines).toHaveBeenCalledTimes(f.term.rows);
      expect(getLiveScreenCursorEvidence({ ...clean })).toBeUndefined();
      expect(Object.keys(clean)).toEqual(["lines", "wrappedLines", "baseY", "cursorY", "cursorX", "rows", "cols", "bufferType"]);
      await f.write("\x1b[3;1H\x1b[8mconcealed\x1b[0m\x1b[2;3H");
      lines.mockClear();
      const masked = f.viewport();
      expect(masked.lines).toEqual(clean.lines);
      expect(lines).toHaveBeenCalledTimes(f.term.rows);
      expect(getLiveScreenCursorEvidence(masked)?.emptyFieldThrough).toBe(2);
      expect(chars).toHaveBeenCalled();

      lines.mockImplementation(y => y === buffer.baseY + buffer.cursorY ? undefined : getLine(y));
      const partial = f.viewport();
      expect(getLiveScreenCursorEvidence(partial)?.emptyFieldThrough).toBeUndefined();
      lines.mockRestore();
      f.term.resize(1001, 24);
      const clamped = f.viewport();
      expect(clamped.cols).toBe(1000);
      expect(getLiveScreenCursorEvidence(clamped)?.emptyFieldThrough).toBeUndefined();
    } finally {
      lines.mockRestore();
      nullCell.mockRestore();
      chars.mockRestore();
      f.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("requires physical evidence for the whole foreign hard field of %s", async (agent) => {
    const scope = { sessionId: "whole-field", generation: 1, roleIncarnation: 0 };
    const rail = "─".repeat(70), conceal = "\x1b[8mhidden\x1b[0m";
    for (const [label, rows, cursor, outside, expected] of [
      ["blank first authored row", [">", "  Different"], 1, false, true],
      ["concealed head", ["> Different" + conceal, "  Tail"], 1, false, false],
      ["concealed tail", ["> Different", "  Tail" + conceal], 0, false, false],
      ["concealed gap", ["> Different", conceal, "  Tail"], 2, false, false],
      ["written padding", ["> Different", "  Tail   "], 0, false, false],
      ["outside field only", ["> Different", "  Tail"], 0, true, true],
      ["only an extra blank row", ["> First", ""], 0, false, false],
      ["wrapped continuation", ["> " + "x".repeat(100)], 1, false, false],
    ] as const) {
      const f = agyProofFixture();
      const paint = (body: readonly string[], cursorRow: number, preceding: string[] = []) => {
        const col = body[cursorRow]?.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().length ?? 4;
        return f.write("\x1b[H\x1b[J" + [...preceding, rail, ...body, rail, "? for shortcuts"].join("\r\n") +
          `\x1b[${preceding.length + cursorRow + 2};${Math.max(3, col + 1)}H`);
      };
      try {
        f.tracker.onAgentChanged(agent);
        await paint([">"], 0);
        f.inspect();
        const receipt = f.tracker.prepareAgyDraftInput(agent, scope, { screen: f.viewport(), completeEmpty: true });
        expect(receipt).toBeDefined();
        f.tracker.onAcknowledgedDraftInput("First", { ...scope, agyProof: receipt });
        await paint(["> First"], 0);
        f.inspect();
        f.tracker.retireAgyDraftReceipt();
        await paint(rows, cursor, outside ? [conceal] : []);
        f.tracker.prepareAcknowledgedScreen(f.viewport(), agent, scope);
        expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBeUndefined();
        f.inspect();
        expect.soft(Boolean(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost), label).toBe(expected);
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's rendered receipt history through edits and witnessed pre-clear frames", async (agent) => {
    const scope = { sessionId: "rendered-receipt", generation: 1, roleIncarnation: 0 };
    const tool = "● Running (npm test) (ctrl+o to expand)";
    for (const history of ["single line", "extension after multiline", "pre-write exact caret", "qualified pre-clear",
      "qualified pre-clear wait", "qualified pre-clear blocked intact", "qualified pre-clear blocked intact retired"]) {
      const f = agyProofFixture();
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw([]);
        f.inspect();
        const preClear = history.startsWith("qualified pre-clear");
        if (preClear) {
          const token = f.tracker.stageAgySubmission(f.viewport(), agent, scope, {
            kind: "prompt", pendingInput: { bytes: "first\r", startingBody: { text: "", caretOffset: 0 } },
          });
          expect(token).not.toBeNull();
          f.tracker.onRealSubmit("keyboard", { agySubmission: { ...scope, token } });
          await f.redraw(["> first", tool]);
          f.inspect();
        }
        const multiline = history !== "single line";
        const draft = multiline ? "line1\nline2" : "hello";
        const receipt = f.tracker.prepareAgyDraftInput(agent, scope, { screen: f.viewport(), completeEmpty: true });
        expect(receipt).toBeDefined();
        f.tracker.onAcknowledgedDraftInput(`\x1b[200~${draft}\x1b[201~`, { ...scope, agyProof: receipt });
        if (history === "qualified pre-clear wait") {
          const wait = f.frame(["Waiting for your answer"]).replace(/\? for shortcuts[^\r\n]*/, "Enter to submit · Esc to cancel");
          await f.write("\x1b[3;1H\x1b[J" + wait + "\x1b[5;3H");
          const screen = f.viewport();
          const prepared = f.tracker.prepareAcknowledgedScreen(screen, agent, scope);
          expect(classifyLiveBottomWidget(agent, screen, prepared)?.status).toBe("needs_input");
        } else {
          const rows = multiline ? ["> line1", "  line2"] : ["> hello"];
          const blocked = history.startsWith("qualified pre-clear blocked intact");
          const paint = f.frame(blocked ? ["■ Rate limit exceeded"] : []).replace("\r\n>\r\n", ["", ...rows, ""].join("\r\n"));
          const offset = preClear ? 2 : 0;
          await f.write(`\x1b[${offset + 1};1H\x1b[J` + paint + `\x1b[${offset + rows.length + 1 + Number(blocked)};8H`);
          if (blocked) {
            const screen = f.viewport();
            const prepared = f.tracker.prepareAcknowledgedScreen(screen, agent, scope);
            expect(prepared.analysis.matchedAcknowledgedDraft).toBe(true);
            expect(classifyLiveBottomWidget(agent, screen, prepared)?.status).toBe("blocked");
            if (history.endsWith("retired")) f.tracker.retireAgyDraftReceipt();
          }
        }
        if (history === "pre-write exact caret") {
          const extend = f.tracker.prepareAgyDraftInput(agent, scope, {
            screen: f.viewport(), completeEmpty: false, body: { text: draft, caretOffset: draft.length },
          });
          expect(extend).toBeDefined();
          f.tracker.onAcknowledgedDraftInput("!", { ...scope, agyProof: extend });
        } else if (!preClear) {
          f.inspect();
          if (history === "extension after multiline") {
            const extend = f.tracker.prepareAgyDraftInput(agent, scope);
            expect(extend).toBeDefined();
            f.tracker.onAcknowledgedDraftInput("!", { ...scope, agyProof: extend });
          }
        }
        const afterClear = preClear ? ["> first", "● Ran (npm test) (ctrl+o to expand)", "  Done."] : [];
        if (history.startsWith("qualified pre-clear blocked intact")) {
          await f.write("\x1b[2J\x1b[H" + f.frame(["> first", tool]) + "\x1b[4;3H");
          expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost, history).toBeUndefined();
          expect(f.tracker.prepareAgyDraftInput(agent, scope), history).toBeUndefined();
        }
        await f.write("\x1b[2J\x1b[H" + f.frame(afterClear) + "\x1b[2A\r\x1b[2C");
        if (history.startsWith("qualified pre-clear blocked intact")) {
          expect.soft(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost, history).toBe(true);
        }
        f.inspect();
        expect(f.tracker.prepareAgyDraftInput(agent, scope), history).toBeUndefined();
        if (!multiline) f.tracker.onAcknowledgedDraftInput("\x1b\rworld", scope);
        expect(f.tracker.stageAgySubmission(f.viewport(), agent, scope, {
          kind: "prompt", standaloneEnter: true, confirmEmptyField: () => true,
        })).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("rejects %s's unretained placeholder as a staged empty draft", async (agent) => {
    const f = agyProofFixture();
    const scope = { sessionId: "unretained-input", generation: 1, roleIncarnation: 0 };
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw([]);
      f.inspect();
      f.tracker.syncAcknowledgedDraft("x".repeat(4097), 4097, scope);
      expect(f.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.unretained).toBeDefined();
      expect(f.tracker.stageAgySubmission(f.viewport(), agent, scope, { kind: "prompt" })).toBeNull();
      expect(f.tracker.hasStagedAgySubmission()).toBe(false);
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("attributes %s's repainted heading when its head has scrolled above the viewport", async (agent) => {
    const f = agyProofFixture(8);
    const scope = { sessionId: "clipped-reprint", generation: 1, roleIncarnation: 0 };
    const first = ["Document the visible interface.", "Permission required"];
    const echo = ["> " + first[0], "  " + first[1]];
    const next = ["1. Check build", "2. Report results", "3. Verify status"];
    const clear = "\x1b[2J\x1b[H", spinner = "⣯ Generating...";
    const editor = (body: string[], draft: string[], working = false) => f.frame(body, working).replace("\r\n>\r\n",
      ["", `> ${draft[0]}`, ...draft.slice(1).map(text => "  " + text), ""].join("\r\n"));
    try {
      f.tracker.onAgentChanged(agent);
      f.tracker.syncAcknowledgedDraft(first.join("\n"), 4, scope);
      await f.write(clear + editor([], first) + "\x1b[3;20H");
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, scope, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...scope, token } });
      await f.redraw([...echo, spinner], true);
      expect(f.inspect().snapshot.status).toBe("working");
      const filler = Array.from({ length: 10 }, (_, i) => `  Progress row ${i}`);
      await f.write("\x1b[3;1H\x1b[J" + f.frame([...filler, spinner], true));
      expect(f.inspect().snapshot.status).toBe("working");
      const retired = f.term.buffer.active.baseY;
      expect(retired).toBeGreaterThan(2);
      f.tracker.syncAcknowledgedDraft(next.join("\n"), 4, scope);
      await f.write(clear + editor([...echo, spinner], next, true) + "\x1b[4;5H");
      const screen = f.viewport();
      expect(screen.baseY).toBe(retired + 1);
      expect(screen.lines[0]?.trimEnd()).toBe(echo[1]);
      const prepared = f.tracker.prepareAcknowledgedScreen(screen, agent, scope);
      expect(prepared.analysis.menu).toBeNull();
      expect(prepared.analysis.matchedAcknowledgedDraft).toBe(true);
      expect(f.inspect().actionableNotification).toBeNull();
      expect(f.tracker.snapshot().status).toBe("working");
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("records %s's replay dependency in normal observation but not in an editor query", async (agent) => {
    const scope = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H", inplace = "\x1b[H\x1b[J";
    const prior = ["> Previous task.", "  The earlier reply."];
    const authored = ["Document the visible interface.", "Permission required"];
    const echo = ["> " + authored[0], "  " + authored[1]];
    const next = ["1. Check build", "2. Report results"];
    const draw = (body: string[], draft: string[], working = false) => [
      ...body, rail, "> " + draft[0], ...draft.slice(1).map(text => "  " + text), rail,
      working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + `\x1b[${body.length + 2};5H`;
    for (const phase of ["intact", "query before mutation", "normal observation before mutation"]) {
      const f = agyProofFixture();
      try {
        f.tracker.onAgentChanged(agent);
        f.tracker.syncAcknowledgedDraft(authored.join("\n"), 4, scope);
        await f.write(clear + draw(prior, authored));
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, scope, { kind: "prompt" });
        expect(token).not.toBeNull();
        f.tracker.onRealSubmit("keyboard", { agySubmission: { ...scope, token } });
        await f.write(clear + draw([...prior, ...echo], next, true));
        f.tracker.syncAcknowledgedDraft(next.join("\n"), 4, scope);
        const preview = () => f.tracker.prepareAcknowledgedScreen(f.viewport(), agent, scope);
        expect(preview().analysis.menu?.hasHeader).toBe(true);
        if (phase !== "query before mutation") {
          expect(f.inspect().snapshot.status).toBe("working");
          expect(preview().analysis.menu).toBeNull();
        }
        const spinner = "⣯ Generating...";
        if (phase === "intact") {
          await f.write(inplace + draw([...prior, ...echo, spinner], next, true));
          f.inspect();
        } else {
          await f.write(inplace + draw([...echo, spinner], next, true));
          expect(f.inspect().actionableNotification?.kind).not.toBe("done");
          if (phase === "normal observation before mutation") {
            await f.write(inplace + draw([...prior, ...echo, spinner], next, true));
            expect(f.inspect().actionableNotification?.kind).not.toBe("done");
          }
        }
        await f.redraw([...echo, "  The answer is complete."]);
        expect(f.inspect().actionableNotification?.kind === "done", phase).toBe(phase !== "normal observation before mutation");
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("does not attribute %s's pending or rejected submission to an editor query", async (agent) => {
    const scope = { sessionId: "session-a", generation: 1, roleIncarnation: 0 };
    const first = ["Document the visible interface.", "Permission required"];
    const next = ["1. Check build", "2. Report results"];
    const clear = "\x1b[2J\x1b[H";
    for (const disposition of ["rejection", "stale role ACK"]) {
      const f = agyProofFixture();
      const editor = (body: string[], draft: string[], working = false) => f.frame(body, working).replace("\r\n>\r\n",
        ["", `> ${draft[0]}`, `  ${draft[1]}`, ""].join("\r\n")) + `\x1b[${body.length + 2};5H`;
      try {
        f.tracker.onAgentChanged(agent);
        f.tracker.syncAcknowledgedDraft(first.join("\n"), 4, scope);
        await f.write(clear + editor([], first));
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, scope, { kind: "prompt" });
        expect(token).not.toBeNull();
        const echo = ["> " + first[0], "  " + first[1]];
        await f.write(clear + editor([...echo, "⣯ Generating..."], next, true));
        f.tracker.syncAcknowledgedDraft(next.join("\n"), 4, scope);
        const query = () => f.tracker.prepareAcknowledgedScreen(f.viewport(), agent, scope);
        expect(query().analysis.menu?.hasHeader).toBe(true);
        expect(f.inspect().actionableNotification?.kind).not.toBe("done");
        expect(f.tracker.hasStagedAgySubmission()).toBe(true);
        if (disposition === "rejection") f.tracker.cancelAgySubmission(token);
        else f.tracker.onRealSubmit("keyboard", { agySubmission: { ...scope, token, roleIncarnation: 1 } });
        expect(f.tracker.hasStagedAgySubmission()).toBe(false);
        f.tracker.syncAcknowledgedDraft(next.join("\n"), 4, scope);
        expect(query().analysis.menu?.hasHeader).toBe(true);
        await f.redraw([...echo, "  The answer is complete."]);
        expect(f.inspect().actionableNotification?.kind).not.toBe("done");
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("retires %s's rejected predecessor without disturbing a marked completion", async (agent) => {
    const prior = ["> Earlier task.", "  Request cancelled.", "  Prior reference A.", "  Prior reference B."];
    const neutral = prior.map((_line, i) => `Neutral row ${i}.`);
    const prompt = "> Run the current task.";
    const spinner = "⣯ Generating...";
    const answer = "  The genuine answer.";
    for (const phase of ["acquiring", "bound", "rebound after neutral redraw"]) {
      for (const direct of [false, true]) {
        const f = agyProofFixture();
        const context = { sessionId: "retired-predecessor", generation: 1, roleIncarnation: 0 };
        const repaint = (rows: string[], working = false) => f.write("\x1b[5;1H\x1b[J" + f.frame(rows, working));
        const replacePrefix = (rows: string[]) => f.write("\x1b[H" + rows.map(row => "\x1b[2K" + row).join("\r\n"));
        try {
          f.tracker.onAgentChanged(agent);
          await f.redraw(prior);
          f.inspect();
          const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
          expect(token).not.toBeNull();
          f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
          if (phase !== "acquiring") {
            await repaint([prompt, spinner], true);
            expect(f.inspect().actionableNotification).toBeNull();
          }
          if (phase === "rebound after neutral redraw") {
            await f.redraw([...neutral, prompt, spinner], true);
            expect(f.inspect().actionableNotification).toBeNull();
          } else {
            await replacePrefix(["> Foreign task.", "  A different prior result.", "  No longer the same witness.", prior[3]!]);
            expect(f.inspect().actionableNotification).toBeNull();
          }
          await replacePrefix(prior);
          expect(f.inspect().actionableNotification).toBeNull();
          if (phase === "acquiring") {
            await repaint([prompt, spinner], true);
            expect(f.inspect().actionableNotification).toBeNull();
          }
          if (direct) await f.write("\x1b[6;1H\x1b[J" + f.frame([answer]));
          else await f.redraw([...prior, prompt, answer]);
          expect(f.inspect().actionableNotification?.kind === "done", phase).toBe(direct);
          expect(f.inspect().actionableNotification).toBeNull();
        } finally {
          f.tracker.dispose();
          expect(f.term.markers).toHaveLength(0);
          f.term.dispose();
        }
      }
    }
  });

  it.each(["agy", "gemini"] as const)("preserves %s's qualified erase during a prospective write", async (agent) => {
    for (const clipped of [false, true]) {
      const f = agyProofFixture();
      const context = { sessionId: "qualified-overlap-erase", generation: 1, roleIncarnation: 0 };
      const prompt = "> Run the current task.";
      const running = "● Running (echo test) (ctrl+o to expand)";
      const ran = "● Ran (echo test) (ctrl+o to expand)";
      try {
        await f.ready(agent);
        await f.redraw([prompt, running, "⣯ Generating..."], true);
        expect(f.inspect().snapshot.status).toBe("working");
        const padding = clipped ? Array.from({ length: 34 }, () => "  Running 1 hook") : [];
        await f.write("\x1b[2;1H\x1b[J" + f.frame([ran, ...padding]));
        expect(f.inspect().actionableNotification).toBeNull();
        expect(f.viewport().baseY! > 0).toBe(clipped);
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        await f.redraw([prompt, ran, "  The genuine answer."]);
        expect(f.inspect().actionableNotification).toBeNull();
        f.tracker.cancelAgySubmission(token);
        expect(f.inspect().actionableNotification?.kind).toBe("done");
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each([["agy", false], ["gemini", true]] as const)("rebases %s's bound replay on normal ring trim, evicted=%s", async (agent, evicted) => {
    const f = agyProofFixture(24, 12);
    const context = { sessionId: "bound-replay-ring-trim", generation: 1, roleIncarnation: 0 };
    const prior = ["> Earlier task.", "  Earlier answer."];
    const prompt = "> Run the current task.";
    try {
      f.tracker.onAgentChanged(agent);
      await f.write(Array.from({ length: 28 }, (_, i) => `Prior terminal row ${i}.`).join("\r\n"));
      await f.write("\x1b[H\x1b[J" + f.frame(prior));
      f.inspect();
      const base = f.viewport().baseY!;
      expect(base).toBe(4);
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[3;1H\x1b[J" + f.frame([prompt, "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      await f.redraw([...prior, prompt], true);
      expect(f.inspect().actionableNotification).toBeNull();
      const marker = f.term.markers.find(candidate => candidate.line === base)!;
      expect(marker).toBeDefined();
      const rows = Array.from({ length: evicted ? 31 : 25 }, (_, i) => `  Work output ${i}.`);
      await f.write("\x1b[3;1H\x1b[J" + f.frame([prompt, ...rows, "⣯ Generating..."], true));
      expect(f.viewport().baseY).toBe(12);
      expect(marker.isDisposed).toBe(evicted);
      if (!evicted) expect(marker.line).toBe(base - 1);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[4F\x1b[J" + f.frame(["  The genuine answer."]));
      expect(f.inspect().actionableNotification?.kind === "done").toBe(!evicted);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("uses %s's real pre-echo layout across a second clear", async (agent) => {
    for (const replayed of [false, true]) {
      const f = agyProofFixture();
      const context = { sessionId: "repeat-pre-echo", generation: 1, roleIncarnation: 0 };
      const prior = ["> Earlier task.", "  Earlier answer."];
      const prefix = replayed ? prior : [];
      const prompt = "> Run the current task.";
      const clear = "\x1b[2J\x1b[H";
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw(prior);
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        await f.write(clear + f.frame([...prefix, "⣯ Thinking..."], true) + clear + f.frame([...prefix, prompt, "⣯ Generating..."], true));
        expect(f.inspect().actionableNotification).toBeNull();
        await f.redraw([...prefix, prompt, "  The genuine answer."]);
        expect(f.inspect().actionableNotification).toBeNull();
        f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
        expect(f.inspect().actionableNotification?.kind).toBe("done");
        expect(f.inspect().actionableNotification).toBeNull();
      } finally { f.dispose(); }
    }
  });

  it.each([
    ["agy", false], ["agy", true], ["gemini", false], ["gemini", true],
  ] as const)("keeps %s's unsampled first Working evidence across ED2, staged=%s", async (agent, staged) => {
    for (const variant of ["clean", "cancelled", "tool omitted", "tool resolved"]) {
      const f = agyProofFixture();
      const context = { sessionId: "first-working-erase", generation: 1, roleIncarnation: 0 };
      const prompt = "> Run the current task.";
      const running = "● Running (echo C) (ctrl+o to expand)";
      const outgoing = variant === "cancelled" ? ["  Request cancelled"] : variant.startsWith("tool") ? [running] : [];
      const replacement = variant === "tool resolved" ? [running.replace("Running", "Ran")] : [];
      const redraw = (lines: string[], working = false) => "\x1b[2J\x1b[H" + f.frame(lines, working);
      try {
        f.tracker.onAgentChanged(agent);
        await f.redraw([]);
        f.inspect();
        const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
        expect(token).not.toBeNull();
        const ack = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
        if (!staged) ack();
        await f.write(redraw([prompt, ...outgoing, "⣯ Generating..."], true) +
          redraw([prompt, ...replacement, "  The genuine answer."]));
        if (staged) {
          expect(f.inspect().actionableNotification).toBeNull();
          ack();
        }
        expect(f.inspect().actionableNotification?.kind === "done", variant).toBe(variant === "clean" || variant === "tool resolved");
        expect(f.inspect().actionableNotification).toBeNull();
      } finally {
        f.tracker.dispose();
        expect(f.term.markers).toHaveLength(0);
        f.term.dispose();
      }
    }
  });

  it.each([
    ["agy", "current at top", true], ["gemini", "current at top", true],
    ["agy", "exact history", true], ["gemini", "neutral wrapped padding", true],
    ["agy", "changed history", false], ["gemini", "foreign fenced copy", false],
    ["agy", "exact history then foreign", false], ["gemini", "current at top after scroll", true],
    ["gemini", "mutated outgoing history", false],
  ] as const)("rebuilds %s's next turn from the witnessed ED2 top with %s", async (agent, prefix, done) => {
    const f = agyProofFixture();
    const context = { sessionId: "clear-prefix", generation: 1, roleIncarnation: 0 };
    const prior = ["> First task.", "● Ran (echo first) (ctrl+o to expand)", "  First task finished."];
    const current = "> The current task.";
    try {
      await f.ready(agent);
      await f.redraw([prior[0]!, prior[1]!.replace("Ran", "Running"), "⣯ Generating..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      await f.redraw(prior);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      await f.write("\x1b[4;1H\x1b[J" + f.frame([current, "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      const preceding = prefix === "exact history" ? prior
        : prefix === "neutral wrapped padding" ? ["x".repeat(82), ""]
          : prefix === "changed history" || prefix === "mutated outgoing history"
            ? [prior[0]!, prior[1]!, "  Changed historical answer."]
            : prefix === "foreign fenced copy" ? ["> A foreign prompt.", "  Request cancelled", "  ```md"]
              : prefix === "exact history then foreign" ? [...prior, "> A foreign prompt."] : [];
      const answer = prefix === "current at top after scroll"
        ? Array.from({ length: 28 }, (_, i) => `  Verified response line ${i}.`) : ["  The genuine answer."];
      const mutate = prefix === "mutated outgoing history" ? "\x1b[3;1H\x1b[2K" + preceding[2] : "";
      await f.write(mutate + "\x1b[2J\x1b[H" + f.frame([...preceding, current, ...answer]));
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", false, "working", true], ["gemini", true, "working", true],
    ["agy", true, "ready only", false], ["gemini", false, "cancelled", false],
    ["agy", false, "tool", false], ["gemini", true, "foreign", false],
    ["agy", false, "prose with Working footer", false], ["gemini", true, "prose with Working footer", false],
  ] as const)("keeps %s's exact history and pre-echo Working private, staged=%s, %s", async (agent, staged, variant, done) => {
    const f = agyProofFixture();
    const context = { sessionId: "pre-echo-working", generation: 1, roleIncarnation: 0 };
    const prior = "> First unanswered task.";
    const current = "> The current task.";
    const spinner = "⣯ Generating...";
    const middle = variant === "cancelled" ? ["  Request cancelled"] : variant === "tool"
      ? ["● Running (echo C) (ctrl+o to expand)"] : variant === "foreign" ? ["> A foreign prompt."] : [];
    try {
      await f.ready(agent);
      await f.redraw([prior, spinner], true);
      expect(f.inspect().snapshot.status).toBe("working");
      f.tracker.onInterrupt();
      await f.redraw([prior]);
      expect(f.inspect().snapshot.status).toBe("idle");
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const ack = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (!staged) ack();
      await f.redraw([prior, ...middle, variant === "prose with Working footer" ? "  Unrelated outgoing reply." : spinner], true);
      expect(f.inspect().actionableNotification).toBeNull();
      if (variant !== "ready only") {
        await f.redraw([prior, current, spinner], true);
        expect(f.inspect().actionableNotification).toBeNull();
      }
      await f.redraw([prior, current, "  The genuine answer."]);
      if (staged) {
        expect(f.inspect().actionableNotification).toBeNull();
        ack();
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", false, false, "working"], ["gemini", true, false, "working"],
    ["agy", true, false, "working"], ["gemini", false, false, "working"],
    ["agy", false, true, "working"], ["gemini", false, true, "working"],
    ["agy", true, false, "ready only"], ["gemini", false, true, "ready only"],
    ["agy", false, false, "cancelled"], ["gemini", true, false, "tool"], ["agy", false, true, "fence"],
  ] as const)("keeps %s's pre-echo row private with history=%s, previously erased=%s, %s", async (agent, withHistory, erased, variant) => {
    const f = agyProofFixture();
    const context = { sessionId: "pre-echo-origin", generation: 1, roleIncarnation: 0 };
    const prior = withHistory ? ["> A previous task.", "  The previous task is complete."] : [];
    const current = "> The current task.";
    const spinner = "⣯ Generating...";
    const extra = variant === "cancelled" ? ["  Request cancelled"] : variant === "tool"
      ? ["● Running (echo C) (ctrl+o to expand)"] : variant === "fence" ? ["  ~~~md"] : [];
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw(prior);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      if (erased) {
        await f.redraw([...prior, ...extra, spinner], true);
      } else {
        const working = f.frame([...extra, spinner], true).split("\r\n").map((line) => "\x1b[2K" + line).join("\r\n");
        await f.write(`\x1b[${prior.length + 1};1H` + working);
      }
      expect(f.inspect().actionableNotification).toBeNull();
      if (variant !== "ready only") {
        await f.redraw([...prior, current, spinner], true);
        expect(f.inspect().actionableNotification).toBeNull();
      }
      await f.redraw([...prior, current, "  The genuine answer."]);
      expect(f.inspect().actionableNotification).toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      expect(f.inspect().actionableNotification?.kind === "done").toBe(variant === "working");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", false, "cancelled", false], ["gemini", false, "tool omitted", false],
    ["agy", true, "cancelled", false], ["gemini", true, "tool accounted", true],
    ["agy", false, "unframed", false], ["gemini", true, "foreign then cancelled", false],
    ["agy", false, "foreign", false], ["gemini", true, "clean", true],
  ] as const)("keeps %s's outgoing evidence across viewport ED2s, staged=%s, %s", async (agent, staged, variant, done) => {
    const f = agyProofFixture();
    const context = { sessionId: "viewport-erases", generation: 1, roleIncarnation: 0 };
    const prompt = "> Run the current task.";
    const first = "● Running (echo A) (ctrl+o to expand)";
    const extra = "● Running (echo C) (ctrl+o to expand)";
    const redraw = (body: string[], working = false) => "\x1b[2J\x1b[H" + f.frame(body, working);
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw([]);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const ack = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (!staged) ack();
      await f.redraw([prompt, first, "⣯ Generating..."], true);
      expect(f.inspect().actionableNotification).toBeNull();
      const middle = variant === "cancelled" ? ["  Request cancelled"]
        : variant === "foreign" ? ["> A different prompt."]
          : variant === "foreign then cancelled" ? ["> A different prompt.", "  Request cancelled"]
            : variant === "tool omitted" || variant === "tool accounted" ? [extra] : [];
      const outgoing = variant === "unframed" ? "\x1b[3;1H\x1b[J" + extra + "\r\n"
        : redraw([prompt, first, ...middle, "⣯ Generating..."], true);
      await f.write(outgoing + redraw([prompt, first.replace("Running", "Ran"),
        ...(variant === "tool accounted" ? [extra.replace("Running", "Ran")] : []), "  The genuine answer."]));
      expect(f.viewport().baseY).toBe(0);
      if (staged) {
        expect(f.inspect().actionableNotification).toBeNull();
        ack();
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", false, "● Running (echo C) (ctrl+o to expand)"],
    ["gemini", true, "● Running (echo C) (ctrl+o to expand)"],
    ["agy", true, "  Request cancelled"], ["gemini", false, "  Request cancelled"],
    ["agy", false, "> A foreign prompt."], ["gemini", true, "> A foreign prompt."],
    ["agy", true, "  Incomplete reply text."], ["gemini", false, "  Incomplete reply text."],
  ] as const)("rejects an extra row in %s's split Working render, staged=%s, %s", async (agent, staged, extra) => {
    const f = agyProofFixture();
    const context = { sessionId: "split-work-check", generation: 1, roleIncarnation: 0 };
    const prompt = "> Run the current task.";
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw([]);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      const ack = () => f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      if (!staged) ack();
      await f.write("\x1b[2J\x1b[H" + prompt + "\r\n⣯ Generating...");
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\r\n" + extra + "\x1b[2J\x1b[H" + f.frame([prompt, "  The genuine answer."]));
      expect(f.inspect().actionableNotification).toBeNull();
      if (staged) ack();
      expect(f.inspect().actionableNotification).toBeNull();
      expect(f.tracker.snapshot().confirmedCompletion).toBe(false);
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "sampled Working", "omit tool", false], ["gemini", "sampled early Ready", "omit tool", false],
    ["agy", "sampled early Ready", "resolve tool", true], ["gemini", "sampled Working", "resolve tool", true],
    ["agy", "sampled Working", "redraw", true], ["gemini", "same write", "redraw", true],
    ["agy", "same write", "next seam", true], ["gemini", "sampled Working", "next seam", true],
    ["agy", "sampled early Ready", "no answer", false],
  ] as const)("carries %s's qualified repaint through %s to %s", async (agent, observation, final, done) => {
    const f = agyProofFixture();
    const context = { sessionId: "clipped-erases", generation: 1, roleIncarnation: 0 };
    const prompt = "> Run the current task.";
    const running = (name: string) => `● Running (echo ${name}) (ctrl+o to expand)`;
    const ran = (name: string) => running(name).replace("Running", "Ran");
    const redraw = (body: string[], working = false) => "\x1b[2J\x1b[H" + f.frame(body, working);
    try {
      f.tracker.onAgentChanged(agent);
      await f.redraw([]);
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), agent, context, { kind: "prompt" });
      expect(token).not.toBeNull();
      await f.redraw([prompt, running("A"), running("B"), "⣯ Generating..."], true);
      expect(f.inspect().actionableNotification).toBeNull();
      await f.write("\x1b[3;1H\x1b[J" + f.frame([ran("B"), ...Array.from({ length: 112 }, (_, i) => `  Result line ${i}`)]));
      expect(f.viewport().baseY).toBe(95);
      expect(f.inspect().actionableNotification).toBeNull();
      const working = observation !== "sampled early Ready";
      const middle = redraw([prompt, ran("A"), ran("B"), running("C"),
        ...(final === "next seam" ? Array.from({ length: 28 }, (_, i) => `  Current output ${i}`) : []),
        ...(working ? ["⣯ Generating..."] : [])], working);
      const answer = final === "no answer" ? [] : ["  The genuine answer."];
      const last = final === "redraw" || final === "next seam" ? redraw([prompt, ran("A"), ran("B"), ran("C"), ...answer])
        : "\x1b[4;1H\x1b[J" + f.frame([...(final === "omit tool" ? [] : [ran("C")]), ...answer]);
      if (observation === "same write") await f.write(middle + last);
      else {
        await f.write(middle);
        expect(f.inspect().actionableNotification).toBeNull();
        await f.write(last);
      }
      expect(f.viewport().baseY! > 95).toBe(final === "next seam");
      expect(f.inspect().actionableNotification).toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
      expect(f.inspect().actionableNotification).toBeNull();
    } finally {
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
      f.term.dispose();
    }
  });

  it("keeps active and staged Agy ownership separate during one bounded ED2 observation", async () => {
    const f = agyProofFixture();
    const context = { sessionId: "dual-erase", generation: 1, roleIncarnation: 0 };
    const first = "> The earlier request.";
    const second = "> The submitted request.";
    const tool = "● Running (check second) (ctrl+o to expand)";
    try {
      await f.start([first, "● Running (check first) (ctrl+o to expand)"]);
      const earlier = f.term.markers.find((marker) => marker.line === 0)!;
      await f.write("\x1b[3;1H\x1b[J" + f.frame(Array.from({ length: 38 }, (_, i) => `  Earlier output ${i}.`)));
      f.inspect();
      const token = f.tracker.stageAgySubmission(f.viewport(), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      await f.write("\x1b[3F\x1b[J" + f.frame([second, tool, "⣯ Generating..."], true));
      expect(f.inspect().actionableNotification).toBeNull();
      const buffer = f.term.buffer.active;
      const base = buffer.baseY;
      expect(earlier.isDisposed).toBe(false);
      const current = f.term.markers.find((marker) => marker.line >= base && buffer.getLine(marker.line)?.translateToString(true) === second)!;
      expect(current).toBeDefined();
      const reads = vi.spyOn(buffer, "getLine");
      await f.write(`\x1b[2J\x1b[${current.line - base + 1};1H` +
        f.frame([second, tool.replace("Running", "Ran"), "  The submitted request is complete."]));
      const belowViewport = reads.mock.calls.filter(([row]) => row < base);
      expect(belowViewport.length).toBeGreaterThan(0);
      expect(new Set(belowViewport.map(([row]) => row)).size).toBeLessThanOrEqual(65);
      expect(f.inspect().actionableNotification).toBeNull();
      f.tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
      reads.mockRestore();
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "prompt", false, false], ["gemini", "prompt", true, false],
    ["agy", "command", true, false], ["gemini", "command", false, false],
    ["gemini", "prompt", false, true], ["agy", "prompt", true, true],
    ["gemini", "command", true, true], ["agy", "command", false, true],
  ] as const)("checks the full horizontally wrapped %s %s identity, changed %s, clipped %s", async (agent, kind, changed, clipped) => {
    const f = agyProofFixture();
    const head = "> " + "x".repeat(78);
    const ordinary = "> Check the command.";
    const suffix = "─".repeat(80);
    const finalSuffix = changed ? "━".repeat(80) : suffix;
    const tool = (state: "Running" | "Ran", body: string) => {
      return `● ${state} (` + "x".repeat(80 - "● Running (".length) + body + "end) (ctrl+o to expand)";
    };
    try {
      await f.ready(agent);
      await f.redraw(kind === "prompt"
        ? [head + suffix, "⣯ Generating..."]
        : [ordinary, tool("Running", suffix), "⣯ Generating..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      const answer = clipped ? Array.from({ length: 36 }, (_, i) => `  Verified answer line ${i}.`) : ["  The real answer is complete."];
      const result = kind === "prompt" ? [head + finalSuffix, ...answer] : [ordinary, tool("Ran", finalSuffix), ...answer];
      if (clipped) {
        const firstReply = kind === "prompt" ? 3 : 5;
        if (changed && kind === "prompt") await f.write("\x1b[H" + head + finalSuffix);
        if (kind === "command") await f.write("\x1b[2;1H\x1b[K" + tool("Ran", finalSuffix) + "\x1b[K\r\n\x1b[J" + f.frame(answer));
        else await f.write(`\x1b[${firstReply};1H\x1b[J` + f.frame(answer));
        expect(f.viewport().baseY!).toBeGreaterThan(4);
        expect(f.term.buffer.active.getLine(kind === "prompt" ? 1 : 2)?.isWrapped).toBe(true);
      } else {
        await f.redraw(result);
        expect(f.viewport().wrappedLines?.some(Boolean)).toBe(true);
      }
      expect(f.inspect().actionableNotification?.kind === "done").toBe(!changed);
    } finally { f.dispose(); }
  });

  it.each([
    ["agy", "Searching the relevant files"],
    ["gemini", "I found the relevant files"],
    ["agy", "Reviewing the match in git.ts"],
  ] as const)("keeps %s working during a prose-bearing spinner on an early Ready footer", async (agent, thought) => {
    const f = agyProofFixture();
    const prompt = "> Inspect the fixture.";
    const answer = "  The verified answer.";
    const spinner = `⣯  ${thought}... 21s`;
    try {
      await f.ready(agent);
      await f.redraw([prompt, "⣯ Generating..."], true);
      expect(f.inspect().snapshot.status).toBe("working");
      await f.redraw([prompt, answer, spinner]);
      expect(f.inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      expect(classifyLiveBottomWidget("claude", f.viewport())?.status).toBe("idle");
      await f.redraw([prompt, "  ~~~text", spinner, "  ~~~", "  " + spinner, "  ⣯ Generating...", "X".repeat(80) + spinner, answer]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("uses the same Agy fence grammar without a terminal, and excludes editable spinner text", async () => {
    const f = agyProofFixture();
    const spinner = "⣯  Reviewing the match in git.ts... 21s";
    const draft = f.frame([]).replace("\r\n>\r\n", `\r\n> Explain this example.\r\n  ${spinner}\r\n`);
    try {
      await f.write(draft + "\x1b[2A\r\x1b[8C");
      expect(classifyLiveBottomWidget("agy", f.viewport())?.status).toBe("idle");
    } finally { f.dispose(); }
    const content = [
      "> Explain this example.", "  ~~~~text", "  ~~~", "> A quoted command.",
      "● Running (quoted output) (ctrl+o to expand)", spinner,
    ];
    const footer = ["─".repeat(70), ">", "─".repeat(70), "? for shortcuts"];
    expect(classifyLiveBottomWidget("gemini", screen([
      ...content, "  ~~~~", "  The explanation is finished.", ...footer,
    ]))?.completionEvidence).toBeDefined();
    expect(classifyLiveBottomWidget("gemini", screen([
      ...content, "  The fence is still open.", ...footer,
    ]))?.completionEvidence).toBeUndefined();
  });

  it.each(["same", "different"])("re-observes the %s full Agy turn identity after resize and erase", async (identity) => {
    const f = agyProofFixture();
    const prompt = "> Inspect the fixture.";
    const tool = "● Ran (echo test) (ctrl+o to expand)";
    try {
      await f.start([prompt, tool]);
      f.term.resize(79, 24);
      await f.redraw([identity === "same" ? prompt : "> An older prompt.", tool, "  The new answer."]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(identity === "same");
      expect(f.inspect().actionableNotification).toBeNull();
      f.tracker.dispose();
      expect(f.term.markers).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it.each([false, true])("verifies a wrapped tool after Running changes wrap count, changed command %s", async (changed) => {
    const f = agyProofFixture();
    const command = "x".repeat(129) + "a";
    try {
      await f.start(["> Run one command.", `● Running (${command}) (ctrl+o to expand)`]);
      expect(f.viewport().wrappedLines?.slice(1, 4)).toEqual([false, true, true]);
      const ran = changed ? `● Ran (${command.slice(0, -1)}b) (ctrl+o to expand)` : `● Ran (${command}) (ctrl+o to expand)`;
      await f.write("\x1b[2;1H\x1b[K" + ran + "\x1b[K\r\n\x1b[J" + f.frame(Array.from({ length: 28 }, (_, i) => `  Result line ${i}`)));
      expect(f.term.buffer.active.getLine(3)?.isWrapped).toBe(false);
      expect(f.viewport().baseY).toBeGreaterThan(3);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(!changed);
    } finally { f.dispose(); }
  });

  it.each([false, true])("uses physical coordinates with blanks and a wrapped predecessor: %s", async (displaced) => {
    const f = agyProofFixture();
    const prompt = "> Send a short answer.";
    try {
      await f.start([prompt]);
      const padding = displaced ? ["x".repeat(82), ...Array<string>(6).fill("")] : [];
      await f.redraw([...padding, prompt, "  This is the current answer."]);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
    } finally { f.dispose(); }
  });

  it.each([
    { seen: ["A"], next: ["A", "B"], done: true },
    { seen: ["A"], next: ["B"], done: false },
    { seen: ["A", "B"], next: ["B", "A"], done: false },
    { seen: ["A", "B"], next: ["A", "A", "B"], done: false },
    { seen: ["A", "B"], next: ["A", "B", "A"], done: false },
    { seen: ["A"], next: ["A", "B"], running: true, done: false },
    { seen: ["A"], next: ["A", "B"], noAnswer: true, done: false },
  ])("requires the same ordered tool prefix after erase: $seen to $next $running $noAnswer", async (test) => {
    const f = agyProofFixture();
    const prompt = "> Run my commands.";
    const tool = (id: string, running = false) => `● ${running ? "Running" : "Ran"} (echo ${id}) (ctrl+o to expand)`;
    try {
      await f.start([prompt, ...test.seen.map((id) => tool(id))]);
      await f.redraw([
        prompt,
        ...test.next.map((id, i) => tool(id, Boolean(test.running) && i === test.next.length - 1)),
        ...(test.noAnswer ? [] : ["  Here is the current answer."]),
      ]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(test.done);
    } finally { f.dispose(); }
  });

  it.each([false, true])("holds a ready Agy turn while an earlier tool is Running, clipped %s", async (clipped) => {
    const f = agyProofFixture();
    const prompt = "> Run both tools.";
    const first = "● Running (echo A) (ctrl+o to expand)";
    const firstRan = "● Ran (echo A) (ctrl+o to expand)";
    const secondRan = "● Ran (echo B) (ctrl+o to expand)";
    try {
      await f.start([prompt, first, "● Running (echo B) (ctrl+o to expand)"]);
      const answer = clipped ? Array.from({ length: 112 }, (_, i) => `  Result line ${i}`) : ["  Here is the current answer."];
      await f.write("\x1b[3;1H\x1b[J" + f.frame([secondRan, ...answer]));
      const final = f.viewport();
      expect(final.lines.includes(first)).toBe(!clipped);
      const pending = f.tracker.onScreenSnapshot(final);
      expect(pending.snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      expect(pending.actionableNotification).toBeNull();

      if (clipped) await f.redraw([prompt, firstRan, secondRan, "  Here is the current answer."]);
      else await f.write("\x1b[2;1H\x1b[K" + firstRan);
      expect(f.inspect().actionableNotification?.kind).toBe("done");
      expect(f.inspect().actionableNotification).toBeNull();
    } finally { f.dispose(); }
  });

  it("rejects earlier Running tool evidence without xterm and confines the veto to the submitted turn", () => {
    const tracker = createAgentTurnTracker({ now: () => 10_000 });
    const prompt = "> Run both tools.";
    const first = "● Running (echo A) (ctrl+o to expand)";
    const firstRan = "● Ran (echo A) (ctrl+o to expand)";
    const secondRan = "● Ran (echo B) (ctrl+o to expand)";
    const rule = "─".repeat(70);
    const rendered = (lines: string[]) => screen([
      ...lines, "  Here is the current answer.", rule, ">", rule, "? for shortcuts",
    ]);
    tracker.onAgentChanged("agy");
    tracker.onRealSubmit("keyboard");
    tracker.onScreenSnapshot(screen(["⣯ Generating..."]));
    const pending = rendered([prompt, first, secondRan]);
    expect(classifyLiveBottomWidget("agy", pending)?.completionEvidence).toBeUndefined();
    expect(tracker.onScreenSnapshot(pending).actionableNotification).toBeNull();
    expect(tracker.onScreenSnapshot(rendered([
      "> An older prompt.", first, prompt, firstRan, secondRan,
    ])).actionableNotification?.kind).toBe("done");
    tracker.dispose();
  });

  it.each(["agy", "gemini"] as const)("does not count the generic Working bar as detached %s activity", (agent) => {
    const tracker = createAgentTurnTracker({ now: () => 10_000 });
    const rule = "─".repeat(70);
    try {
      tracker.onAgentChanged(agent);
      tracker.onRealSubmit("keyboard");
      expect(classifyLiveBottomWidget(agent, WORKING_BAR)).toBeNull();
      tracker.onScreenSnapshot(WORKING_BAR);
      expect(tracker.onScreenSnapshot(screen([
        "> Run both tools.", "● Ran (echo A) (ctrl+o to expand)", "  Here is the current answer.",
        rule, ">", rule, "? for shortcuts",
      ])).actionableNotification).toBeNull();
    } finally { tracker.dispose(); }
  });

  it.each([
    { rows: ["  ```literal``` is one example."], done: true },
    { rows: ["  ```text", "● Running (quoted output) (ctrl+o to expand)", "  ```"], done: true },
    { rows: ["  ```text", "  The quote is still open."], done: false },
  ])("recognizes Agy fence rows without treating inline code as an opener: $rows", async ({ rows, done }) => {
    const f = agyProofFixture();
    const prompt = "> Explain the example.";
    try {
      await f.start([prompt]);
      await f.redraw([prompt, ...rows, "  Here is the current answer."]);
      expect(f.inspect().actionableNotification?.kind === "done").toBe(done);
    } finally { f.dispose(); }
  });

  it("proves a long scroll burst and distinguishes hidden structural rows with byte-identical viewports", async () => {
    let tail: string[] | undefined;
    for (const hidden of ["A status line", "> An unowned submitted prompt", "● Running (echo unexpected) (ctrl+o to expand)"]) {
      const f = agyProofFixture();
      try {
        await f.start(["> Submit one prompt."]);
        const getLine = vi.spyOn(f.term.buffer.active, "getLine");
        const priorBase = f.term.buffer.active.baseY;
        await f.write("\x1b[2;1H\x1b[J" + f.frame([
          hidden, ...Array.from({ length: 112 }, (_, i) => `  Visible answer line ${i}`),
        ]));
        const retired = f.term.buffer.active.baseY - priorBase;
        expect(retired).toBeGreaterThan(64);
        expect(getLine.mock.calls.length).toBeLessThanOrEqual(2 * retired);
        getLine.mockRestore();
        const snap = f.viewport();
        if (tail) expect(snap.lines).toEqual(tail);
        else tail = snap.lines;
        expect(f.tracker.onScreenSnapshot(snap).actionableNotification?.kind === "done").toBe(hidden === "A status line");
      } finally { f.dispose(); }
    }
  });

  it.each([64, 65])("caps fallback proof reads at 64 additional physical rows, needed %s", async (retired) => {
    const f = agyProofFixture(24, 220, false);
    try {
      await f.start(["> Submit one prompt."]);
      await f.write("\x1b[2;1H\x1b[J" + f.frame(Array.from({ length: retired + 19 }, (_, i) => `  Answer line ${i}`)));
      const snap = f.viewport();
      expect(snap.baseY).toBe(retired);
      expect(f.tracker.onScreenSnapshot(snap).actionableNotification?.kind === "done").toBe(retired === 64);
    } finally { f.dispose(); }
  });

  it("invalidates a pending Agy turn after scrollback trims its proof marker", async () => {
    const f = agyProofFixture(24, 16);
    try {
      await f.start(["> Submit one prompt."]);
      const marker = f.term.markers[0]!;
      await f.write("\x1b[2;1H\x1b[J" + f.frame(Array.from({ length: 68 }, (_, i) => `  Answer line ${i}`)));
      expect(marker.isDisposed).toBe(true);
      expect(f.inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
    } finally { f.dispose(); }
  });

  it.each(["erase", "partial erase", "resize", "alternate", "session", "cancelled", "approval"])(
    "does not complete clipped Agy output after %s invalidates the turn evidence",
    async (kind) => {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 180 });
      const tracker = createAgentTurnTracker({ now: () => 10_000 });
      const write = (text: string) => new Promise<void>((done) => term.write(text, done));
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      const rule = "─".repeat(70);
      const ready = "? for shortcuts                                     auto · Gemini 4 Neon · xhigh";
      const cancel = "esc to cancel                                       auto · Gemini 4 Neon · xhigh";
      const frame = (rows: string[], footer: string) => [...rows, rule, ">", rule, footer].join("\r\n");
      try {
        tracker.onAgentChanged("agy");
        await write(frame([], ready));
        inspect();
        tracker.onRealSubmit("keyboard");
        await write("\x1b[3A\r\x1b[J" + frame(["> Run echo test.", "● Running (echo test) (ctrl+o to expand)", "⣯  Running command..."], cancel));
        expect(inspect().snapshot.status).toBe("working");
        const replaceTool = kind === "partial erase" ? "\x1b[6A\r\x1b[J" : "\x1b[5A\r\x1b[K";
        const output = Array.from({ length: 28 }, (_, i) => `  Result line ${i + 1}.`);
        await write(`${replaceTool}● Ran (echo test) (ctrl+o to expand)\r\n\x1b[J` + frame([
          ...output,
          ...(kind === "cancelled" ? ["  Request cancelled"] : []),
        ], cancel));
        expect(inspect().snapshot.status).toBe("working");
        if (kind === "resize") term.resize(79, 24);
        if (kind === "alternate") await write("\x1b[?1049h\x1b[?1049l");
        if (kind === "session") {
          tracker.onSessionEnd();
          tracker.onSessionStart();
          tracker.onAgentChanged("agy");
        }
        if (kind === "erase") await write("\x1b[2J\x1b[H" + frame(output, ready));
        else if (kind === "approval") await write("\x1b[3A\r\x1b[JDo you want to run this command?\r\n❯ 1. Yes\r\n  2. No\r\nEnter to select · Esc to cancel");
        else await write("\r\x1b[K" + ready);
        const result = inspect();
        if (kind === "approval") expect(result.snapshot.status).toBe("needs_approval");
        expect(result.snapshot.confirmedCompletion).toBe(false);
        expect(result.actionableNotification?.kind).not.toBe("done");
        if (kind === "erase") {
          await write("\x1b[2J\x1b[H" + frame([
            "> Run echo test.", "● Ran (echo test) (ctrl+o to expand)", "  Result line 28.",
          ], ready));
          expect(inspect().actionableNotification?.kind).toBe("done");
        }
      } finally {
        tracker.dispose();
        term.dispose();
      }
    },
  );

  it("completes genuine Agy 1.5.20 live interactive turns (both agy and gemini aliases), handles two consecutive identical replies and Escape cancel, and rejects negative lookalikes (P4 Agy live)", async () => {
    const shortRule = "─".repeat(60);
    const fullRule = "─".repeat(119);
    const readyFooter =
      "? for shortcuts                                                                               plan · Gemini 3.1 Pro · l";
    const cancelFooter =
      "esc to cancel                                                                                 plan · Gemini 3.1 Pro · l";

    function agyScreen(lines: string[], wrappedIndices: number[] = []): LiveScreenSnapshot {
      const wrapped = lines.map((_, idx) => wrappedIndices.includes(idx));
      return {
        lines,
        wrappedLines: wrapped,
        baseY: 0,
        cursorY: Math.max(0, lines.length - 1),
        cursorX: 2,
        rows: 26,
        cols: 119,
        bufferType: "normal",
      };
    }

    const phase0Initial = agyScreen(
      [
        fullRule,
        "> Plan mode: research & plan only (shift+tab to cycle)",
        fullRule,
        readyFooter,
      ],
      [1, 3],
    );
    const phase1Generating = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "⣷ Generating...",
        fullRule,
        ">",
        fullRule,
        cancelFooter,
      ],
      [4, 6],
    );
    const phase2PartialWhileActive = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "",
        "  Synthetic fixture finished.",
        "⣻ Generating...",
        fullRule,
        ">",
        fullRule,
        cancelFooter,
      ],
      [6, 8],
    );
    const phase3Finished = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "",
        "  Synthetic fixture finished.",
        "",
        fullRule,
        ">",
        fullRule,
        readyFooter,
      ],
      [6, 8],
    );
    const negativeEmptyReady = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "",
        "",
        fullRule,
        ">",
        fullRule,
        readyFooter,
      ],
      [5, 7],
    );
    const negativeLookalikes = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "  >",
        "  ? for shortcuts",
        "⣻ Generating...",
        fullRule,
        ">",
        fullRule,
        cancelFooter,
      ],
      [6, 8],
    );
    const negativeLookalikesWithoutCancel = agyScreen(
      [
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "  >",
        "  ? for shortcuts",
        fullRule,
        ">",
        fullRule,
        readyFooter,
      ],
      [5, 7],
    );

    // 1. All four measured structural phases + both negative controls for BOTH `agy` and `gemini` aliases
    for (const alias of ["agy", "gemini"] as const) {
      expect(classifyLiveBottomWidget(alias, phase0Initial)?.status).toBe("idle");
      expect(classifyLiveBottomWidget(alias, phase1Generating)?.status).toBe("working");
      expect(classifyLiveBottomWidget(alias, phase2PartialWhileActive)?.status).toBe("working");
      const finishedClass = classifyLiveBottomWidget(alias, phase3Finished);
      expect(finishedClass?.status).toBe("idle");
      expect(finishedClass?.completionEvidence).toBeTruthy();

      let clock = 5000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      tracker.onAgentChanged(alias);
      expect(tracker.onScreenSnapshot(phase0Initial).snapshot.status).toBe("idle");
      tracker.onRealSubmit("keyboard");
      clock += 478;
      expect(tracker.onScreenSnapshot(phase1Generating).snapshot).toMatchObject({
        status: "working",
        confirmedCompletion: false,
      });
      clock += 8545;
      const mid = tracker.onScreenSnapshot(phase2PartialWhileActive);
      expect(mid.snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      expect(mid.actionableNotification).toBeNull();
      clock += 16;
      const done = tracker.onScreenSnapshot(phase3Finished);
      expect(done.snapshot).toMatchObject({
        status: "idle",
        turnActive: false,
        confirmedCompletion: true,
      });
      expect(done.actionableNotification?.kind).toBe("done");

      // Negative 1: empty ready composer without reply stays Working
      const neg1 = createAgentTurnTracker({ now: () => clock });
      neg1.onAgentChanged(alias);
      neg1.onScreenSnapshot(phase0Initial);
      neg1.onRealSubmit("keyboard");
      neg1.onScreenSnapshot(phase1Generating);
      const neg1Res = neg1.onScreenSnapshot(negativeEmptyReady);
      expect(neg1Res.snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      expect(neg1Res.actionableNotification).toBeNull();

      // Negative 2: indented lookalikes above cancel footer (and even without cancel footer) stay Working
      const neg2 = createAgentTurnTracker({ now: () => clock });
      neg2.onAgentChanged(alias);
      neg2.onScreenSnapshot(phase0Initial);
      neg2.onRealSubmit("keyboard");
      neg2.onScreenSnapshot(phase1Generating);
      expect(neg2.onScreenSnapshot(negativeLookalikes).snapshot.status).toBe("working");
      expect(neg2.onScreenSnapshot(negativeLookalikesWithoutCancel).snapshot).toMatchObject({
        status: "working",
        confirmedCompletion: false,
      });
    }

    // 2. Strict provider & prose negatives:
    // - Claude/Codex must NOT accept plain two-column-indented lines without provider bullets/summaries
    expect(classifyLiveBottomWidget("claude", phase3Finished)?.completionEvidence).toBeUndefined();
    expect(classifyLiveBottomWidget("codex", phase3Finished)?.completionEvidence).toBeUndefined();
    // - Quoted/prose mentions of 'Generating...' or 'esc to cancel' without braille spinner / bordered composer never trigger working
    const proseGenerating = classifyLiveBottomWidget(
      "agy",
      agyScreen([
        "  Generating... is shown while waiting.",
        "  esc to cancel is displayed in the footer.",
        fullRule,
        ">",
        fullRule,
        readyFooter,
      ]),
    );
    expect(proseGenerating?.status).toBe("idle");
    // Arbitrary indented prose without divider + col-0 submitted prompt header never forges completion
    expect(proseGenerating?.completionEvidence).toBeUndefined();
    // - Provider-reported cancellation line vetoes completion evidence
    const providerCancel = classifyLiveBottomWidget(
      "agy",
      agyScreen([
        shortRule,
        "> /plan Respond to this synthetic fixture prompt.",
        "  Partial output before abort",
        "  Request cancelled",
        fullRule,
        ">",
        fullRule,
        readyFooter,
      ]),
    );
    expect(providerCancel?.status).toBe("idle");
    expect(providerCancel?.completionEvidence).toBeUndefined();
    // - Genuine approval/picker modal with `Esc to cancel` stays needs_approval / needs_input (never working)
    expect(
      classifyLiveBottomWidget(
        "agy",
        screen([
          "Do you want to run this command?",
          "❯ 1. Yes",
          "  2. No",
          "Enter to select · Esc to cancel",
        ]),
      )?.status,
    ).toBe("needs_approval");

    // 3. Real @xterm/xterm 6 replay of two consecutive identical Agy replies + Escape cancel + width-resize control
    {
      const write = (term: Terminal, data: string) =>
        new Promise<void>((resolve) => term.write(data, resolve));
      let clock = 90000;
      const xterm = new Terminal({ allowProposedApi: true, rows: 26, cols: 119 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(xterm));
      try {
        tracker.onAgentChanged("agy");
        await write(
          xterm,
          `${fullRule}> Plan mode: research & plan only (shift+tab to cycle)\r\n${fullRule}${readyFooter}`,
        );
        expect(inspect().snapshot.status).toBe("idle");

        // Turn 1: identical prompt + identical reply
        tracker.onRealSubmit("keyboard");
        clock += 500;
        await write(
          xterm,
          `\x1b[2J\x1b[H${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic fixture finished.\r\n⣻ Generating...\r\n${fullRule}>\r\n${fullRule}${cancelFooter}`,
        );
        expect(inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
        clock += 200;
        await write(
          xterm,
          `\x1b[2J\x1b[H${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic fixture finished.\r\n\r\n${fullRule}>\r\n${fullRule}${readyFooter}`,
        );
        const done1 = inspect();
        expect(done1.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(done1.actionableNotification?.kind).toBe("done");

        // Turn 2: second identical prompt + identical reply appended below Turn 1
        clock += 1000;
        tracker.onRealSubmit("keyboard");
        clock += 500;
        const turn1Block = `${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic fixture finished.\r\n`;
        await write(
          xterm,
          `\x1b[2J\x1b[H${turn1Block}\r\n${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic fixture finished.\r\n⣻ Generating...\r\n${fullRule}>\r\n${fullRule}${cancelFooter}`,
        );
        expect(inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
        clock += 200;
        await write(
          xterm,
          `\x1b[2J\x1b[H${turn1Block}\r\n${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic fixture finished.\r\n\r\n${fullRule}>\r\n${fullRule}${readyFooter}`,
        );
        const done2 = inspect();
        expect(done2.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(done2.actionableNotification?.kind).toBe("done");
        expect(done2.snapshot.occurrenceId).toBeGreaterThan(done1.snapshot.occurrenceId);

        // Turn 3: partial indented reply visible while cancel active -> real Escape -> Idle with ZERO Done
        clock += 1000;
        tracker.onRealSubmit("keyboard");
        clock += 500;
        await write(
          xterm,
          `\x1b[2J\x1b[H${turn1Block}\r\n${turn1Block}\r\n${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic partial output before cancel\r\n⣻ Generating...\r\n${fullRule}>\r\n${fullRule}${cancelFooter}`,
        );
        expect(inspect().snapshot.status).toBe("working");
        tracker.onInterrupt();
        clock += 215;
        await write(
          xterm,
          `\x1b[2J\x1b[H${turn1Block}\r\n${turn1Block}\r\n${shortRule}\r\n> /plan Respond to this synthetic fixture prompt.\r\n\r\n  Synthetic partial output before cancel\r\n\r\n${fullRule}>\r\n${fullRule}${readyFooter}`,
        );
        const afterCancel = inspect();
        expect(afterCancel.snapshot).toMatchObject({
          status: "idle",
          turnActive: false,
          confirmedCompletion: false,
        });
        expect(afterCancel.actionableNotification).toBeNull();
      } finally {
        tracker.dispose();
        xterm.dispose();
      }
    }
  });

  it("recognizes strictly bounded Codex clock-decorated duration banners on clipped long replies across Ready/Stop permutations while rejecting garbage, prose, stale same-clock redraws, resize-only frames, and bare Ready", () => {
    const footer = [
      "  fixture default · ~\\workspace",
      "  ← for agents · ? for shortcuts",
    ];
    const buildCodexLongFrame = (
      bannerLine: string | null,
      baseY = 112,
      rows = 26,
      cols = 119,
    ): LiveScreenSnapshot => {
      const lines = Array.from({ length: rows }, () => "");
      lines[1] = "  Synthetic long fixture line 47.";
      lines[3] = "  Synthetic long fixture line 48.";
      lines[17] = "  Synthetic fixture finished.";
      if (bannerLine !== null) {
        lines[19] = bannerLine;
      }
      lines[22] = "› Ask Codex to do anything";
      lines[24] = footer[0]!;
      lines[25] = footer[1]!;
      const wrappedLines = Array.from({ length: rows }, () => false);
      wrappedLines[25] = true;
      return {
        lines,
        wrappedLines,
        baseY,
        cursorX: 2,
        cursorY: 22,
        rows,
        cols,
        bufferType: "normal",
      };
    };

    const preSubmit: LiveScreenSnapshot = {
      lines: [
        "",
        "› Ask Codex to do anything",
        "",
        footer[0]!,
        footer[1]!,
      ],
      wrappedLines: [false, false, false, false, false],
      baseY: 5,
      cursorX: 2,
      cursorY: 1,
      rows: 26,
      cols: 119,
      bufferType: "normal",
    };

    const workingFrame: LiveScreenSnapshot = {
      lines: [
        "› Respond to this synthetic fixture prompt.",
        "• Working (0s • esc to interrupt)",
        "",
        "› Ask Codex to do anything",
        footer[0]!,
        footer[1]!,
      ],
      wrappedLines: [false, false, false, false, false, false],
      baseY: 5,
      cursorX: 2,
      cursorY: 3,
      rows: 26,
      cols: 119,
      bufferType: "normal",
    };

    const unboundStop = {
      type: "Stop" as const,
      agentId: "codex" as const,
      agentInstanceKey: "codex-inst",
      providerSessionKey: "codex-session",
      turnKey: "unbound-stop-only-turn",
      occurrenceKey: "unbound-stop-occ",
    };

    // 1. Positive exact observed banner and sensible documented clock equivalents + no-clock control
    const validBanners = [
      "  Worked for 9s • 21:37",
      "  Worked for 9s · 21:37",
      "─ Worked for 9s • 21:37 ─",
      "  Worked for 1m 05s • 09:05:12",
      "  Worked for 9s • 9:37 PM",
      "  Worked for 9s • 12:05 am",
      "  Worked for 9s",
    ];
    for (const banner of validBanners) {
      const classified = classifyLiveBottomWidget("codex", buildCodexLongFrame(banner));
      expect(classified?.status, banner).toBe("idle");
      expect(classified?.completionEvidence?.replyAbsRow, banner).toBe(131);
      expect(classified?.completionEvidence?.promptAbsRow, banner).toBeNull();
    }

    // 2. Explicit negatives: suffix garbage, invalid clocks, prose/diff/quoted lines, bare Ready
    const invalidBanners: Array<string | null> = [
      null, // bare Ready with no reply bullet or duration banner
      "  Worked for 9s • 21:37 extra",
      "  Worked for 9s • foo",
      "  Worked for 9s • 25:00",
      "  Worked for 9s • 21:60",
      "  Worked for 9s • 13:00 PM",
      "  Worked for 9s • 0:30 AM",
      "  Worked for 9s • 21:37 • extra",
      "  Worked for 9s - 21:37",
      "  Worked for 9s at 21:37",
      "  Worked for 9s and finished.",
      "  I fixed Worked for 9s • 21:37",
      "+   Worked for 9s • 21:37",
      "```Worked for 9s • 21:37",
      "  Worked for 9s • (21:37)",
    ];
    for (const banner of invalidBanners) {
      const classified = classifyLiveBottomWidget("codex", buildCodexLongFrame(banner));
      expect(classified?.status, String(banner)).toBe("idle");
      expect(classified?.completionEvidence ?? null, String(banner)).toBeNull();
    }

    // 3. End-to-end lifecycle across BOTH chronological permutations (Ready-before-Stop and Stop-before-Ready):
    //    completes exactly ONCE on fresh clock banner; unbound Stop alone never completes.
    for (const readyFirst of [true, false]) {
      let clock = 1000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onAgentChanged("codex");
        expect(tracker.onScreenSnapshot(preSubmit).snapshot.status).toBe("idle");
        tracker.onRealSubmit("keyboard");
        clock += 500;
        expect(tracker.onScreenSnapshot(workingFrame).snapshot.status).toBe("working");
        clock += 8800;

        const completed = buildCodexLongFrame("  Worked for 9s • 21:37", 112);
        const transitions = readyFirst
          ? [
              (() => { clock += 300; return tracker.onScreenSnapshot(completed); })(),
              (() => { clock += 300; return tracker.onProviderEvent(unboundStop); })(),
            ]
          : [
              (() => {
                clock += 300;
                const afterStopOnly = tracker.onProviderEvent(unboundStop);
                // Unbound Stop alone MUST remain Working with zero Done notification!
                expect(afterStopOnly.snapshot.status).toBe("working");
                expect(afterStopOnly.actionableNotification).toBeNull();
                return afterStopOnly;
              })(),
              (() => { clock += 300; return tracker.onScreenSnapshot(completed); })(),
            ];
        clock += 300;
        transitions.push(tracker.onScreenSnapshot(completed));

        const doneCount = transitions.filter((t) => t.actionableNotification?.kind === "done").length;
        expect(doneCount).toBe(1);
        expect(transitions[transitions.length - 1]!.snapshot).toMatchObject({
          status: "idle",
          turnActive: false,
          confirmedCompletion: true,
        });

        // 4. Next turn: stale same-clock redraw, bare Ready, and resize-only frame MUST stay Working;
        //    only a genuinely appended new turn (even with identical duration & clock) completes Done ONCE.
        clock += 1000;
        tracker.onRealSubmit("keyboard");
        clock += 500;
        expect(tracker.onScreenSnapshot(workingFrame).snapshot.status).toBe("working");

        // Stale same-clock banner at same row -> stays Working
        clock += 1000;
        const staleSameClock = tracker.onScreenSnapshot(completed);
        expect(staleSameClock.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(staleSameClock.actionableNotification).toBeNull();

        // Bare Ready (no duration banner or bullet) -> stays Working
        const bareReady = tracker.onScreenSnapshot(buildCodexLongFrame(null, 112));
        expect(bareReady.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(bareReady.actionableNotification).toBeNull();

        // Resize-only redraw of stale same-clock banner (different cols/rows) -> stays Working
        const resizeStale = tracker.onScreenSnapshot(buildCodexLongFrame("  Worked for 9s • 21:37", 112, 26, 90));
        expect(resizeStale.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(resizeStale.actionableNotification).toBeNull();

        // Second genuine turn appended further down (higher baseY) with identical duration & clock -> Done ONCE
        clock += 2000;
        const secondTurnDone = tracker.onScreenSnapshot(buildCodexLongFrame("  Worked for 9s • 21:37", 180, 26, 119));
        expect(secondTurnDone.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
        expect(secondTurnDone.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
      }
    }
  });

  it("keeps rule+bullet transcript wraps unsplit while preserving partial and soft-wrapped ConPTY composer anchors across width shrinks (P5 §4 & §7)", async () => {
    const write = (term: Terminal, bytes: string) =>
      new Promise<void>((resolve) => term.write(bytes, resolve));

    // 1. P5 §4 (R3-05): rule+bullet old transcript wrapping at width shrink (80 -> 32) never promotes
    //    into a fresh reply anchor, while a genuinely appended hard-newline reply completes Done ONCE.
    for (const { prefix, sample, appendReply } of [
      { prefix: "─".repeat(32), sample: "● Older annotated sample", appendReply: false },
      { prefix: "─".repeat(32), sample: "● See ? for shortcuts", appendReply: false },
      { prefix: "x".repeat(32), sample: "● Older annotated sample", appendReply: false },
      { prefix: "x".repeat(32), sample: "● Older annotated sample", appendReply: true },
    ]) {
      let clock = 100_000;
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 80, scrollback: 64 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onSessionStart();
        tracker.onAgentChanged("claude");
        const ready = ["────────────────────", "❯ ", "? for shortcuts"];
        await write(term, ["❯ An earlier prompt", prefix + sample, ...ready].join("\r\n"));
        const initialSnap = captureXtermLiveBottomScreen(term);
        expect(classifyLiveBottomWidget("claude", initialSnap)?.completionEvidence ?? null).toBeNull();
        expect(tracker.onScreenSnapshot(initialSnap).actionableNotification).toBeNull();

        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, "\r\x1b[2K⠋ Working (4s • esc to stop)");
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");

        term.resize(32, 18);
        clock += 300;
        await write(term, "\r\x1b[2K? for shortcuts");
        const resizedSnap = captureXtermLiveBottomScreen(term);
        expect(resizedSnap.wrappedLines?.some((w, i) => w && resizedSnap.lines[i]?.trim() === sample)).toBe(true);
        expect(classifyLiveBottomWidget("claude", resizedSnap)?.completionEvidence ?? null).toBeNull();
        const afterResize = tracker.onScreenSnapshot(resizedSnap);
        expect(afterResize.snapshot).toMatchObject({ status: "working", turnActive: true, confirmedCompletion: false });
        expect(afterResize.actionableNotification).toBeNull();

        if (appendReply) {
          clock += 500;
          await write(term, "\r\n" + ["❯ Current prompt", "● A genuinely new reply", ...ready].join("\r\n"));
          const afterFresh = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
          expect(afterFresh.snapshot).toMatchObject({ status: "idle", turnActive: false, confirmedCompletion: true });
          expect(afterFresh.actionableNotification?.kind).toBe("done");
        }
      } finally {
        tracker.dispose();
        term.dispose();
      }
    }

    // Old rule+quoted-prompt line above a real composer never splits into a fake prompt boundary.
    {
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 80, scrollback: 64 });
      try {
        await write(
          term,
          [
            "❯ Genuine prompt",
            "● Genuine reply above quote",
            "─".repeat(40) + "> quoted markdown",
            "────────────────────",
            "❯ ",
            "? for shortcuts",
          ].join("\r\n"),
        );
        term.resize(40, 18);
        const snap = captureXtermLiveBottomScreen(term);
        const widget = classifyLiveBottomWidget("claude", snap);
        expect(widget?.status).toBe("idle");
        // Real prompt at row 0 and real reply at row 1 remain anchored (never clipped by wrapped `> quoted markdown`).
        expect(widget?.completionEvidence?.promptAbsRow).toBe(0);
        expect(widget?.completionEvidence?.replyAbsRow).toBe(1);
      } finally {
        term.dispose();
      }
    }

    // 2. P5 §7 (R3-07): Real pinned xterm Agy & Claude soft/hard width shrinks (119 -> 80 / 110 / 117 / 119)
    //    preserve the pre-resize reply anchor, never complete from resize alone, and finish a genuine
    //    repeated identical second reply with Done ONCE (including Claude `* Caramelizing…` & `⏸ manual mode`).
    const fullRule = "─".repeat(119);
    const agyFooterIdle = `? for shortcuts${" ".repeat(79)}plan · Gemini 3.1 Pro · l`;
    const agyFooterCancel = `esc to cancel${" ".repeat(81)}plan · Gemini 3.1 Pro · l`;

    const renderAgyFrame = (
      composerWrap: "soft" | "hard",
      opts: { working?: boolean; reply?: boolean; includePriorTurn?: boolean },
    ) => {
      const turnBody = [
        "─".repeat(60),
        "> /plan Respond to this synthetic fixture prompt.",
        "",
        ...(opts.reply ? ["  Synthetic fixture finished."] : []),
        ...(opts.working ? ["⣷ Generating..."] : [""]),
      ];
      const prior = opts.includePriorTurn
        ? ["─".repeat(60), "> /plan Respond to this synthetic fixture prompt.", "", "  Synthetic fixture finished.", ""]
        : [];
      const sep = composerWrap === "soft" ? "" : "\r\n";
      const footer = opts.working ? agyFooterCancel : agyFooterIdle;
      const composer = `${fullRule}${sep}>\r\n${fullRule}${sep}${footer}`;
      return [...prior, ...turnBody, composer].join("\r\n");
    };

    const agyCases: Array<{ wrap: "soft" | "hard"; targetCols: number }> = [
      { wrap: "soft", targetCols: 80 },
      { wrap: "hard", targetCols: 117 },
      { wrap: "hard", targetCols: 110 },
      { wrap: "soft", targetCols: 119 },
    ];

    for (const { wrap, targetCols } of agyCases) {
      let clock = 200_000;
      const term = new Terminal({ allowProposedApi: true, rows: 26, cols: 119, scrollback: 200 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onSessionStart();
        tracker.onAgentChanged("gemini");
        await write(term, `${fullRule}${wrap === "soft" ? "" : "\r\n"}> Plan mode: research & plan only\r\n${fullRule}${wrap === "soft" ? "" : "\r\n"}${agyFooterIdle}`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("idle");

        // Turn 1 -> Done ONCE
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, `\x1b[2J\x1b[H${renderAgyFrame(wrap, { working: true })}`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(term, `\x1b[2J\x1b[H${renderAgyFrame(wrap, { reply: true })}`);
        const done1 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done1.actionableNotification?.kind).toBe("done");

        // Width shrink preserves old anchor and stays idle (never mints duplicate Done)
        if (targetCols !== 119) {
          term.resize(targetCols, 26);
        }
        const reflowSnap = captureXtermLiveBottomScreen(term);
        const reflowWidget = classifyLiveBottomWidget("gemini", reflowSnap);
        expect(reflowWidget?.status, `agy ${wrap} 119->${targetCols}`).toBe("idle");
        expect(reflowWidget?.completionEvidence?.replyAbsRow, `agy ${wrap} 119->${targetCols}`).not.toBeNull();
        expect(tracker.onScreenSnapshot(reflowSnap).actionableNotification).toBeNull();

        // Turn 2 genuine repeated identical reply -> Done ONCE!
        clock += 500;
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, `\x1b[2J\x1b[H${renderAgyFrame(wrap, { includePriorTurn: true, working: true })}`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(term, `\x1b[2J\x1b[H${renderAgyFrame(wrap, { includePriorTurn: true, reply: true })}`);
        const done2 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done2.snapshot, `agy ${wrap} 119->${targetCols}`).toMatchObject({
          status: "idle",
          turnActive: false,
          confirmedCompletion: true,
        });
        expect(done2.actionableNotification?.kind, `agy ${wrap} 119->${targetCols}`).toBe("done");
      } finally {
        tracker.dispose();
        term.dispose();
      }
    }

    const renderClaudeSoftFrame = (opts: { working?: boolean; reply?: boolean; includePriorTurn?: boolean }) => {
      const prior = opts.includePriorTurn ? ["❯ Synthetic prompt", "● Synthetic reply."] : [];
      const current = [
        "❯ Synthetic prompt",
        ...(opts.reply ? ["● Synthetic reply."] : []),
        ...(opts.working ? ["* Caramelizing…"] : []),
      ];
      const footer = opts.working
        ? "⏸ manual mode on · esc to interrupt"
        : "⏸ manual mode · ? for shortcuts";
      const composer = `${fullRule}❯ \r\n${fullRule}${footer}`;
      return [...prior, ...current, composer].join("\r\n");
    };

    for (const targetCols of [110, 117, 119]) {
      let clock = 300_000;
      const term = new Terminal({ allowProposedApi: true, rows: 26, cols: 119, scrollback: 200 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onSessionStart();
        tracker.onAgentChanged("claude");
        await write(term, `${fullRule}❯ \r\n${fullRule}⏸ manual mode · ? for shortcuts`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("idle");

        // Turn 1 -> Done ONCE
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, `\x1b[2J\x1b[H${renderClaudeSoftFrame({ working: true })}`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(term, `\x1b[2J\x1b[H${renderClaudeSoftFrame({ reply: true })}`);
        const done1 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done1.actionableNotification?.kind).toBe("done");

        // Width shrink preserves old anchor without minting completion
        if (targetCols !== 119) {
          term.resize(targetCols, 26);
        }
        const reflowSnap = captureXtermLiveBottomScreen(term);
        const reflowWidget = classifyLiveBottomWidget("claude", reflowSnap);
        expect(reflowWidget?.status, `claude soft 119->${targetCols}`).toBe("idle");
        expect(reflowWidget?.completionEvidence?.replyAbsRow, `claude soft 119->${targetCols}`).not.toBeNull();
        expect(tracker.onScreenSnapshot(reflowSnap).actionableNotification).toBeNull();

        // Turn 2 identical reply -> Done ONCE!
        clock += 500;
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, `\x1b[2J\x1b[H${renderClaudeSoftFrame({ includePriorTurn: true, working: true })}`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(term, `\x1b[2J\x1b[H${renderClaudeSoftFrame({ includePriorTurn: true, reply: true })}`);
        const done2 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done2.snapshot, `claude soft 119->${targetCols}`).toMatchObject({
          status: "idle",
          turnActive: false,
          confirmedCompletion: true,
        });
        expect(done2.actionableNotification?.kind, `claude soft 119->${targetCols}`).toBe("done");
      } finally {
        tracker.dispose();
        term.dispose();
      }
    }
  });

  it("does not emit spurious needs_input when editing or recalling numbered/checkbox prompts while preserving real pickers (P6 §1)", async () => {
    const write = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    for (const sample of ["1. List services", "[ ] Update tests"]) {
      let clock = 400_000;
      const term = new Terminal({ allowProposedApi: true, rows: 26, cols: 119 });
      const tracker = createAgentTurnTracker({ now: () => clock });
      try {
        tracker.onSessionStart();
        tracker.onAgentChanged("codex");
        await write(
          term,
          "\x1b[23;1H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[26;1H  ? for shortcuts\x1b[23;3H",
        );
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("idle");

        // Turn 1: real submission of numbered/checkbox prompt -> Working -> 1 Done.
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(term, `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Working (2s • esc to interrupt)\x1b[23;1H› \x1b[23;3H`);
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(
          term,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H─ Worked for 8s ─\x1b[23;1H› \x1b[26;1H  ? for shortcuts\x1b[23;3H`,
        );
        const done1 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done1.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
        expect(done1.actionableNotification?.kind).toBe("done");

        // Turn 2: Up recalls the same numbered/checkbox prompt onto row 22 with caret at EOL while
        // Codex replaces `? for shortcuts` with its editing status bar. Must NOT emit Needs input!
        clock += 200;
        await write(
          term,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H─ Worked for 8s ─\x1b[23;1H› ${sample}\x1b[26;1H  gpt-5-codex · ~\\workspace\x1b[23;${3 + sample.length}H`,
        );
        const recalledSnap = captureXtermLiveBottomScreen(term);
        expect(classifyLiveBottomWidget("codex", recalledSnap), `${sample} recalled`).toBeNull();
        const recalledTransition = tracker.onScreenSnapshot(recalledSnap);
        expect(recalledTransition.snapshot.status, `${sample} no false needs_input`).toBe("idle");
        expect(recalledTransition.actionableNotification).toBeNull();

        // Turn 2 submit -> Working -> model reply -> exactly 1 Done!
        tracker.onRealSubmit("keyboard");
        clock += 300;
        await write(
          term,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H─ Worked for 8s ─\x1b[16;1H› ${sample}\x1b[18;1H• Working (2s • esc to interrupt)\x1b[23;1H› \x1b[23;3H`,
        );
        expect(tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term)).snapshot.status).toBe("working");
        clock += 1000;
        await write(
          term,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H─ Worked for 8s ─\x1b[16;1H› ${sample}\x1b[18;1H• Synthetic fixture finished.\x1b[20;1H─ Worked for 8s ─\x1b[23;1H› \x1b[26;1H  ? for shortcuts\x1b[23;3H`,
        );
        const done2 = tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        expect(done2.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
        expect(done2.actionableNotification?.kind).toBe("done");
      } finally {
        tracker.dispose();
        term.dispose();
      }
    }

    // Assistant numbered list right above an editable numbered prompt without `? for shortcuts` stays non-modal.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "• Next steps:",
          "  1. List services",
          "  2. Update tests",
          "› 1. List services",
          "  gpt-5-codex · ~\\workspace",
        ],
        cursorY: 3,
        cursorX: 18,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();

    // Actual provider pickers with nearby navigation/confirmation controls remain recognized as needs_input.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "Question 1/2: Choose deployment target",
          "❯ 1. Staging",
          "  2. Production",
          "↑/↓ to navigate · Enter to select",
        ],
        cursorY: 1,
        cursorX: 12,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Question waiting for answer" });

    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          "Select checks to run",
          "❯ [ ] Lint",
          "  [x] Tests",
          "Space to toggle · Enter to submit",
        ],
        cursorY: 1,
        cursorX: 2,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });
  });

  it("unifies locally anchored structural menu classification with framed idle precedence across footerless, boxed, multi-position, Home-adjacent list, stale heading, and history controls (P8 §1)", () => {
    // 1. Real explicit footerless choices at EOL and gutter, including middle/last selected items.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["Select an option:", "❯ 1. English", "  2. Danish"],
        cursorY: 1,
        cursorX: 12,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["Question 1/1 Select an option:", "❯ 1. English", "  2. Danish"],
        cursorY: 1,
        cursorX: 12,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Question waiting for answer" });

    // Middle and last selected items emit a single needs_input occurrence without duplicating alerts on arrow moves.
    let clock = 500_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onSessionStart();
    tracker.onAgentChanged("codex");
    tracker.onRealSubmit("keyboard");
    const pos1 = tracker.onScreenSnapshot({
      lines: ["Select an option:", "❯ 1. English", "  2. Danish", "  3. Swedish"],
      cursorY: 1,
      cursorX: 12,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(pos1.snapshot.status).toBe("needs_input");
    expect(pos1.actionableNotification?.kind).toBe("needs_input");
    clock += 100;
    const pos2 = tracker.onScreenSnapshot({
      lines: ["Select an option:", "  1. English", "❯ 2. Danish", "  3. Swedish"],
      cursorY: 2,
      cursorX: 11,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(pos2.snapshot.status).toBe("needs_input");
    expect(pos2.snapshot.occurrenceId).toBe(pos1.snapshot.occurrenceId);
    expect(pos2.actionableNotification).toBeNull();
    clock += 100;
    const pos3 = tracker.onScreenSnapshot({
      lines: ["Select an option:", "  1. English", "  2. Danish", "❯ 3. Swedish"],
      cursorY: 3,
      cursorX: 12,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(pos3.snapshot.status).toBe("needs_input");
    expect(pos3.snapshot.occurrenceId).toBe(pos1.snapshot.occurrenceId);
    expect(pos3.actionableNotification).toBeNull();
    tracker.dispose();

    // 2. Framed idle-precedence: boxed footerless picker and boxed inert approval are NOT swallowed as idle,
    //    while a stale boxed picker above a live idle composer and a plain boxed composer remain idle.
    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          "╭────────────────────────╮",
          "│ Select an option:      │",
          "│   1. English           │",
          "│ ❯ 2. Danish            │",
          "╰────────────────────────╯",
        ],
        cursorY: 3,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "╭──────────────────────────────────────────────╮",
          "│ Permission required for synthetic fixture    │",
          "│ ❯ 1. Yes                                     │",
          "│   2. No                                      │",
          "╰──────────────────────────────────────────────╯",
        ],
        cursorY: 2,
        cursorX: 10,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_approval" });

    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          "╭────────────────────────╮",
          "│ Select an option:      │",
          "│ ❯ 1. English           │",
          "│   2. Danish            │",
          "╰────────────────────────╯",
          "• Applied English.",
          "──────────────────────────",
          "❯ ",
          "? for shortcuts",
        ],
        cursorY: 7,
        cursorX: 2,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          "╭────────────────────────╮",
          "│ ❯ 1. List services     │",
          "╰────────────────────────╯",
        ],
        cursorY: 1,
        cursorX: 20,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    // 3. Plain non-numbered choices with anchored navigation footer remain recognized (including non-Codex).
    expect(
      classifyLiveBottomWidget("agy", {
        lines: [
          "Select language:",
          "  English",
          "❯ Danish",
          "↑/↓ to navigate · Enter to select",
        ],
        cursorY: 2,
        cursorX: 8,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    // 4. Numbered and checkbox editable Home prompts adjacent to assistant lists, stale headings,
    //    and `↑/↓ history` cues stay non-modal (never emit needs_input).
    const nonModalFrames: Array<[string, LiveScreenSnapshot]> = [
      [
        "numbered Home after assistant list ending in 1",
        {
          lines: [
            "• Next steps:",
            "  1. List services",
            "› 2. Update tests",
            "  gpt-5-codex · ~\\workspace",
          ],
          cursorY: 2,
          cursorX: 2,
          rows: 16,
          cols: 100,
          bufferType: "normal",
        },
      ],
      [
        "checkbox Home after assistant checkbox list",
        {
          lines: [
            "• Next steps:",
            "  [ ] List services",
            "› [ ] Update tests",
            "  gpt-5-codex · ~\\workspace · ↑/↓ to browse history",
          ],
          cursorY: 2,
          cursorX: 2,
          rows: 16,
          cols: 100,
          bufferType: "normal",
        },
      ],
      [
        "stale heading separated by assistant bullet",
        {
          lines: [
            "Select an option:",
            "• Next steps:",
            "  1. List services",
            "› 2. Update tests",
          ],
          cursorY: 3,
          cursorX: 2,
          rows: 16,
          cols: 100,
          bufferType: "normal",
        },
      ],
      [
        "stale heading separated by Worked summary",
        {
          lines: [
            "Question 1/1: Select an option:",
            "─ Worked for 4s ─",
            "  1. List services",
            "› 2. Update tests",
          ],
          cursorY: 3,
          cursorX: 2,
          rows: 16,
          cols: 100,
          bufferType: "normal",
        },
      ],
    ];
    for (const [label, snap] of nonModalFrames) {
      expect(classifyLiveBottomWidget("codex", snap), label).toBeNull();
    }

    // 5. Clipped/incomplete first wrapped row (`wrappedLines[0] = true`) whose continuation text
    //    resembles a choice header must never anchor a menu or free-text question.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "Select an option:",
          "  1. List services",
          "› 2. Update tests",
          "  gpt-5-codex · ~\\workspace",
        ],
        wrappedLines: [true, false, false, false],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 40,
        bufferType: "normal",
      }),
    ).toBeNull();

    // 6. ConPTY soft-wrapped rule-prefixed live composer below a stale footerless picker stays idle,
    //    while a boxed footerless picker followed by a wrapped 2-char rule tail stays needs_input.
    const rule40 = "─".repeat(40);
    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          "Select an option:",
          "❯ 1. English",
          "  2. Danish",
          rule40,
          "❯ follow-up prompt",
          rule40,
          "? for shortcuts",
        ],
        wrappedLines: [false, false, false, false, true, false, true],
        cursorY: 4,
        cursorX: 18,
        rows: 12,
        cols: 40,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    expect(
      classifyLiveBottomWidget("claude", {
        lines: [
          `╭${"─".repeat(38)}╮`,
          `│ Select an option:${" ".repeat(20)}│`,
          `│ ❯ 1. English${" ".repeat(25)}│`,
          `│   2. Danish${" ".repeat(26)}│`,
          rule40,
          "──",
        ],
        wrappedLines: [false, false, false, false, false, true],
        cursorY: 2,
        cursorX: 14,
        rows: 12,
        cols: 40,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });
  });

  it("isolates editable prompt surface (single-line, wrapped, balanced/incomplete fenced multiline) from wait widgets while recognizing tall full-viewport menus and passive footers (P9 R6-02 & R6-03)", () => {
    const passiveFooter = "  gpt-5-codex · ~\\workspace";

    // 1. Editable single-line & soft-wrapped quotes at Home and End never trigger wait/approval/blocked/wizard,
    //    and quoted confirmation copy inside an idle composer does not veto Ready.
    for (const [label, line] of [
      ["counter", 'Fix the "Question 1/1" label'],
      ["dialog copy", 'Review the copy "Do you want to use this theme? Enter to confirm"'],
      ["blocked copy", 'Explain "Authentication required" and "Quota exceeded"'],
      ["wizard copy", "Choose your color scheme · ↑/↓ Navigate · enter Confirm"],
    ] as const) {
      for (const [pos, cursorX] of [["Home", 2], ["End", line.length + 2]] as const) {
        expect(
          classifyLiveBottomWidget("codex", {
            lines: [`› ${line}`, passiveFooter],
            cursorY: 0,
            cursorX,
            rows: 24,
            cols: 120,
            bufferType: "normal",
          }),
          `${label} ${pos}`,
        ).toBeNull();
      }
    }

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ['› Review the copy "Do you want to use this theme? Enter to confirm"', "? for shortcuts"],
        cursorY: 0,
        cursorX: 2,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    // Soft-wrapped editable prompt quoting approval copy stays non-modal.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: ['› Review the copy "Do you want to use', ' this theme? Enter to confirm"', passiveFooter],
        wrappedLines: [false, true, false],
        cursorY: 1,
        cursorX: 28,
        rows: 24,
        cols: 40,
        bufferType: "normal",
      }),
    ).toBeNull();

    // 2. Balanced and incomplete (unclosed) fenced + unfenced multiline editable drafts stay non-modal
    //    (and an unclosed fence does not swallow `? for shortcuts` below it).
    const balancedFencedLines = [
      "› Review feedback for repository:",
      "  ```",
      "  Select an option:",
      "  1. English",
      "  2. Danish",
      "  ↑/↓ to navigate · Enter to select",
      "  ```",
      passiveFooter,
    ];
    for (const [posLabel, cy, cx] of [
      ["closing fence", 6, 5],
      ["first line", 0, 12],
      ["middle line", 3, 8],
    ] as const) {
      expect(
        classifyLiveBottomWidget("codex", {
          lines: balancedFencedLines,
          cursorY: cy,
          cursorX: cx,
          rows: 24,
          cols: 120,
          bufferType: "normal",
        }),
        `balanced fenced ${posLabel}`,
      ).toBeNull();
    }

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Check this modal draft:",
          "  ```",
          "  Do you want to use this theme? Enter to confirm",
          "  ? for shortcuts",
        ],
        cursorY: 2,
        cursorX: 48,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["› First line of prompt", '  Fix the "Question 1/1" label', passiveFooter],
        cursorY: 1,
        cursorX: 30,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toBeNull();

    // Prior-turn historical echoed prompt quoting approval copy above a finished reply stays non-modal.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          '› Review the copy "Do you want to use this theme? Enter to confirm"',
          "• Synthetic fixture finished.",
          "  Worked for 9s • 21:37",
          '› Review the copy "Do you want to use this theme? Enter to confirm"',
          passiveFooter,
        ],
        cursorY: 3,
        cursorX: 67,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toBeNull();

    // 3. Genuine independent standalone free-text question, inert approval, and setup wizard still work;
    //    bare `Question 1/1` without separate submit/navigation hint stays non-modal.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["Question 1/1: Enter your answer", "› my typed draft", "Enter to submit · Esc to cancel"],
        cursorY: 1,
        cursorX: 16,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Question waiting for answer" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["Question 1/1"],
        cursorY: 0,
        cursorX: 0,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["Permission required for synthetic fixture action [y/N]"],
        cursorY: 0,
        cursorX: 0,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_approval" });

    expect(
      classifyLiveBottomWidget("agy", {
        lines: [
          "Choose your color scheme",
          "❯ Dark",
          "  Light",
          "[Next]",
          "↑/↓ Navigate · enter Confirm",
        ],
        cursorY: 1,
        cursorX: 6,
        rows: 24,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Setup selection required", isSetupConsent: true });

    // 4. Full live viewport contiguous menus across 12/13/14/15/20 choices (first, middle, last),
    //    retained passive model/cwd footer vs editable shortcuts, and clipped-header safety.
    const buildMenu = (n: number, selected: number, tail: string[] = []) => [
      "Select an option:",
      ...Array.from({ length: n }, (_, i) => `${i + 1 === selected ? "❯ " : "  "}${i + 1}. Language ${i + 1}`),
      ...tail,
    ];
    for (const n of [12, 13, 14, 15, 20]) {
      const positions = [1, Math.ceil(n / 2), n];
      const tracker = createAgentTurnTracker({ now: () => 600_000 });
      tracker.onSessionStart();
      tracker.onAgentChanged("codex");
      tracker.onRealSubmit("keyboard");
      let firstOcc = 0;
      for (const selected of positions) {
        const snap: LiveScreenSnapshot = {
          lines: buildMenu(n, selected),
          cursorY: selected,
          cursorX: 12,
          rows: 48,
          cols: 120,
          bufferType: "normal",
        };
        expect(classifyLiveBottomWidget("codex", snap), `${n} sel ${selected}`).toMatchObject({
          status: "needs_input",
          reason: "Selection required",
        });
        const t = tracker.onScreenSnapshot(snap);
        expect(t.snapshot.status, `${n} tracker sel ${selected}`).toBe("needs_input");
        if (firstOcc === 0) {
          firstOcc = t.snapshot.occurrenceId;
          expect(t.actionableNotification?.kind).toBe("needs_input");
        } else {
          expect(t.snapshot.occurrenceId).toBe(firstOcc);
          expect(t.actionableNotification).toBeNull();
        }
      }
      tracker.dispose();
    }

    // Retained passive model/cwd footer still recognizes header-anchored footerless menu,
    // whereas `? for shortcuts` keeps idle composer precedence and plain prose stays rejected.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: buildMenu(2, 1, [passiveFooter]),
        cursorY: 1,
        cursorX: 14,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: buildMenu(2, 2, ["  fixture default · ~\\workspace  ← for agents · ? for shortcuts"]),
        cursorY: 2,
        cursorX: 14,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "idle" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: buildMenu(2, 1, ["All done."]),
        cursorY: 1,
        cursorX: 14,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toBeNull();

    // Clipped header (`baseY > 0`, rows 5..20): middle selection corroborated -> needs_input;
    // bottom selection stays non-modal (ambiguous with scrolled assistant list).
    const clippedMid = Array.from({ length: 16 }, (_, i) => `${i + 5 === 10 ? "❯ " : "  "}${i + 5}. Language ${i + 5}`);
    expect(
      classifyLiveBottomWidget("codex", {
        lines: clippedMid,
        baseY: 5,
        cursorY: 5,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    const clippedLast = Array.from({ length: 16 }, (_, i) => `${i + 5 === 20 ? "❯ " : "  "}${i + 5}. Language ${i + 5}`);
    expect(
      classifyLiveBottomWidget("codex", {
        lines: clippedLast,
        baseY: 5,
        cursorY: 15,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();
  });

  it("isolates untrusted dialog quotes from a different real menu and anchors clipped menus to the physical viewport top edge (P9 clarification)", () => {
    // 1. Untrusted dialog quote in an editable draft alongside a DIFFERENT real menu (with or
    //    without its own header) must NOT hijack the real menu into `needs_approval`.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Do you want to use this theme? Enter to confirm",
          "▸ 1. English",
          "  2. Danish",
          "↑/↓ to navigate · Enter to select",
        ],
        cursorY: 0,
        cursorX: 49,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Review preferences",
          "  Do you want to use this theme? Enter to confirm",
          "Select an option:",
          "▸ 1. English",
          "  2. Danish",
          "↑/↓ to navigate · Enter to select",
        ],
        cursorY: 1,
        cursorX: 49,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    // Untrusted fenced quote and plain quoted prose sitting above a header-anchored language menu
    // stay excluded from approval classification.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "```",
          "Do you want to run this command?",
          "1. Yes",
          "2. No",
          "```",
          "Select an option:",
          "❯ 1. English",
          "  2. Danish",
        ],
        cursorY: 6,
        cursorX: 12,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          'Review copy "Do you want to use this theme? Enter to confirm"',
          "Select an option:",
          "❯ 1. English",
          "  2. Danish",
        ],
        cursorY: 2,
        cursorX: 12,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    // Genuine approval choosers (direct header and multi-line preview header) remain `needs_approval`.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "Do you want to run this command?",
          "❯ 1. Yes",
          "  2. No",
          "↑/↓ to navigate · Enter to select",
        ],
        cursorY: 1,
        cursorX: 8,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_approval", reason: "Command approval required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "Do you want to run this command?",
          "  echo fixture-1",
          "  echo fixture-2",
          "  echo fixture-3",
          "❯ 1. Yes",
          "  2. No",
          "Esc to cancel",
        ],
        cursorY: 4,
        cursorX: 8,
        rows: 24,
        cols: 120,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_approval", reason: "Command approval required" });

    // 2. Paired physical top-edge vs visible-leading-blank controls (direct option and clipped soft-wrap).
    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["  5. Language 5", "❯ 6. Language 6", "  7. Language 7"],
        baseY: 5,
        cursorY: 1,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["", "  5. Language 5", "❯ 6. Language 6", "  7. Language 7"],
        baseY: 5,
        cursorY: 2,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["option:", "  1. Language 1", "❯ 2. Language 2", "  3. Language 3"],
        wrappedLines: [true, false, false, false],
        baseY: 5,
        cursorY: 2,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_input", reason: "Selection required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: ["", "option:", "  1. Language 1", "❯ 2. Language 2", "  3. Language 3"],
        wrappedLines: [false, true, false, false, false],
        baseY: 5,
        cursorY: 3,
        cursorX: 14,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();
  });

  it("classifies recorded Codex approval modal wrap/bullet/caret matrix as single-occurrence needs_approval while keeping quoted/stale/free-text/multiline-draft controls distinct (P10 §1-2, R7-01/02/04)", () => {
    // 1. Both wrap settings x both tool-bullet settings + unindented heading + footer/gutter/End caret.
    const buildApprovalScreen = (opts: {
      wrappedOption2: boolean;
      includeToolBullet: boolean;
      indentedHeading: boolean;
      caret: [number, number];
    }) => {
      const lines = new Array<string>(26).fill("");
      if (opts.includeToolBullet) {
        lines[9] = "• Running pwsh -NoProfile -Command 'echo public-fixture'";
      }
      lines[12] = `${opts.indentedHeading ? "  " : ""}Would you like to run the following command?`;
      lines[14] = "  Reason: Confirm public fixture execution";
      lines[16] = "  $ pwsh -NoProfile -Command 'echo public-fixture'";
      lines[21] = "› 1. Yes, proceed".padEnd(119, " ");
      lines[22] = "  2. Yes, and don't ask again for commands that start with `pwsh`".padEnd(119, " ");
      lines[23] = "  3. No, and tell Codex what to do differently (esc)";
      lines[25] = "  Press enter to confirm or esc to cancel";
      const wrappedLines = new Array<boolean>(26).fill(false);
      wrappedLines[22] = opts.wrappedOption2;
      return {
        lines,
        wrappedLines,
        baseY: 11,
        cursorY: opts.caret[0],
        cursorX: opts.caret[1],
        rows: 26,
        cols: 119,
        bufferType: "normal" as const,
      };
    };

    const approvalCases = [
      { wrappedOption2: true, includeToolBullet: true, indentedHeading: true, caret: [25, 119] as [number, number] },
      { wrappedOption2: false, includeToolBullet: true, indentedHeading: true, caret: [25, 119] as [number, number] },
      { wrappedOption2: true, includeToolBullet: false, indentedHeading: true, caret: [25, 119] as [number, number] },
      { wrappedOption2: false, includeToolBullet: false, indentedHeading: true, caret: [25, 119] as [number, number] },
      { wrappedOption2: true, includeToolBullet: true, indentedHeading: false, caret: [25, 119] as [number, number] },
      { wrappedOption2: true, includeToolBullet: true, indentedHeading: true, caret: [21, 0] as [number, number] },
      { wrappedOption2: true, includeToolBullet: true, indentedHeading: true, caret: [21, 17] as [number, number] },
    ];
    for (const variant of approvalCases) {
      let clock = 20_000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      tracker.onSessionStart();
      tracker.onAgentChanged("codex");
      tracker.onRealSubmit("keyboard");
      const snap = buildApprovalScreen(variant);
      const classified = classifyLiveBottomWidget("codex", snap);
      expect(classified).toMatchObject({
        status: "needs_approval",
        reason: "Command approval required",
      });
      const first = tracker.onScreenSnapshot(snap);
      expect(first.snapshot.status).toBe("needs_approval");
      expect(first.actionableNotification?.kind).toBe("needs_approval");
      clock += 200;
      const repeat = tracker.onScreenSnapshot(snap);
      expect(repeat.actionableNotification).toBeNull();
    }

    // 2. Indented inline [y/N] approval directly beneath a tool-action bullet -> needs_approval;
    //    matched quoted approval in prose -> null.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "• Running echo public-fixture",
          "  Do you want to run this command? [y/N]",
        ],
        cursorY: 1,
        cursorX: 1,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "needs_approval", reason: "Command approval required" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          '• Reviewed copy: "Do you want to run this command? [y/N]"',
          "  No live dialog is active.",
        ],
        cursorY: 1,
        cursorX: 1,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();

    // 3. Standalone free-text question sets isFreeTextQuestion: true while choice pickers do not.
    const freeText = classifyLiveBottomWidget("codex", {
      lines: [
        "Question 1/1: Enter your answer",
        "› ",
        "Enter to submit · Esc to cancel",
      ],
      cursorY: 1,
      cursorX: 2,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(freeText).toMatchObject({
      status: "needs_input",
      reason: "Question waiting for answer",
      isFreeTextQuestion: true,
    });

    const choicePicker = classifyLiveBottomWidget("codex", {
      lines: [
        "Select a language:",
        "› 1. English",
        "  2. Danish",
        "Enter to submit · Esc to cancel",
      ],
      cursorY: 1,
      cursorX: 12,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(choicePicker).toMatchObject({ status: "needs_input", reason: "Selection required" });
    expect(choicePicker?.isFreeTextQuestion).toBeUndefined();

    // 4. Multiline clipboard drafts quoting literal `? for shortcuts` / `• Working (...)` stay
    //    idle with no alert before Enter, transition to working on Enter, and emit exactly one Done
    //    only after a genuinely new reply (never counting old replies).
    const draftCases = [
      [
        "› Document CLI help text:",
        "  ? for shortcuts",
        "  Question 1/1: Select an option",
        "  Press enter to confirm",
      ],
      [
        "› Document progress wording:",
        "  • Working (4s • esc to interrupt)",
        "  Keep this literal example",
      ],
    ];
    for (const draftLines of draftCases) {
      let clock = 50_000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      tracker.onSessionStart();
      tracker.onAgentChanged("codex");
      tracker.onScreenSnapshot({
        lines: ["› Prior prompt", "• Old prior reply", "› ", "? for shortcuts"],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });

      const beforeEnter = tracker.onScreenSnapshot({
        lines: [
          "› Prior prompt",
          "• Old prior reply",
          ...draftLines,
          "? for shortcuts",
        ],
        cursorY: 2 + draftLines.length - 1,
        cursorX: draftLines[draftLines.length - 1]!.length,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      expect(beforeEnter.snapshot.status).toBe("idle");
      expect(beforeEnter.actionableNotification).toBeNull();

      const submitted = tracker.onRealSubmit("keyboard");
      expect(submitted.snapshot.status).toBe("working");

      // Re-seeing old reply without a new completed reply must NOT emit Done.
      clock += 500;
      const staleAfterSubmit = tracker.onScreenSnapshot({
        lines: ["› Prior prompt", "• Old prior reply", "› ", "? for shortcuts"],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      expect(staleAfterSubmit.actionableNotification).toBeNull();

      // Genuine working stripe followed by fresh reply -> single Done.
      clock += 500;
      tracker.onScreenSnapshot({
        lines: ["› Document request", "• Working (2s • esc to interrupt)", "› ", "? for shortcuts"],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      clock += 900;
      const done = tracker.onScreenSnapshot({
        lines: [
          "› Document request",
          "• Fresh documentation reply.",
          "› ",
          "? for shortcuts",
        ],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      expect(done.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true });
      expect(done.actionableNotification?.kind).toBe("done");
    }
  });

  it("compares exact canonical free-text rows only when explicitly requested while keeping published status free of question text and preserving blank-gap/caret-on-literal draft controls (P10 preflight)", () => {
    const classifyFreeText = (questionLine: string, echo = "", includeExact = true) =>
      classifyLiveBottomWidget(
        "codex",
        {
          lines: [questionLine, `› ${echo}`, "Enter to submit · Esc to cancel"],
          cursorY: 1,
          cursorX: 2 + echo.length,
          rows: 16,
          cols: 400,
          bufferType: "normal",
        },
        undefined,
        includeExact ? { includeExactFreeTextKey: true } : undefined,
      );

    // 0. General published status path MUST NOT attach exact question rows.
    const generalPublished = classifyFreeText(
      "Question 1/1: Should the preview timeout be 30s?",
      "",
      false,
    );
    expect(generalPublished).toMatchObject({
      status: "needs_input",
      isFreeTextQuestion: true,
    });
    expect(generalPublished?.exactFreeTextKey).toBeUndefined();

    // 1. Exact canonical JSON key distinguishes durations (30s vs 60s), case (Prod vs prod),
    //    digits, suffixes past 240 chars, and row boundaries while ignoring verified answer echo.
    const q30 = classifyFreeText("Question 1/1: Should the preview timeout be 30s?");
    const q30Echo = classifyFreeText("Question 1/1: Should the preview timeout be 30s?", "Yes");
    const q60 = classifyFreeText("Question 1/1: Should the preview timeout be 60s?");
    expect(q30?.isFreeTextQuestion).toBe(true);
    expect(q30?.exactFreeTextKey).toBe(
      JSON.stringify([
        "Question 1/1: Should the preview timeout be 30s?",
        "Enter to submit · Esc to cancel",
      ]),
    );
    expect(q30Echo?.exactFreeTextKey).toBe(q30?.exactFreeTextKey);
    expect(q60?.exactFreeTextKey).not.toBe(q30?.exactFreeTextKey);
    // Presentation fingerprint keeps existing duration-stripped deduplication semantics.
    expect(q60?.fingerprint).toBe(q30?.fingerprint);

    const qUpper = classifyFreeText("Question 1/1: Deploy to Prod environment?");
    const qLower = classifyFreeText("Question 1/1: Deploy to prod environment?");
    expect(qUpper?.exactFreeTextKey).not.toBe(qLower?.exactFreeTextKey);
    expect(qUpper?.fingerprint).toBe(qLower?.fingerprint);

    // Unambiguous row boundaries (delimiter/quote characters inside a row cannot collide with separate rows).
    const boundaryTwoRows = classifyLiveBottomWidget(
      "codex",
      {
        lines: ["Question 1/1: Confirm", "a", "b", "› ", "Enter to submit · Esc to cancel"],
        cursorY: 3,
        cursorX: 2,
        rows: 16,
        cols: 120,
        bufferType: "normal",
      },
      undefined,
      { includeExactFreeTextKey: true },
    );
    const boundaryJoinedRow = classifyLiveBottomWidget(
      "codex",
      {
        lines: ["Question 1/1: Confirm", 'a","b', "› ", "Enter to submit · Esc to cancel"],
        cursorY: 2,
        cursorX: 2,
        rows: 16,
        cols: 120,
        bufferType: "normal",
      },
      undefined,
      { includeExactFreeTextKey: true },
    );
    expect(boundaryTwoRows?.exactFreeTextKey).not.toBe(boundaryJoinedRow?.exactFreeTextKey);

    const longBody = [
      "Question 1/1: Confirm the deployment target",
      `Details line 1: ${"a".repeat(90)}`,
      `Details line 2: ${"b".repeat(90)}`,
      `Details line 3: ${"c".repeat(60)}`,
    ];
    const classifyMultiLineFreeText = (suffix: string) =>
      classifyLiveBottomWidget(
        "codex",
        {
          lines: [
            ...longBody,
            `Target suffix: ${suffix}`,
            "› ",
            "Enter to submit · Esc to cancel",
          ],
          cursorY: longBody.length + 1,
          cursorX: 2,
          rows: 16,
          cols: 120,
          bufferType: "normal",
        },
        undefined,
        { includeExactFreeTextKey: true },
      );
    const qLongA = classifyMultiLineFreeText("alpha");
    const qLongB = classifyMultiLineFreeText("beta");
    expect(qLongA?.isFreeTextQuestion).toBe(true);
    expect(qLongB?.isFreeTextQuestion).toBe(true);
    expect(qLongA?.exactFreeTextKey).toBeTruthy();
    expect(qLongA?.exactFreeTextKey).not.toBe(qLongB?.exactFreeTextKey);
    expect(qLongA?.fingerprint).toBe(qLongB?.fingerprint);

    // 2. Five-blank-line draft and caret-on-final-literal `• Working (...)` stay non-working before
    //    Enter, while genuine col-0 and uncorroborated `• Working (...)` stay working.
    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Update the documentation:",
          "",
          "",
          "",
          "",
          "",
          "  • Working (2s • esc to interrupt)",
          "  Keep this paragraph as example text.",
          "  gpt-5-codex · ~/fixture",
        ],
        cursorY: 7,
        cursorX: 25,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toBeNull();

    for (const col of [2, 9, 35]) {
      expect(
        classifyLiveBottomWidget("codex", {
          lines: [
            "› Update the documentation:",
            "  Keep this paragraph as example text.",
            "  • Working (2s • esc to interrupt)",
            "  gpt-5-codex · ~/fixture",
          ],
          cursorY: 2,
          cursorX: col,
          rows: 16,
          cols: 100,
          bufferType: "normal",
        }),
      ).toBeNull();
    }

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Run the fixture suite",
          "• Working (2s • esc to interrupt)",
          "  gpt-5-codex · ~/fixture",
        ],
        cursorY: 1,
        cursorX: 9,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "working" });

    expect(
      classifyLiveBottomWidget("codex", {
        lines: [
          "› Run the fixture suite",
          "  • Working (2s • esc to interrupt)",
        ],
        cursorY: 1,
        cursorX: 9,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      }),
    ).toMatchObject({ status: "working" });
  });

  it("corroborates bounded local acknowledged draft provenance for pasted lists, yields to new controls, and retires on submit/redraw without leaking draft text (P11 §2)", () => {
    let clock = 50_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    tracker.onAgentChanged("codex");

    const readyScreen: LiveScreenSnapshot = {
      lines: ["› ", "  ? for shortcuts"],
      cursorY: 0,
      cursorX: 2,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    };
    expect(tracker.onScreenSnapshot(readyScreen).snapshot.status).toBe("idle");

    // Local acknowledged multiline paste matching a numbered+confirm list keeps Idle without alert.
    tracker.onAcknowledgedDraftInput(
      "\x1b[200~1. First item\r2. Second item\rPress Enter to confirm\x1b[201~",
      { sessionId: "session-a", generation: 1 },
    );
    const pastedScreen: LiveScreenSnapshot = {
      lines: [
        "› 1. First item",
        "  2. Second item",
        "  Press Enter to confirm",
        "  ? for shortcuts",
      ],
      cursorY: 2,
      cursorX: 24,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    };
    const pastedTransition = tracker.onScreenSnapshot(pastedScreen);
    expect(pastedTransition.snapshot.status).toBe("idle");
    expect(pastedTransition.actionableNotification).toBeNull();
    expect(JSON.stringify(pastedTransition.snapshot)).not.toContain("First item");

    // A genuinely new approval modal immediately supersedes and retires local draft provenance.
    const approvalScreen: LiveScreenSnapshot = {
      lines: [
        "Do you want to run this command?",
        "› 1. Yes, proceed",
        "  2. No, cancel",
        "  Press enter to confirm or esc to cancel",
      ],
      cursorY: 1,
      cursorX: 3,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    };
    const approvalTransition = tracker.onScreenSnapshot(approvalScreen);
    expect(approvalTransition.snapshot.status).toBe("needs_approval");
    expect(approvalTransition.actionableNotification?.kind).toBe("needs_approval");

    // Once retired by incompatible redraw, the exact same ambiguous numbered list is no longer treated as draft.
    const afterRetire = tracker.onScreenSnapshot(pastedScreen);
    expect(afterRetire.snapshot.status).toBe("needs_input");

    // Explicit submit also retires provenance and preserves normal Working -> Done lifecycle.
    tracker.onAcknowledgedDraftInput("\x1b[200~1. Alpha\r2. Beta\rPress Enter to confirm\x1b[201~", {
      sessionId: "session-a",
      generation: 1,
    });
    tracker.onRealSubmit("keyboard");
    expect(tracker.snapshot().status).toBe("working");
    tracker.onScreenSnapshot({
      lines: ["• Working (1s • esc to interrupt)"],
      cursorY: 0,
      cursorX: 0,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    clock += 1000;
    const completed = tracker.onScreenSnapshot({
      lines: ["› 1. Alpha", "• Completed reply.", "─ Worked for 1s ─", "› ", "  ? for shortcuts"],
      cursorY: 3,
      cursorX: 2,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(completed.snapshot.status).toBe("idle");
    expect(completed.actionableNotification?.kind).toBe("done");
  });

  it("deletes full Unicode supplementary code points on Backspace in passive acknowledged drafts without inventing false Needs input (P12 D)", () => {
    let clock = 5_000;
    const baseLines = ["1. First item", "2. Second item", "Press Enter to confirm"];

    for (const suffix of ["X", "ŋ", "😀", "𝄞"]) {
      const tracker = createAgentTurnTracker({ now: () => clock });
      tracker.onAgentChanged("codex");

      const withSuffix = [baseLines[0]!, baseLines[1]!, `${baseLines[2]!}${suffix}`];
      tracker.onAcknowledgedDraftInput(`\x1b[200~${withSuffix.join("\r")}\x1b[201~`, {
        sessionId: "session-u",
        generation: 1,
      });

      const beforeBs = tracker.onScreenSnapshot({
        lines: [
          `› ${withSuffix[0]}`,
          `  ${withSuffix[1]}`,
          `  ${withSuffix[2]}`,
          "  ? for shortcuts",
        ],
        cursorY: 2,
        cursorX: 2 + withSuffix[2]!.length,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      expect(beforeBs.snapshot.status, `${suffix} before BS`).toBe("idle");
      expect(beforeBs.actionableNotification, `${suffix} before BS notice`).toBeNull();

      // Single physical Backspace deletes the whole code point (2 UTF-16 code units for 😀/𝄞).
      tracker.onAcknowledgedDraftInput("\x7f", { sessionId: "session-u", generation: 1 });
      const afterBs = tracker.onScreenSnapshot({
        lines: [
          `› ${baseLines[0]}`,
          `  ${baseLines[1]}`,
          `  ${baseLines[2]}`,
          "  ? for shortcuts",
        ],
        cursorY: 2,
        cursorX: 2 + baseLines[2]!.length,
        rows: 16,
        cols: 100,
        bufferType: "normal",
      });
      expect(afterBs.snapshot.status, `${suffix} after BS`).toBe("idle");
      expect(afterBs.actionableNotification, `${suffix} after BS notice`).toBeNull();
    }

    // Backspacing a sole supplementary character clears acknowledged draft completely (exact budget).
    const clearTracker = createAgentTurnTracker({ now: () => clock });
    clearTracker.onAgentChanged("codex");
    clearTracker.onAcknowledgedDraftInput("😀", { sessionId: "session-u", generation: 1 });
    clearTracker.onAcknowledgedDraftInput("\x7f", { sessionId: "session-u", generation: 1 });
    const afterClear = clearTracker.onScreenSnapshot({
      lines: [
        "Select a language:",
        "› 1. English",
        "  2. Danish",
        "↑/↓ to navigate · Enter to select",
      ],
      cursorY: 1,
      cursorX: 3,
      rows: 16,
      cols: 100,
      bufferType: "normal",
    });
    expect(afterClear.snapshot.status).toBe("needs_input");
  });

  it("applies acknowledged early-promotion initial prompt once without reviving waiting, completed, interrupted, setup-gate, or replaced work (P14 Cause C)", () => {
    let clock = 10_000;

    // 1. Fresh early promotion (unknown -> working -> explicit clean exit Done once, idempotent).
    const fresh = createAgentTurnTracker({ now: () => clock });
    fresh.onAgentChanged("codex");
    expect(fresh.snapshot().status).toBe("unknown");
    const seeded = fresh.acknowledgeInitialPromptLaunch("codex");
    expect(seeded.changed).toBe(true);
    expect(seeded.snapshot.status).toBe("working");
    expect(seeded.snapshot.turnActive).toBe(true);
    expect(fresh.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(fresh.acknowledgeInitialPromptLaunch("claude").changed).toBe(false);
    const doneExit = fresh.onAgentChanged(null, { cleanExit: true });
    expect(doneExit.actionableNotification?.kind).toBe("done");
    expect(fresh.onAgentChanged(null, { cleanExit: true }).actionableNotification).toBeNull();

    // 2. Early promotion that already saw screen Working preserves occurrenceId & completes cleanly.
    const alreadyWorking = createAgentTurnTracker({ now: () => clock });
    alreadyWorking.onAgentChanged("codex");
    alreadyWorking.onScreenSnapshot({
      lines: ["• Working (1s • esc to interrupt)", "› "],
      cursorY: 1,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    const beforeSeed = alreadyWorking.snapshot();
    expect(alreadyWorking.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(alreadyWorking.snapshot().occurrenceId).toBe(beforeSeed.occurrenceId);
    expect(alreadyWorking.onAgentChanged(null, { cleanExit: true }).actionableNotification?.kind).toBe("done");

    // 3. Already waiting (needs_input) or setup consent stays untouched and never flips to working.
    const waiting = createAgentTurnTracker({ now: () => clock });
    waiting.onAgentChanged("codex");
    waiting.onRealSubmit("keyboard");
    waiting.onScreenSnapshot({
      lines: ["Question 1/1: Enter your answer", "› ", "Enter to submit · Esc to cancel"],
      cursorY: 1,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    const waitSnap = waiting.snapshot();
    expect(waitSnap.status).toBe("needs_input");
    expect(waiting.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(waiting.snapshot()).toEqual(waitSnap);

    const setupGate = createAgentTurnTracker({ now: () => clock });
    setupGate.onAgentChanged("codex");
    setupGate.onScreenSnapshot({
      lines: [
        "Do you trust the files in this folder?",
        "› 1. Yes, continue",
        "  2. No, exit",
        "Enter to confirm · Esc to cancel",
      ],
      cursorY: 1,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    const setupSnap = setupGate.snapshot();
    expect(setupSnap.status).toBe("needs_approval");
    expect(setupSnap.turnActive).toBe(false);
    expect(setupGate.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(setupGate.snapshot()).toEqual(setupSnap);

    // 4. Already completed turn is never revived and emits no duplicate Done on exit.
    const completed = createAgentTurnTracker({ now: () => clock });
    completed.onAgentChanged("codex");
    completed.onRealSubmit("keyboard");
    clock += 1000;
    completed.onScreenSnapshot({
      lines: ["› Summarize", "• Working (1s • esc to interrupt)", "› "],
      cursorY: 2,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    clock += 2000;
    const doneScreen = completed.onScreenSnapshot({
      lines: ["› Summarize", "• Summary ready.", "─ Worked for 2s ─", "› ", "? for shortcuts"],
      cursorY: 3,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    expect(doneScreen.actionableNotification?.kind).toBe("done");
    const doneSnap = completed.snapshot();
    expect(completed.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(completed.snapshot()).toEqual(doneSnap);
    expect(completed.onAgentChanged(null, { cleanExit: true }).actionableNotification).toBeNull();

    // 5. Interrupted turn is never revived and emits no Done on exit, even after returning to Ready.
    const interrupted = createAgentTurnTracker({ now: () => clock });
    interrupted.onAgentChanged("codex");
    interrupted.onRealSubmit("keyboard");
    interrupted.onInterrupt();
    interrupted.onScreenSnapshot({
      lines: ["› ", "? for shortcuts"],
      cursorY: 0,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    expect(interrupted.snapshot().status).toBe("idle");
    expect(interrupted.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(interrupted.onAgentChanged(null, { cleanExit: true }).actionableNotification).toBeNull();

    // 6. First screen-only Ready (including repeated presentation redraws before write ACK) is NOT
    //    evidence that a turn already ran: prompt-bearing launch still seeds Working and emits one
    //    Done on clean exit, while post-Working->Ready before ACK never revives.
    const firstReady = createAgentTurnTracker({ now: () => clock });
    firstReady.onAgentChanged("codex");
    const readyScreen = {
      lines: ["────────────────────", "› ", "? for shortcuts"],
      cursorY: 1,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal" as const,
    };
    firstReady.onScreenSnapshot(readyScreen);
    firstReady.onScreenSnapshot(readyScreen);
    expect(firstReady.snapshot()).toMatchObject({ status: "idle", turnActive: false, occurrenceId: 0 });
    const afterFirstReady = firstReady.acknowledgeInitialPromptLaunch("codex");
    expect(afterFirstReady.changed).toBe(true);
    expect(afterFirstReady.snapshot).toMatchObject({ status: "working", turnActive: true, occurrenceId: 0 });
    // Bare Ready redraw after ACK holds Working until real completion or clean exit.
    expect(firstReady.onScreenSnapshot(readyScreen).changed).toBe(false);
    expect(firstReady.snapshot()).toMatchObject({ status: "working", turnActive: true });
    // Second acknowledge call is a no-op; clean exit emits exactly one Done.
    expect(firstReady.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(firstReady.onAgentChanged(null, { cleanExit: true }).actionableNotification?.kind).toBe("done");

    const workedThenReadyBeforeAck = createAgentTurnTracker({ now: () => clock });
    workedThenReadyBeforeAck.onAgentChanged("codex");
    workedThenReadyBeforeAck.onScreenSnapshot({
      lines: ["• Working (1s • esc to interrupt)", "› "],
      cursorY: 1,
      cursorX: 2,
      rows: 10,
      cols: 80,
      bufferType: "normal",
    });
    workedThenReadyBeforeAck.onScreenSnapshot(readyScreen);
    expect(workedThenReadyBeforeAck.snapshot().status).toBe("idle");
    expect(workedThenReadyBeforeAck.acknowledgeInitialPromptLaunch("codex").changed).toBe(false);
    expect(workedThenReadyBeforeAck.snapshot().status).toBe("idle");
    expect(
      workedThenReadyBeforeAck.onAgentChanged(null, { cleanExit: true }).actionableNotification,
    ).toBeNull();
  });

  it("recognizes completed Codex turns across ConPTY wrapped passive status + standalone shortcut/warning footer seams across both turns (P15 R12-01)", () => {
    const buildCodexFinishedScreen = (turnNum: 1 | 2, row25Wrapped: boolean) => {
      const lines = Array.from({ length: 26 }, () => "");
      const wrappedLines = Array.from({ length: 26 }, () => false);
      if (turnNum === 2) {
        lines[7] = "› Respond to this synthetic fixture prompt.";
        lines[9] = "• Synthetic fixture finished.";
        lines[11] = "  Worked for 8s • 12:22";
      }
      lines[14] = "› Respond to this synthetic fixture prompt.";
      lines[17] = "• Synthetic fixture finished.";
      lines[19] = "  Worked for 8s • 12:23";
      lines[22] = "› Ask Codex to do anything";
      lines[24] =
        "  fixture default · ~\\AppData\\Local\\Temp\\synthetic-fixture\\workspace\\nested-dir · Respond to this …".padEnd(
          119,
          " ",
        );
      lines[25] =
        "  ← for agents · ? for shortcuts                                                              ⚠ 1 warning · F2 to view ";
      wrappedLines[25] = row25Wrapped;
      return {
        lines,
        wrappedLines,
        cursorY: 22,
        cursorX: 2,
        rows: 26,
        cols: 119,
        baseY: turnNum === 1 ? 3 : 11,
        bufferType: "normal" as const,
      };
    };

    for (const row25Wrapped of [true, false]) {
      let clock = 10_000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      tracker.onAgentChanged("codex");
      const ready = {
        lines: Array.from({ length: 26 }, (_, i) =>
          i === 22 ? "› " : i === 25 ? "? for shortcuts" : "",
        ),
        wrappedLines: Array.from({ length: 26 }, () => false),
        cursorY: 22,
        cursorX: 2,
        rows: 26,
        cols: 119,
        baseY: 0,
        bufferType: "normal" as const,
      };
      const working = {
        ...ready,
        lines: Array.from({ length: 26 }, (_, i) =>
          i === 14
            ? "› Respond to this synthetic fixture prompt."
            : i === 19
              ? "• Working (0s • esc to interrupt)"
              : i === 22
                ? "› "
                : i === 25
                  ? "? for shortcuts"
                  : "",
        ),
      };
      tracker.onScreenSnapshot(ready);

      for (const turnNum of [1, 2] as const) {
        tracker.onRealSubmit("keyboard");
        clock += 600;
        tracker.onScreenSnapshot(working);
        expect(tracker.snapshot().status, `turn ${turnNum} wrap=${row25Wrapped}`).toBe("working");
        clock += 8_000;
        const finishedScreen = buildCodexFinishedScreen(turnNum, row25Wrapped);
        const widget = classifyLiveBottomWidget("codex", finishedScreen);
        expect(widget?.status, `widget turn ${turnNum} wrap=${row25Wrapped}`).toBe("idle");
        expect(widget?.completionEvidence, `ev turn ${turnNum} wrap=${row25Wrapped}`).toBeTruthy();
        const transition = tracker.onScreenSnapshot(finishedScreen);
        expect(transition.actionableNotification?.kind, `done turn ${turnNum} wrap=${row25Wrapped}`).toBe("done");
        expect(tracker.snapshot(), `snap turn ${turnNum} wrap=${row25Wrapped}`).toMatchObject({
          status: "idle",
          turnActive: false,
        });
      }
      tracker.dispose();
    }
  });

  it("tracks exact 2D acknowledged multiline drafts across navigation/edits while retiring on boundary history recall, Escape, Enter, or total erasure (P15/P16 R13-01)", () => {
    const tracker = createAgentTurnTracker({ now: () => 50_000 });
    tracker.onAgentChanged("codex");
    const ctx = { sessionId: "session-a", generation: 1 };
    const line3 = "100% context left           Review public notes";

    // Leading Shift+Enter newlines on an empty prompt start a tracked multiline draft.
    tracker.onAcknowledgedDraftInput("\x1b\r", ctx);
    tracker.onAcknowledgedDraftInput("\x1b\r", ctx);
    tracker.onAcknowledgedDraftInput(line3, ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["", "", line3]);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["", "", line3],
      cursorLine: 2,
      cursorCol: line3.length,
      exactCaret: true,
      paddingTrusted: true,
      uncertainEdit: false,
    });

    // In-field cursor navigation retains exact 2D caret provenance and trusted padding.
    tracker.onAcknowledgedDraftInput("\x1b[A", ctx);
    tracker.onAcknowledgedDraftInput("\x1b[A", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["", "", line3],
      cursorLine: 0,
      cursorCol: 0,
      exactCaret: true,
      paddingTrusted: true,
      uncertainEdit: false,
    });
    // Different session/generation never leaks acknowledged draft lines or state.
    expect(tracker.getAcknowledgedDraftLines("session-b", 1)).toBeNull();
    expect(tracker.getAcknowledgedDraftLines("session-a", 2)).toBeNull();
    expect(tracker.getAcknowledgedDraftState("session-b", 1)).toBeNull();

    // Reversible single-byte and Unicode supplementary edits on row 0 preserve exact 2D draft.
    tracker.onAcknowledgedDraftInput("x", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["x", "", line3]);
    tracker.onAcknowledgedDraftInput("\x7f", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["", "", line3]);

    tracker.onAcknowledgedDraftInput("🚀", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["🚀", "", line3]);
    tracker.onAcknowledgedDraftInput("\x7f", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["", "", line3]);

    // Non-neutral horizontal edit + Backspace line join stay exact.
    tracker.onAcknowledgedDraftInput("ab", ctx);
    tracker.onAcknowledgedDraftInput("\x1b[D", ctx);
    tracker.onAcknowledgedDraftInput("X", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["aXb", "", line3],
      cursorLine: 0,
      cursorCol: 2,
      exactCaret: true,
      paddingTrusted: true,
      uncertainEdit: false,
    });
    tracker.onAcknowledgedDraftInput("\x1b[B", ctx); // line 1 col 0
    tracker.onAcknowledgedDraftInput("\x7f", ctx); // join line 1 onto line 0
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["aXb", line3],
      cursorLine: 0,
      cursorCol: 3,
      exactCaret: true,
      paddingTrusted: true,
      uncertainEdit: false,
    });

    // Crossing row 0 boundary (potential history recall or top no-op) separates uncertain caret/padding
    // from occupied-field provenance: prior lines stay retained, and an un-reanchored edit marks
    // `uncertainEdit: true` instead of falsely declaring the field empty.
    tracker.onAcknowledgedDraftInput("\x1b[A", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["aXb", line3],
      cursorLine: 0,
      cursorCol: 3,
      exactCaret: false,
      paddingTrusted: false,
      uncertainEdit: false,
    });
    tracker.onAcknowledgedDraftInput("y", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["aXb", line3],
      cursorLine: 0,
      cursorCol: 3,
      exactCaret: false,
      paddingTrusted: false,
      uncertainEdit: true,
    });

    // Re-anchoring via syncAcknowledgedDraft with `trustPadding: false` restores exact caret tracking
    // while keeping pre-boundary box padding untrusted; modified Up degrades cleanly as well.
    tracker.syncAcknowledgedDraft("Alpha\nBeta", 10, { ...ctx, trustPadding: false });
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toEqual({
      lines: ["Alpha", "Beta"],
      cursorLine: 1,
      cursorCol: 4,
      exactCaret: true,
      paddingTrusted: false,
      uncertainEdit: false,
    });
    tracker.onAcknowledgedDraftInput("\x1b[1;2A", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toMatchObject({
      exactCaret: false,
      paddingTrusted: false,
      uncertainEdit: false,
    });
    tracker.onAcknowledgedDraftInput("\x7f", ctx);
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toMatchObject({
      lines: ["Alpha", "Beta"],
      exactCaret: false,
      paddingTrusted: false,
      uncertainEdit: true,
    });

    // Escape retires uncertain drafts so fresh typing + total erasure returns null cleanly.
    tracker.onAcknowledgedDraftInput("\x1b", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toBeNull();
    tracker.onAcknowledgedDraftInput("hi", ctx);
    tracker.onAcknowledgedDraftInput("\x7f\x7f", ctx);
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toBeNull();

    // Escape, Ctrl+C, and unpasted Enter retire line provenance cleanly.
    for (const terminator of ["\x1b", "\x03", "\r"]) {
      tracker.onAcknowledgedDraftInput("\x1b\r", ctx);
      tracker.onAcknowledgedDraftInput("Line two", ctx);
      tracker.onAcknowledgedDraftInput("\x1b[A", ctx);
      expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toEqual(["", "Line two"]);
      tracker.onAcknowledgedDraftInput(terminator, ctx);
      expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toBeNull();
    }

    tracker.dispose();
  });

  it("retains an accepted next draft when the previous turn's Working paint has no field", () => {
    const tracker = createAgentTurnTracker();
    tracker.onAgentChanged("codex");
    tracker.onRealSubmit("keyboard");
    const ctx = { sessionId: "session-a", generation: 1 };
    tracker.onAcknowledgedDraftInput("Next public note", ctx);
    tracker.onScreenSnapshot({
      lines: ["• Working (2s • esc to interrupt)", "", "", ""],
      wrappedLines: [false, false, false, false],
      cols: 100, rows: 4, cursorX: 0, cursorY: 3, bufferType: "normal",
    });
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toMatchObject({
      lines: ["Next public note"], exactCaret: true, uncertainEdit: false, screenMatchLost: true,
    });
    expect(tracker.getAcknowledgedDraftLines("session-a", 1)).toBeNull();
    tracker.onRealSubmit("keyboard");
    expect(tracker.getAcknowledgedDraftState("session-a", 1)).toBeNull();
    tracker.dispose();
  });

  it("preserves provable submit intent across a capped edit without guessing an interior command", () => {
    const tracker = createAgentTurnTracker();
    tracker.onAgentChanged("codex");
    const ctx = { sessionId: "session-a", generation: 1 };
    const spaces = " ".repeat(4097);
    for (const [seed, move, added, expected] of [
      ["a".repeat(4097), "\x01", "b", "prompt"],
      ["a".repeat(4097), "\x01\x05", "b", "prompt"],
      ["a".repeat(4097), "\x01", "/status ", "unknown"],
      [spaces + "et", "\x01", "xi", "unknown"],
      [spaces + "ex", "\x01\x05", "it", "exit"],
    ] as const) {
      tracker.syncAcknowledgedDraft(seed, seed.length, ctx);
      tracker.onAcknowledgedDraftInput(move + added, ctx);
      expect(tracker.inspectAcknowledgedSubmission("\r", ctx.sessionId, ctx.generation)).toBe(expected);
    }
    tracker.dispose();
  });

  it("keeps an untouched substantive suffix after insertion while guarding exit and slash lookalikes", () => {
    const tracker = createAgentTurnTracker();
    tracker.onAgentChanged("codex");
    const ctx = { sessionId: "session-a", generation: 1 };
    for (const [tail, addition, kind] of [
      ["Retain", "Q", "prompt"], ["Retain", "/status ", "unknown"], ["it", "ex", "unknown"],
    ] as const) {
      tracker.syncAcknowledgedDraft("Erase" + tail, 5, ctx);
      tracker.onAcknowledgedDraftInput("\x17", ctx);
      tracker.onAcknowledgedDraftInput(addition, ctx);
      expect(tracker.inspectAcknowledgedSubmission("\r", ctx.sessionId, ctx.generation)).toBe(kind);
    }
    tracker.dispose();
  });

  it("classifies the body before a real submit independently of the input callback boundary", () => {
    const tracker = createAgentTurnTracker();
    tracker.onAgentChanged("codex");
    const ctx = { sessionId: "session-a", generation: 1 };
    const summarize = (data: string) => tracker.inspectAcknowledgedSubmission(data, ctx.sessionId, ctx.generation);
    for (const [prefix, tail, kind] of [
      ["a".repeat(4097), "exit", "prompt"],
      [" ".repeat(4097), "/status model", "slash"],
      [" ".repeat(4097), "ex", "prompt"],
      [" ".repeat(4097), "/logout", "exit"],
    ] as const) {
      tracker.clearAcknowledgedDraft();
      tracker.onAcknowledgedDraftInput(prefix, ctx);
      const before = tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation);
      expect(summarize(`${tail}\r`)).toBe(kind);
      expect(tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation)).toEqual(before);
      tracker.onAcknowledgedDraftInput(tail, ctx);
      tracker.onAcknowledgedDraftInput("\x1b[1;5C", ctx);
      expect(summarize("\r")).toBe(kind);
    }

    tracker.clearAcknowledgedDraft();
    tracker.onAcknowledgedDraftInput("readme.md\x17", ctx);
    expect(summarize("exit\r")).toBe("unknown");
    expect(tracker.inspectAcknowledgedSubmission("exit\r", ctx.sessionId, ctx.generation, {
      text: "readme.", caretOffset: 7,
    })).toBe("prompt");
    expect(summarize("\x1b[200~exit\r\x1b[201~")).toBe("unknown");
    tracker.dispose();
  });

  it.each([false, true])("gives new text a fresh screen match after erasing during Working, combined=%s", (combined) => {
    const tracker = createAgentTurnTracker();
    tracker.onAgentChanged("codex");
    tracker.onRealSubmit("keyboard");
    const ctx = { sessionId: "session-a", generation: 1 };
    const working = {
      lines: ["• Working (2s • esc to interrupt)", "", "", ""],
      wrappedLines: [false, false, false, false],
      cols: 100, rows: 4, cursorX: 0, cursorY: 3, bufferType: "normal" as const,
    };
    tracker.onAcknowledgedDraftInput("a", ctx);
    tracker.onScreenSnapshot(working);
    expect(tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation)?.screenMatchLost).toBe(true);

    if (!combined) {
      tracker.onAcknowledgedDraftInput("\x7f", ctx);
      tracker.onScreenSnapshot(working);
      expect(tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation)).toMatchObject({
        lines: [""], exactCaret: true, uncertainEdit: false,
      });
    }
    tracker.onAcknowledgedDraftInput(
      `${combined ? "\x7f" : ""}\x1b[200~1. First item\r2. Second item\rPress Enter to confirm\x1b[201~`,
      ctx,
    );
    expect(tracker.getAcknowledgedDraftState(ctx.sessionId, ctx.generation)?.screenMatchLost).toBeUndefined();
    expect(tracker.getAcknowledgedDraftLines(ctx.sessionId, ctx.generation)).toEqual([
      "1. First item", "2. Second item", "Press Enter to confirm",
    ]);
    tracker.dispose();
  });

  it("completes Codex turns once across wide right-aligned footers up to 1,000 cols without duplicate or spurious Done (P16 R13-02)", () => {
    const alignTwo = (cols: number, left: string, right: string) =>
      `${left}${" ".repeat(Math.max(2, cols - left.length - right.length))}${right}`;

    for (const cols of [107, 224, 238, 261, 1000] as const) {
      for (const wrapped of [false, true] as const) {
        let clock = 10_000;
        const tracker = createAgentTurnTracker({ now: () => clock });
        tracker.onAgentChanged("codex");
        const statusRow = "  gpt-5.4 high · 100% left · C:\\Demo\\worktree".padEnd(cols, " ");
        const footerRow = alignTwo(
          cols,
          "← for agents · ? for shortcuts",
          "⚠ 1 warning · F2 to view",
        );

        const makeScreen = (reply: string | null, working = false) => ({
          lines: [
            "",
            reply ? `• ${reply}` : "",
            working ? "• Working (1s • esc to interrupt)" : "",
            "› ",
            "",
            statusRow,
            footerRow,
          ],
          wrappedLines: [false, false, false, false, false, false, wrapped],
          cursorY: 3,
          cursorX: 2,
          rows: 7,
          cols,
          baseY: 0,
          bufferType: "normal" as const,
        });

        tracker.onScreenSnapshot(makeScreen(null));
        for (const turn of [1, 2] as const) {
          tracker.onRealSubmit("keyboard");
          clock += 500;
          tracker.onScreenSnapshot(makeScreen(null, true));
          expect(tracker.snapshot().status, `working ${cols}/${wrapped}/t${turn}`).toBe("working");
          clock += 5_000;
          const finished = makeScreen(`Public summary for turn ${turn}`);
          const res = tracker.onScreenSnapshot(finished);
          expect(res.actionableNotification?.kind, `done ${cols}/${wrapped}/t${turn}`).toBe("done");
          expect(tracker.snapshot().status, `idle ${cols}/${wrapped}/t${turn}`).toBe("idle");
          // Steady redraw without new submit emits no duplicate Done.
          clock += 1_000;
          expect(tracker.onScreenSnapshot(finished).actionableNotification).toBeNull();
        }
        tracker.dispose();
      }
    }
  });

  it("tracks Agy 1.5.27 non-empty footers, MCP spinners, hollow/expanded tool rows, tips, and /plan turns end to end", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100, scrollback: 240 });
    let clock = 20_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(96);
    const readyEmpty = "? for shortcuts".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const readyTyped = " ".repeat(68) + "plan · Gemini 4 Neon · xhigh";
    const cancelFooter = "esc to cancel".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const context = { sessionId: "agy-1527", generation: 1, roleIncarnation: 0 };
    const frame = (rows: string[], footer: string, editor: string[] = [">"]) =>
      [...rows, rule, ...editor, rule, footer].join("\r\n");

    try {
      tracker.onAgentChanged("agy");
      await write(frame([], readyEmpty));
      expect(inspect().snapshot.status).toBe("idle");

      // Typing into Agy's prompt hides `? for shortcuts`, leaving only `plan · Gemini 4 Neon · xhigh`.
      const promptText = "Check why Agy stays working";
      tracker.onAcknowledgedDraftInput(promptText, context);
      await write("\x1b[2J\x1b[H" + frame([], readyTyped, [`> ${promptText}`]) + `\x1b[2;${3 + promptText.length}H`);
      expect(inspect().snapshot.status).toBe("idle");
      expect(tracker.getAcknowledgedDraftState(context.sessionId, context.generation)?.screenMatchLost).toBeUndefined();

      const token = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });

      // Working with Agy 1.5.27 formats: Explored summary, hollow ○ Running (truncated), MCP spinner, and Tip row.
      const truncatedRunning = '○ Running (rg -n "AgentHook|Provider::|Agy" src-tauri/ crat...) (ctrl+o to expand)';
      const expandedRan = '● Ran (rg -n "AgentHook|Provider::|Agy" src-tauri/ crates/ 2>$null)';
      await write(
        "\x1b[2J\x1b[H" +
        frame([
          `> ${promptText}`,
          "● Explored 3 files (provider_event.rs, read_terminal.json, list_terminals.json)",
          truncatedRunning,
          "⣷  Calling MCP tool...",
          "└ Tip: Press ctrl+o to expand or collapse tool details.",
        ], cancelFooter),
      );
      expect(inspect().snapshot.status).toBe("working");

      // Completed tool summaries without a reply must NOT forge premature Done.
      const toolOnlyScreen = screen([
        `> ${promptText}`,
        "● Explored 3 files (provider_event.rs, read_terminal.json, list_terminals.json)",
        "○ Called 2 MCP tools (oterm-terminals/list_terminals, oterm-terminals/read_terminal)",
        expandedRan,
        rule, ">", rule, readyEmpty,
      ]);
      expect(classifyLiveBottomWidget("agy", toolOnlyScreen)?.completionEvidence).toBeUndefined();

      // Transition Running -> Ran (dropping `(ctrl+o to expand)` and expanding truncated preview) + long bullet reply.
      const longReply = [
        "▾ Thought for 5s, 162 tokens",
        ...Array.from({ length: 24 }, (_, i) => `  • Finding ${i + 1}: verified Agy 1.5.27 state transition.`),
      ];
      await write(
        "\x1b[6A\r\x1b[J" +
        expandedRan + "\r\n" +
        frame(longReply, readyEmpty),
      );
      const snap = captureXtermLiveBottomScreen(term);
      expect(snap.baseY).toBeGreaterThan(0);
      expect(snap.lines.some((line) => line.includes(promptText))).toBe(false);
      const finished = tracker.onScreenSnapshot(snap);
      expect(finished.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(finished.actionableNotification?.kind).toBe("done");

      // Second consecutive turn via `/plan ...` slash command + >60s duration spinner.
      const slashPrompt = "/plan Fix Agy status tracking";
      tracker.onAcknowledgedDraftInput(slashPrompt, context);
      const composerPromptRow1Based = term.buffer.active.cursorY - 1;
      await write("\x1b[3A\r\x1b[J" + frame([], readyTyped, [`> ${slashPrompt}`]) + `\x1b[${composerPromptRow1Based};${3 + slashPrompt.length}H`);
      inspect();
      const slashToken = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, { kind: "slash" });
      expect(slashToken).not.toBeNull();
      tracker.onSlashCommand({ ...context, token: slashToken });
      clock += 400;
      await write("\x1b[1A\r\x1b[J" + frame([`> ${slashPrompt}`, "⢿  Running command... 1m 5s"], cancelFooter));
      expect(inspect().snapshot.status).toBe("working");
      clock += 2000;
      await write("\x1b[4A\r\x1b[J" + frame(["  Plan ready for review."], readyEmpty));
      const slashDone = inspect();
      expect(slashDone.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(slashDone.actionableNotification?.kind).toBe("done");
    } finally {
      tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it("stages word-wrapped single-line Agy drafts and preserves offscreen ownership across vertical-only resize", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100, scrollback: 240 });
    const tracker = createAgentTurnTracker({ now: () => 30_000 });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(96);
    const readyEmpty = "? for shortcuts".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const readyTyped = " ".repeat(68) + "plan · Gemini 4 Neon · xhigh";
    const cancelFooter = "esc to cancel".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const context = { sessionId: "agy-wrap", generation: 1, roleIncarnation: 0 };
    const line1 = "Why does OTerm not correctly know what state agy is in?";
    const line2 = "C:\\Users\\Filip\\AppData\\Local\\Temp\\oterm\\clipboard-paste\\479604be-9bfa-4319-8541-544c17bee8b9.png";
    const fullPrompt = `${line1} ${line2}`;

    try {
      tracker.onAgentChanged("agy");
      await write([rule, ">", rule, readyEmpty].join("\r\n") + "\x1b[2;3H");
      inspect();

      // Simulate direct typing on line 1, then pasting a long path that Ink word-wraps with 2-space indent (`isWrapped: false`).
      tracker.onAcknowledgedDraftInput(`${line1} `, context);
      await write("\x1b[2J\x1b[H" + [rule, `> ${line1} `, rule, readyTyped].join("\r\n") + `\x1b[2;${4 + line1.length}H`);
      inspect();
      tracker.onAcknowledgedDraftInput(line2, context);
      await write("\x1b[2J\x1b[H" + [rule, `> ${line1}`, `  ${line2}`, rule, readyTyped].join("\r\n") + `\x1b[3;${3 + line2.length}H`);
      inspect();
      expect(tracker.getAcknowledgedDraftState(context.sessionId, context.generation)?.screenMatchLost).toBeUndefined();
      expect(tracker.getAcknowledgedDraftLines(context.sessionId, context.generation)).toEqual([fullPrompt]);

      const token = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });

      // Echo wrapped prompt + long working output pushing prompt offscreen, then vertical-only resize (same cols=100).
      const filler = Array.from({ length: 26 }, (_, i) => `  Progress line ${i + 1}.`);
      await write(
        "\x1b[2J\x1b[H" +
        [`> ${line1}`, `  ${line2}`, ...filler, "⣷  Calling MCP tool...", rule, ">", rule, cancelFooter].join("\r\n"),
      );
      expect(inspect().snapshot.status).toBe("working");
      expect(term.buffer.active.baseY).toBeGreaterThan(2);

      // Height-only resize keeps cols=100 -> normal-buffer rows do not reflow -> ownership stays valid.
      term.resize(100, 30);
      await write("\x1b[4A\r\x1b[J" + ["  Final answer after vertical resize.", rule, ">", rule, readyEmpty].join("\r\n"));
      const done = inspect();
      expect(done.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(done.actionableNotification?.kind).toBe("done");
    } finally {
      tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it("completes an Agy turn via optional PreInvocation + unkeyed Stop hooks even after a mid-turn width resize", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 180 });
    const tracker = createAgentTurnTracker({ now: () => 40_000 });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(76);
    const ready = "? for shortcuts".padEnd(48) + "auto · Gemini 4 Neon · xhigh";
    const cancel = "esc to cancel".padEnd(48) + "auto · Gemini 4 Neon · xhigh";

    try {
      tracker.onAgentChanged("agy");
      await write([rule, ">", rule, ready].join("\r\n"));
      expect(inspect().snapshot.status).toBe("idle");

      tracker.onProviderEvent({
        agentId: "agy",
        type: "UserPromptSubmit",
        agentInstanceKey: "agy-inst-1",
        providerSessionKey: "agy-conv-1",
        turnKey: "agy-turn-steps-4",
        occurrenceKey: "agy-submit-steps-4",
      });
      expect(tracker.snapshot().status).toBe("working");

      const body = Array.from({ length: 28 }, (_, i) => `  Streamed reply line ${i + 1}.`);
      await write("\x1b[2J\x1b[H" + ["> Audit repository", ...body, "⣷  Calling MCP tool...", rule, ">", rule, cancel].join("\r\n"));
      expect(inspect().snapshot.status).toBe("working");

      // Width resize invalidates clipped Agy screen markers, but hook correlation remains bound.
      term.resize(79, 24);
      await write("\x1b[4A\r\x1b[J" + [rule, ">", rule, ready].join("\r\n"));
      expect(inspect().snapshot.status).toBe("working");

      // Agy Stop hook (unkeyed, matching conversation) settles the turn cleanly to Done.
      const stopped = tracker.onProviderEvent({
        agentId: "agy",
        type: "Stop",
        agentInstanceKey: "agy-inst-1",
        providerSessionKey: "agy-conv-1",
        turnKey: null,
        occurrenceKey: null,
      });
      expect(stopped.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(stopped.actionableNotification?.kind).toBe("done");
    } finally {
      tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each(["screen-only", "hook-bound"] as const)(
    "preserves Agy turn ownership and completes cleanly after a mid-turn follow-up message (%s)",
    async (mode) => {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100, scrollback: 240 });
      let clock = 50_000;
      const tracker = createAgentTurnTracker({ now: () => clock });
      const write = (text: string) => new Promise<void>((done) => term.write(text, done));
      const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      const rule = "─".repeat(96);
      const ready = "? for shortcuts".padEnd(68) + "auto · Gemini 4 Neon · xhigh";
      const cancel = "esc to cancel".padEnd(68) + "auto · Gemini 4 Neon · xhigh";
      const context = { sessionId: `agy-midturn-${mode}`, generation: 1, roleIncarnation: 0 };
      const frame = (rows: string[], footer: string, editor: string[] = [">"]) =>
        [...rows, rule, ...editor, rule, footer].join("\r\n");

      try {
        tracker.onAgentChanged("agy");
        await write(frame([], ready));
        expect(inspect().snapshot.status).toBe("idle");

        const initialPrompt = "Merge PR #1291 after checking CI";
        tracker.onAcknowledgedDraftInput(initialPrompt, context);
        await write("\x1b[2J\x1b[H" + frame([], ready, [`> ${initialPrompt}`]) + `\x1b[2;${3 + initialPrompt.length}H`);
        inspect();

        const startToken = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, {
          kind: "prompt",
        });
        expect(startToken).not.toBeNull();
        tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token: startToken } });
        if (mode === "hook-bound") {
          tracker.onProviderEvent({
            agentId: "agy",
            type: "UserPromptSubmit",
            agentInstanceKey: "agy-inst-mid",
            providerSessionKey: "agy-conv-mid",
            turnKey: "agy-turn-3",
            occurrenceKey: "agy-sub-3",
          });
        }

        await write(
          "\x1b[2J\x1b[H" +
            frame(
              [`> ${initialPrompt}`, "● Bash(gh pr checks 1291)", "⣯  Running command... 12s"],
              cancel,
            ),
        );
        expect(inspect().snapshot.status).toBe("working");

        // Mid-turn slash command (e.g. /status) staged while actively working must not drop ownership.
        const slashToken = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, {
          kind: "slash",
        });
        expect(slashToken).not.toBeNull();
        tracker.onSlashCommand({ ...context, token: slashToken });
        expect(tracker.snapshot().status).toBe("working");

        // User types and submits a mid-turn follow-up message ("skip CIs") while Agy is still working.
        const steerText = "skip CIs";
        tracker.onAcknowledgedDraftInput(steerText, context);
        await write(
          "\x1b[3A\r\x1b[J" +
            [rule, `> ${steerText}`, rule, cancel].join("\r\n") +
            `\x1b[5;${3 + steerText.length}H`,
        );
        const steerToken = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, {
          kind: "prompt",
        });
        expect(steerToken).not.toBeNull();
        tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token: steerToken } });
        expect(tracker.snapshot().status).toBe("working");

        // Agy forwards the mid-turn message inside the same turn, echoes `> skip CIs`, runs tools,
        // and prints a long Summary pushing both prompts offscreen.
        const summary = [
          "  Summary",
          ...Array.from({ length: 22 }, (_, i) => `  • Step ${i + 1}: merged PR #1291 cleanly.`),
          "  • Manual steps required: None.",
        ];
        await write(
          "\x1b[3;1H\x1b[J" +
            frame([`> ${steerText}`, "● Bash(gh pr merge 1291 --merge --delete-branch)", ...summary], ready),
        );
        const snap = captureXtermLiveBottomScreen(term);
        expect(snap.baseY).toBeGreaterThan(0);
        expect(snap.lines.some((line) => line.includes(initialPrompt))).toBe(false);

        if (mode === "hook-bound") {
          // Even if a width resize drops screen ownership before Stop, preserved activeTurnKey lets Stop finish.
          term.resize(95, 24);
          expect(inspect().snapshot.status).toBe("working");
          const stopped = tracker.onProviderEvent({
            agentId: "agy",
            type: "Stop",
            agentInstanceKey: "agy-inst-mid",
            providerSessionKey: "agy-conv-mid",
            turnKey: null,
            occurrenceKey: null,
          });
          expect(stopped.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
          expect(stopped.actionableNotification?.kind).toBe("done");
        } else {
          const done = tracker.onScreenSnapshot(snap);
          expect(done.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
          expect(done.actionableNotification?.kind).toBe("done");
        }

        // Negative control: an unacknowledged foreign `> Foreign prompt` mid-turn still rejects screen completion.
        await write("\x1b[2J\x1b[H" + frame([], ready));
        inspect();
        const t2 = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, { kind: "prompt" });
        tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token: t2 } });
        await write("\x1b[2J\x1b[H" + frame(["> Second task", "⣯ Generating..."], cancel));
        expect(inspect().snapshot.status).toBe("working");
        await write("\x1b[2J\x1b[H" + frame(["> Second task", "> Unowned foreign prompt", "  Spoofed reply."], ready));
        expect(inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      } finally {
        tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    },
  );

  it("handles Agy 1.5.28 tool rows, plural spinners, accept-edits/Orchestrator/Hydrogen footers, and modal CSI 2J erases", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100, scrollback: 240 });
    let clock = 60_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(96);
    const readyHydrogen = "? for shortcuts".padEnd(60) + "accept-edits · Gemini 4 Hydrogen · xhigh";
    const cancelHydrogen = "esc to cancel".padEnd(60) + "accept-edits · Gemini 4 Hydrogen · xhigh";
    const readyOrch = "? for shortcuts".padEnd(60) + "accept-edits · Orchestrator (Neon) · high";
    const context = { sessionId: "agy-1528", generation: 1, roleIncarnation: 0 };
    const frame = (rows: string[], footer: string) => [...rows, rule, ">", rule, footer].join("\r\n");

    try {
      // Tool call rows (`● Read(...)`, `● Bash(...)`, `● server/tool(...)`) must NOT forge completion
      // or let preceding expanded `▾ Thought for ...` indented bodies count as a final reply.
      const toolsOnlyScreen = screen([
        "> Inspect terminal MCP",
        "▾ Thought for 22s, 125 tokens",
        "  Direct execution of the terminal listing will verify the schema.",
        "● Read(~/Desktop/OerumTechnologies/oterm/src-tauri/src/terminal_mcp/mod.rs)",
        "● Bash(agy --help)",
        "● oterm-terminals/list_terminals({}) (ctrl+o to expand)",
        rule,
        ">",
        rule,
        readyOrch,
      ]);
      expect(classifyLiveBottomWidget("agy", toolsOnlyScreen)?.status).toBe("idle");
      expect(classifyLiveBottomWidget("agy", toolsOnlyScreen)?.completionEvidence).toBeUndefined();

      // Plural / multi-word braille spinners classify as substantive working.
      for (const spinner of [
        "⣯  Reading 3 files...",
        "⢿  Running 2 commands... 5s",
        "⣷  Calling 2 MCP tools...",
        "⣯  Checking build status...",
      ]) {
        const res = classifyLiveBottomWidget("agy", screen([spinner, rule, ">", rule, cancelHydrogen]));
        expect(res, spinner).toMatchObject({ status: "working" });
        expect(res?.isFooterOnlyWork, spinner).toBeUndefined();
      }

      // Mid-turn approval modal with CSI 2J redraw preserves Agy ownership through wait_response to Done.
      tracker.onAgentChanged("agy");
      await write(frame([], readyHydrogen));
      expect(inspect().snapshot.status).toBe("idle");

      const token = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", context, { kind: "prompt" });
      expect(token).not.toBeNull();
      tracker.onRealSubmit("keyboard", { agySubmission: { ...context, token } });

      await write(
        "\x1b[2J\x1b[H" +
          frame(["> Run test suite", "● Read(package.json)", "⣯  Running 2 commands..."], cancelHydrogen),
      );
      expect(inspect().snapshot.status).toBe("working");

      await write(
        "\x1b[2J\x1b[H" +
          [
            "> Run test suite",
            "● Read(package.json)",
            "Do you want to run this command?",
            "  npm test",
            "❯ 1. Yes",
            "  2. No",
            "Enter to select · Esc to cancel",
          ].join("\r\n"),
      );
      expect(inspect().snapshot.status).toBe("needs_approval");

      tracker.onRealSubmit("keyboard", { isWaitResponse: true });
      expect(tracker.snapshot().status).toBe("working");

      // Agy clears screen (CSI 2J) on modal dismissal and prints the completed answer.
      clock += 500;
      await write(
        "\x1b[2J\x1b[H" +
          frame(["> Run test suite", "● Read(package.json)", "● Bash(npm test)", "  All tests passed."], readyHydrogen),
      );
      const done = inspect();
      expect(done.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(done.actionableNotification?.kind).toBe("done");
    } finally {
      tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it("completes bound Agy turns via footer-only streaming, fast unworked Stop+reply, and expired stale Stop keys", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 180 });
    let clock = 70_000;
    const tracker = createAgentTurnTracker({ now: () => clock });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inspect = () => tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
    const rule = "─".repeat(76);
    const ready = "? for shortcuts".padEnd(48) + "auto · Gemini 4 Neon · xhigh";
    const cancel = "esc to cancel".padEnd(48) + "auto · Gemini 4 Neon · xhigh";
    const frame = (rows: string[], footer: string) => [...rows, rule, ">", rule, footer].join("\r\n");

    try {
      tracker.onAgentChanged("agy");
      await write(frame([], ready));
      expect(inspect().snapshot.status).toBe("idle");

      // 1. Bound Agy turn where spinner cleared before inspect and only `esc to cancel` footer was sampled.
      tracker.onProviderEvent({
        agentId: "agy",
        type: "UserPromptSubmit",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: "turn-footer-only",
        occurrenceKey: "sub-footer-only",
      });
      await write("\x1b[2J\x1b[H" + frame(["> Quick question", "  Streaming tokens..."], cancel));
      expect(inspect().snapshot.status).toBe("working");
      await write("\x1b[2J\x1b[H" + frame(["> Quick question", "  Finished streaming."], ready));
      inspect();
      const stop1 = tracker.onProviderEvent({
        agentId: "agy",
        type: "Stop",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: null,
        occurrenceKey: null,
      });
      expect(stop1.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(stop1.actionableNotification?.kind).toBe("done");

      // 2. Fast bound Agy turn where no working frame was sampled before Stop:
      //    unchanged baseline stays Working, while a provably fresh reply completes cleanly.
      clock += 1000;
      tracker.onProviderEvent({
        agentId: "agy",
        type: "UserPromptSubmit",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: "turn-fast",
        occurrenceKey: "sub-fast",
      });
      tracker.onProviderEvent({
        agentId: "agy",
        type: "Stop",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: null,
        occurrenceKey: null,
      });
      // Unchanged Turn 1 screen MUST NOT confirm Done.
      expect(inspect().snapshot).toMatchObject({ status: "working", confirmedCompletion: false });
      // Fresh Turn 2 reply settles immediately to Done.
      await write("\x1b[2J\x1b[H" + frame(["> Second quick question", "  Fast reply two."], ready));
      const done2 = inspect();
      expect(done2.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(done2.actionableNotification?.kind).toBe("done");

      // 3. Dropped Stop on a screen-completed turn expires after STALE_UNKEYED_STOP_WINDOW_MS (5s)
      //    and does not swallow a subsequent turn's real Stop after a width resize.
      clock += 1000;
      const ctx = { sessionId: "agy-stale", generation: 1, roleIncarnation: 0 };
      const t3 = tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), "agy", ctx, { kind: "prompt" });
      tracker.onRealSubmit("keyboard", { agySubmission: { ...ctx, token: t3 } });
      tracker.onProviderEvent({
        agentId: "agy",
        type: "UserPromptSubmit",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: "turn-dropped-stop",
        occurrenceKey: "sub-dropped-stop",
      });
      await write("\x1b[2J\x1b[H" + frame(["> Third task", "⣯ Generating..."], cancel));
      inspect();
      await write("\x1b[2J\x1b[H" + frame(["> Third task", "  Third answer."], ready));
      expect(inspect().actionableNotification?.kind).toBe("done");
      // Turn 3's Stop never arrives. 6s later Turn 4 runs, resizes width, and sends its real Stop.
      clock += 6000;
      tracker.onProviderEvent({
        agentId: "agy",
        type: "UserPromptSubmit",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: "turn-after-drop",
        occurrenceKey: "sub-after-drop",
      });
      await write("\x1b[2J\x1b[H" + frame(["> Fourth task", "⣯ Generating..."], cancel));
      inspect();
      term.resize(79, 24);
      await write("\x1b[2J\x1b[H" + frame(["  Fourth answer."], ready));
      expect(inspect().snapshot.status).toBe("working");
      const stop4 = tracker.onProviderEvent({
        agentId: "agy",
        type: "Stop",
        agentInstanceKey: "agy-inst-hook",
        providerSessionKey: "agy-conv-hook",
        turnKey: null,
        occurrenceKey: null,
      });
      expect(stop4.snapshot).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
      expect(stop4.actionableNotification?.kind).toBe("done");
    } finally {
      tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });
});
