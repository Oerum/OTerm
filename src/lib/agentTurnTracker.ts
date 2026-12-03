import type { AgentSemanticStatus } from "../types/terminal";
import { CLI_AGENTS, isAgentExitCommand, type CliAgentId } from "./terminalAgentMode";
import type { Osc9ProgressState, ParsedOscNotification } from "./terminalOscParser";
import { classifyAgentOscNotification } from "./terminalOscParser";
import {
  classifyLiveBottomWidget,
  extractPreFooterAnchor,
  prepareLiveScreenAnalysis,
  type AnchoredCompletionEvidence,
  type LiveScreenSnapshot,
} from "./agentBottomWidgetClassifier";
import { classifyTerminalInputSubmit } from "./agentInputSubmit";
import {
  applyHorizontalLineEdit,
  forEachTerminalInputToken,
  needsCodexDeletionConfirmation,
  normalizeSubmittedCommand,
  type HorizontalLineBuffer,
} from "./terminalInputDraft";
import {
  captureXtermLiveBottomScreen,
  getLiveScreenTerminal,
  type XtermDisposableLike,
  type XtermMarkerLike,
  type XtermTerminalLike,
} from "./terminalScreenCapture";

export {
  classifyLiveBottomWidget,
  classifyTerminalInputSubmit,
  type LiveScreenSnapshot,
};

export type AgentTurnSource = "provider" | "osc" | "screen" | "lifecycle" | "none";

export type RealSubmitKind = "keyboard" | "composer" | "programmatic";

export type AgentActionableNotificationKind =
  | "needs_approval"
  | "needs_input"
  | "blocked"
  | "done";

export interface AgentActionableNotification {
  kind: AgentActionableNotificationKind;
  occurrenceId: number;
  agentId: CliAgentId;
  reason: string | null;
}

export interface AgentTurnSnapshot {
  agentId: CliAgentId | null;
  status: AgentSemanticStatus;
  reason: string | null;
  confirmedCompletion: boolean;
  occurrenceId: number;
  turnActive: boolean;
  waitFingerprint: string | null;
  source: AgentTurnSource;
}

export interface AgentTurnTransition {
  snapshot: AgentTurnSnapshot;
  changed: boolean;
  actionableNotification: AgentActionableNotification | null;
}

export type AgentProviderHookEventType =
  | "UserPromptSubmit"
  | "PermissionRequest"
  | "Stop";

export interface AgentProviderEvent {
  agentId: CliAgentId;
  type: AgentProviderHookEventType;
  /** Bounded opaque incarnation key for the authenticated local foreground provider process. */
  agentInstanceKey?: string | null;
  /** Bounded opaque provider conversation/session identifier. */
  providerSessionKey?: string | null;
  /** Bounded opaque provider turn/prompt identifier when supplied by the provider. */
  turnKey?: string | null;
  /** Optional safe provider category hint (never copied verbatim into alerts). */
  reason?: string | null;
  /** Bounded opaque provider occurrence ID (e.g. tool_use_id) to distinguish consecutive prompts. */
  occurrenceKey?: string | null;
}

export interface TerminalAgentProviderEventPayload extends AgentProviderEvent {
  sessionId: string;
  agentInstanceKey: string;
  providerSessionKey: string;
  turnKey: string | null;
  occurrenceKey: string | null;
}

const VALID_AGENT_IDS = new Set<string>(CLI_AGENTS.map((agent) => agent.id));
const MAX_OPAQUE_KEY_LENGTH = 160;
const OPAQUE_KEY_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_TRACKED_KEYS = 64;

function normalizeOpaqueKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_OPAQUE_KEY_LENGTH ||
    OPAQUE_KEY_CONTROL_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function addBoundedKey(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  if (set.size >= MAX_TRACKED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

/**
 * Validate the Tauri `terminal-agent-provider-event` wire payload per the native/renderer contract.
 * Strips/never forwards prompt, transcript, command, or arbitrary provider fields.
 */
export function parseTerminalAgentProviderEvent(
  raw: unknown,
): TerminalAgentProviderEventPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = normalizeOpaqueKey(obj.sessionId);
  if (!sessionId) return null;
  if (typeof obj.agentId !== "string" || !VALID_AGENT_IDS.has(obj.agentId)) return null;
  if (
    obj.type !== "UserPromptSubmit" &&
    obj.type !== "PermissionRequest" &&
    obj.type !== "Stop"
  ) {
    return null;
  }

  const agentInstanceKey = normalizeOpaqueKey(obj.agentInstanceKey);
  const providerSessionKey = normalizeOpaqueKey(obj.providerSessionKey);
  if (!agentInstanceKey || !providerSessionKey) {
    return null;
  }

  if (obj.turnKey !== null && obj.turnKey !== undefined && typeof obj.turnKey !== "string") {
    return null;
  }
  if (
    obj.occurrenceKey !== null &&
    obj.occurrenceKey !== undefined &&
    typeof obj.occurrenceKey !== "string"
  ) {
    return null;
  }

  const turnKey =
    obj.turnKey === null || obj.turnKey === undefined ? null : normalizeOpaqueKey(obj.turnKey);
  const occurrenceKey =
    obj.occurrenceKey === null || obj.occurrenceKey === undefined
      ? null
      : normalizeOpaqueKey(obj.occurrenceKey);

  return {
    sessionId,
    agentId: obj.agentId as CliAgentId,
    type: obj.type,
    agentInstanceKey,
    providerSessionKey,
    turnKey,
    occurrenceKey,
  };
}

const POST_SUBMIT_IDLE_GRACE_MS = 450;
const POST_WAIT_RESPONSE_SUPPRESS_MS = 450;
const POST_PROVIDER_WAIT_GRACE_MS = 450;
const POST_STOP_CONTINUE_MS = 300;
const CROSS_SOURCE_WAIT_COINCIDENCE_MS = 1500;
const SLASH_WORK_CORROBORATE_WINDOW_MS = 5000;
const MAX_ACKNOWLEDGED_DRAFT_LINES = 64;
const MAX_ACKNOWLEDGED_DRAFT_CHARS = 4096;

function canRetainDraftBody(text: string): boolean {
  if (text.length > MAX_ACKNOWLEDGED_DRAFT_CHARS + MAX_ACKNOWLEDGED_DRAFT_LINES - 1) return false;
  let separators = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    if (++separators >= MAX_ACKNOWLEDGED_DRAFT_LINES) return false;
  }
  return text.length - separators <= MAX_ACKNOWLEDGED_DRAFT_CHARS;
}

// Exact text is withheld beyond the draft limits. Keep the submit classification,
// plus the bounded reserved-command prefix needed for later appends.
interface UnretainedDraft {
  intent: AgentDraftIntent;
  atEnd: boolean;
  singleLine: boolean;
  excludesExit?: true;
  commandPrefix?: string;
  trailingSpace?: true;
  slashArguments?: true;
}

type AgentDraftIntent = "prompt" | "slash" | "exit" | "empty" | "unknown";

const EXIT_PREFIXES = ["exit", "quit", "logout"];
const SLASH_COMMAND = /^\/[a-z0-9_-]+(?:\s|$)/i;

export interface AcknowledgedDraftState {
  readonly lines: readonly string[];
  readonly cursorLine: number;
  readonly cursorCol: number;
  readonly exactCaret: boolean;
  readonly paddingTrusted: boolean;
  readonly uncertainEdit: boolean;
  readonly preservesTask?: true;
  readonly unretained?: UnretainedDraft;
  readonly screenMatchLost?: true;
}

interface AcknowledgedDraftRef {
  sessionId: string | null;
  generation: number;
  agentId: CliAgentId;
  lines: string[];
  totalChars: number;
  cursorLine: number;
  cursorCol: number;
  exactCaret: boolean;
  paddingTrusted: boolean;
  uncertainEdit: boolean;
  taskEvidence?: "suffix" | "body";
  unretained?: UnretainedDraft;
  hasMatchedScreen: boolean;
  screenMatchLost?: true;
}

function hasPlainTaskSuffix(lines: readonly string[], cursorLine: number, before: string, after: string) {
  if (!after && cursorLine === lines.length - 1) return false;
  const tail = normalizeSubmittedCommand([after, ...lines.slice(cursorLine + 1)].join("\n"));
  if (!tail || tail.startsWith("/") || isAgentExitCommand(tail)) return false;
  const head = normalizeSubmittedCommand([...lines.slice(0, cursorLine), before].join("\n"));
  if (head.startsWith("/")) return false;
  // An exact exit may also be constructed by retaining a short prefix before the suffix.
  for (let count = 1; count <= Math.min(head.length, "logout".length); count += 1) {
    if (isAgentExitCommand(head.slice(0, count) + tail)) return false;
  }
  return true;
}

function survivesOneAsciiDeletion(lines: readonly string[]): boolean {
  if (lines.length !== 1) return false;
  const text = lines[0]!.trim();
  // Keep the first two cells outside slash syntax and enough characters to exceed every exit alias
  // after one deletion, even if it happens at either end of the non-whitespace body.
  return text[0] !== "/" && text[1] !== "/" && /^[!-~]{2}[\x20-\x7e]{4,}[!-~]{2}$/.test(text);
}

// An insertion can only turn existing letters into an exit alias if they occur in it in order.
function couldSpellExitWithInsertions(text: string): boolean {
  if (text.length > "logout".length) return false;
  const fragment = text.toLowerCase();
  return EXIT_PREFIXES.some(alias => {
    let index = 0;
    for (const letter of alias) if (letter === fragment[index]) index++;
    return index === fragment.length;
  });
}

function summarizeUnretainedDraft(text: string, atEnd: boolean, singleLine: boolean): UnretainedDraft {
  const command = normalizeSubmittedCommand(text);
  if (!command) return { intent: "empty", atEnd, singleLine, commandPrefix: "" };
  if (command.length <= 7) {
    const spelling = command.toLowerCase();
    const alias = spelling.startsWith("/") ? spelling.slice(1) : spelling;
    if (EXIT_PREFIXES.some((exit) => exit.startsWith(alias))) {
      return {
        intent: isAgentExitCommand(spelling) ? "exit" : spelling === "/" ? "unknown" :
          spelling.startsWith("/") ? "slash" : "prompt",
        atEnd, singleLine,
        commandPrefix: spelling,
        ...(/\s$/.test(text) ? { trailingSpace: true } : {}),
      };
    }
  }
  if (!command.startsWith("/")) {
    return { intent: "prompt", atEnd, singleLine, excludesExit: !couldSpellExitWithInsertions(command) || undefined };
  }
  if (!SLASH_COMMAND.test(command)) return { intent: "unknown", atEnd, singleLine };
  return { intent: "slash", atEnd, singleLine, ...(/\s/.test(command) || /\s$/.test(text) ? { slashArguments: true } : {}) };
}

