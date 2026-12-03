import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { displayAgentStatus } from "./agentStatus";
import { captureXtermLiveBottomScreen } from "./terminalScreenCapture";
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
});
