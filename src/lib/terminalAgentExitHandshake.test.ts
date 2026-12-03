import { describe, expect, it } from "vitest";
import {
  applyAgentExitHandshakeFromOutput,
  createArmedExitMarkerTracker,
  resolveAgentExitMarkerDisposition,
  resolveCleanExitForTurnTracker,
} from "./terminalAgentExitHandshake";

describe("applyAgentExitHandshakeFromOutput", () => {
  it("sets exit confirm pending before prompt-based badge clear", () => {
    const chunk =
      "Press Ctrl+D again to exit\r\nPS C:\\Users\\Oerum\\Desktop\\oterm> ";

    const next = applyAgentExitHandshakeFromOutput(chunk, {
      activeAgentId: "agy",
      agentExitConfirmPending: false,
    });

    expect(next.agentExitConfirmPending).toBe(true);
    expect(next.activeAgentId).toBe("agy");
  });

  it("clears active agent on trailing shell prompt when exit confirm is not pending", () => {
    const next = applyAgentExitHandshakeFromOutput("PS C:\\dev> ", {
      activeAgentId: "cursor",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: 0,
    });

    expect(next.activeAgentId).toBeNull();
    expect(next.agentExitConfirmPending).toBe(false);
    expect(next.trailingPrompt).toEqual({ cwd: "C:\\dev" });
  });

  it("does not clear exit confirm pending when a shell prompt appears mid-handshake", () => {
    const next = applyAgentExitHandshakeFromOutput("PS C:\\dev> ", {
      activeAgentId: "agy",
      agentExitConfirmPending: true,
    });

    expect(next.activeAgentId).toBe("agy");
    expect(next.agentExitConfirmPending).toBe(true);
  });

  it("keeps the badge during agy screen refresh with an embedded shell prompt", () => {
    const chunk = "\x1b[2J\x1b[H\r\nPS C:\\Users\\Oerum\\Desktop\\oterm> ";

    const next = applyAgentExitHandshakeFromOutput(chunk, {
      activeAgentId: "agy",
      agentExitConfirmPending: false,
    });

    expect(next.activeAgentId).toBe("agy");
    expect(next.trailingPrompt).toEqual({
      cwd: "C:\\Users\\Oerum\\Desktop\\oterm",
    });
  });

  it("clears agy after a real return-to-shell prompt", () => {
    const next = applyAgentExitHandshakeFromOutput("PS C:\\Users\\Oerum\\Desktop\\oterm> ", {
      activeAgentId: "agy",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: 0,
    });

    expect(next.activeAgentId).toBeNull();
  });

  it("keeps copilot badge during startup shell prompt inside launch suppress window", () => {
    const chunk =
      "Welcome to GitHub Copilot\r\nPS C:\\Users\\Oerum\\Desktop\\oterm> ";

    const next = applyAgentExitHandshakeFromOutput(chunk, {
      activeAgentId: "copilot",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: Date.now() + 5000,
    });

    expect(next.activeAgentId).toBe("copilot");
    expect(next.trailingPrompt).toEqual({
      cwd: "C:\\Users\\Oerum\\Desktop\\oterm",
    });
  });

  it("clears copilot after return-to-shell once launch suppress window expired", () => {
    const chunk = "PS C:\\Users\\Oerum\\Desktop\\oterm> ";

    const next = applyAgentExitHandshakeFromOutput(chunk, {
      activeAgentId: "copilot",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: Date.now() - 1000,
    });

    expect(next.activeAgentId).toBeNull();
    expect(next.trailingPrompt).toEqual({
      cwd: "C:\\Users\\Oerum\\Desktop\\oterm",
    });
  });

  it("clears active agent when alternate-screen exit and shell prompt arrive in the same chunk while still guarding TUI enter/redraw chunks (P12 A)", () => {
    const exitChunk = "\x1b[?1049lPS C:\\Demo> ";
    const afterExit = applyAgentExitHandshakeFromOutput(exitChunk, {
      activeAgentId: "codex",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: 0,
    });
    expect(afterExit.activeAgentId).toBeNull();
    expect(afterExit.trailingPrompt).toEqual({ cwd: "C:\\Demo" });

    const enterChunk = "\x1b[?1049hPS C:\\Demo> ";
    const afterEnter = applyAgentExitHandshakeFromOutput(enterChunk, {
      activeAgentId: "codex",
      agentExitConfirmPending: false,
      promptClearSuppressUntil: 0,
    });
    expect(afterEnter.activeAgentId).toBe("codex");
  });

  it("distinguishes explicit exit code 0 from nonzero failure and unknown without inventing cleanExit", () => {
    expect(resolveAgentExitMarkerDisposition(0)).toBe("explicit_zero");
    expect(resolveAgentExitMarkerDisposition(1)).toBe("explicit_nonzero");
    expect(resolveAgentExitMarkerDisposition(-1073741510)).toBe("explicit_nonzero");
    expect(resolveAgentExitMarkerDisposition(null)).toBe("unknown");
    expect(resolveAgentExitMarkerDisposition(Number.NaN)).toBe("unknown");

    expect(resolveCleanExitForTurnTracker("explicit_zero")).toBe(true);
    expect(resolveCleanExitForTurnTracker("explicit_nonzero")).toBe(false);
    expect(resolveCleanExitForTurnTracker("unknown")).toBe(false);
  });
});