function appendUnretainedDraft(summary: UnretainedDraft, text: string): UnretainedDraft {
  const { atEnd, singleLine } = summary;
  if (summary.intent === "empty") return summarizeUnretainedDraft(text, atEnd, singleLine);
  if (!atEnd) {
    if (summary.intent === "prompt" && !text.trimStart().startsWith("/") &&
      (summary.excludesExit || !couldSpellExitWithInsertions(text.trim()))) {
      return { intent: "prompt", excludesExit: true, atEnd, singleLine };
    }
    return { intent: "unknown", atEnd, singleLine };
  }
  if (summary.commandPrefix !== undefined) {
    return summarizeUnretainedDraft(summary.commandPrefix + (summary.trailingSpace ? " " : "") + text, atEnd, singleLine);
  }
  if (summary.intent === "slash") {
    if (summary.slashArguments) return summary;
    if (/^[a-z0-9_-]*(?:\s|$)/i.test(text)) {
      return /\s/.test(text) ? { ...summary, slashArguments: true } : summary;
    }
  }
  return summary.intent === "prompt" ? summary : { intent: "unknown", atEnd, singleLine };
}

function isExactEmptyDraft(draft: Pick<AcknowledgedDraftState, "lines" | "exactCaret" | "uncertainEdit">): boolean {
  return draft.exactCaret && !draft.uncertainEdit && draft.lines.length === 1 && draft.lines[0] === "";
}

function applyAcknowledgedDraftChunk(
  previous: AcknowledgedDraftRef | null,
  data: string,
  codexText: boolean,
  allowUnpositionedDeletionProof: boolean,
  beforeSubmit = false,
): {
  lines: string[];
  totalChars: number;
  cursorLine: number;
  cursorCol: number;
  exactCaret: boolean;
  paddingTrusted: boolean;
  uncertainEdit: boolean;
  taskEvidence?: "suffix" | "body";
  unretained?: UnretainedDraft;
  screenMatchLost?: true;
} | null {
  const lines = previous ? previous.lines.slice() : [""];
  let totalChars = previous?.totalChars ?? 0;
  let cursorLine = Math.max(0, Math.min(lines.length - 1, previous?.cursorLine ?? 0));
  let exactCaret = previous?.exactCaret ?? true;
  let paddingTrusted = previous?.paddingTrusted ?? true;
  let uncertainEdit = previous?.uncertainEdit ?? false;
  let taskEvidence = previous?.taskEvidence;
  let observedInput = previous !== null;
  let unretained = previous?.unretained;
  let screenMatchLost = previous?.screenMatchLost;
  let cleared = false;
  let submitBoundary = false;

  const initCol = Math.max(0, Math.min(lines[cursorLine]!.length, previous?.cursorCol ?? 0));
  const activeLine: HorizontalLineBuffer = {
    before: lines[cursorLine]!.slice(0, initCol),
    after: lines[cursorLine]!.slice(initCol),
  };

  const flushActiveLine = () => {
    lines[cursorLine] =
      activeLine.after.length === 0 ? activeLine.before : activeLine.before + activeLine.after;
  };

  const loadActiveLine = (lineIdx: number, col: number) => {
    cursorLine = lineIdx;
    const text = lines[lineIdx]!;
    const clamped = Math.max(0, Math.min(text.length, col));
    activeLine.before = text.slice(0, clamped);
    activeLine.after = text.slice(clamped);
  };

  const limitDraft = () => {
    flushActiveLine();
    unretained = summarizeUnretainedDraft(
      lines.join(" "),
      cursorLine === lines.length - 1 && activeLine.after.length === 0,
      lines.length === 1,
    );
  };

  const degradeToReadOnly = (markUncertainEdit: boolean, backwardPrefix?: string): boolean => {
    if (backwardPrefix !== undefined && exactCaret && !uncertainEdit) {
      if (hasPlainTaskSuffix(lines, cursorLine, backwardPrefix, activeLine.after)) taskEvidence = "suffix";
    }
    flushActiveLine();
    if (lines.length >= 2 || totalChars > 0 || markUncertainEdit) {
      exactCaret = false;
      paddingTrusted = false;
      if (markUncertainEdit) uncertainEdit = true;
      return true;
    }
    cleared = true;
    return false;
  };

  forEachTerminalInputToken(data, (token) => {
    // A replacement may start in the same callback that erased the previous draft.
    if (screenMatchLost && exactCaret && !uncertainEdit && !unretained &&
      lines.length === 1 && !activeLine.before && !activeLine.after) {
      screenMatchLost = undefined;
    }
    if (beforeSubmit && token.kind === "newline" && token.carriageReturn && !token.alt && !token.inBracketedPaste) {
      submitBoundary = true;
      return false;
    }
    const deletesBackward = token.kind === "backspace" || token.kind === "delete_word_backward" || token.kind === "kill_to_start";
    if (unretained) {
      switch (token.kind) {
        case "clear":
          cleared = true;
          return false;
        case "newline":
          if (!token.alt && !token.inBracketedPaste) {
            cleared = true;
            return false;
          }
          unretained = appendUnretainedDraft({ ...unretained, singleLine: false }, " ");
          return;
        case "text":
          unretained = appendUnretainedDraft(unretained, token.text);
          return;
        case "delete_forward":
        case "delete_word_forward":
        case "kill_to_end":
          if (unretained.atEnd) return;
          break;
        case "word_right":
        case "right":
          return;
        case "end":
          if (unretained.singleLine) unretained = { ...unretained, atEnd: true };
          return;
        case "word_left":
        case "left":
        case "home":
          unretained = { ...unretained, atEnd: false };
          return;
      }
      unretained = { intent: "unknown", atEnd: false, singleLine: false };
      return;
    }
    const onlyMoves = token.kind === "left" || token.kind === "right" ||
      token.kind === "home" || token.kind === "end" || token.kind === "word_left" || token.kind === "word_right";
    if (taskEvidence === "suffix" && token.kind === "text") {
      // The unedited right-hand suffix still follows this insertion, even before a repaint.
      const ending = normalizeSubmittedCommand(
        [token.text + activeLine.after, ...lines.slice(cursorLine + 1)].join("\n"),
      ).toLowerCase();
      if (token.text.trimStart().startsWith("/") || EXIT_PREFIXES.some(alias => alias.endsWith(ending))) {
        taskEvidence = undefined;
      }
    } else if (taskEvidence && onlyMoves) taskEvidence = "body";
    else if (!deletesBackward || taskEvidence === "body") taskEvidence = undefined;
    switch (token.kind) {
      case "clear":
        cleared = true;
        return false;
      case "newline":
        if (!token.alt && !token.inBracketedPaste) {
          cleared = true;
          return false;
        }
        if (!exactCaret || uncertainEdit) return degradeToReadOnly(true);
        lines.splice(cursorLine, 1, activeLine.before, activeLine.after);
        cursorLine += 1;
        activeLine.before = "";
        if (lines.length > MAX_ACKNOWLEDGED_DRAFT_LINES) {
          limitDraft();
        }
        return;
      case "up":
        if (!token.modified && exactCaret && !uncertainEdit && cursorLine > 0) {
          const desiredCol = activeLine.before.length;
          flushActiveLine();
          loadActiveLine(cursorLine - 1, desiredCol);
          return;
        }
        return degradeToReadOnly(beforeSubmit);
      case "down":
        if (!token.modified && exactCaret && !uncertainEdit && cursorLine + 1 < lines.length) {
          const desiredCol = activeLine.before.length;
          flushActiveLine();
          loadActiveLine(cursorLine + 1, desiredCol);
          return;
        }
        return degradeToReadOnly(beforeSubmit);
      case "opaque":
      case "unknown_escape":
        return degradeToReadOnly(beforeSubmit);
      case "left":
      case "right":
      case "home":
      case "end":
        if (!exactCaret || uncertainEdit) return degradeToReadOnly(false);
        if (!applyHorizontalLineEdit(activeLine, token.kind, codexText)) {
          if (token.kind === "left" && cursorLine > 0) {
            flushActiveLine();
            loadActiveLine(cursorLine - 1, lines[cursorLine - 1]!.length);
          } else if (token.kind === "right" && cursorLine + 1 < lines.length) {
            flushActiveLine();
            loadActiveLine(cursorLine + 1, 0);
          }
        }
        return;
      case "word_left":
      case "word_right":
        if (exactCaret && !uncertainEdit &&
          (token.kind === "word_left"
            ? !activeLine.before && cursorLine === 0
            : !activeLine.after && cursorLine === lines.length - 1)) return;
        return degradeToReadOnly(false);
      case "backspace":
      case "delete_forward":
      case "delete_word_backward":
      case "delete_word_forward":
      case "kill_to_end":
      case "kill_to_start": {
        if (!exactCaret || (uncertainEdit && token.kind !== "kill_to_end")) {
          if (!uncertainEdit && allowUnpositionedDeletionProof &&
            (token.kind === "backspace" || token.kind === "delete_forward") && survivesOneAsciiDeletion(lines)) {
            taskEvidence = "body";
          }
          return degradeToReadOnly(true);
        }
        if (token.kind === "delete_forward" && token.isCtrlD && lines.length === 1 && totalChars === 0) {
          cleared = true;
          return false;
        }
        if (observedInput && lines.length === 1 && totalChars === 0) return;
        const { before, after } = activeLine;
        const hasPreviousLine = cursorLine > 0;
        const hasNextLine = cursorLine + 1 < lines.length;
        if ((token.kind === "delete_word_backward" && !before && !hasPreviousLine) ||
          (token.kind === "delete_word_forward" && !after && !hasNextLine)) return;
        if (
          token.kind === "delete_word_backward" || token.kind === "delete_word_forward" ||
          (hasPreviousLine && token.kind === "kill_to_start" && (!before || !codexText))
        ) {
          return degradeToReadOnly(true, deletesBackward ? before : undefined);
        }
        const prevLen = activeLine.before.length + activeLine.after.length;
        const handled = applyHorizontalLineEdit(activeLine, token.kind, codexText);
        if (handled) {
          const nextLen = activeLine.before.length + activeLine.after.length;
          totalChars = Math.max(0, totalChars - Math.max(0, prevLen - nextLen));
          if (token.kind === "kill_to_end" && hasNextLine && (!after || !codexText)) {
            if (codexText) {
              // Joining leaves the caret fixed and is the most that this operation can remove.
              // Continuing from that shape preserves a lower bound across subsequent local kills.
              activeLine.after = lines[cursorLine + 1]!;
              lines.splice(cursorLine + 1, 1);
              uncertainEdit = true;
              paddingTrusted = false;
              return;
            }
            return degradeToReadOnly(true);
          }
          if (codexText && (
            (token.kind === "backspace" && needsCodexDeletionConfirmation(before, false, prevLen - nextLen)) ||
            (token.kind === "delete_forward" && needsCodexDeletionConfirmation(after, true, prevLen - nextLen))
          )) {
            return degradeToReadOnly(true, deletesBackward ? before : undefined);
          }
        } else if (token.kind === "backspace" && hasPreviousLine) {
          const prevLine = lines[cursorLine - 1]!;
          lines.splice(cursorLine, 1);
          cursorLine -= 1;
          activeLine.before = prevLine;
        } else if (token.kind === "delete_forward" && hasNextLine) {
          activeLine.after = lines[cursorLine + 1]!;
          lines.splice(cursorLine + 1, 1);
        }
        return;
      }
      case "text":
        if (!exactCaret || uncertainEdit) return degradeToReadOnly(true);
        observedInput = true;
        activeLine.before += token.text;
        totalChars += token.text.length;
        if (totalChars > MAX_ACKNOWLEDGED_DRAFT_CHARS) {
          limitDraft();
        }
        return;
    }
  });

  if (cleared || (beforeSubmit && !submitBoundary)) return null;
  if (unretained) {
    return {
      lines: [""], totalChars: 0, cursorLine: 0, cursorCol: 0,
      exactCaret: false, paddingTrusted: false, uncertainEdit: true, unretained, screenMatchLost,
    };
  }
  flushActiveLine();
  return beforeSubmit || uncertainEdit || totalChars > 0 || (exactCaret && (lines.length >= 2 || observedInput))
    ? {
        lines,
        totalChars,
        cursorLine,
        cursorCol: activeLine.before.length,
        exactCaret,
        paddingTrusted,
        uncertainEdit,
        taskEvidence,
        screenMatchLost,
      }
    : null;
}

