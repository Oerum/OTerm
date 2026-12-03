import type { CliAgentId } from "./terminalAgentMode";
import { isAgentExitConfirmPrompt } from "./terminalMultilineEnter";
import {
  detectTrailingShellPrompt,
} from "./terminalPrompt";

export interface AgentExitHandshakeState {
  activeAgentId: CliAgentId | null;
  agentExitConfirmPending: boolean;
  promptClearSuppressUntil?: number;
}

export interface AgentExitHandshakeResult extends AgentExitHandshakeState {
  trailingPrompt: { cwd: string } | null;
}

export type AgentExitDisposition = "explicit_zero" | "explicit_nonzero" | "unknown";

export interface ArmedAgentExitMarker {
  agentId: CliAgentId;
  sessionId: string;
  generation: number;
  /** Optional per-role incarnation binding so markers never cross into a restarted same-name role. */
  roleIncarnation?: number;
}

export interface PendingAgentExitMarker extends ArmedAgentExitMarker {
  exitCode: number | null;
  receivedAt: number;
  /** Monotonic per-tracker ID pinning each observed marker across async corroboration awaits. */
  observationId: number;
}

const EXIT_MARKER_CORROBORATE_WINDOW_MS = 2500;

/**
 * Pure state machine for armed per-launch exit markers.
 * Markers must be armed for the active launch + session generation and corroborated by an actual
 * return to the shell prompt or process exit — unexpected, stale, or unrelated fixed markers
 * printed while the agent remains present are ignored.
 */
export function createArmedExitMarkerTracker(now: () => number = () => Date.now()) {
  let armed: ArmedAgentExitMarker | null = null;
  let pending: PendingAgentExitMarker | null = null;
  let nextObservationId = 0;

  function arm(marker: ArmedAgentExitMarker): void {
    armed = { ...marker };
    pending = null;
  }

  function clear(): void {
    armed = null;
    pending = null;
  }

  function getArmed(): ArmedAgentExitMarker | null {
    return armed;
  }

  function getPending(sessionId: string, generation: number): PendingAgentExitMarker | null {
    if (!pending) return null;
    if (
      pending.sessionId !== sessionId ||
      pending.generation !== generation ||
      now() - pending.receivedAt > EXIT_MARKER_CORROBORATE_WINDOW_MS
    ) {
      pending = null;
      return null;
    }
    return pending;
  }

  /**
   * Record a parsed `OTermAgentExit` marker only when armed for this exact live session,
   * generation, and active agent. Returns whether the marker is eligible for corroboration.
   */
  function observeMarker(input: {
    exitCode: number | null;
    sessionId: string | null;
    generation: number;
    activeAgentId: CliAgentId | null;
    roleIncarnation?: number;
  }): boolean {
    if (!armed || !input.sessionId || !input.activeAgentId) return false;
    if (
      armed.sessionId !== input.sessionId ||
      armed.generation !== input.generation ||
      armed.agentId !== input.activeAgentId ||
      (armed.roleIncarnation !== undefined &&
        input.roleIncarnation !== undefined &&
        armed.roleIncarnation !== input.roleIncarnation)
    ) {
      return false;
    }
    pending = {
      ...armed,
      exitCode: input.exitCode,
      receivedAt: now(),
      observationId: ++nextObservationId,
    };
    return true;
  }

  /**
   * Consume and return a corroborated exit disposition once the shell prompt returns or the
   * agent process is confirmed exited. Keeps `armed` intact if no matching pending marker exists.
   */
  function corroborateExit(input: {
    sessionId: string | null;
    generation: number;
    agentId: CliAgentId | null;
    roleIncarnation?: number;
    observationId?: number;
  }): { agentId: CliAgentId; exitCode: number | null; disposition: AgentExitDisposition } | null {
    if (!input.sessionId || !input.agentId) return null;
    const current = getPending(input.sessionId, input.generation);
    if (
      !current ||
      current.agentId !== input.agentId ||
      (current.roleIncarnation !== undefined &&
        input.roleIncarnation !== undefined &&
        current.roleIncarnation !== input.roleIncarnation) ||
      (input.observationId !== undefined && current.observationId !== input.observationId)
    ) {
      return null;
    }
    const result = {
      agentId: current.agentId,
      exitCode: current.exitCode,
      disposition: resolveAgentExitMarkerDisposition(current.exitCode),
    };
    armed = null;
    pending = null;
    return result;
  }

  /** Discard an uncorroborated marker when the agent process is confirmed still alive. */
  function discardPending(expected?: {
    sessionId?: string;
    generation?: number;
    agentId?: CliAgentId;
    roleIncarnation?: number;
    observationId?: number;
  }): boolean {
    if (!pending) return false;
    if (expected) {
      if (
        (expected.sessionId !== undefined && pending.sessionId !== expected.sessionId) ||
        (expected.generation !== undefined && pending.generation !== expected.generation) ||
        (expected.agentId !== undefined && pending.agentId !== expected.agentId) ||
        (expected.roleIncarnation !== undefined &&
          pending.roleIncarnation !== undefined &&
          pending.roleIncarnation !== expected.roleIncarnation) ||
        (expected.observationId !== undefined && pending.observationId !== expected.observationId)
      ) {
        return false;
      }
    }
    pending = null;
    return true;
  }

  return {
    arm,
    clear,
    getArmed,
    getPending,
    observeMarker,
    corroborateExit,
    discardPending,
  };
}