describe("createArmedExitMarkerTracker (R1-04 & P2 armed/corroborated exit markers)", () => {
  it("ignores unarmed, stale-generation, wrong-session, and uncorroborated markers while agent remains present", () => {
    let clock = 1000;
    const tracker = createArmedExitMarkerTracker(() => clock);

    // Unarmed fixed marker printed by output is ignored
    expect(
      tracker.observeMarker({
        exitCode: 0,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "claude",
      }),
    ).toBe(false);
    expect(
      tracker.corroborateExit({ sessionId: "sess-1", generation: 1, agentId: "claude" }),
    ).toBeNull();

    // Arm for sess-1 / gen 1 / claude
    tracker.arm({ agentId: "claude", sessionId: "sess-1", generation: 1 });

    // Wrong session or wrong generation is ignored
    expect(
      tracker.observeMarker({
        exitCode: 1,
        sessionId: "sess-2",
        generation: 1,
        activeAgentId: "claude",
      }),
    ).toBe(false);
    expect(
      tracker.observeMarker({
        exitCode: 1,
        sessionId: "sess-1",
        generation: 2,
        activeAgentId: "claude",
      }),
    ).toBe(false);

    // Unrelated fixed marker printed while live agent remains present -> discarded on process-alive check,
    // leaving arming intact for the real exit!
    expect(
      tracker.observeMarker({
        exitCode: 1,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "claude",
      }),
    ).toBe(true);
    tracker.discardPending();
    expect(
      tracker.corroborateExit({ sessionId: "sess-1", generation: 1, agentId: "claude" }),
    ).toBeNull();
    expect(tracker.getArmed()).toEqual({ agentId: "claude", sessionId: "sess-1", generation: 1 });

    // Real exit marker corroborated by return-to-shell prompt -> explicit_zero, consumes arming
    expect(
      tracker.observeMarker({
        exitCode: 0,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "claude",
      }),
    ).toBe(true);
    expect(
      tracker.corroborateExit({ sessionId: "sess-1", generation: 1, agentId: "claude" }),
    ).toEqual({ agentId: "claude", exitCode: 0, disposition: "explicit_zero" });
    expect(tracker.getArmed()).toBeNull();

    // Armed nonzero crash marker corroborated by exit -> explicit_nonzero
    tracker.arm({ agentId: "codex", sessionId: "sess-1", generation: 1 });
    expect(
      tracker.observeMarker({
        exitCode: 1,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "codex",
      }),
    ).toBe(true);
    clock += 100;
    expect(
      tracker.corroborateExit({ sessionId: "sess-1", generation: 1, agentId: "codex" }),
    ).toEqual({ agentId: "codex", exitCode: 1, disposition: "explicit_nonzero" });

    // Role-incarnation binding (P13 Root B): marker armed for incarnation 1 ignores restarted
    // same-provider incarnation 3 while still matching incarnation 1 cleanly.
    tracker.arm({ agentId: "codex", sessionId: "sess-1", generation: 1, roleIncarnation: 1 });
    expect(
      tracker.observeMarker({
        exitCode: 0,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "codex",
        roleIncarnation: 3,
      }),
    ).toBe(false);
    expect(
      tracker.observeMarker({
        exitCode: 0,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "codex",
        roleIncarnation: 1,
      }),
    ).toBe(true);
    expect(
      tracker.corroborateExit({
        sessionId: "sess-1",
        generation: 1,
        agentId: "codex",
        roleIncarnation: 3,
      }),
    ).toBeNull();
    expect(
      tracker.corroborateExit({
        sessionId: "sess-1",
        generation: 1,
        agentId: "codex",
        roleIncarnation: 1,
      }),
    ).toEqual({ agentId: "codex", exitCode: 0, disposition: "explicit_zero" });

    // Observation-ID pinning (P14 Cause D): stale discard/corroborate cannot consume a newer
    // same-incarnation or replacement-incarnation observation.
    tracker.arm({ agentId: "codex", sessionId: "sess-1", generation: 1, roleIncarnation: 4 });
    expect(
      tracker.observeMarker({
        exitCode: 1,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "codex",
        roleIncarnation: 4,
      }),
    ).toBe(true);
    const firstObs = tracker.getPending("sess-1", 1);
    expect(firstObs?.observationId).toBeGreaterThan(0);

    // Newer marker arrives on same incarnation before stale check settles.
    clock += 10;
    expect(
      tracker.observeMarker({
        exitCode: 0,
        sessionId: "sess-1",
        generation: 1,
        activeAgentId: "codex",
        roleIncarnation: 4,
      }),
    ).toBe(true);
    const secondObs = tracker.getPending("sess-1", 1);
    expect(secondObs?.observationId).toBeGreaterThan(firstObs!.observationId);

    // Stale discard/corroborate for firstObs must leave secondObs intact.
    expect(
      tracker.discardPending({
        sessionId: "sess-1",
        generation: 1,
        agentId: "codex",
        roleIncarnation: 4,
        observationId: firstObs!.observationId,
      }),
    ).toBe(false);
    expect(
      tracker.corroborateExit({
        sessionId: "sess-1",
        generation: 1,
        agentId: "codex",
        roleIncarnation: 4,
        observationId: firstObs!.observationId,
      }),
    ).toBeNull();
    expect(tracker.getPending("sess-1", 1)?.observationId).toBe(secondObs!.observationId);

    // Exact match discards or corroborates cleanly.
    expect(
      tracker.corroborateExit({
        sessionId: "sess-1",
        generation: 1,
        agentId: "codex",
        roleIncarnation: 4,
        observationId: secondObs!.observationId,
      }),
    ).toEqual({ agentId: "codex", exitCode: 0, disposition: "explicit_zero" });
  });
});