function sanitizeSafeProviderReason(
  status: AgentSemanticStatus,
  rawReason?: string | null,
): string | null {
  if (status === "needs_approval") {
    if (rawReason && /\bcommand|shell|bash|exec\b/i.test(rawReason)) {
      return "Command approval required";
    }
    if (rawReason && /\bedit|patch|file|write\b/i.test(rawReason)) {
      return "Edit approval required";
    }
    if (rawReason && /\btool|mcp\b/i.test(rawReason)) {
      return "Tool approval required";
    }
    return "Approval required";
  }
  if (status === "working") return "Running";
  if (status === "idle") return "Ready";
  return null;
}

interface ProjectedGeometrySnapshot {
  cols: number;
  rows: number;
  bufferType: "normal" | "alternate";
  evidence: AnchoredCompletionEvidence | null;
}

interface GeometryAnchor {
  evidence: AnchoredCompletionEvidence;
  projected: ProjectedGeometrySnapshot | null;
  terminal: XtermTerminalLike | null;
  marker: XtermMarkerLike | null;
  markerTrusted: boolean;
  resizedSinceCapture: boolean;
}

function disposeMarker(marker: XtermMarkerLike | null): void {
  if (!marker) return;
  try {
    if (!marker.isDisposed) {
      marker.dispose();
    }
  } catch {
    // Ignore already-disposed terminal markers.
  }
}

function disposeGeometryAnchor(anchor: GeometryAnchor | null): void {
  if (!anchor) return;
  disposeMarker(anchor.marker);
  anchor.marker = null;
  anchor.markerTrusted = false;
  anchor.projected = null;
}

function registerNormalBufferMarker(
  terminal: XtermTerminalLike | null,
  absRow: number,
): XtermMarkerLike | null {
  if (!terminal || typeof terminal.registerMarker !== "function") return null;
  const buffer = terminal.buffer.active;
  // Explicitly check active normal buffer even though xterm runtime may return a marker on alt buffer.
  if (buffer.type !== "normal") return null;
  if (!Number.isFinite(absRow) || absRow < 0 || absRow >= buffer.length) return null;
  const cursorAbsRow = Math.floor(buffer.baseY) + Math.floor(buffer.cursorY);
  try {
    const marker = terminal.registerMarker(Math.floor(absRow) - cursorAbsRow);
    if (!marker || marker.isDisposed || marker.line < 0) {
      disposeMarker(marker ?? null);
      return null;
    }
    return marker;
  } catch {
    return null;
  }
}

function isSameGeometryFresh(
  current: AnchoredCompletionEvidence,
  ref: AnchoredCompletionEvidence,
): boolean {
  if (current.replyHash !== ref.replyHash) return true;
  if (current.promptHash !== null && current.promptHash !== ref.promptHash) {
    return true;
  }
  // Identical prompt + reply at same geometry: require genuine downward append past prior reply.
  if (current.replyAbsRow <= ref.replyEndAbsRow) return false;
  if (current.promptAbsRow !== null) {
    return current.promptAbsRow > ref.replyEndAbsRow;
  }
  return current.baseY > ref.baseY;
}

function isFreshAnchoredCompletion(
  current: AnchoredCompletionEvidence | null,
  baseline: GeometryAnchor | null,
  currentTerminal: XtermTerminalLike | null,
): boolean {
  if (!current) return false;
  if (!baseline) return true;

  const base = baseline.evidence;
  const sameTerminal =
    currentTerminal !== null &&
    baseline.terminal !== null &&
    currentTerminal === baseline.terminal;
  const sameBufferType = current.bufferType === base.bufferType;
  const sameCols = current.cols === base.cols;
  const sameRows = current.rows === base.rows;

  // 1. Live, trusted normal-buffer xterm marker provenance on the same terminal.
  const liveMarkerLine =
    sameTerminal &&
    sameBufferType &&
    current.bufferType === "normal" &&
    baseline.markerTrusted &&
    baseline.marker !== null &&
    !baseline.marker.isDisposed &&
    baseline.marker.line >= 0
      ? baseline.marker.line
      : null;

  if (liveMarkerLine !== null) {
    // A non-wrapped provider reply starting strictly beyond the prior reply's last logical
    // line in the same normal buffer proves a genuinely appended turn across width/height
    // resize, round-trip, clipped prompt, or verbatim identical reply (incl. normal trim).
    if (
      current.replyAbsRow > liveMarkerLine &&
      (current.promptAbsRow === null || current.promptAbsRow > liveMarkerLine)
    ) {
      return true;
    }
    // At identical geometry with no intervening resize/trim, allow in-place normal-buffer TUI
    // redraws that overwrite with distinct reply/prompt content while rejecting identical redraws.
    if (sameCols && sameRows && !baseline.resizedSinceCapture) {
      if (current.replyHash !== base.replyHash) return true;
      if (current.promptHash !== null && current.promptHash !== base.promptHash) {
        return true;
      }
    }
    return false;
  }

  // 2. Synchronous same-geometry post-resize projection (captured in xterm.onResize before
  //    post-resize PTY bytes arrive): covers marker disposal (CSI 2J / heavy scrollback trim)
  //    and alternate-buffer resizes without ever comparing coordinates from a different width.
  const projected =
    sameTerminal &&
    baseline.projected !== null &&
    baseline.projected.bufferType === current.bufferType &&
    baseline.projected.cols === current.cols &&
    baseline.projected.rows === current.rows
      ? baseline.projected
      : null;

  if (projected) {
    const matchesOriginalCanonical =
      current.replyHash === base.replyHash &&
      (current.promptHash === null || current.promptHash === base.promptHash);
    if (matchesOriginalCanonical) {
      if (current.bufferType !== "normal" || !projected.evidence) return false;
      return isSameGeometryFresh(current, projected.evidence);
    }

    if (projected.evidence) {
      if (
        current.bufferType === "alternate" &&
        current.promptHash === null &&
        base.promptHash !== null
      ) {
        return false;
      }
      return isSameGeometryFresh(current, projected.evidence);
    }

    // At onResize the viewport had clipped off any reply marker (projected.evidence === null).
    // Accept a fresh reply at this exact same geometry only if it is not a partial tail repaint
    // of the old reply (and in alternate buffer, require an unclipped distinct prompt).
    if (current.bufferType === "alternate") {
      return (
        current.promptHash !== null &&
        current.promptHash !== base.promptHash &&
        current.tailLineHash !== base.tailLineHash
      );
    }
    if (current.promptHash === null && current.tailLineHash === base.tailLineHash) {
      return false;
    }
    return true;
  }

  // 3. Buffer type switched (normal <-> alternate) without a same-buffer projection:
  //    never compare coordinates across buffers; require distinct unclipped prompt+reply.
  if (!sameBufferType) {
    return (
      current.replyHash !== base.replyHash &&
      current.tailLineHash !== base.tailLineHash &&
      current.promptHash !== null &&
      (base.promptHash === null || current.promptHash !== base.promptHash)
    );
  }

  // 4. Same geometry with no intervening resize/trim (synthetic snapshots, mock terminals, or same-size redraws).
  if (sameCols && sameRows && !baseline.resizedSinceCapture) {
    return isSameGeometryFresh(current, base);
  }

  // 5. Vertical-only resize (same cols -> no horizontal reflow) without live marker/projection:
  //    normal buffer physical rows remain non-reflowed; alternate buffer never uses coordinates.
  if (sameCols) {
    if (current.bufferType !== "normal") {
      return (
        base.promptHash !== null &&
        current.promptHash !== null &&
        current.promptHash !== base.promptHash &&
        current.replyHash !== base.replyHash
      );
    }
    if (
      base.promptHash !== null &&
      current.promptHash !== null &&
      current.promptHash !== base.promptHash &&
      current.replyHash !== base.replyHash
    ) {
      return true;
    }
    if (current.replyAbsRow <= base.replyEndAbsRow) return false;
    if (current.promptAbsRow !== null && current.promptAbsRow <= base.replyEndAbsRow) {
      return false;
    }
    return (
      current.replyHash !== base.replyHash ||
      (current.promptHash !== null && current.promptHash !== base.promptHash) ||
      current.promptAbsRow !== null ||
      current.baseY > base.baseY
    );
  }

  // 6. Different width (!sameCols) with NO live trusted marker and NO same-geometry projection
  //    (buffer/terminal replacement, unattached snapshot, or unreanchorable capacity-overflow
  //    shrink): NEVER use coordinates captured under a different width for proof.
  return false;
}