/** Distinguish explicit exit code 0 from nonzero failure or unknown/empty exit markers. */
export function resolveAgentExitMarkerDisposition(
  exitCode: number | null,
): AgentExitDisposition {
  if (exitCode === 0) return "explicit_zero";
  if (exitCode !== null && Number.isFinite(exitCode)) return "explicit_nonzero";
  return "unknown";
}

/**
 * Only an explicit exit-code-0 marker may confirm cleanExit for turn completion.
 * Trailing shell prompts, /exit commands, and process disappearances never invent cleanExit.
 */
export function resolveCleanExitForTurnTracker(
  disposition: AgentExitDisposition,
): boolean {
  return disposition === "explicit_zero";
}

const AGENT_LAUNCH_PROMPT_CLEAR_SUPPRESS_MS = 2500;

export function agentLaunchPromptClearSuppressUntil(
  now = Date.now(),
): number {
  return now + AGENT_LAUNCH_PROMPT_CLEAR_SUPPRESS_MS;
}

/** PTY output ordering: detect exit confirm before prompt-based badge clear. */
export function applyAgentExitHandshakeFromOutput(
  data: string,
  state: AgentExitHandshakeState,
  trailingPromptOverride?: { cwd: string } | null,
): AgentExitHandshakeResult {
  let { activeAgentId, agentExitConfirmPending } = state;
  const promptClearSuppressUntil = state.promptClearSuppressUntil ?? 0;

  if (isAgentExitConfirmPrompt(data)) {
    agentExitConfirmPending = true;
  }

  const trailingPrompt =
    trailingPromptOverride !== undefined
      ? trailingPromptOverride
      : detectTrailingShellPrompt(data);
  // Entering alternate screen or performing a full-screen clear/home redraw may carry stale or
  // embedded shell prompts, whereas leaving alternate screen (`\x1b[?1049l`) immediately before
  // a trailing shell prompt in the same chunk represents an actual return to the shell.
  const hasTuiEnterOrRedraw = /\x1b\[\?1049h|\x1b\[2J|\x1b\[3J|\x1b\[H/.test(data);
  if (
    trailingPrompt &&
    activeAgentId &&
    !agentExitConfirmPending &&
    !hasTuiEnterOrRedraw &&
    Date.now() >= promptClearSuppressUntil
  ) {
    activeAgentId = null;
  }

  return {
    activeAgentId,
    agentExitConfirmPending,
    promptClearSuppressUntil,
    trailingPrompt,
  };
}