export interface AgentTurnTrackerOptions {
  now?: () => number;
}

/**
 * Unified per-pane / session-turn reducer combining correlated foreground provider hooks,
 * parsed OSC progress, and coalesced live bottom-screen widgets without permanent source latches.
 *
 * Completion invariant: a turn confirms `Done` only on a correlated provider `Stop` + ready
 * composer, an observable work-to-ready transition (rendered working or mid-turn wait-and-resume),
 * or a corroborated clean exit code 0 after confirmed work — never from mere redraw/elapsed time,
 * prompt echo, unchanged pre-submit composer, or low-trust OSC signals.
 */
export function createAgentTurnTracker(options: AgentTurnTrackerOptions = {}) {
  const now = options.now ?? (() => Date.now());

  let agentId: CliAgentId | null = null;
  let status: AgentSemanticStatus = "unknown";
  let reason: string | null = null;
  let confirmedCompletion = false;
  let occurrenceId = 0;
  let turnActive = false;
  let waitFingerprint: string | null = null;
  let source: AgentTurnSource = "none";

  let interruptedByUser = false;
  let hasDeliberateAction = false;
  let incarnationHadLifecycleActivity = false;
  let lastSubmitAt = 0;
  let pendingSlashActionAt = 0;
  let sawWorkingDuringTurn = false;
  let sawRenderedWorkingSinceSubmit = false;
  let sawMidTurnWait = false;
  let prepPendingPostPrepWork = false;
  let localTurnPendingHookBind = false;
  let sawWorkingAfterProviderBind = false;
  let readyAfterWorkWhileBound = false;
  let lastIdleAnchor: GeometryAnchor | null = null;
  let turnBaselineAnchor: GeometryAnchor | null = null;
  let attachedTerminal: XtermTerminalLike | null = null;
  let resizeDisposable: XtermDisposableLike | null = null;
  let lastKnownTerminalCols = 0;
  let suppressedWaitFingerprint: string | null = null;
  let suppressedWaitUntil = 0;
  let lastWaitAt = 0;
  let lastWaitSource: AgentTurnSource = "none";
  let lastProviderWaitAt = 0;
  let pendingStopObserved = false;
  let pendingStopCorrelated = false;
  let stopObservedAt = 0;
  let waitingForSetupConsent = false;
  let acknowledgedDraft: AcknowledgedDraftRef | null = null;

  // Bounded non-content provider incarnation & turn correlation state.
  let activeAgentInstanceKey: string | null = null;
  let activeProviderSessionKey: string | null = null;
  let activeTurnKey: string | null = null;
  const retiredIncarnations = new Set<string>();
  const completedTurnKeys = new Set<string>();
  const staleCompletedBoundTurnKeys = new Set<string>();
  const seenSubmitKeys = new Set<string>();
  const seenPermissionKeys = new Set<string>();

  function snapshot(): AgentTurnSnapshot {
    return {
      agentId,
      status,
      reason,
      confirmedCompletion,
      occurrenceId,
      turnActive,
      waitFingerprint,
      source,
    };
  }

  function unchanged(): AgentTurnTransition {
    return { snapshot: snapshot(), changed: false, actionableNotification: null };
  }

  function currentIncarnationKey(): string | null {
    if (!activeAgentInstanceKey || !activeProviderSessionKey) return null;
    return `${activeAgentInstanceKey}\0${activeProviderSessionKey}`;
  }

  function retireCurrentIncarnation() {
    const key = currentIncarnationKey();
    if (key) {
      addBoundedKey(retiredIncarnations, key);
    }
    if (activeTurnKey) {
      addBoundedKey(completedTurnKeys, activeTurnKey);
    }
    staleCompletedBoundTurnKeys.clear();
    activeAgentInstanceKey = null;
    activeProviderSessionKey = null;
    activeTurnKey = null;
  }

  function retireCurrentTurnKey() {
    if (activeTurnKey) {
      addBoundedKey(completedTurnKeys, activeTurnKey);
      activeTurnKey = null;
    }
  }

  function applyState(next: {
    status: AgentSemanticStatus;
    reason: string | null;
    confirmedCompletion: boolean;
    turnActive: boolean;
    waitFingerprint: string | null;
    source: AgentTurnSource;
    incrementOccurrence?: boolean;
    actionableKind?: AgentActionableNotificationKind | null;
  }): AgentTurnTransition {
    const prevStatus = status;
    const prevReason = reason;
    const prevConfirmed = confirmedCompletion;
    const prevOccurrence = occurrenceId;

    if (next.incrementOccurrence) occurrenceId += 1;

    status = next.status;
    reason = next.reason;
    confirmedCompletion = next.confirmedCompletion;
    turnActive = next.turnActive;
    waitFingerprint = next.waitFingerprint;
    source = next.source;

    const changed =
      status !== prevStatus ||
      reason !== prevReason ||
      confirmedCompletion !== prevConfirmed ||
      occurrenceId !== prevOccurrence;

    const actionableNotification: AgentActionableNotification | null =
      next.actionableKind && agentId
        ? { kind: next.actionableKind, occurrenceId, agentId, reason }
        : null;

    return { snapshot: snapshot(), changed, actionableNotification };
  }

  function clearTurnBaselineAnchor() {
    disposeGeometryAnchor(turnBaselineAnchor);
    turnBaselineAnchor = null;
  }

  function clearIdleAnchor() {
    disposeGeometryAnchor(lastIdleAnchor);
    lastIdleAnchor = null;
  }

  function detachTerminal() {
    if (resizeDisposable) {
      try {
        resizeDisposable.dispose();
      } catch {
        // Ignore already-disposed terminal event listener.
      }
      resizeDisposable = null;
    }
    attachedTerminal = null;
    lastKnownTerminalCols = 0;
  }

  function refreshAnchorOnResize(
    anchor: GeometryAnchor | null,
    term: XtermTerminalLike,
    newCols: number,
    newRows: number,
    colsShrunk: boolean,
    normalAtCapacity: boolean,
  ): void {
    if (!anchor || anchor.terminal !== term) return;

    if (newCols !== anchor.evidence.cols || newRows !== anchor.evidence.rows) {
      anchor.resizedSinceCapture = true;
    }

    const activeBuffer = term.buffer.active;
    const saturatedShrinkRisk = colsShrunk && normalAtCapacity;

    // Guard xterm 6's _reflowSmaller ring-overflow marker bug: when width shrinks and the normal
    // buffer hits scrollback+rows capacity, a surviving marker may land too early.
    if (saturatedShrinkRisk && anchor.marker) {
      disposeMarker(anchor.marker);
      anchor.marker = null;
      anchor.markerTrusted = false;
    } else if (anchor.marker && (anchor.marker.isDisposed || anchor.marker.line < 0)) {
      disposeMarker(anchor.marker);
      anchor.marker = null;
      anchor.markerTrusted = false;
    }

    if (activeBuffer.type !== "normal") {
      if (anchor.evidence.bufferType === "alternate") {
        const postSnap = captureXtermLiveBottomScreen(term);
        const preFooter = extractPreFooterAnchor(postSnap, agentId);
        const clearlyNewStream =
          preFooter.evidence !== null &&
          anchor.evidence.promptHash !== null &&
          preFooter.evidence.promptHash !== null &&
          preFooter.evidence.promptHash !== anchor.evidence.promptHash &&
          preFooter.evidence.replyHash !== anchor.evidence.replyHash &&
          preFooter.evidence.tailLineHash !== anchor.evidence.tailLineHash;
        if (!clearlyNewStream) {
          anchor.projected = {
            cols: newCols,
            rows: newRows,
            bufferType: "alternate",
            evidence: preFooter.evidence,
          };
        }
      }
      return;
    }

    if (anchor.evidence.bufferType !== "normal") return;

    const postSnap = captureXtermLiveBottomScreen(term);
    const preFooter = extractPreFooterAnchor(postSnap, agentId);
    const matchesOldReply =
      preFooter.evidence !== null &&
      (preFooter.evidence.replyHash === anchor.evidence.replyHash ||
        preFooter.evidence.tailLineHash === anchor.evidence.tailLineHash);
    const matchesOldTail =
      preFooter.lastContentEntry !== null &&
      preFooter.lastContentEntry.lineHash === anchor.evidence.tailLineHash;

    // Re-anchor a fresh normal-buffer marker ONLY when the previous marker is gone/invalidated
    // AND the synchronous post-reflow screen still shows the old reply or its tail line.
    if (!anchor.marker && (matchesOldReply || matchesOldTail)) {
      const reanchorRow =
        preFooter.evidence?.replyEndLogicalStartAbsRow ??
        preFooter.lastContentEntry!.logicalStartAbsRow;
      const freshMarker = registerNormalBufferMarker(term, reanchorRow);
      if (freshMarker) {
        anchor.marker = freshMarker;
        anchor.markerTrusted = true;
      }
    }

    // Record same-geometry stale projection whenever the post-reflow viewport still shows old
    // content or clipped the old reply off-screen, never clobbering an already-streaming reply.
    if (matchesOldReply || matchesOldTail || preFooter.evidence === null) {
      anchor.projected = {
        cols: newCols,
        rows: newRows,
        bufferType: "normal",
        evidence: preFooter.evidence,
      };
    }
  }

  function handleTerminalResize(
    term: XtermTerminalLike,
    rawCols: number,
    rawRows: number,
  ): void {
    if (term !== attachedTerminal) return;
    const newCols = Number.isFinite(rawCols) ? Math.max(0, Math.floor(rawCols)) : 0;
    const newRows = Number.isFinite(rawRows) ? Math.max(0, Math.floor(rawRows)) : 0;
    const colsShrunk = lastKnownTerminalCols > 0 && newCols > 0 && newCols < lastKnownTerminalCols;
    lastKnownTerminalCols = newCols;

    const activeBuffer = term.buffer.active;
    const normalBuffer =
      term.buffer.normal ?? (activeBuffer.type === "normal" ? activeBuffer : null);
    const hasScrollbackOption =
      typeof term.options?.scrollback === "number" && Number.isFinite(term.options.scrollback);
    const scrollbackCap = hasScrollbackOption
      ? Math.max(0, Math.floor(term.options!.scrollback!))
      : -1;
    const normalAtCapacity =
      !normalBuffer ||
      scrollbackCap < 0 ||
      normalBuffer.length >= newRows + scrollbackCap ||
      normalBuffer.baseY >= scrollbackCap;

    refreshAnchorOnResize(turnBaselineAnchor, term, newCols, newRows, colsShrunk, normalAtCapacity);
    refreshAnchorOnResize(lastIdleAnchor, term, newCols, newRows, colsShrunk, normalAtCapacity);
  }

  function syncAttachedTerminal(incoming: XtermTerminalLike | null): void {
    if (!incoming) return;
    if (incoming === attachedTerminal) {
      if (Number.isFinite(incoming.cols) && incoming.cols > 0) {
        lastKnownTerminalCols = Math.floor(incoming.cols);
      }
      return;
    }

    // Terminal instance replaced: invalidate any markers/projections bound to the prior terminal.
    if (attachedTerminal !== null) {
      if (turnBaselineAnchor) {
        disposeMarker(turnBaselineAnchor.marker);
        turnBaselineAnchor.marker = null;
        turnBaselineAnchor.markerTrusted = false;
        turnBaselineAnchor.projected = null;
      }
      if (lastIdleAnchor) {
        disposeMarker(lastIdleAnchor.marker);
        lastIdleAnchor.marker = null;
        lastIdleAnchor.markerTrusted = false;
        lastIdleAnchor.projected = null;
      }
    }

    detachTerminal();
    attachedTerminal = incoming;
    lastKnownTerminalCols = Number.isFinite(incoming.cols)
      ? Math.max(0, Math.floor(incoming.cols))
      : 0;
    if (typeof incoming.onResize === "function") {
      resizeDisposable = incoming.onResize(({ cols, rows }) => {
        handleTerminalResize(incoming, cols, rows);
      });
    }
  }

  function setIdleAnchor(
    evidence: AnchoredCompletionEvidence,
    terminal: XtermTerminalLike | null,
  ): void {
    clearIdleAnchor();
    const marker =
      evidence.bufferType === "normal"
        ? registerNormalBufferMarker(terminal, evidence.replyEndLogicalStartAbsRow)
        : null;
    lastIdleAnchor = {
      evidence,
      projected: null,
      terminal,
      marker,
      markerTrusted: marker !== null,
      resizedSinceCapture: false,
    };
  }

  function clearAcknowledgedDraft(): void {
    acknowledgedDraft = null;
  }

  function currentAcknowledgedDraft(sessionId: string | null, generation: number): AcknowledgedDraftRef | null {
    return agentId && acknowledgedDraft?.agentId === agentId &&
      acknowledgedDraft.sessionId === sessionId && acknowledgedDraft.generation === generation
      ? acknowledgedDraft : null;
  }

  function getAcknowledgedDraftState(
    sessionId: string | null,
    generation: number,
  ): AcknowledgedDraftState | null {
    const acknowledgedDraft = currentAcknowledgedDraft(sessionId, generation);
    if (!acknowledgedDraft) return null;
    return {
      lines: acknowledgedDraft.lines,
      cursorLine: acknowledgedDraft.cursorLine,
      cursorCol: acknowledgedDraft.cursorCol,
      exactCaret: acknowledgedDraft.exactCaret,
      paddingTrusted: acknowledgedDraft.paddingTrusted,
      uncertainEdit: acknowledgedDraft.uncertainEdit,
      ...(acknowledgedDraft.taskEvidence ? { preservesTask: true } : {}),
      ...(acknowledgedDraft.unretained ? { unretained: acknowledgedDraft.unretained } : {}),
      ...(acknowledgedDraft.screenMatchLost ? { screenMatchLost: true } : {}),
    };
  }

  function getAcknowledgedDraftLines(
    sessionId: string | null,
    generation: number,
  ): readonly string[] | null {
    const state = getAcknowledgedDraftState(sessionId, generation);
    return state && !state.screenMatchLost && (state.lines.length > 1 || state.lines[0]) ? state.lines : null;
  }

  function inspectAcknowledgedSubmission(
    data: string,
    sessionId: string | null,
    generation: number,
    observedBody?: { text: string; caretOffset: number },
  ): AgentDraftIntent {
    const current = observedBody
      ? createAcknowledgedDraft(observedBody.text, observedBody.caretOffset, { sessionId, generation, trustPadding: false })
      : currentAcknowledgedDraft(sessionId, generation);
    const projected = applyAcknowledgedDraftChunk(current, data, agentId === "codex", true, true);
    if (!projected) return "unknown";
    if (projected.unretained) return projected.unretained.intent;
    if (projected.uncertainEdit) return projected.taskEvidence ? "prompt" : "unknown";
    const command = normalizeSubmittedCommand(projected.lines.join(" "));
    if (!command) return "empty";
    if (isAgentExitCommand(command)) return "exit";
    return SLASH_COMMAND.test(command) ? "slash" : "prompt";
  }

  function createAcknowledgedDraft(
    text: string,
    cursorOffset: number,
    ctx: { sessionId: string | null; generation: number; trustPadding?: boolean },
  ): AcknowledgedDraftRef | null {
    if (!agentId) return null;
    if (!canRetainDraftBody(text)) {
      return {
        sessionId: ctx.sessionId, generation: ctx.generation, agentId,
        lines: [""], totalChars: 0, cursorLine: 0, cursorCol: 0,
        exactCaret: false, paddingTrusted: false, uncertainEdit: true,
        unretained: summarizeUnretainedDraft(text.replace(/\n/g, " "), cursorOffset === text.length, !text.includes("\n")),
        hasMatchedScreen: false,
      };
    }
    const lines = text.split("\n");
    const totalChars = text.length - lines.length + 1;
    const clamped = Math.max(0, Math.min(text.length, Math.floor(cursorOffset)));
    let remaining = clamped;
    let cursorLine = lines.length - 1;
    let cursorCol = lines[cursorLine]!.length;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const len = lines[idx]!.length;
      if (remaining <= len) {
        cursorLine = idx;
        cursorCol = remaining;
        break;
      }
      remaining -= len + 1;
    }
    return {
      sessionId: ctx.sessionId,
      generation: ctx.generation,
      agentId,
      lines,
      totalChars,
      cursorLine,
      cursorCol,
      exactCaret: true,
      paddingTrusted: ctx.trustPadding ?? true,
      uncertainEdit: false,
      hasMatchedScreen: false,
    };
  }

  function syncAcknowledgedDraft(
    text: string,
    cursorOffset: number,
    ctx: { sessionId: string | null; generation: number; trustPadding?: boolean },
  ): void {
    acknowledgedDraft = createAcknowledgedDraft(text, cursorOffset, ctx);
  }

  function onAcknowledgedDraftInput(
    data: string,
    ctx: { sessionId: string | null; generation: number; allowUnpositionedDeletionProof?: boolean },
  ): void {
    if (!agentId || !data) {
      acknowledgedDraft = null;
      return;
    }
    const previous = currentAcknowledgedDraft(ctx.sessionId, ctx.generation);
    const updated = applyAcknowledgedDraftChunk(
      previous,
      data,
      agentId === "codex",
      ctx.allowUnpositionedDeletionProof === true,
    );
    if (!updated) {
      acknowledgedDraft = null;
      return;
    }
    acknowledgedDraft = {
      sessionId: ctx.sessionId,
      generation: ctx.generation,
      agentId,
      lines: updated.lines,
      totalChars: updated.totalChars,
      cursorLine: updated.cursorLine,
      cursorCol: updated.cursorCol,
      exactCaret: updated.exactCaret,
      paddingTrusted: updated.paddingTrusted,
      uncertainEdit: updated.uncertainEdit,
      taskEvidence: updated.taskEvidence,
      unretained: updated.unretained,
      hasMatchedScreen: false,
      screenMatchLost: isExactEmptyDraft(updated) ? undefined : updated.screenMatchLost,
    };
  }

  function clearTurnTracking() {
    clearAcknowledgedDraft();
    interruptedByUser = false;
    hasDeliberateAction = false;
    incarnationHadLifecycleActivity = false;
    lastSubmitAt = 0;
    pendingSlashActionAt = 0;
    sawWorkingDuringTurn = false;
    sawRenderedWorkingSinceSubmit = false;
    sawMidTurnWait = false;
    prepPendingPostPrepWork = false;
    localTurnPendingHookBind = false;
    sawWorkingAfterProviderBind = false;
    readyAfterWorkWhileBound = false;
    clearTurnBaselineAnchor();
    suppressedWaitFingerprint = null;
    suppressedWaitUntil = 0;
    lastWaitAt = 0;
    lastWaitSource = "none";
    lastProviderWaitAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    stopObservedAt = 0;
    waitingForSetupConsent = false;
  }

  function clearSessionCorrelation() {
    activeAgentInstanceKey = null;
    activeProviderSessionKey = null;
    activeTurnKey = null;
    clearIdleAnchor();
    detachTerminal();
    retiredIncarnations.clear();
    completedTurnKeys.clear();
    staleCompletedBoundTurnKeys.clear();
    seenSubmitKeys.clear();
    seenPermissionKeys.clear();
  }

  function resetAll(): AgentTurnTransition {
    clearTurnTracking();
    clearSessionCorrelation();
    return applyState({
      status: "unknown",
      reason: null,
      confirmedCompletion: false,
      turnActive: false,
      waitFingerprint: null,
      source: "none",
    });
  }

  function onSessionStart(): AgentTurnTransition {
    agentId = null;
    occurrenceId = 0;
    return resetAll();
  }

  function onSessionEnd(): AgentTurnTransition {
    agentId = null;
    return resetAll();
  }

  function onCrash(): AgentTurnTransition {
    retireCurrentIncarnation();
    agentId = null;
    clearIdleAnchor();
    detachTerminal();
    clearTurnTracking();
    return applyState({
      status: "unknown",
      reason: null,
      confirmedCompletion: false,
      turnActive: false,
      waitFingerprint: null,
      source: "none",
    });
  }

  function onAgentChanged(
    nextAgentId: CliAgentId | null,
    opts?: { cleanExit?: boolean; hasInitialPromptArg?: boolean },
  ): AgentTurnTransition {
    const prevAgent = agentId;
    if (prevAgent === nextAgentId) return unchanged();

    retireCurrentIncarnation();
    clearIdleAnchor();
    if (nextAgentId === null) {
      detachTerminal();
    }

    if (nextAgentId === null) {
      // Only confirm completion on explicit corroborated exit-code-0 when actual agent turn work
      // was observed (explicit initial prompt launch, rendered working/wait, or correlated stop) —
      // never from stale shell typing, unconfirmed disappearance, or uncorroborated markers.
      const hadConfirmedTurnWork =
        hasDeliberateAction &&
        turnActive &&
        !interruptedByUser &&
        !waitingForSetupConsent &&
        (sawWorkingDuringTurn || pendingStopCorrelated) &&
        Boolean(prevAgent);
      clearTurnTracking();

      if (opts?.cleanExit && hadConfirmedTurnWork && prevAgent) {
        const completedBy = prevAgent;
        agentId = null;
        occurrenceId += 1;
        status = "idle";
        reason = "Turn completed";
        confirmedCompletion = true;
        turnActive = false;
        waitFingerprint = null;
        source = "lifecycle";
        return {
          snapshot: snapshot(),
          changed: true,
          actionableNotification: {
            kind: "done",
            occurrenceId,
            agentId: completedBy,
            reason: "Turn completed",
          },
        };
      }

      agentId = null;
      return applyState({
        status: "unknown",
        reason: null,
        confirmedCompletion: false,
        turnActive: false,
        waitFingerprint: null,
        source: "lifecycle",
      });
    }

    agentId = nextAgentId;
    clearTurnTracking();

    if (opts?.hasInitialPromptArg) {
      hasDeliberateAction = true;
      lastSubmitAt = now();
      sawWorkingDuringTurn = true;
      return applyState({
        status: "working",
        reason: "Running",
        confirmedCompletion: false,
        turnActive: true,
        waitFingerprint: null,
        source: "lifecycle",
      });
    }

    return applyState({
      status: "unknown",
      reason: null,
      confirmedCompletion: false,
      turnActive: false,
      waitFingerprint: null,
      source: "lifecycle",
    });
  }

  /**
   * Apply acknowledged initial-prompt evidence for a shell launch whose intended agent was already
   * promoted by process detection before the PTY write ACK settled. Allows seeding past bare
   * screen-only Ready presentation frames while never reviving an incarnation that already had
   * meaningful submit/work/wait/completion/interrupt lifecycle activity or a different role.
   */
  function acknowledgeInitialPromptLaunch(expectedAgentId: CliAgentId): AgentTurnTransition {
    if (
      agentId !== expectedAgentId ||
      incarnationHadLifecycleActivity ||
      hasDeliberateAction ||
      interruptedByUser ||
      waitingForSetupConsent ||
      confirmedCompletion ||
      activeTurnKey !== null ||
      status === "needs_approval" ||
      status === "needs_input" ||
      status === "blocked"
    ) {
      return unchanged();
    }
    if (lastIdleAnchor) {
      clearTurnBaselineAnchor();
      turnBaselineAnchor = lastIdleAnchor;
      lastIdleAnchor = null;
    }
    incarnationHadLifecycleActivity = true;
    hasDeliberateAction = true;
    lastSubmitAt = now();
    sawWorkingDuringTurn = true;
    if (status === "working" && turnActive) {
      return unchanged();
    }
    return applyState({
      status: "working",
      reason: "Running",
      confirmedCompletion: false,
      turnActive: true,
      waitFingerprint: null,
      source: "lifecycle",
    });
  }

  /** Retained for caller compatibility; raw parsed bytes alone never qualify as work-to-ready completion. */
  function onParsedOutput(): void {
    // Intentionally does not mark completion evidence (R1-03).
  }

  /**
   * Record a slash command (e.g. `/help`, `/model`, `/compact`) without eagerly flipping to Working.
   * Local commands stay Idle; model-invoking commands promote when verified work evidence arrives.
   */
  function onSlashCommand(): AgentTurnTransition {
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    incarnationHadLifecycleActivity = true;
    pendingSlashActionAt = now();
    return unchanged();
  }

  function promotePendingSlashIfRecent(t: number): void {
    if (
      !hasDeliberateAction &&
      pendingSlashActionAt > 0 &&
      t - pendingSlashActionAt < SLASH_WORK_CORROBORATE_WINDOW_MS
    ) {
      hasDeliberateAction = true;
      pendingSlashActionAt = 0;
    }
  }

  function startDeliberateWork(
    nextSource: AgentTurnSource,
    opts?: { isWaitResponse?: boolean; nextTurnKey?: string | null },
  ): AgentTurnTransition {
    const t = now();
    const isWaitResponse = Boolean(opts?.isWaitResponse);
    const wasMidTurnWait =
      isWaitResponse &&
      (status === "needs_approval" || status === "needs_input") &&
      !waitingForSetupConsent;

    if (
      (isWaitResponse ||
        status === "needs_approval" ||
        status === "needs_input" ||
        status === "blocked") &&
      waitFingerprint
    ) {
      suppressedWaitFingerprint = waitFingerprint;
      suppressedWaitUntil = t + POST_WAIT_RESPONSE_SUPPRESS_MS;
    }

    if (!wasMidTurnWait) {
      retireCurrentTurnKey();
      clearTurnBaselineAnchor();
      turnBaselineAnchor = lastIdleAnchor;
      lastIdleAnchor = null;
      sawWorkingDuringTurn = false;
      sawMidTurnWait = false;
      prepPendingPostPrepWork = false;
      sawWorkingAfterProviderBind = false;
      localTurnPendingHookBind = nextSource === "lifecycle";
    } else {
      sawWorkingDuringTurn = true;
      sawMidTurnWait = true;
      prepPendingPostPrepWork = false;
      if (activeTurnKey !== null) {
        sawWorkingAfterProviderBind = true;
      }
    }
    if (opts?.nextTurnKey) {
      activeTurnKey = opts.nextTurnKey;
      localTurnPendingHookBind = false;
    }

    interruptedByUser = false;
    hasDeliberateAction = true;
    incarnationHadLifecycleActivity = true;
    pendingSlashActionAt = 0;
    readyAfterWorkWhileBound = false;
    lastSubmitAt = t;
    sawRenderedWorkingSinceSubmit = false;
    lastProviderWaitAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    stopObservedAt = 0;

    return applyState({
      status: "working",
      reason: "Running",
      confirmedCompletion: false,
      turnActive: true,
      waitFingerprint: null,
      source: nextSource,
    });
  }

  function onRealSubmit(
    _kind: RealSubmitKind,
    opts?: { isWaitResponse?: boolean },
  ): AgentTurnTransition {
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    incarnationHadLifecycleActivity = true;
    if (opts?.isWaitResponse && waitingForSetupConsent) {
      const t = now();
      if (waitFingerprint) {
        suppressedWaitFingerprint = waitFingerprint;
        suppressedWaitUntil = t + POST_WAIT_RESPONSE_SUPPRESS_MS;
      }
      waitingForSetupConsent = false;
      interruptedByUser = false;
      hasDeliberateAction = false;
      sawWorkingDuringTurn = false;
      sawRenderedWorkingSinceSubmit = false;
      sawMidTurnWait = false;
      prepPendingPostPrepWork = false;
      localTurnPendingHookBind = false;
      sawWorkingAfterProviderBind = false;
      readyAfterWorkWhileBound = false;
      clearTurnBaselineAnchor();
      return applyState({
        status: "unknown",
        reason: null,
        confirmedCompletion: false,
        turnActive: false,
        waitFingerprint: null,
        source: "lifecycle",
      });
    }
    waitingForSetupConsent = false;
    return startDeliberateWork("lifecycle", { isWaitResponse: Boolean(opts?.isWaitResponse) });
  }

  function onInterrupt(): AgentTurnTransition {
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    interruptedByUser = true;
    incarnationHadLifecycleActivity = true;
    pendingSlashActionAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    stopObservedAt = 0;
    lastProviderWaitAt = 0;
    waitingForSetupConsent = false;
    sawMidTurnWait = false;
    prepPendingPostPrepWork = false;
    localTurnPendingHookBind = false;
    sawWorkingAfterProviderBind = false;
    readyAfterWorkWhileBound = false;
    if (turnBaselineAnchor) {
      if (!lastIdleAnchor) {
        lastIdleAnchor = turnBaselineAnchor;
      } else {
        disposeGeometryAnchor(turnBaselineAnchor);
      }
      turnBaselineAnchor = null;
    }
    retireCurrentTurnKey();
    if (waitFingerprint) {
      suppressedWaitFingerprint = waitFingerprint;
      suppressedWaitUntil = now() + POST_WAIT_RESPONSE_SUPPRESS_MS;
    }
    return unchanged();
  }

  function applyWaitState(
    nextStatus: "needs_approval" | "needs_input" | "blocked",
    nextReason: string | null,
    nextFingerprint: string,
    nextSource: AgentTurnSource,
    opts?: { isSetupConsent?: boolean },
  ): AgentTurnTransition {
    const t = now();
    if (
      suppressedWaitFingerprint &&
      t < suppressedWaitUntil &&
      nextFingerprint === suppressedWaitFingerprint
    ) {
      return unchanged();
    }

    pendingStopObserved = false;
    pendingStopCorrelated = false;
    stopObservedAt = 0;
    prepPendingPostPrepWork = false;
    readyAfterWorkWhileBound = false;
    incarnationHadLifecycleActivity = true;
    if (nextSource === "provider") {
      lastProviderWaitAt = t;
    }

    const setupGate =
      Boolean(opts?.isSetupConsent) ||
      ((nextStatus === "needs_approval" || nextStatus === "needs_input") && !hasDeliberateAction);
    const nextTurnActive = setupGate ? false : nextStatus !== "blocked";

    if (setupGate) {
      // Active first-run wizard / consent dialogs never qualify as a completed turn even if
      // launched with an initial prompt flag (e.g. Agy `-i`).
      hasDeliberateAction = false;
      sawWorkingDuringTurn = false;
      sawRenderedWorkingSinceSubmit = false;
      sawMidTurnWait = false;
      localTurnPendingHookBind = false;
      sawWorkingAfterProviderBind = false;
    } else if (nextStatus === "blocked") {
      // Entering blocked error ends any prior turn work; a fresh turn starts on next submit.
      retireCurrentTurnKey();
      sawWorkingDuringTurn = false;
      sawRenderedWorkingSinceSubmit = false;
      sawMidTurnWait = false;
      localTurnPendingHookBind = false;
      sawWorkingAfterProviderBind = false;
    }

    if (status === nextStatus && waitFingerprint === nextFingerprint) {
      waitingForSetupConsent = setupGate;
      if (reason === nextReason && source === nextSource) return unchanged();
      return applyState({
        status: nextStatus,
        reason: nextReason,
        confirmedCompletion: false,
        turnActive: nextTurnActive,
        waitFingerprint: nextFingerprint,
        source: nextSource,
      });
    }

    // Corroborate cross-source wait signals (provider hook <-> live screen) once without double-notifying.
    if (
      status === nextStatus &&
      lastWaitSource !== "none" &&
      lastWaitSource !== nextSource &&
      t - lastWaitAt < CROSS_SOURCE_WAIT_COINCIDENCE_MS
    ) {
      lastWaitSource = nextSource;
      waitingForSetupConsent = setupGate;
      const adoptedFingerprint = nextSource === "screen" ? nextFingerprint : waitFingerprint;
      return applyState({
        status: nextStatus,
        reason: nextReason ?? reason,
        confirmedCompletion: false,
        turnActive: nextTurnActive,
        waitFingerprint: adoptedFingerprint,
        source: nextSource === "screen" ? "screen" : source,
      });
    }

    suppressedWaitFingerprint = null;
    suppressedWaitUntil = 0;
    waitingForSetupConsent = setupGate;
    if (!setupGate && nextStatus !== "blocked") {
      promotePendingSlashIfRecent(t);
      sawWorkingDuringTurn = true;
      sawMidTurnWait = true;
      if (activeTurnKey !== null) {
        sawWorkingAfterProviderBind = true;
      }
    }
    lastWaitAt = t;
    lastWaitSource = nextSource;
    return applyState({
      status: nextStatus,
      reason: nextReason,
      confirmedCompletion: false,
      turnActive: nextTurnActive,
      waitFingerprint: nextFingerprint,
      source: nextSource,
      incrementOccurrence: true,
      actionableKind: nextStatus,
    });
  }

  function applyIdleOrCompletion(
    nextSource: AgentTurnSource,
    hasReadyEvidence: boolean,
  ): AgentTurnTransition {
    const confirmed =
      hasReadyEvidence &&
      hasDeliberateAction &&
      turnActive &&
      !interruptedByUser &&
      !waitingForSetupConsent &&
      (sawWorkingDuringTurn || pendingStopCorrelated);

    // Already confirmed done for the previous turn: repeated idle redraws stay idempotent.
    if (!confirmed && status === "idle" && confirmedCompletion && !turnActive) {
      return unchanged();
    }

    if (confirmed && activeTurnKey !== null) {
      if (pendingStopCorrelated) {
        staleCompletedBoundTurnKeys.delete(activeTurnKey);
      } else {
        // Bound turn completed from verified fresh screen result/summary without a matching Stop;
        // track its key so a later delayed unkeyed Stop cannot release a subsequent turn.
        addBoundedKey(staleCompletedBoundTurnKeys, activeTurnKey);
      }
    }

    const hadMeaningfulLifecycleActivity =
      confirmed ||
      hasDeliberateAction ||
      turnActive ||
      interruptedByUser ||
      waitingForSetupConsent ||
      pendingSlashActionAt > 0 ||
      sawWorkingDuringTurn ||
      status === "working" ||
      status === "needs_approval" ||
      status === "needs_input" ||
      status === "blocked";

    retireCurrentTurnKey();
    if (hadMeaningfulLifecycleActivity) {
      incarnationHadLifecycleActivity = true;
    }
    interruptedByUser = false;
    hasDeliberateAction = false;
    pendingSlashActionAt = 0;
    lastSubmitAt = 0;
    sawWorkingDuringTurn = false;
    sawRenderedWorkingSinceSubmit = false;
    sawMidTurnWait = false;
    prepPendingPostPrepWork = false;
    localTurnPendingHookBind = false;
    sawWorkingAfterProviderBind = false;
    readyAfterWorkWhileBound = false;
    clearTurnBaselineAnchor();
    suppressedWaitFingerprint = null;
    suppressedWaitUntil = 0;
    lastProviderWaitAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    stopObservedAt = 0;
    waitingForSetupConsent = false;

    if (confirmed) {
      const alreadySameDone =
        status === "idle" && confirmedCompletion && !turnActive;
      return applyState({
        status: "idle",
        reason: "Turn completed",
        confirmedCompletion: true,
        turnActive: false,
        waitFingerprint: null,
        source: nextSource,
        incrementOccurrence: !alreadySameDone,
        actionableKind: alreadySameDone ? null : "done",
      });
    }

    // Already confirmed done for the previous turn: repeated idle redraws or late cross-source stops stay idempotent.
    if (status === "idle" && confirmedCompletion && !turnActive) {
      return unchanged();
    }

    return applyState({
      status: "idle",
      reason: "Ready",
      confirmedCompletion: false,
      turnActive: false,
      waitFingerprint: null,
      source: nextSource,
    });
  }

  function onProviderEvent(event: AgentProviderEvent): AgentTurnTransition {
    if (!agentId || event.agentId !== agentId) return unchanged();
    const t = now();

    const instKey = normalizeOpaqueKey(event.agentInstanceKey);
    const sessKey = normalizeOpaqueKey(event.providerSessionKey);
    // Hooks lacking incarnation correlation are uncorroborated hints only and cannot complete or interrupt turns.
    if (!instKey || !sessKey) {
      return unchanged();
    }

    const incarnationKey = `${instKey}\0${sessKey}`;
    if (retiredIncarnations.has(incarnationKey)) {
      return unchanged();
    }

    const turnKey = normalizeOpaqueKey(event.turnKey);
    const occurrenceKey = normalizeOpaqueKey(event.occurrenceKey);
    const boundIncarnation = currentIncarnationKey();

    if (event.type === "UserPromptSubmit") {
      if (boundIncarnation && boundIncarnation !== incarnationKey) {
        if (turnActive) return unchanged();
        retireCurrentIncarnation();
      }
      if (turnKey && completedTurnKeys.has(turnKey)) {
        return unchanged();
      }

      const submitTurnDedupeKey = turnKey ? `${incarnationKey}\0turn:${turnKey}` : null;
      const submitOccDedupeKey = occurrenceKey ? `${incarnationKey}\0occ:${occurrenceKey}` : null;
      if (
        (submitTurnDedupeKey && seenSubmitKeys.has(submitTurnDedupeKey)) ||
        (submitOccDedupeKey && seenSubmitKeys.has(submitOccDedupeKey))
      ) {
        return unchanged();
      }

      activeAgentInstanceKey = instKey;
      activeProviderSessionKey = sessKey;
      if (submitTurnDedupeKey) addBoundedKey(seenSubmitKeys, submitTurnDedupeKey);
      if (submitOccDedupeKey) addBoundedKey(seenSubmitKeys, submitOccDedupeKey);

      // Attach an echoed UserPromptSubmit structurally to an already-active local turn (without
      // timing heuristics or restarting the turn), or deduplicate an identical active turnKey.
      if (
        turnActive &&
        hasDeliberateAction &&
        !interruptedByUser &&
        ((turnKey && turnKey === activeTurnKey) ||
          (activeTurnKey === null && localTurnPendingHookBind))
      ) {
        const wasAlreadyBound = Boolean(turnKey && turnKey === activeTurnKey);
        if (turnKey) activeTurnKey = turnKey;
        localTurnPendingHookBind = false;
        if (!wasAlreadyBound) {
          // Preserve actual non-preparation semantic work already observed for this deliberate local turn.
          sawWorkingAfterProviderBind = sawWorkingDuringTurn;
          prepPendingPostPrepWork = false;
          readyAfterWorkWhileBound = false;
        }
        return unchanged();
      }

      return startDeliberateWork("provider", { nextTurnKey: turnKey });
    }

    // Non-submit hooks (PermissionRequest, Stop) may act ONLY when they already match the live
    // bound incarnation AND current bound active turn; they never assign/bind missing or first identity.
    if (!boundIncarnation || boundIncarnation !== incarnationKey) {
      return unchanged();
    }

    // Reconcile delayed Stop arrivals from a bound turn that already completed on screen without Stop.
    if (event.type === "Stop") {
      if (turnKey && staleCompletedBoundTurnKeys.has(turnKey)) {
        staleCompletedBoundTurnKeys.delete(turnKey);
        return unchanged();
      }
      if (
        !turnKey &&
        (!hasDeliberateAction || !turnActive || interruptedByUser || waitingForSetupConsent) &&
        staleCompletedBoundTurnKeys.size > 0
      ) {
        const oldest = staleCompletedBoundTurnKeys.values().next().value;
        if (oldest !== undefined) staleCompletedBoundTurnKeys.delete(oldest);
        return unchanged();
      }
    }

    if (!hasDeliberateAction || !turnActive || interruptedByUser || waitingForSetupConsent) {
      return unchanged();
    }

    if (event.type === "PermissionRequest") {
      // Require bound turnKey match and stable occurrence identity — never self-bind.
      if (
        !occurrenceKey ||
        !activeTurnKey ||
        !turnKey ||
        turnKey !== activeTurnKey ||
        completedTurnKeys.has(turnKey)
      ) {
        return unchanged();
      }

      const permDedupeKey = `${incarnationKey}\0${activeTurnKey}\0${occurrenceKey}`;
      if (seenPermissionKeys.has(permDedupeKey)) {
        return unchanged();
      }
      addBoundedKey(seenPermissionKeys, permDedupeKey);

      return applyWaitState(
        "needs_approval",
        sanitizeSafeProviderReason("needs_approval", event.reason),
        `provider:${event.agentId}:approval:${occurrenceKey}`,
        "provider",
      );
    }

    // Stop hook: must match an already-bound active turnKey (never self-bind).
    // Fallback for uncorrelatable Stop (turnKey === null on non-Codex providers where upstream
    // omits prompt_id) is strictly bounded by post-bind screen work-to-ready evidence and must
    // never let a stale unkeyed Stop from a prior turn release the current turn.
    if (!turnKey) {
      if (staleCompletedBoundTurnKeys.size > 0) {
        const oldest = staleCompletedBoundTurnKeys.values().next().value;
        if (oldest !== undefined) staleCompletedBoundTurnKeys.delete(oldest);
        return unchanged();
      }
      if (agentId !== "codex" && activeTurnKey !== null && sawWorkingAfterProviderBind) {
        pendingStopObserved = true;
        pendingStopCorrelated = true;
        stopObservedAt = t;
        if (readyAfterWorkWhileBound) {
          return applyIdleOrCompletion("screen", true);
        }
      }
      return unchanged();
    }
    if (!activeTurnKey || turnKey !== activeTurnKey || completedTurnKeys.has(turnKey)) {
      return unchanged();
    }

    pendingStopObserved = true;
    pendingStopCorrelated = true;
    stopObservedAt = t;
    // Accept ready-before-Stop arrival order once post-bind screen work already settled to ready.
    if (readyAfterWorkWhileBound) {
      return applyIdleOrCompletion("provider", true);
    }
    return unchanged();
  }

  function onOscProgress(state: Osc9ProgressState): AgentTurnTransition {
    if (!agentId) return unchanged();

    // Low-trust OSC 9;4 progress never starts a turn from idle/unknown, never overwrites an
    // unanswered wait/blocked/setup-consent alert, never establishes verified completion work,
    // and never clears a valid correlated Stop.
    if (
      (state !== 1 && state !== 3) ||
      waitingForSetupConsent ||
      !turnActive ||
      !hasDeliberateAction ||
      interruptedByUser ||
      status === "needs_approval" ||
      status === "needs_input" ||
      status === "blocked"
    ) {
      return unchanged();
    }

    return unchanged();
  }

  /**
   * Low-trust OSC 9/777/99 text notifications NEVER establish semantic agent states (`done`,
   * `needs_approval`, `needs_input`, `blocked`). When an explicitly provider-attributed OSC matches
   * an already-live wait/done state within the coincidence window, mark it handled to avoid duplicate
   * generic alerts; otherwise let it fall through as a generic terminal notification.
   */
  function onOscNotification(
    notification: Pick<ParsedOscNotification, "title" | "body">,
  ): { transition: AgentTurnTransition; handledAsAgentEvent: boolean } {
    const classified = classifyAgentOscNotification(agentId, notification);
    if (!classified) {
      return { transition: unchanged(), handledAsAgentEvent: false };
    }

    const t = now();
    if (
      classified.kind === "done" &&
      status === "idle" &&
      confirmedCompletion &&
      !turnActive
    ) {
      return { transition: unchanged(), handledAsAgentEvent: true };
    }

    if (
      (classified.kind === "needs_approval" ||
        classified.kind === "needs_input" ||
        classified.kind === "blocked") &&
      status === classified.kind &&
      t - lastWaitAt < CROSS_SOURCE_WAIT_COINCIDENCE_MS
    ) {
      return { transition: unchanged(), handledAsAgentEvent: true };
    }

    return { transition: unchanged(), handledAsAgentEvent: false };
  }

  function onScreenSnapshot(screen: LiveScreenSnapshot): AgentTurnTransition {
    if (!agentId) return unchanged();
    const t = now();
    const incomingTerminal = getLiveScreenTerminal(screen);
    syncAttachedTerminal(incomingTerminal);

    const activeDraft =
      acknowledgedDraft !== null && acknowledgedDraft.agentId === agentId && !isExactEmptyDraft(acknowledgedDraft)
        ? acknowledgedDraft
        : null;
    const prepared = activeDraft && !activeDraft.screenMatchLost
      ? prepareLiveScreenAnalysis(screen, { acknowledgedDraftLines: activeDraft.lines })
      : undefined;
    const classified = classifyLiveBottomWidget(agentId, screen, prepared);
    if (activeDraft) {
      if (prepared?.analysis.matchedAcknowledgedDraft) {
        activeDraft.hasMatchedScreen = true;
      } else if (
        classified?.status === "working" ||
        classified?.status === "needs_approval" ||
        classified?.status === "needs_input" ||
        classified?.status === "blocked" ||
        (!activeDraft.uncertainEdit && activeDraft.hasMatchedScreen)
      ) {
        activeDraft.hasMatchedScreen = false;
        activeDraft.screenMatchLost = true;
      }
    }
    if (!classified) return unchanged();

    if (classified.status === "working") {
      // Preserve fresh provider PermissionRequest briefly while TUI finishes drawing modal chrome.
      if (
        status === "needs_approval" &&
        source === "provider" &&
        t - lastProviderWaitAt < POST_PROVIDER_WAIT_GRACE_MS
      ) {
        return unchanged();
      }
      waitingForSetupConsent = false;
      if (classified.isPreparationWork) {
        // Hook/preparation display surfaces visual Working without counting as proof of model
        // completion and without erasing prior substantive model work or a valid Stop.
        // Only pre-inference prep (unbound, pre-wait, no assistant reply yet) guards against a
        // bare transient Ready before post-prep work or a fresh reply renders.
        if (activeTurnKey === null && !sawMidTurnWait && !classified.hasReplyBeforePrep) {
          prepPendingPostPrepWork = true;
        }
      } else {
        if (pendingStopObserved && t - stopObservedAt >= POST_STOP_CONTINUE_MS) {
          pendingStopObserved = false;
          pendingStopCorrelated = false;
          stopObservedAt = 0;
        }
        promotePendingSlashIfRecent(t);
        sawWorkingDuringTurn = true;
        sawRenderedWorkingSinceSubmit = true;
        prepPendingPostPrepWork = false;
        if (activeTurnKey !== null) {
          sawWorkingAfterProviderBind = true;
        }
      }
      readyAfterWorkWhileBound = false;
      suppressedWaitFingerprint = null;
      return applyState({
        status: "working",
        reason: classified.reason,
        confirmedCompletion: false,
        turnActive: classified.isPreparationWork ? turnActive || hasDeliberateAction : true,
        waitFingerprint: null,
        source: "screen",
      });
    }

    if (
      classified.status === "needs_approval" ||
      classified.status === "needs_input" ||
      classified.status === "blocked"
    ) {
      return applyWaitState(
        classified.status,
        classified.reason,
        classified.fingerprint ?? `screen:${classified.status}`,
        "screen",
        { isSetupConsent: classified.isSetupConsent },
      );
    }

    // classified.status === "idle": ready bottom composer evidence.
    const completionEvidence = classified.completionEvidence ?? null;
    if (completionEvidence) {
      setIdleAnchor(completionEvidence, incomingTerminal);
    } else if (
      incomingTerminal !== null &&
      lastIdleAnchor !== null &&
      lastIdleAnchor.terminal !== incomingTerminal
    ) {
      clearIdleAnchor();
    }

    if (
      status === "needs_approval" &&
      source === "provider" &&
      t - lastProviderWaitAt < POST_PROVIDER_WAIT_GRACE_MS
    ) {
      return unchanged();
    }

    const hasFreshAnchoredResult = isFreshAnchoredCompletion(
      completionEvidence,
      turnBaselineAnchor,
      incomingTerminal,
    );

    // Keep a genuine submitted turn Working across bare, unchanged, or stale ready composer
    // frames until credible current-turn completion evidence arrives (fresh anchored reply or
    // duration summary after observed work, correlated Stop, cancellation, wait/blocked widget,
    // or corroborated clean exit).
    if (
      hasDeliberateAction &&
      turnActive &&
      !interruptedByUser &&
      !pendingStopCorrelated &&
      (!sawWorkingDuringTurn ||
        (activeTurnKey === null && !hasFreshAnchoredResult) ||
        (prepPendingPostPrepWork && !hasFreshAnchoredResult))
    ) {
      return unchanged();
    }

    // When a correlated provider turn is bound to an active turnKey (e.g. optional Submit-only
    // or full hooks), hold across bare/pre-inference/stale Ready frames until matching Stop —
    // EXCEPT when substantive non-preparation work has already been observed AND a fresh
    // provider-shaped reply/summary (distinct from the pre-submit baseline) is anchored at the
    // live ready composer, allowing partial Submit-without-Stop setups to complete cleanly once.
    if (
      hasDeliberateAction &&
      turnActive &&
      !interruptedByUser &&
      !pendingStopCorrelated &&
      activeTurnKey !== null
    ) {
      if (sawWorkingAfterProviderBind && hasFreshAnchoredResult) {
        return applyIdleOrCompletion("screen", true);
      }
      if (sawWorkingAfterProviderBind) {
        readyAfterWorkWhileBound = true;
      }
      return unchanged();
    }

    // Guard against stale idle chrome immediately after a mid-turn wait response before TUI redraws.
    if (
      turnActive &&
      !interruptedByUser &&
      !pendingStopCorrelated &&
      !sawRenderedWorkingSinceSubmit &&
      lastSubmitAt > 0 &&
      t - lastSubmitAt < POST_SUBMIT_IDLE_GRACE_MS
    ) {
      return unchanged();
    }

    return applyIdleOrCompletion("screen", true);
  }

  function dispose(): void {
    clearAcknowledgedDraft();
    clearTurnBaselineAnchor();
    clearIdleAnchor();
    detachTerminal();
  }

  return {
    snapshot,
    onSessionStart,
    onSessionEnd,
    onCrash,
    onAgentChanged,
    acknowledgeInitialPromptLaunch,
    onParsedOutput,
    onSlashCommand,
    onRealSubmit,
    onInterrupt,
    onProviderEvent,
    onOscProgress,
    onOscNotification,
    onScreenSnapshot,
    onAcknowledgedDraftInput,
    syncAcknowledgedDraft,
    getAcknowledgedDraftLines,
    getAcknowledgedDraftState,
    inspectAcknowledgedSubmission,
    canRetainDraftBody,
    clearAcknowledgedDraft,
    dispose,
  };
}
