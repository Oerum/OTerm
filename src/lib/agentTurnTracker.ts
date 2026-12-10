import type { AgentSemanticStatus } from "../types/terminal";
import { CLI_AGENTS, isAgentExitCommand, type CliAgentId } from "./terminalAgentMode";
import type { Osc9ProgressState, ParsedOscNotification } from "./terminalOscParser";
import { classifyAgentOscNotification } from "./terminalOscParser";
import {
  classifyLiveBottomWidget,
  extractPreFooterAnchor,
  hashAgyAnchor,
  isSubstantiveAgyStatusRow,
  observeAgyTurnRows,
  prepareLiveScreenAnalysis,
  readAgyBoundaryKind,
  readAgyMenuDisplay,
  readAgyPrompt,
  readAgyRowEligibility,
  readAgyToolRow,
  type AgyFence,
  type AgyMenuDisplayRange,
  type AgyToolFingerprint,
  type AgyTurnBoundary,
  type AgyTurnRow,
  type AgyTurnRows,
  type AnchoredCompletionEvidence,
  type LiveScreenSnapshot,
  type PreparedLiveScreenAnalysis,
} from "./agentBottomWidgetClassifier";
import type { StructuralMenuRow, SubmittedHeadingTest } from "./agentStructuralMenu";
import { classifyTerminalInputSubmit } from "./agentInputSubmit";
import {
  applyHorizontalLineEdit,
  forEachTerminalInputToken,
  needsCodexDeletionConfirmation,
  normalizeSubmittedCommand,
  type HorizontalLineBuffer,
} from "./terminalInputDraft";
import { extractCwdFromPromptLine } from "./terminalPrompt";
import {
  captureXtermLiveBottomScreen,
  getLiveScreenCursorEvidence,
  getLiveScreenTerminal,
  readXtermAnchorRow,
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
const STALE_UNKEYED_STOP_WINDOW_MS = 5000;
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
  matchedSingle?: true;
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

function isRetainedExactAgyEdit(draft: ReturnType<typeof applyAcknowledgedDraftChunk>): boolean {
  return draft !== null && draft.exactCaret && !draft.uncertainEdit && !draft.screenMatchLost && !draft.unretained &&
    !isExactEmptyDraft(draft);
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

type AgyRowMarker = AgyTurnRow & { marker: XtermMarkerLike | null };
type AgyPrompt = ReturnType<typeof readAgyPrompt>;
type AgyTool = AgyTurnRow & AgyToolFingerprint & { running: boolean };
type AgyToolPrefix = { count: number; digest: string; items: readonly AgyToolFingerprint[] };
type AgyRowFingerprint = { length: number; hash: string };
type AgyPreceding = AgyRowFingerprint & { baseY: number };
type AgyReplayPrefix = { preceding: AgyPreceding; used: boolean };
type AgyObservedFacts = { promptHash: string; expected: AgyToolPrefix; cancelled: boolean };
type AgyAuthored = {
  head: string;
  tail: readonly { hash: string; blanks: number }[];
  trailingBlanks: number;
  projected?: true;
};
type AgyProofScan = {
  nextRow: number;
  prompt: AgyPrompt | null;
  pending: { start: number; text: string } | null;
  prefix: AgyToolPrefix;
  latest: AgyTool | null;
  earlierToolRunning: boolean;
  fence: AgyFence;
  cancelled: boolean;
  recovering: boolean;
  authored: AgyAuthored | null;
  authoredCount: number;
  authoredEnd: number;
  midTurnIdx: number;
  midTurnActive: AgyAuthored | null;
  midTurnCount: number;
  midTurnEnd: number;
};
type AgyOutgoing = { retired: AgyProofScan; prefix: AgyToolPrefix; reprint: AgyRedraw | null; preceding: AgyPreceding | null };
type AgyTurnMarkers = {
  prompt: AgyRowMarker & { promptHash: string };
  tool: AgyRowMarker | null;
  watermark: XtermMarkerLike | null;
  start: number;
  scanned: AgyProofScan;
  expected: AgyToolPrefix;
  cancelled: boolean;
  redraw: AgyRedraw | null;
  awaitingFullRedraw: boolean;
  authored: AgyAuthored | null;
  preceding: AgyPreceding | null;
  midTurnPrompts: AgyAuthored[];
};
type AgyReady = {
  row: number;
  cols: number;
  rows: number;
  witness: AgyRowFingerprint | null;
  upperHash: string;
  input: AgyTurnRow | null;
  authored: AgyAuthored | null;
  marker: XtermMarkerLike | null;
  pristine: AgyRowFingerprint | null;
  preceding: AgyPreceding | null;
};
type AgyClippedDraftProof = (screen: LiveScreenSnapshot, target: CliAgentId, context: AgySubmissionContext) => AgyReady | null;
type AgyRedraw = {
  baseY: number;
  cols: number;
  rows: number;
  scrollback: number;
  top: XtermMarkerLike;
  bottom: XtermMarkerLike;
  replay?: AgyReplayPrefix;
  floor?: { marker: XtermMarkerLike; scanned: AgyProofScan };
};
type AgyAcquisition = AgyReady & {
  scanned: AgyProofScan;
  afterErase: boolean;
  sawWorking: boolean;
  launchHash?: string;
  preWorkErase?: AgyRedraw;
  replayPrefix?: AgyReplayPrefix;
  observed?: AgyObservedFacts;
  midTurnPrompts: AgyAuthored[];
};
type AgyOwnership = { acquisition: AgyAcquisition | null; turn: AgyTurnMarkers | null; scope?: AgySubmissionContext };
export interface AgySubmissionContext {
  sessionId: string;
  generation: number;
  roleIncarnation: number;
}
export interface AgySubmissionCommit extends AgySubmissionContext {
  token: symbol | null;
}
type AgyPreparationScope = Omit<AgySubmissionContext, "sessionId"> & { sessionId: string | null };
type AgyDraftReceipt = { scope: AgyPreparationScope; terminal: XtermTerminalLike; rows: number; cols: number; seenRendered: boolean };
type AgyDraftInputProof = () => AgyDraftReceipt | null;
type StagedAgySubmission = {
  token: symbol;
  context: AgySubmissionContext;
  terminal: XtermTerminalLike;
  agent: CliAgentId;
  originAgent: CliAgentId | null;
  kind: "prompt" | "slash" | "launch";
  ownership: AgyOwnership;
  working: boolean;
};
type StagedAgySteer = {
  token: symbol;
  context: AgySubmissionContext;
  terminal: XtermTerminalLike;
  agent: CliAgentId;
  kind: "prompt" | "slash";
  authored: AgyAuthored | null;
};
const AGY_EXTRA_PROOF_ROWS = 64;
const MAX_AGY_PREFIX_ITEMS = 64;
const MAX_AGY_MID_TURN_PROMPTS = 8;

function matchesWrappedAgyLine(
  entries: readonly StructuralMenuRow[],
  startRowIdx: number,
  endRowIdx: number,
  expected: string,
  firstFrag: string,
): number {
  if (!expected.startsWith(firstFrag)) return -1;
  let pos = firstFrag.length;
  let rowIdx = startRowIdx;
  while (pos < expected.length) {
    rowIdx += 1;
    if (rowIdx > endRowIdx) return -1;
    const cont = entries[rowIdx]!;
    const prev = entries[rowIdx - 1]!;
    if (cont.startRawIdx !== prev.endRawIdx + 1 || !cont.text.startsWith("  ")) return -1;
    const frag = cont.text.slice(2);
    if (!frag.length) return -1;
    if (expected.startsWith(frag, pos)) {
      pos += frag.length;
      continue;
    }
    let nextPos = pos;
    let matched = false;
    while (nextPos < expected.length && expected[nextPos] === " ") {
      nextPos += 1;
      if (expected.startsWith(frag, nextPos)) {
        pos = nextPos + frag.length;
        matched = true;
        break;
      }
    }
    if (!matched) return -1;
  }
  return rowIdx;
}

/**
 * Linear O(N) verification that an Agy bordered editable span is an exact character-for-character
 * word-wrap or line-wrap of `draftLines` (handling Ink's explicit `isWrapped: false` 2-space
 * hanging-indent wraps on both single-line and multiline prompts).
 */
function matchesWrappedAgyDraft(
  entries: readonly StructuralMenuRow[],
  span: { startIdx: number; endIdx: number; isMultiline: boolean },
  draftLines: readonly string[],
): boolean {
  if (!span.isMultiline || draftLines.length === 0 || span.startIdx < 0 || span.endIdx >= entries.length || span.startIdx >= span.endIdx) {
    return false;
  }
  let didWrap = false;
  let rowIdx = span.startIdx;
  const headRow = entries[rowIdx]!;
  const headMatch = /^[❯›>](?: |$)/.exec(headRow.text);
  if (!headMatch) return false;
  const headFrag = headRow.text.slice(headMatch[0].length);
  const firstExpected = draftLines[0]!.trimEnd();
  if (!firstExpected) {
    if (headFrag.length > 0) return false;
  } else {
    const nextRowIdx = matchesWrappedAgyLine(entries, rowIdx, span.endIdx, firstExpected, headFrag);
    if (nextRowIdx === -1) return false;
    if (nextRowIdx > rowIdx) didWrap = true;
    rowIdx = nextRowIdx;
  }

  let expectedBlanks = 0;
  for (let draftIdx = 1; draftIdx < draftLines.length; draftIdx += 1) {
    const expected = draftLines[draftIdx]!.trimEnd();
    if (!expected) {
      expectedBlanks += 1;
      continue;
    }
    rowIdx += 1;
    if (rowIdx > span.endIdx) return false;
    const row = entries[rowIdx]!;
    const prev = entries[rowIdx - 1]!;
    if (row.startRawIdx - prev.endRawIdx - 1 !== expectedBlanks || !row.text.startsWith("  ")) return false;
    expectedBlanks = 0;
    const firstFrag = row.text.slice(2);
    if (!firstFrag.length) return false;
    const nextRowIdx = matchesWrappedAgyLine(entries, rowIdx, span.endIdx, expected, firstFrag);
    if (nextRowIdx === -1) return false;
    if (nextRowIdx > rowIdx) didWrap = true;
    rowIdx = nextRowIdx;
  }
  if (!didWrap || rowIdx !== span.endIdx) return false;
  if (expectedBlanks > 0) {
    const next = entries[span.endIdx + 1];
    if (!next || next.startRawIdx - entries[span.endIdx]!.endRawIdx - 1 !== expectedBlanks) return false;
  }
  return true;
}

function hashAgyAuthoredRow(authored: AgyAuthored, text: string, head: boolean): string | null {
  if (!authored.projected) return hashAgyAnchor(text);
  const prefix = head ? /^[❯›>](?: |$)/.exec(text)?.[0] : text.startsWith("  ") ? "  " : undefined;
  return prefix === undefined ? null : hashAgyAnchor(text.slice(prefix.length));
}

function newAgyScan(
  nextRow: number, prompt: AgyPrompt | null = null, recovering = false, authored: AgyAuthored | null = null,
): AgyProofScan {
  return {
    nextRow, prompt, pending: null, prefix: { count: 0, digest: "", items: [] }, latest: null,
    earlierToolRunning: false, fence: null, cancelled: false, recovering, authored,
    authoredCount: prompt ? authored?.tail.length ?? 0 : 0,
    authoredEnd: prompt ? nextRow - 1 : -1,
    midTurnIdx: 0,
    midTurnActive: null,
    midTurnCount: 0,
    midTurnEnd: -1,
  };
}

function shiftedByAgyTrim(marker: XtermMarkerLike | null, oldRow: number): boolean {
  return marker !== null && !marker.isDisposed && marker.line === oldRow - 1;
}

function shiftAgyRow(row: AgyTurnRow | null) {
  if (!row) return;
  row.absRow -= 1;
  row.endRow -= 1;
}

function shiftAgyScan(scan: AgyProofScan, markedPrompt?: AgyTurnRow, markedTool?: AgyTurnRow | null) {
  scan.nextRow -= 1;
  if (scan.pending) scan.pending.start -= 1;
  if (scan.authoredEnd >= 0) scan.authoredEnd -= 1;
  if (scan.midTurnEnd >= 0) scan.midTurnEnd -= 1;
  if (scan.prompt !== markedPrompt) shiftAgyRow(scan.prompt);
  if (scan.latest !== markedTool) shiftAgyRow(scan.latest);
}

function shiftAgyOrigin(origin: AgyReady): boolean {
  if (!shiftedByAgyTrim(origin.marker, origin.row) || origin.row - 1 < (origin.witness?.length ?? 0)) return false;
  origin.row -= 1;
  origin.preceding = null;
  shiftAgyRow(origin.input);
  return true;
}

function shiftAgyOwnership(owner: AgyOwnership): boolean {
  const { acquisition, turn } = owner;
  if (acquisition) {
    const replay = acquisition.replayPrefix;
    if (acquisition.preWorkErase || replay?.preceding.baseY === 0 || !shiftAgyOrigin(acquisition)) return false;
    if (replay) replay.preceding = { ...replay.preceding, baseY: replay.preceding.baseY - 1 };
    shiftAgyScan(acquisition.scanned);
  }
  if (turn) {
    const redraw = turn.redraw;
    if (redraw?.floor && redraw.replay?.used) {
      if (redraw.baseY === 0 || !shiftedByAgyTrim(redraw.floor.marker, redraw.baseY)) return false;
      redraw.baseY -= 1;
      redraw.replay.preceding = { ...redraw.replay.preceding, baseY: redraw.baseY };
      shiftAgyScan(redraw.floor.scanned);
      return true;
    }
    if (turn.awaitingFullRedraw || !shiftedByAgyTrim(turn.watermark, turn.start) ||
        !shiftedByAgyTrim(turn.prompt.marker, turn.prompt.absRow) ||
        (turn.tool && !shiftedByAgyTrim(turn.tool.marker, turn.tool.absRow))) return false;
    turn.start -= 1;
    turn.preceding = null;
    shiftAgyRow(turn.prompt);
    shiftAgyRow(turn.tool);
    shiftAgyScan(turn.scanned, turn.prompt, turn.tool);
  }
  return true;
}

function isAgyAgent(id: CliAgentId | null): boolean {
  return id === "agy" || id === "gemini";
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
  let agyInvalidations: XtermDisposableLike[] = [];
  let agyScroll: XtermDisposableLike | undefined;
  const activeAgy: AgyOwnership = { acquisition: null, turn: null };
  let agyReady: AgyReady | null = null;
  let stagedAgy: StagedAgySubmission | null = null;
  let stagedAgySteer: StagedAgySteer | null = null;
  let paneAgyPreparation: {
    prepared: PreparedLiveScreenAnalysis;
    target: CliAgentId | null;
    scope: AgyPreparationScope;
    terminal: XtermTerminalLike;
    physical: ReturnType<typeof createAgyRowReader>;
    draft: AcknowledgedDraftRef | null;
    owner: AgyTurnMarkers | AgyAcquisition | null;
    pending: StagedAgySubmission | null;
  } | null = null;
  let lastKnownTerminalCols = 0;
  let suppressedWaitFingerprint: string | null = null;
  let suppressedWaitUntil = 0;
  let chooserDisplay: (AgyMenuDisplayRange & {
    terminal: XtermTerminalLike;
    scope: AgyPreparationScope;
    baseY: number;
    cols: number;
    rows: number;
    phase: "active" | "response";
    occurrence: number;
  }) | "broken" | null = null;
  let lastWaitAt = 0;
  let lastWaitSource: AgentTurnSource = "none";
  let lastProviderWaitAt = 0;
  let pendingStopObserved = false;
  let pendingStopCorrelated = false;
  let pendingUnworkedAgyStop = false;
  let readyFreshReplyBeforeStop = false;
  let stopObservedAt = 0;
  let waitingForSetupConsent = false;
  let acknowledgedDraft: AcknowledgedDraftRef | null = null;
  let agyDraftReceipt: (AgyDraftReceipt & { draft: AcknowledgedDraftRef }) | null = null;
  let agyDraftRevision = 0;

  // Bounded non-content provider incarnation & turn correlation state.
  let activeAgentInstanceKey: string | null = null;
  let activeProviderSessionKey: string | null = null;
  let activeTurnKey: string | null = null;
  const retiredIncarnations = new Set<string>();
  const completedTurnKeys = new Set<string>();
  const staleCompletedBoundTurnKeys = new Map<string, number>();
  const seenSubmitKeys = new Set<string>();
  const seenPermissionKeys = new Set<string>();

  function addStaleCompletedBoundTurnKey(key: string, at: number): void {
    if (staleCompletedBoundTurnKeys.has(key)) {
      staleCompletedBoundTurnKeys.delete(key);
    } else if (staleCompletedBoundTurnKeys.size >= MAX_TRACKED_KEYS) {
      const oldest = staleCompletedBoundTurnKeys.keys().next().value;
      if (oldest !== undefined) staleCompletedBoundTurnKeys.delete(oldest);
    }
    staleCompletedBoundTurnKeys.set(key, at);
  }

  function consumeFreshStaleBoundTurnKey(t: number): boolean {
    for (const [key, completedAt] of staleCompletedBoundTurnKeys) {
      staleCompletedBoundTurnKeys.delete(key);
      if (t - completedAt < STALE_UNKEYED_STOP_WINDOW_MS) {
        return true;
      }
    }
    return false;
  }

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

    const preservesChooserResponse = (chooserDisplay === "broken" || chooserDisplay?.phase === "response") &&
      next.source === "lifecycle" && (next.status === "working" || next.status === "unknown");
    if ((chooserDisplay === "broken" && next.incrementOccurrence) ||
        (next.status !== "needs_input" && !preservesChooserResponse)) {
      chooserDisplay = null;
    }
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

  function clearAgyReady() {
    disposeMarker(agyReady?.marker ?? null);
    agyReady = null;
  }

  function discardAgyAcquisition(acquisition: AgyAcquisition | null) {
    disposeMarker(acquisition?.marker ?? null);
    disposeAgyRedraw(acquisition?.preWorkErase);
  }

  function invalidateAgyOwnership(owner: AgyOwnership) {
    owner.scope = undefined;
    discardAgyAcquisition(owner.acquisition);
    owner.acquisition = null;
    const turn = owner.turn;
    if (!turn) return;
    disposeAgyRedraw(turn.redraw);
    turn.redraw = null;
    turn.preceding = null;
    disposeMarker(turn.watermark);
    turn.watermark = null;
    turn.cancelled ||= turn.scanned.cancelled;
    turn.scanned.pending = null;
    for (const row of [turn.prompt, turn.tool]) {
      disposeMarker(row?.marker ?? null);
      if (row) row.marker = null;
    }
  }

  function clearAgyTurn(owner: AgyOwnership = activeAgy) {
    invalidateAgyOwnership(owner);
    owner.turn = null;
    releaseAgyScrollIfUnused();
  }

  function cancelAgySubmission(token?: symbol | null) {
    if (stagedAgySteer && (token === undefined || token === stagedAgySteer.token)) {
      stagedAgySteer = null;
    }
    if (!stagedAgy || (token !== undefined && token !== stagedAgy.token)) return;
    clearAgyTurn(stagedAgy.ownership);
    stagedAgy = null;
    releaseAgyScrollIfUnused();
  }

  function consumeAgySteer(
    evidence: AgySubmissionCommit | undefined,
    expectedKind: "prompt" | "slash",
  ): StagedAgySteer | null {
    const pending = stagedAgySteer;
    if (!pending || !evidence || pending.token !== evidence.token) return null;
    stagedAgySteer = null;
    if (
      pending.kind !== expectedKind ||
      pending.agent !== agentId ||
      pending.terminal !== attachedTerminal ||
      pending.context.sessionId !== evidence.sessionId ||
      pending.context.generation !== evidence.generation ||
      pending.context.roleIncarnation !== evidence.roleIncarnation
    ) {
      return null;
    }
    return pending;
  }

  function appendAgyMidTurnPrompt(authored: AgyAuthored | null): void {
    if (!authored) return;
    const target = activeAgy.turn ?? activeAgy.acquisition;
    if (!target || target.midTurnPrompts.length >= MAX_AGY_MID_TURN_PROMPTS) return;
    target.midTurnPrompts.push(authored);
  }

  function invalidateAgyMarkers() {
    breakChooserDisplay();
    retireAgyDraftReceipt();
    if (acknowledgedDraft) acknowledgedDraft.matchedSingle = undefined;
    agyScroll?.dispose();
    agyScroll = undefined;
    clearAgyReady();
    invalidateAgyOwnership(activeAgy);
    cancelAgySubmission();
  }

  function fingerprintAgyRows(start: number, end: number, physical: ReturnType<typeof createAgyRowReader>): string | null {
    let hash = "";
    for (let at = start; at < end; at += 1) {
      const row = physical(at);
      if (!row) return null;
      // Include the hard/soft boundary and preserve written spaces through the hash's trim.
      hash = hashAgyAnchor(`${hash}${Number(row.wrapped)}${row.text.length}:${row.text}\x00`);
    }
    return hash;
  }

  function fingerprintAgyPristine(row: number, screen: LiveScreenSnapshot, physical: ReturnType<typeof createAgyRowReader>): AgyRowFingerprint | null {
    if (screen.baseY === undefined) return null;
    const end = screen.baseY + screen.lines.length;
    if (screen.lines.length !== screen.rows || row >= end) return null;
    const hash = fingerprintAgyRows(row, end, physical);
    return hash === null ? null : { length: end - row, hash };
  }

  function boundedAgyFingerprint(start: number, end: number, physical: ReturnType<typeof createAgyRowReader>): AgyRowFingerprint | null {
    const length = end - start;
    if (length <= 0 || length > AGY_EXTRA_PROOF_ROWS) return null;
    const hash = fingerprintAgyRows(start, end, physical);
    return hash === null ? null : { length, hash };
  }

  function verifiedAgyPreceding(
    prefix: AgyPreceding | null, baseY: number, end: number, physical: ReturnType<typeof createAgyRowReader>,
  ): AgyPreceding | null {
    if (!prefix || prefix.baseY !== baseY) return null;
    const prefixEnd = baseY + prefix.length;
    if (prefixEnd > end || fingerprintAgyRows(baseY, prefixEnd, physical) !== prefix.hash) return null;
    return physical(prefixEnd - 1)?.continues === false ? prefix : null;
  }

  function readAgyOrigin(
    top: number, input: AgyTurnRow | null, screen: LiveScreenSnapshot, term: XtermTerminalLike,
    physical: ReturnType<typeof createAgyRowReader>,
    authored: AgyAuthored | null = null,
  ): AgyReady | null {
    if (screen.bufferType !== "normal" || term.buffer.active.type !== "normal" ||
        screen.cols !== term.cols || screen.rows !== term.rows || screen.baseY !== term.buffer.active.baseY ||
        (top === 0 && screen.baseY !== 0 && screen.wrappedLines?.[top])) return null;
    const row = screen.baseY + top;
    if (row < 0) return null;
    const length = Math.min(2, row);
    const witness = length > 0 ? fingerprintAgyRows(row - length, row, physical) : null;
    const upperHash = fingerprintAgyRows(row, row + 1, physical);
    if ((length > 0 && witness === null) || upperHash === null) return null;
    const marker = registerNormalBufferMarker(term, row);
    if (!marker || marker.line !== row) {
      disposeMarker(marker);
      return null;
    }
    const preceding = boundedAgyFingerprint(screen.baseY, row, physical);
    return {
      row, cols: term.cols, rows: term.rows, input, marker, upperHash, authored,
      witness: witness === null ? null : { length, hash: witness },
      preceding: preceding && { ...preceding, baseY: screen.baseY },
      pristine: fingerprintAgyPristine(row, screen, physical),
    };
  }

  function cacheAgyReady(
    rows: AgyTurnRows | null, screen: LiveScreenSnapshot, term: XtermTerminalLike | null,
    physical: ReturnType<typeof createAgyRowReader> | null,
    authored: AgyAuthored | null = null,
  ) {
    clearAgyReady();
    if (rows?.readyTop != null && term && physical) agyReady = readAgyOrigin(rows.readyTop, rows.readyInput, screen, term, physical, authored);
  }

  function hasAgyWitness(origin: AgyReady, physical: ReturnType<typeof createAgyRowReader>): boolean {
    return origin.witness === null ||
      fingerprintAgyRows(origin.row - origin.witness.length, origin.row, physical) === origin.witness.hash;
  }

  function buildAgyAuthoredFromSpan(
    prepared: ReturnType<typeof prepareLiveScreenAnalysis>, rows: AgyTurnRows, trailingBlanks = 0,
  ): AgyAuthored | null {
    if (!rows.readyInput) return null;
    const span = prepared.analysis.editableSpan;
    if (!span) return null;
    const entries = prepared.logicalEntries;
    const first = entries[span.startIdx]!;
    const last = entries[span.endIdx]!;
    if (last.endRawIdx + trailingBlanks - first.startRawIdx >= AGY_EXTRA_PROOF_ROWS ||
        first.startRawIdx + (prepared.screen.baseY ?? 0) !== rows.readyInput.absRow) return null;
    const tail: { hash: string; blanks: number }[] = [];
    for (let i = span.startIdx + 1; i <= span.endIdx; i += 1) {
      const row = entries[i]!;
      tail.push({ hash: hashAgyAnchor(row.text), blanks: row.startRawIdx - entries[i - 1]!.endRawIdx - 1 });
    }
    return {
      head: rows.readyInput.hash,
      tail,
      trailingBlanks,
    };
  }

  function readAgyAuthored(
    prepared: ReturnType<typeof prepareLiveScreenAnalysis>, rows: AgyTurnRows, draft: AcknowledgedDraftRef | null,
  ): AgyAuthored | null {
    if (!draft || draft.screenMatchLost || draft.uncertainEdit || draft.unretained || !rows.readyInput) return null;
    const span = prepared.analysis.editableSpan;
    if (!span) return null;
    const first = prepared.logicalEntries[span.startIdx]!;
    const matched = draft.lines.length > 1
      ? (prepared.analysis.matchedAcknowledgedDraft || matchesWrappedAgyDraft(prepared.logicalEntries, span, draft.lines))
      : (!span.isMultiline
          ? first.text.replace(/^[❯›>] /, "") === draft.lines[0]?.trimEnd()
          : matchesWrappedAgyDraft(prepared.logicalEntries, span, draft.lines));
    if (!matched) return null;

    let trailingBlanks = 0;
    for (let i = draft.lines.length - 1; i > 0 && !draft.lines[i]!.trim(); i -= 1) trailingBlanks += 1;
    return buildAgyAuthoredFromSpan(prepared, rows, trailingBlanks);
  }

  function projectAgyAuthored(
    pending: { bytes: string; startingBody: { text: string; caretOffset: number } | null; firstEditOnEmpty?: boolean },
    draft: AcknowledgedDraftRef | null, context: AgySubmissionContext, fromUnseenDraft = false,
  ): AgyAuthored | null {
    const body = pending.startingBody;
    if ((draft && (draft.screenMatchLost || draft.uncertainEdit || draft.unretained || !draft.exactCaret)) ||
        (!fromUnseenDraft && (!body || (draft?.lines.join("\n") ?? "") !== body.text))) return null;
    const current = fromUnseenDraft ? draft : body && createAcknowledgedDraft(body.text, body.caretOffset, context);
    if (!current || (draft && (current.cursorLine !== draft.cursorLine || current.cursorCol !== draft.cursorCol))) return null;
    const projected = applyAcknowledgedDraftChunk(current, pending.bytes, false, false, true);
    if (!projected?.exactCaret || projected.uncertainEdit || projected.screenMatchLost || projected.unretained ||
        !projected.lines.some((line) => line.trim())) return null;
    return hashAgyAuthoredLines(projected.lines);
  }

  function buildAgyAuthoredFromWorkingFrame(
    prepared: ReturnType<typeof prepareLiveScreenAnalysis>,
    rows: AgyTurnRows,
    draft: AcknowledgedDraftRef | null,
    pendingInput: Parameters<typeof projectAgyAuthored>[0] | undefined,
    context: AgySubmissionContext,
  ): AgyAuthored | null {
    if (pendingInput) {
      const projected = projectAgyAuthored(pendingInput, draft, context, false);
      if (projected) return projected;
      const body = pendingInput.startingBody;
      if (
        body &&
        (!draft || (draft.exactCaret && !draft.uncertainEdit && !draft.unretained && draft.lines.join("\n") === body.text))
      ) {
        const base = createAcknowledgedDraft(body.text, body.caretOffset, context);
        const next = applyAcknowledgedDraftChunk(base, pendingInput.bytes, false, false, true);
        if (next?.exactCaret && !next.uncertainEdit && !next.unretained && next.lines.some((line) => line.trim())) {
          return hashAgyAuthoredLines(next.lines);
        }
      }
      return null;
    }
    if (draft && draft.exactCaret && !draft.uncertainEdit && !draft.unretained && draft.lines.some((line) => line.trim())) {
      return hashAgyAuthoredLines(draft.lines);
    }
    const span = prepared.analysis.editableSpan;
    if (rows.frameTop !== null && span && prepared.analysis.menu === null && !prepared.analysis.hasAmbiguousClippedMenu) {
      const entries = prepared.logicalEntries;
      const first = entries[span.startIdx];
      const last = entries[span.endIdx];
      if (
        first &&
        last &&
        /^[❯›>]\s+\S/.test(first.text) &&
        last.endRawIdx - first.startRawIdx < AGY_EXTRA_PROOF_ROWS
      ) {
        const tail: { hash: string; blanks: number }[] = [];
        for (let i = span.startIdx + 1; i <= span.endIdx; i += 1) {
          const row = entries[i]!;
          tail.push({ hash: hashAgyAnchor(row.text), blanks: row.startRawIdx - entries[i - 1]!.endRawIdx - 1 });
        }
        return { head: hashAgyAnchor(first.text), tail, trailingBlanks: 0 };
      }
    }
    if (draft && !draft.uncertainEdit && !draft.unretained && draft.lines.some((line) => line.trim())) {
      return hashAgyAuthoredLines(draft.lines);
    }
    return null;
  }

  function hashAgyAuthoredLines(lines: readonly string[]): AgyAuthored {
    const tail: { hash: string; blanks: number }[] = [];
    let blanks = 0;
    for (const line of lines.slice(1)) {
      if (!line.trim()) blanks += 1;
      else {
        tail.push({ hash: hashAgyAnchor(line), blanks });
        blanks = 0;
      }
    }
    return { head: hashAgyAnchor(lines[0]!), tail, trailingBlanks: blanks, projected: true };
  }

  function recoverClippedAgyDraft(
    screen: LiveScreenSnapshot, term: XtermTerminalLike, draft: AcknowledgedDraftRef | null,
    physical: ReturnType<typeof createAgyRowReader>, scope?: AgyPreparationScope,
  ) {
    const ready = agyReady;
    const baseY = screen.baseY;
    if (!ready || !draft || draft.screenMatchLost || draft.uncertainEdit || draft.unretained ||
        term !== attachedTerminal || term.buffer.active.type !== "normal" || screen.bufferType !== "normal" ||
        ready.cols !== screen.cols || ready.rows !== screen.rows || screen.cols !== term.cols || screen.rows !== term.rows ||
        baseY === undefined || baseY !== term.buffer.active.baseY || ready.row >= baseY ||
        !ready.marker || ready.marker.isDisposed || ready.marker.line !== ready.row ||
        !hasAgyWitness(ready, physical)) return null;
    const lines: string[] = [];
    const wrappedLines: boolean[] = [];
    for (let at = ready.row; at < baseY; at += 1) {
      const row = physical(at);
      if (!row) return null;
      lines.push(row.text);
      wrappedLines.push(row.wrapped);
    }
    if (fingerprintAgyRows(ready.row, ready.row + 1, physical) !== ready.upperHash) return null;
    const view = {
      ...screen, baseY: ready.row, cursorY: screen.cursorY + lines.length,
      lines: lines.concat(screen.lines), wrappedLines: wrappedLines.concat(screen.wrappedLines ?? []),
    };
    const prepared = prepareAgyScreen(screen, draft.agentId, { draft, scope, term, physical, view });
    const rows = observeAgyTurnRows(prepared);
    if (rows.readyTop !== 0 || !rows.readyInput || prepared.analysis.hasAmbiguousClippedMenu ||
        classifyLiveBottomWidget(draft.agentId, view, prepared, { agyRows: rows })?.status !== "idle") return null;
    const authored = readAgyAuthored(prepared, rows, draft);
    const pristine = fingerprintAgyPristine(ready.row, screen, physical);
    return authored ? { origin: ready, input: rows.readyInput, authored, pristine } : null;
  }

  function claimClippedAgyOrigin(term: XtermTerminalLike, restored: NonNullable<ReturnType<typeof recoverClippedAgyDraft>>) {
    const { origin, input, authored, pristine } = restored;
    const marker = registerNormalBufferMarker(term, origin.row);
    if (!marker || marker.line !== origin.row) {
      disposeMarker(marker);
      return null;
    }
    return { ...origin, input, authored, pristine, marker };
  }

  function readClippedAgyExpectedDraft(
    screen: LiveScreenSnapshot, scope: AgySubmissionContext, expected: string,
  ): AgyClippedDraftProof | null {
    if (!isAgyAgent(agentId)) return null;
    const { sessionId, generation, roleIncarnation } = scope;
    const term = getLiveScreenTerminal(screen);
    const draft = currentAcknowledgedDraft(sessionId, generation);
    if (!term || draft?.lines.join("\n") !== expected) return null;
    const carry = paneAgyPreparation;
    const physical = carry && carry.prepared.screen === screen && carry.terminal === term && carry.draft === draft &&
      carry.owner === (activeAgy.turn ?? activeAgy.acquisition) && carry.pending === stagedAgy && sameAgyScope(carry.scope, scope)
      ? carry.physical : createAgyRowReader(screen, term);
    const restored = recoverClippedAgyDraft(screen, term, draft, physical, scope);
    if (!restored) return null;
    // The guard and the immediately following write share the same snapshot. Carry its
    // fingerprints through staging so the offscreen rows are read only once.
    let available = true;
    queueMicrotask(() => { available = false; });
    return (candidate, target, context) => {
      if (!available) return null;
      available = false;
      return candidate === screen && target === draft.agentId && term === attachedTerminal &&
        context.sessionId === sessionId && context.generation === generation && context.roleIncarnation === roleIncarnation &&
        currentAcknowledgedDraft(sessionId, generation) === draft && agyReady === restored.origin &&
        restored.origin.marker && !restored.origin.marker.isDisposed && restored.origin.marker.line === restored.origin.row &&
        term.buffer.active.type === "normal" && term.buffer.active.baseY === screen.baseY &&
        term.cols === screen.cols && term.rows === screen.rows
        ? claimClippedAgyOrigin(term, restored) : null;
    };
  }

  function stageAgySubmission(
    screen: LiveScreenSnapshot,
    intended: CliAgentId,
    context: AgySubmissionContext,
    opts: {
      kind: "prompt" | "slash" | "launch";
      literalPrompt?: string | null;
      prepared?: PreparedLiveScreenAnalysis;
      clippedDraftProof?: AgyClippedDraftProof | null;
      pendingInput?: Parameters<typeof projectAgyAuthored>[0];
      standaloneEnter?: boolean;
      confirmEmptyField?: (prepared: PreparedLiveScreenAnalysis) => boolean;
    },
  ): symbol | null {
    if (!isAgyAgent(intended) || (opts.kind === "launch" ? agentId !== null : agentId !== intended)) return null;
    cancelAgySubmission();
    const useReceipt = opts.standaloneEnter || opts.pendingInput?.firstEditOnEmpty;
    const term = getLiveScreenTerminal(screen);
    if (!term) {
      if (useReceipt) retireAgyDraftReceipt();
      return null;
    }
    syncAttachedTerminal(term);
    const draft = opts.kind === "launch" ? null : currentAcknowledgedDraft(context.sessionId, context.generation);
    const receipt = useReceipt ? currentAgyDraftReceipt(context, draft) : null;
    if (useReceipt) retireAgyDraftReceipt();
    if (draft?.unretained) return null;
    const carry = paneAgyPreparation;
    paneAgyPreparation = null;
    const reuse = carry && carry.prepared === opts.prepared && carry.prepared.screen === screen &&
      carry.target === intended && carry.terminal === term && carry.draft === draft && carry.pending === stagedAgy &&
      carry.owner === (activeAgy.turn ?? activeAgy.acquisition) && sameAgyScope(carry.scope, context) &&
      screen.baseY === term.buffer.active.baseY && screen.bufferType === term.buffer.active.type &&
      screen.rows === term.rows && screen.cols === term.cols &&
      screen.cursorY === term.buffer.active.cursorY && screen.cursorX === term.buffer.active.cursorX;
    const physical = reuse ? carry.physical : createAgyRowReader(screen, term);
    const prepared = reuse && !draft?.uncertainEdit ? carry.prepared : prepareAgyScreen(screen, intended, {
      draft: draft?.uncertainEdit ? null : draft, scope: context, term, physical,
    });
    const rows = observeAgyTurnRows(prepared);
    let origin: AgyReady | null = null;
    let launchHash: string | undefined;
    if (opts.kind === "launch") {
      const shell = rows.entries[rows.entries.length - 1];
      if (!opts.literalPrompt || !shell || shell.startsWrapped || screen.wrappedLines?.[shell.startRawIdx] ||
          screen.cursorY < shell.startRawIdx || screen.cursorY > shell.endRawIdx || !extractCwdFromPromptLine(shell.text)) return null;
      origin = readAgyOrigin(shell.startRawIdx, null, screen, term, physical);
      launchHash = hashAgyAnchor(opts.literalPrompt);
    } else if (!opts.pendingInput && opts.clippedDraftProof) {
      origin = opts.clippedDraftProof(screen, intended, context);
    } else {
      if (rows.readyTop !== null && classifyLiveBottomWidget(intended, screen, prepared, { agyRows: rows })?.status === "idle") {
        const unseen = receipt && !receipt.seenRendered && draft && opts.kind === "prompt" && !rows.readyInput &&
          !draft.hasMatchedScreen && !draft.matchedSingle;
        const completeEmpty = unseen && opts.standaloneEnter && !opts.pendingInput && draft.lines.length > 1 &&
          draft.lines.some(line => line.trim()) &&
          opts.confirmEmptyField?.(prepared);
        const pendingOnEmpty = Boolean(unseen && opts.pendingInput?.firstEditOnEmpty && reuse);
        const liveFramedMultiline = Boolean(
          !opts.pendingInput &&
          rows.readyInput &&
          prepared.analysis.editableSpan?.isMultiline &&
          prepared.analysis.menu === null &&
          !prepared.analysis.hasAmbiguousClippedMenu &&
          (!draft || (draft.uncertainEdit && !draft.screenMatchLost && !draft.unretained)),
        );
        const authored = readAgyAuthored(prepared, rows, draft) ??
          (completeEmpty ? hashAgyAuthoredLines(draft.lines) : null) ??
          (liveFramedMultiline ? buildAgyAuthoredFromSpan(prepared, rows) : null);
        if (authored || pendingOnEmpty || (!prepared.analysis.editableSpan?.isMultiline && (draft?.lines.length ?? 0) <= 1)) {
          const projected = opts.pendingInput ? projectAgyAuthored(opts.pendingInput, draft, context, pendingOnEmpty) : null;
          if (!opts.pendingInput || (projected && (!rows.readyInput || authored))) {
            origin = readAgyOrigin(rows.readyTop, rows.readyInput, screen, term, physical, projected ?? authored);
          }
        }
      }
      if (!origin && !opts.pendingInput) {
        const restored = recoverClippedAgyDraft(screen, term, draft, physical, context);
        if (restored) origin = claimClippedAgyOrigin(term, restored);
      }
      if (
        !origin &&
        (opts.kind === "prompt" || opts.kind === "slash") &&
        turnActive &&
        status === "working" &&
        !interruptedByUser &&
        !waitingForSetupConsent &&
        rows.readyTop === null &&
        (activeAgy.turn || activeAgy.acquisition || activeTurnKey !== null)
      ) {
        const authored =
          opts.kind === "prompt"
            ? buildAgyAuthoredFromWorkingFrame(prepared, rows, draft, opts.pendingInput, context)
            : null;
        const token = Symbol();
        stagedAgySteer = { token, context, terminal: term, agent: intended, kind: opts.kind, authored };
        return token;
      }
    }
    if (!origin) return null;
    const token = Symbol();
    stagedAgy = {
      token, context, terminal: term, agent: intended, originAgent: agentId, kind: opts.kind,
      ownership: { acquisition: beginAgyAcquisition(origin, launchHash), turn: null },
      working: false,
    };
    mountAgyScroll(term);
    return token;
  }

  function adoptAgySubmission(
    evidence?: AgySubmissionCommit,
    allowCached = true,
    kind: "prompt" | "slash" | "launch" = "prompt",
  ): boolean {
    const ready = agyReady;
    agyReady = null;
    if (evidence) {
      disposeMarker(ready?.marker ?? null);
      const pending = stagedAgy;
      if (!pending || pending.token !== evidence.token) return false;
      const promotion = pending.originAgent === null ? 1 : 0;
      if (pending.kind !== kind || pending.agent !== agentId || pending.terminal !== attachedTerminal ||
          pending.context.sessionId !== evidence.sessionId || pending.context.generation !== evidence.generation ||
          pending.context.roleIncarnation + promotion !== evidence.roleIncarnation) {
        cancelAgySubmission(evidence.token);
        return false;
      }
      stagedAgy = null;
      activeAgy.acquisition = pending.ownership.acquisition;
      activeAgy.turn = pending.ownership.turn;
      activeAgy.scope = { sessionId: evidence.sessionId, generation: evidence.generation, roleIncarnation: evidence.roleIncarnation };
      releaseAgyScrollIfUnused();
      return pending.working;
    }
    if (allowCached && ready?.marker && !ready.marker.isDisposed && ready.marker.line === ready.row &&
        attachedTerminal?.buffer.active.type === "normal" && attachedTerminal.cols === ready.cols &&
        attachedTerminal.rows === ready.rows && ready.row >= attachedTerminal.buffer.active.baseY &&
        hasAgyWitness(ready, createAgyRowReader(captureXtermLiveBottomScreen(attachedTerminal), attachedTerminal))) {
      activeAgy.acquisition = beginAgyAcquisition(ready);
      mountAgyScroll(attachedTerminal);
    } else {
      disposeMarker(ready?.marker ?? null);
      releaseAgyScrollIfUnused();
    }
    return false;
  }

  function beginAgyAcquisition(ready: AgyReady, launchHash?: string): AgyAcquisition {
    return {
      ...ready, scanned: newAgyScan(ready.row, null, false, ready.authored),
      afterErase: false, sawWorking: false, launchHash, midTurnPrompts: [],
    };
  }

  function observeAgyErase(term: XtermTerminalLike) {
    clearAgyReady();
    const pending = stagedAgy;
    const prospectiveFloor = pending ? agyProspectiveFloor(pending.ownership) : undefined;
    const owners = [activeAgy, pending?.ownership];
    const buffer = term.buffer.active;
    const canWitnessClear = buffer.baseY < (term.options?.scrollback ?? 0);
    const hasOwnedPrompt = owners.some((owner) => {
      if (!owner) return false;
      if (hasUsedAgyReplay(owner)) return true;
      if (!canWitnessClear) return false;
      if (owner.turn) return agyEraseFloor(owner.turn, term) !== null;
      const acquisition = owner?.acquisition;
      return acquisition && acquisition.cols === term.cols && acquisition.rows === term.rows &&
        (acquisition.preWorkErase ? verifiedAgyRedraw(acquisition.preWorkErase, term) :
          acquisition.marker && !acquisition.marker.isDisposed && acquisition.marker.line === acquisition.row);
    });
    const screen = hasOwnedPrompt && buffer.type === "normal" ? captureXtermLiveBottomScreen(term) : null;
    const physical = screen && createAgyRowReader(screen, term);
    const outgoing = screen && physical && prepareAgyScreen(screen, agentId, {
      draft: acknowledgedDraft, scope: activeAgy.scope, term, physical, observe: canWitnessClear && !pending,
    });
    const rows = outgoing && observeAgyTurnRows(outgoing);
    for (const owner of owners) {
      if (!owner) continue;
      // Saturated buffers cannot witness a new clear floor, but a used dependency
      // must still see mutations in the outgoing render before the clear runs.
      const observationLimit = canWitnessClear ? (owner === activeAgy ? prospectiveFloor : undefined) : -Infinity;
      const proof = outgoing && rows && (canWitnessClear || hasUsedAgyReplay(owner))
        ? readAgyBoundary(rows, outgoing, term, owner, physical, canWitnessClear, observationLimit) : null;
      const mayCommit = (owner !== activeAgy || prospectiveFloor === undefined) && owner.acquisition && proof?.boundary && proof.outgoing;
      const mayObserveDraft = owner === activeAgy && !pending &&
        canObserveAgyDraft(acknowledgedDraft, outgoing?.analysis.matchedAcknowledgedDraft);
      if (outgoing && rows && (mayCommit || mayObserveDraft)) {
        const widget = classifyLiveBottomWidget(owner === activeAgy ? agentId : pending?.agent ?? null, outgoing.screen, outgoing, {
          agyRows: rows, agyTurn: proof?.boundary, agyTranscriptStart: owner.acquisition?.row,
        });
        if (mayObserveDraft) observeAgyDraftReceipt(outgoing, rows, widget?.status);
        if (mayCommit && widget?.status === "working" && !widget.isPreparationWork && !widget.isFooterOnlyWork && proof?.commit(true)) {
          if (owner === pending?.ownership) pending.working = true;
          else if (hasDeliberateAction && turnActive && !interruptedByUser) {
            sawWorkingDuringTurn = true;
            sawRenderedWorkingSinceSubmit = true;
          }
        }
      }
      recordAgyErase(owner, term, proof?.outgoing ?? null, proof?.workingBeforeEcho ?? null, physical);
    }
  }

  function disposeAgyRedraw(redraw?: AgyRedraw | null) {
    disposeMarker(redraw?.top ?? null);
    disposeMarker(redraw?.bottom ?? null);
    disposeMarker(redraw?.floor?.marker ?? null);
  }

  function markAgyRedraw(term: XtermTerminalLike, preceding: AgyPreceding | null = null): AgyRedraw | null {
    const active = term.buffer.active;
    const baseY = active.baseY;
    const scrollback = term.options?.scrollback ?? 0;
    if (active.type !== "normal" || baseY >= scrollback) return null;
    const top = registerNormalBufferMarker(term, baseY);
    const bottom = registerNormalBufferMarker(term, baseY + term.rows - 1);
    if (!top || top.line !== baseY || !bottom || bottom.line !== baseY + term.rows - 1) {
      disposeMarker(top);
      disposeMarker(bottom);
      return null;
    }
    return { baseY, cols: term.cols, rows: term.rows, scrollback, top, bottom,
      replay: preceding ? { preceding, used: false } : undefined };
  }

  function verifiedAgyRedraw(redraw: AgyRedraw, term: XtermTerminalLike): boolean {
    const buffer = term.buffer.active;
    return redraw.top.isDisposed && redraw.bottom.isDisposed &&
      buffer.type === "normal" && term.options?.scrollback === redraw.scrollback &&
      buffer.baseY >= redraw.baseY && (redraw.floor
        ? !redraw.floor.marker.isDisposed && redraw.floor.marker.line === redraw.baseY
        : buffer.baseY < redraw.scrollback) &&
      term.cols === redraw.cols && term.rows === redraw.rows;
  }

  function matchesAgyReplay(replay: AgyReplayPrefix, floor: number, physical: ReturnType<typeof createAgyRowReader>): boolean {
    return verifiedAgyPreceding(replay.preceding, floor, floor + replay.preceding.length, physical) !== null;
  }

  function hasUsedAgyReplay(owner: AgyOwnership): boolean {
    return owner.acquisition?.replayPrefix?.used === true || owner.turn?.redraw?.replay?.used === true;
  }

  function currentAgyPreceding(acquisition: AgyAcquisition): AgyPreceding | null {
    if (!acquisition.afterErase) return acquisition.preceding;
    return acquisition.replayPrefix?.used ? acquisition.replayPrefix.preceding : null;
  }

  function agyProspectiveFloor(owner: AgyOwnership): number {
    // During a prospective write, only rows strictly above its own origin can
    // supply new facts for the acknowledged owner. Verify used history regardless.
    return owner.turn?.redraw?.baseY ?? owner.turn?.prompt.absRow ??
      owner.acquisition?.preWorkErase?.baseY ?? owner.acquisition?.row ?? -Infinity;
  }

  function rememberAgyFacts(owner: AgyOwnership, scan: AgyProofScan) {
    const prompt = scan.prompt;
    if (!prompt) return;
    if (owner.turn) {
      if (scan.prefix.count > owner.turn.expected.count) owner.turn.expected = scan.prefix;
      owner.turn.cancelled ||= scan.cancelled;
    } else if (owner.acquisition && (scan.cancelled || scan.prefix.count > 0)) {
      const observed = owner.acquisition.observed ??= {
        promptHash: prompt.hash, expected: scan.prefix, cancelled: scan.cancelled,
      };
      if (scan.prefix.count > observed.expected.count) observed.expected = scan.prefix;
      observed.cancelled ||= scan.cancelled;
    }
  }

  function agyEraseFloor(turn: AgyTurnMarkers, term: XtermTerminalLike): number | null {
    const { marker, absRow } = turn.prompt;
    if (marker && !marker.isDisposed && marker.line === absRow) return absRow;
    const redraw = turn.redraw;
    return !turn.awaitingFullRedraw && redraw && redraw.baseY === term.buffer.active.baseY &&
      verifiedAgyRedraw(redraw, term) ? redraw.baseY : null;
  }

  function recordAgyErase(
    owner: AgyOwnership, term: XtermTerminalLike, outgoing: AgyOutgoing | null,
    workingBeforeEcho: { preceding: AgyPreceding | null } | null,
    physical: ReturnType<typeof createAgyRowReader> | null,
  ) {
    const turn = owner.turn;
    if (turn) {
      const row = agyEraseFloor(turn, term);
      if (row === null || !outgoing) {
        invalidateAgyOwnership(owner);
        return;
      }
      const baseY = term.buffer.active.baseY;
      if (row < baseY) {
        const { reprint, retired, prefix } = outgoing;
        if (retired.nextRow !== baseY || (reprint &&
            (reprint !== turn.redraw || reprint.baseY > baseY || !verifiedAgyRedraw(reprint, term)))) {
          invalidateAgyOwnership(owner);
          return;
        }
        // Keep only the rows retired before the clear. The outgoing viewport contributes tool
        // occurrences and cancellation. A previously witnessed reprint can enter the retired
        // prefix only through the ordered decoder at its own verified erase boundary.
        disposeAgyRedraw(turn.redraw);
        turn.redraw = markAgyRedraw(term);
        if (!turn.redraw) {
          invalidateAgyOwnership(owner);
          return;
        }
        disposeMarker(turn.tool?.marker ?? null);
        turn.tool = null;
        turn.scanned = retired;
        turn.expected = prefix;
        turn.preceding = null;
        turn.awaitingFullRedraw = true;
        return;
      }
      const redraw = markAgyRedraw(term, outgoing.preceding);
      const scope = owner.scope;
      turn.expected = outgoing.prefix;
      invalidateAgyOwnership(owner);
      turn.redraw = redraw;
      if (redraw) owner.scope = scope;
      return;
    }
    const acquisition = owner.acquisition;
    if (!acquisition) return;
    const { pristine, marker, row } = acquisition;
    const pristineOrigin = !workingBeforeEcho && physical && pristine && !acquisition.sawWorking && !acquisition.observed &&
      marker && !marker.isDisposed && marker.line === row &&
      !acquisition.scanned.prompt && !acquisition.scanned.fence && !acquisition.scanned.cancelled && !acquisition.scanned.pending &&
      term.rows === acquisition.rows && term.cols === acquisition.cols && hasAgyWitness(acquisition, physical) &&
      row + pristine.length === term.buffer.active.baseY + term.rows &&
      fingerprintAgyRows(row, row + pristine.length, physical) === pristine.hash;
    if (!physical || (!workingBeforeEcho && !outgoing && !pristineOrigin)) {
      invalidateAgyOwnership(owner);
      return;
    }
    acquisition.sawWorking ||= workingBeforeEcho !== null;
    const preceding = workingBeforeEcho ? workingBeforeEcho.preceding : outgoing ? outgoing.preceding
      : verifiedAgyPreceding(currentAgyPreceding(acquisition), term.buffer.active.baseY, row, physical);
    disposeAgyRedraw(acquisition.preWorkErase);
    const redraw = markAgyRedraw(term, preceding);
    if (!redraw) {
      invalidateAgyOwnership(owner);
      return;
    }
    acquisition.preWorkErase = redraw;
    acquisition.replayPrefix = undefined;
  }

  function verifyAgyAcquisitionErase(acquisition: AgyAcquisition, term: XtermTerminalLike): boolean {
    const erase = acquisition.preWorkErase;
    if (!erase) return true;
    if (!verifiedAgyRedraw(erase, term)) return false;
    const marker = registerNormalBufferMarker(term, erase.baseY);
    if (!marker) return false;
    disposeMarker(acquisition.marker);
    acquisition.marker = marker;
    acquisition.preWorkErase = undefined;
    acquisition.replayPrefix = erase.replay;
    acquisition.preceding = null;
    acquisition.row = erase.baseY;
    acquisition.witness = null;
    acquisition.afterErase = true;
    acquisition.scanned = newAgyScan(erase.baseY, null, true, acquisition.authored);
    return true;
  }

  function foldAgyProof(
    scan: AgyProofScan, text: string, start: number, end: number, expected?: AgyToolPrefix,
    recoveredTools?: Set<string>, midTurnPrompts?: readonly AgyAuthored[],
  ): "eligible" | "excluded" | null {
    if (!text.trim()) return "excluded";
    if (scan.prompt && scan.authored) {
      const continuation = scan.authored.tail[scan.authoredCount];
      if (continuation) {
        if (start - scan.authoredEnd - 1 !== continuation.blanks ||
            hashAgyAuthoredRow(scan.authored, text, false) !== continuation.hash) return null;
        scan.authoredCount += 1;
        scan.authoredEnd = end + (scan.authoredCount === scan.authored.tail.length ? scan.authored.trailingBlanks : 0);
        return "excluded";
      }
      if (start <= scan.authoredEnd) return null;
    }
    if (scan.midTurnActive) {
      const continuation = scan.midTurnActive.tail[scan.midTurnCount];
      if (continuation) {
        if (start - scan.midTurnEnd - 1 !== continuation.blanks ||
            hashAgyAuthoredRow(scan.midTurnActive, text, false) !== continuation.hash) return null;
        scan.midTurnCount += 1;
        scan.midTurnEnd = end + (scan.midTurnCount === scan.midTurnActive.tail.length ? scan.midTurnActive.trailingBlanks : 0);
        if (scan.midTurnCount === scan.midTurnActive.tail.length) scan.midTurnActive = null;
        return "excluded";
      }
      scan.midTurnActive = null;
    }
    if (scan.midTurnEnd >= 0 && start <= scan.midTurnEnd) return null;
    const row = readAgyRowEligibility(scan.fence, text);
    scan.fence = row.fence;
    if (scan.recovering && !scan.prompt && row.fence) return null;
    if (!row.eligible) return "excluded";
    const boundary = readAgyBoundaryKind(text);
    const ownedBlankHead = !scan.prompt && scan.authored && /^[❯›>]$/.test(text) &&
      hashAgyAuthoredRow(scan.authored, text, true) === scan.authored.head;
    if (boundary === "prompt" || ownedBlankHead) {
      if (scan.prompt) {
        const nextMidTurn = midTurnPrompts?.[scan.midTurnIdx];
        if (nextMidTurn && hashAgyAuthoredRow(nextMidTurn, text, true) === nextMidTurn.head) {
          scan.midTurnIdx += 1;
          scan.midTurnActive = nextMidTurn.tail.length > 0 ? nextMidTurn : null;
          scan.midTurnCount = 0;
          scan.midTurnEnd = end + (nextMidTurn.tail.length === 0 ? nextMidTurn.trailingBlanks : 0);
          return "excluded";
        }
        return null;
      }
      if (end - start >= AGY_EXTRA_PROOF_ROWS || text.length > AGY_EXTRA_PROOF_ROWS * 1000) return null;
      const prompt = readAgyPrompt(text, start, end);
      if (scan.authored && hashAgyAuthoredRow(scan.authored, text, true) !== scan.authored.head) return null;
      scan.prompt = prompt;
      scan.authoredEnd = end + (scan.authored?.tail.length === 0 ? scan.authored.trailingBlanks : 0);
    }
    const tool = readAgyToolRow(text);
    if (!scan.prompt) return scan.recovering && (boundary === "cancel" || tool) ? null : "eligible";
    if (boundary === "cancel") scan.cancelled = true;
    if (tool) {
      const expectedItem = expected && scan.prefix.count < expected.items.length
        ? expected.items[scan.prefix.count] : undefined;
      if (expectedItem && !tool.matchesPrior(expectedItem)) return null;
      const canonicalHash = expectedItem ? expectedItem.hash : tool.hash;
      const itemFingerprint: AgyToolFingerprint = {
        hash: canonicalHash,
        prefixLen: expectedItem ? expectedItem.prefixLen : tool.prefixLen,
        prefixHash: expectedItem ? expectedItem.prefixHash : tool.prefixHash,
      };
      const items = scan.prefix.items.length < MAX_AGY_PREFIX_ITEMS
        ? [...scan.prefix.items, itemFingerprint] : scan.prefix.items;
      const prefix: AgyToolPrefix = {
        count: scan.prefix.count + 1,
        digest: hashAgyAnchor(scan.prefix.digest + canonicalHash),
        items,
      };
      if (expected && prefix.count === expected.count && prefix.digest !== expected.digest) return null;
      if (recoveredTools && expected && prefix.count > expected.count && recoveredTools.has(tool.hash)) return null;
      recoveredTools?.add(canonicalHash);
      if (tool.hash !== canonicalHash) recoveredTools?.add(tool.hash);
      scan.prefix = prefix;
      scan.earlierToolRunning ||= scan.latest?.running ?? false;
      scan.latest = {
        hash: tool.hash,
        prefixLen: tool.prefixLen,
        prefixHash: tool.prefixHash,
        running: tool.running,
        absRow: start,
        endRow: end,
      };
    }
    return "eligible";
  }

  function crossAgyRow(
    scan: AgyProofScan,
    row: NonNullable<ReturnType<typeof readXtermAnchorRow>>,
    expected?: AgyToolPrefix,
    recoveredTools?: Set<string>,
    midTurnPrompts?: readonly AgyAuthored[],
  ): boolean {
    const at = scan.nextRow;
    if (Boolean(scan.pending) !== row.wrapped) return false;
    const pending = { start: scan.pending?.start ?? at, text: (scan.pending?.text ?? "") + row.text };
    if (at - pending.start >= AGY_EXTRA_PROOF_ROWS || pending.text.length > AGY_EXTRA_PROOF_ROWS * 1000) return false;
    scan.nextRow += 1;
    scan.pending = row.continues ? pending : null;
    return row.continues || foldAgyProof(scan, pending.text.trimEnd(), pending.start, at, expected, recoveredTools, midTurnPrompts) !== null;
  }

  function releaseAgyScrollIfUnused() {
    if (stagedAgy || activeAgy.acquisition || activeAgy.turn) return;
    agyScroll?.dispose();
    agyScroll = undefined;
  }

  function mountAgyScroll(term: XtermTerminalLike) {
    if (agyScroll || !term.onScroll) return;
    const normal = term.buffer.active;
    const { cols, rows } = term;
    const cap = term.options?.scrollback;
    let previousBase = normal.baseY;
    let history: XtermMarkerLike | null = null;
    let historyRow = -1;
    const markHistory = (baseY: number) => {
      disposeMarker(history);
      historyRow = baseY - 1;
      history = registerNormalBufferMarker(term, historyRow);
      if (history && history.line !== historyRow) {
        disposeMarker(history);
        history = null;
      }
    };
    if (cap === previousBase && previousBase > 0) markHistory(previousBase);
    const subscription = term.onScroll(() => {
      if (term !== attachedTerminal || term.buffer.active.type !== "normal") return;
      if (!hasDeliberateAction && pendingSlashActionAt > 0 &&
          now() - pendingSlashActionAt >= SLASH_WORK_CORROBORATE_WINDOW_MS) {
        clearAgyTurn();
        if (!agyScroll) return;
      }

      const buffer = term.buffer.active;
      const baseY = buffer.baseY;
      const atCapacity = cap !== undefined && cap > 0 && baseY === cap && buffer.length === cap + rows &&
        buffer === normal && term.cols === cols && term.rows === rows && term.options?.scrollback === cap;
      // At capacity baseY is constant. A marker outside the viewport corroborates the global
      // one-row trim, unlike viewport markers which also move on insert/delete-line sequences.
      const trimmed = atCapacity && previousBase === baseY && shiftedByAgyTrim(history, historyRow);
      const advanced = baseY > previousBase || trimmed;
      if (baseY !== previousBase || trimmed) breakChooserDisplay();
      if (trimmed) {
        historyRow -= 1;
        if (historyRow === 0) markHistory(baseY);
        if (agyReady && (agyReady.cols !== cols || agyReady.rows !== rows || !shiftAgyOrigin(agyReady))) clearAgyReady();
      } else if (atCapacity && previousBase < baseY) {
        markHistory(baseY);
      }
      previousBase = baseY;
      const retired = baseY - 1;
      let row: ReturnType<typeof readXtermAnchorRow> | undefined;
      // BufferService updates baseY before this callback. User viewport scrolling leaves baseY alone.
      for (const owner of [activeAgy, stagedAgy?.ownership]) {
        if (!owner || (owner === activeAgy && interruptedByUser)) continue;
        if (trimmed && !shiftAgyOwnership(owner)) {
          clearAgyTurn(owner);
          continue;
        }
        const { turn, acquisition } = owner;
        if (owner === activeAgy && stagedAgy &&
            (retired >= agyProspectiveFloor(stagedAgy.ownership) || acquisition?.preWorkErase)) continue;
        if (acquisition && (!verifyAgyAcquisitionErase(acquisition, term) || acquisition.replayPrefix?.used === false)) continue;
        const reconstructing = turn?.redraw?.floor;
        const marker = reconstructing?.marker ?? turn?.watermark ?? acquisition?.marker;
        const scan = reconstructing?.scanned ?? turn?.scanned ?? acquisition?.scanned;
        if (!marker || !scan || turn?.awaitingFullRedraw) continue;
        if (marker.isDisposed || marker.line !== (reconstructing ? turn?.redraw?.baseY : turn?.start ?? acquisition?.row) || turn?.prompt.marker?.isDisposed) {
          invalidateAgyOwnership(owner);
          continue;
        }
        if (!advanced || scan.nextRow !== retired) continue;
        if (row === undefined) row = readXtermAnchorRow(term, retired);
        if (!row || !crossAgyRow(scan, row, turn?.expected ?? acquisition?.observed?.expected, undefined, turn?.midTurnPrompts ?? acquisition?.midTurnPrompts)) {
          invalidateAgyOwnership(owner);
          continue;
        }
        const prompt = scan.prompt;
        if (prompt && scan.authoredCount === (scan.authored?.tail.length ?? 0) && scan.nextRow > scan.authoredEnd &&
            (!turn || prompt.hash === turn.prompt.hash) &&
            (!acquisition?.observed || acquisition.observed.promptHash === prompt.hash) &&
            (!acquisition?.launchHash) &&
            !(acquisition?.input?.absRow === prompt.absRow && acquisition.input.hash === prompt.hash) &&
            (owner !== activeAgy || !stagedAgy || !acquisition || acquisition.authored || acquisition.observed)) {
          rememberAgyFacts(owner, scan);
        }
      }
    });
    agyScroll = {
      dispose() {
        subscription.dispose();
        disposeMarker(history);
        history = null;
      },
    };
  }

  function createAgyRowReader(screen: LiveScreenSnapshot, term: XtermTerminalLike) {
    let remaining = AGY_EXTRA_PROOF_ROWS;
    const retired = new Map<number, ReturnType<typeof readXtermAnchorRow>>();
    const baseY = screen.baseY ?? 0;
    return (at: number) => {
      if (at < 0 || at >= term.buffer.active.length) return null;
      const index = at - baseY;
      if (index >= 0 && index < screen.lines.length) {
        return {
          text: screen.lines[index]!, wrapped: Boolean(screen.wrappedLines?.[index]),
          continues: Boolean(screen.wrappedLines?.[index + 1]),
        };
      }
      if (retired.has(at)) return retired.get(at) ?? null;
      if (remaining-- <= 0) return null;
      const row = readXtermAnchorRow(term, at);
      retired.set(at, row);
      return row;
    };
  }

  function readAgyRows(
    screen: LiveScreenSnapshot, entries: readonly StructuralMenuRow[],
    physical: ReturnType<typeof createAgyRowReader>, frameTop: number | null = null,
  ) {
    const baseY = screen.baseY ?? 0;
    const liveEntries = new Map<number, StructuralMenuRow>();
    for (const entry of entries) if (!entry.startsWrapped) liveEntries.set(baseY + entry.startRawIdx, entry);
    const readEntry = (start: number) => {
      if (start >= baseY && start < baseY + screen.lines.length) {
        const live = liveEntries.get(start);
        if (!live || screen.wrappedLines?.[live.startRawIdx] ||
            live.endRawIdx - live.startRawIdx >= AGY_EXTRA_PROOF_ROWS || live.text.length > AGY_EXTRA_PROOF_ROWS * 1000) return null;
        return { text: live.text, end: baseY + live.endRawIdx };
      }
      let text = "";
      for (let at = start; at - start < AGY_EXTRA_PROOF_ROWS; at += 1) {
        const row = physical(at);
        if (!row || row.wrapped !== (at !== start)) return null;
        if (at > start && at === frameTop) return { text: text.trimEnd(), end: at - 1 };
        text += row.text;
        if (text.length > AGY_EXTRA_PROOF_ROWS * 1000) return null;
        if (!row.continues) return { text: text.trimEnd(), end: at };
      }
      return null;
    };
    const readAuthoredEnd = (headEnd: number, authored: AgyAuthored | null) => {
      let end = headEnd;
      const readBlanks = (count: number) => {
        for (let j = 0; j < count; j += 1) {
          const blank = physical(end + 1);
          if (!blank || blank.wrapped || blank.text.trim()) return false;
          end += 1;
        }
        return true;
      };
      for (const continuation of authored?.tail ?? []) {
        if (!readBlanks(continuation.blanks)) return null;
        const entry = readEntry(end + 1);
        if (!entry || !authored || hashAgyAuthoredRow(authored, entry.text, false) !== continuation.hash) return null;
        end = entry.end;
      }
      return readBlanks(authored?.trailingBlanks ?? 0) ? end : null;
    };
    return { readEntry, readAuthoredEnd };
  }

  function readMarkedAgyPrompt(previous: AgyTurnMarkers, readEntry: ReturnType<typeof readAgyRows>["readEntry"]) {
    const { marker, absRow, hash } = previous.prompt;
    if (!marker || marker.isDisposed || marker.line !== absRow) return null;
    const entry = readEntry(absRow);
    return entry && hashAgyAnchor(entry.text) === hash ? entry : null;
  }

  function verifiedAgyReprint(
    previous: AgyTurnMarkers, redraw: AgyRedraw | null, hasMarkedHead: boolean,
    readEntry: ReturnType<typeof readAgyRows>["readEntry"],
  ): AgyRedraw | null {
    if (!hasMarkedHead || !previous.awaitingFullRedraw || !redraw || redraw.baseY <= previous.prompt.absRow) return null;
    const echo = readEntry(redraw.baseY);
    return echo && hashAgyAnchor(echo.text) === previous.prompt.hash ? redraw : null;
  }

  function decodeRepeatedRepaint(scan: AgyProofScan, at: number, previous: AgyTurnMarkers, recoveredTools?: Set<string>): AgyProofScan | null {
    const { expected } = previous;
    if (!scan.prompt || scan.prompt.hash !== previous.prompt.hash || scan.pending ||
        scan.authoredEnd >= at || scan.authoredCount !== (scan.authored?.tail.length ?? 0) ||
        scan.cancelled || previous.cancelled || scan.fence || scan.prefix.count > expected.count ||
        (scan.prefix.count === expected.count && scan.prefix.digest !== expected.digest)) return null;
    recoveredTools?.clear();
    return newAgyScan(at, null, true, previous.authored);
  }

  function ownsAgyPrompt(
    scan: AgyProofScan, owner: AgyOwnership, reads: ReturnType<typeof readAgyRows>,
    baseY: number, frameTop: number | null, observeBefore?: number, acknowledgedEditHead?: number,
  ): boolean {
    const { turn: previous, acquisition: acquiring } = owner;
    const prompt = scan.prompt;
    if (!prompt || (previous && prompt.hash !== previous.prompt.hash) ||
        (acquiring?.observed && prompt.hash !== acquiring.observed.promptHash) ||
        (observeBefore !== undefined && acquiring && !acquiring.authored && !acquiring.observed && !acquiring.launchHash) ||
        (observeBefore !== undefined && scan.authoredEnd >= observeBefore)) return false;
    if (scan.authored && (scan.authoredCount !== scan.authored.tail.length ||
        scan.authoredEnd - prompt.absRow >= AGY_EXTRA_PROOF_ROWS ||
        (frameTop !== null && scan.authoredEnd >= frameTop))) return false;
    // The heading query can prove a moved editor from an exact ACK match before menu analysis recognizes its frame.
    if (acquiring?.input?.absRow === prompt.absRow && acquiring.input.hash === prompt.hash &&
        scan.authoredEnd >= (frameTop ?? acknowledgedEditHead ?? -Infinity)) return false;
    if (!previous && (prompt.absRow < baseY || acquiring?.launchHash)) {
      const rendered = reads.readEntry(prompt.absRow);
      if (!rendered || rendered.end !== prompt.endRow || hashAgyAnchor(rendered.text) !== prompt.hash ||
          reads.readAuthoredEnd(rendered.end, scan.authored) !== scan.authoredEnd) return false;
      if (acquiring?.launchHash &&
          hashAgyAnchor(rendered.text.replace(/^[❯›>] /, "")) !== acquiring.launchHash) return false;
    }
    return true;
  }

  function adoptAgyRedrawReplay(redraw: AgyRedraw, term: XtermTerminalLike, authored: AgyAuthored | null): boolean {
    const replay = redraw.replay!;
    const marker = registerNormalBufferMarker(term, redraw.baseY);
    if (!marker || marker.line !== redraw.baseY) {
      disposeMarker(marker);
      return false;
    }
    replay.used = true;
    redraw.floor = { marker, scanned: newAgyScan(redraw.baseY + replay.preceding.length, null, true, authored) };
    return true;
  }

  function adoptAgyAcquisitionReplay(acquiring: AgyAcquisition, replay: AgyReplayPrefix) {
    replay.used = true;
    acquiring.scanned.nextRow = acquiring.row + replay.preceding.length;
  }

  function hasAgyAcquisitionMarker(acquiring: AgyAcquisition, physical: ReturnType<typeof createAgyRowReader>): boolean {
    const { marker } = acquiring;
    return Boolean(marker && !marker.isDisposed && marker.line === acquiring.row && hasAgyWitness(acquiring, physical));
  }

  function observeAgyReplayBeforePreparation(
    term: XtermTerminalLike, reads: ReturnType<typeof readAgyRows>, physical: ReturnType<typeof createAgyRowReader>,
  ) {
    const { turn, acquisition } = activeAgy;
    if (turn) {
      const redraw = turn.redraw;
      if (redraw?.replay && !redraw.replay.used && !turn.awaitingFullRedraw &&
          verifiedAgyRedraw(redraw, term) && !readMarkedAgyPrompt(turn, reads.readEntry) &&
          matchesAgyReplay(redraw.replay, redraw.baseY, physical)) adoptAgyRedrawReplay(redraw, term, turn.authored);
      return;
    }
    if (!acquisition || acquisition.rows !== term.rows || acquisition.cols !== term.cols) return;
    const erase = acquisition.preWorkErase;
    const replay = erase ? erase.replay : acquisition.replayPrefix;
    if (!replay || replay.used || (erase && !verifiedAgyRedraw(erase, term)) ||
        !matchesAgyReplay(replay, erase?.baseY ?? acquisition.row, physical)) return;
    if (verifyAgyAcquisitionErase(acquisition, term) && hasAgyAcquisitionMarker(acquisition, physical)) {
      adoptAgyAcquisitionReplay(acquisition, replay);
    }
  }

  function submittedAgyPrefix(
    screen: LiveScreenSnapshot, baseEntries: readonly StructuralMenuRow[], term: XtermTerminalLike,
    reads: ReturnType<typeof readAgyRows>, physical: ReturnType<typeof createAgyRowReader>, cutoff: number, acknowledgedEditHead: number,
  ): { start: number; end: number } | null {
    const { turn: previous, acquisition: acquiring } = activeAgy;
    const baseY = screen.baseY ?? 0;
    if (cutoff <= baseY) return null;
    let scan: AgyProofScan;
    let repaintAt: number | null = null;
    if (previous?.authored) {
      const redraw = previous.redraw && verifiedAgyRedraw(previous.redraw, term) ? previous.redraw : null;
      const replay = previous.redraw?.replay;
      if (replay?.used && (!redraw || !matchesAgyReplay(replay, redraw.baseY, physical))) return null;
      if (previous.start <= baseY && !redraw) return null;
      const head = readMarkedAgyPrompt(previous, reads.readEntry);
      const reprint = verifiedAgyReprint(previous, redraw, head !== null, reads.readEntry);
      if (previous.start <= baseY && previous.awaitingFullRedraw && !reprint) return null;
      const watermark = previous.watermark;
      if (head && watermark && !watermark.isDisposed && watermark.line === previous.start &&
          (!previous.awaitingFullRedraw || redraw) && (!previous.tool || (previous.tool.marker && !previous.tool.marker.isDisposed)) &&
          reads.readAuthoredEnd(head.end, previous.authored) === previous.start - 1) {
        repaintAt = reprint?.baseY ?? null;
        scan = reprint ? { ...previous.scanned } : newAgyScan(previous.start, previous.prompt, true, previous.authored);
      } else if (redraw && !previous.awaitingFullRedraw && !head) {
        scan = redraw.floor ? { ...redraw.floor.scanned } : newAgyScan(redraw.baseY, null, true, previous.authored);
        if (redraw.floor && (redraw.floor.marker.isDisposed || redraw.floor.marker.line !== redraw.baseY || !replay?.used)) return null;
      } else return null;
    } else if (acquiring?.authored && !acquiring.launchHash && acquiring.cols === term.cols && acquiring.rows === term.rows) {
      const erase = acquiring.preWorkErase;
      if (erase ? !verifiedAgyRedraw(erase, term) : !hasAgyAcquisitionMarker(acquiring, physical)) return null;
      const replay = erase ? erase.replay : acquiring.replayPrefix;
      const floor = erase?.baseY ?? acquiring.row;
      if (replay?.used && !matchesAgyReplay(replay, floor, physical)) return null;
      scan = erase ? newAgyScan(floor, null, true, acquiring.authored) : { ...acquiring.scanned };
    } else return null;

    if (repaintAt === null && scan.prompt && scan.authoredEnd < baseY && scan.authoredCount === scan.authored?.tail.length) return null;
    const expected = previous?.expected ?? acquiring?.observed?.expected;
    const midTurnPrompts = previous?.midTurnPrompts ?? acquiring?.midTurnPrompts;
    const recoveredTools = previous ? new Set<string>() : undefined;
    while (scan.nextRow < baseY || scan.pending) {
      if (scan.nextRow >= cutoff) return null;
      if (scan.nextRow === repaintAt && previous) {
        const repaint = decodeRepeatedRepaint(scan, repaintAt, previous, recoveredTools);
        if (!repaint) return null;
        scan = repaint;
      }
      const row = physical(scan.nextRow);
      if (!row || !crossAgyRow(scan, row, expected, recoveredTools, midTurnPrompts)) return null;
    }
    for (const entry of baseEntries) {
      const start = baseY + entry.startRawIdx;
      const end = baseY + entry.endRawIdx;
      if (start >= cutoff) break;
      if (end < scan.nextRow) continue;
      if (start < scan.nextRow || end >= cutoff || entry.startsWrapped || screen.wrappedLines?.[entry.startRawIdx]) return null;
      if (start === repaintAt && previous) {
        const repaint = decodeRepeatedRepaint(scan, repaintAt, previous, recoveredTools);
        if (!repaint) return null;
        scan = repaint;
      }
      if (foldAgyProof(scan, entry.text, start, end, expected, recoveredTools, midTurnPrompts) === null) return null;
    }
    if (repaintAt !== null && (scan.prompt?.absRow !== repaintAt || scan.cancelled || scan.fence ||
        scan.prefix.count < (expected?.count ?? 0))) return null;
    if (!ownsAgyPrompt(scan, activeAgy, reads, baseY, null, cutoff, acknowledgedEditHead)) return null;
    const prompt = scan.prompt!;
    const head = reads.readEntry(prompt.absRow);
    return head && head.end === prompt.endRow && hashAgyAnchor(head.text) === prompt.hash &&
      reads.readAuthoredEnd(head.end, scan.authored) === scan.authoredEnd
      ? { start: prompt.absRow, end: scan.authoredEnd } : null;
  }

  function readAgyBoundary(
    observed: AgyTurnRows,
    prepared: PreparedLiveScreenAnalysis,
    term: XtermTerminalLike,
    owner: AgyOwnership,
    physical: ReturnType<typeof createAgyRowReader>,
    beforeErase = false,
    observeBefore?: number,
  ): {
    boundary: AgyTurnBoundary | null;
    outgoing?: AgyOutgoing;
    workingBeforeEcho?: { preceding: AgyPreceding | null };
    commit: (working: boolean) => boolean;
  } | null {
    const { screen } = prepared;
    const previous = owner.turn;
    const acquiring = owner.acquisition;
    if (!previous && !acquiring) return null;
    const observeOnly = observeBefore !== undefined;
    if (screen.bufferType !== "normal" || term.buffer.active.type !== "normal" ||
        screen.cols !== term.cols || screen.rows !== term.rows || screen.baseY !== term.buffer.active.baseY) {
      if (hasUsedAgyReplay(owner)) clearAgyTurn(owner);
      return null;
    }
    const { entries } = observed;
    let { aboveEndIdx } = observed;
    const baseY = screen.baseY;
    const frameTop = observed.frameTop === null ? null : baseY + observed.frameTop;
    let verifiedOriginalPreceding: AgyPreceding | null = null;
    if (!observeOnly) {
      if (previous && !previous.redraw && previous.preceding) {
        verifiedOriginalPreceding = verifiedAgyPreceding(previous.preceding, baseY, previous.prompt.absRow, physical);
        previous.preceding = verifiedOriginalPreceding;
      } else if (acquiring && !acquiring.afterErase && !acquiring.preWorkErase && acquiring.preceding) {
        // Check the optional history before a changed adjacent witness can stop this sample.
        verifiedOriginalPreceding = verifiedAgyPreceding(acquiring.preceding, baseY, acquiring.row, physical);
        acquiring.preceding = verifiedOriginalPreceding;
      }
    }
    const reads = readAgyRows(screen, entries, physical, frameTop);
    const { readEntry, readAuthoredEnd } = reads;
    const mark = <T extends AgyTurnRow>(row: T) => ({
      ...row, marker: registerNormalBufferMarker(term, row.absRow),
    });

    let scanned: AgyProofScan;
    let reused = false;
    let reprint: AgyRedraw | null = null;
    if (previous) {
      const entry = readMarkedAgyPrompt(previous, readEntry);
      const markedFloor = entry ? previous.prompt.absRow : null;
      const redraw = previous.redraw && verifiedAgyRedraw(previous.redraw, term) ? previous.redraw : null;
      if (previous.redraw?.replay?.used && (!redraw || !matchesAgyReplay(previous.redraw.replay, redraw.baseY, physical))) {
        clearAgyTurn(owner);
        return null;
      }
      reprint = verifiedAgyReprint(previous, redraw, markedFloor !== null, readEntry);
      if (markedFloor !== null && entry && (!previous.awaitingFullRedraw || redraw) &&
          readAuthoredEnd(entry.end, previous.authored) === previous.start - 1 &&
          previous.watermark && !previous.watermark.isDisposed && previous.watermark.line === previous.start &&
          (!previous.tool || (previous.tool.marker && !previous.tool.marker.isDisposed))) {
        scanned = previous.awaitingFullRedraw ? { ...previous.scanned } : previous.scanned;
        reused = true;
      } else {
        const floor = markedFloor ?? (previous.awaitingFullRedraw ? null : redraw?.baseY ?? null);
        if (floor === null) return null;
        if (redraw && markedFloor === null && redraw.replay && !redraw.replay.used) {
          if (observeOnly) return null;
          if (matchesAgyReplay(redraw.replay, floor, physical)) {
            if (!adoptAgyRedrawReplay(redraw, term, previous.authored)) {
              clearAgyTurn(owner);
              return null;
            }
          } else redraw.replay = undefined;
        }
        scanned = redraw?.floor?.scanned ?? newAgyScan(floor, null, true, previous.authored);
      }
    } else {
      if (observeOnly && acquiring?.preWorkErase) return null;
      if (!acquiring || acquiring.cols !== term.cols || acquiring.rows !== term.rows ||
          !verifyAgyAcquisitionErase(acquiring, term)) {
        if (acquiring?.replayPrefix?.used) clearAgyTurn(owner);
        return null;
      }
      const replay = acquiring.replayPrefix;
      if (!hasAgyAcquisitionMarker(acquiring, physical)) {
        if (replay?.used) clearAgyTurn(owner);
        return null;
      }
      if (replay) {
        if (observeOnly && !replay.used) return null;
        const matches = matchesAgyReplay(replay, acquiring.row, physical);
        if (!matches && replay.used) {
          clearAgyTurn(owner);
          return null;
        }
        if (!replay.used) {
          if (matches) adoptAgyAcquisitionReplay(acquiring, replay);
          else acquiring.replayPrefix = undefined;
        }
      }
      scanned = acquiring.scanned;
    }

    if (observeOnly) scanned = { ...scanned };

    // A partial provider render can look like an editor to the screen-only parser.
    // Only reconsider it at the independently owned echo floor, outside a known draft
    // or a clipped Ready frame. This supplies facts, not an unframed erase boundary.
    const editable = prepared.analysis.editableSpan;
    let inferredEditor = false;
    if (frameTop === null && !observed.readyFooter && editable?.startIdx === aboveEndIdx &&
        !prepared.analysis.matchedAcknowledgedDraft) {
      const head = entries[aboveEndIdx];
      const ownedEcho = scanned.prompt?.absRow ?? scanned.nextRow;
      if (head && !head.startsWrapped && baseY + head.startRawIdx === ownedEcho) {
        inferredEditor = true;
        aboveEndIdx = entries.length;
      }
    }

    const repaintAt = reprint?.baseY ?? null;
    const expected = previous?.expected ?? acquiring?.observed?.expected;
    const midTurnPrompts = previous?.midTurnPrompts ?? acquiring?.midTurnPrompts;
    const recoveredTools = previous && (!reused || repaintAt !== null) ? new Set<string>() : undefined;
    function rememberObserved(scan: AgyProofScan) {
      if ((scan.cancelled || scan.prefix.count > (expected?.count ?? 0)) && ownsAgyPrompt(scan, owner, reads, baseY, frameTop, observeBefore)) {
        rememberAgyFacts(owner, scan);
      }
      return null;
    }
    while (scanned.nextRow < baseY && (observeBefore === undefined || scanned.nextRow < observeBefore)) {
      if (scanned.nextRow === repaintAt && previous) {
        const repaint = decodeRepeatedRepaint(scanned, repaintAt, previous, recoveredTools);
        if (!repaint) return rememberObserved(scanned);
        scanned = repaint;
      }
      const row = physical(scanned.nextRow);
      if (!row || !crossAgyRow(scanned, row, expected, recoveredTools, midTurnPrompts)) {
        rememberObserved(scanned);
        if (!observeOnly) invalidateAgyOwnership(owner);
        return null;
      }
    }
    if (observeBefore !== undefined && (scanned.nextRow < baseY || scanned.nextRow > observeBefore)) {
      return rememberObserved(scanned);
    }
    let visible = { ...scanned };
    const end = Math.min(baseY + (entries[aboveEndIdx - 1]?.endRawIdx ?? -1), (observeBefore ?? Infinity) - 1);
    const excludedRows = new Set<number>();
    const continuedStart = visible.pending?.start;
    while (visible.pending && visible.nextRow <= end) {
      const row = physical(visible.nextRow);
      if (!row || !crossAgyRow(visible, row, expected, recoveredTools, midTurnPrompts)) {
        return rememberObserved(visible);
      }
    }
    if (visible.pending && visible.nextRow === frameTop) {
      const rule = physical(visible.nextRow);
      if (rule?.wrapped &&
          foldAgyProof(visible, visible.pending.text.trimEnd(), visible.pending.start, visible.nextRow - 1, expected, recoveredTools, midTurnPrompts)) {
        visible.pending = null;
      }
    }
    if (visible.pending) return rememberObserved(visible);
    for (let i = 0; i < aboveEndIdx; i += 1) {
      const entry = entries[i]!;
      const at = baseY + entry.startRawIdx;
      const last = baseY + entry.endRawIdx;
      if (last > end) return rememberObserved(visible);
      if (last < visible.nextRow) {
        if (entry.startsWrapped || (continuedStart !== undefined && at > continuedStart)) excludedRows.add(at);
        continue;
      }
      if (at < visible.nextRow || entry.startsWrapped || screen.wrappedLines?.[entry.startRawIdx]) return rememberObserved(visible);
      if (at === repaintAt && previous) {
        const repaint = decodeRepeatedRepaint(visible, repaintAt, previous, recoveredTools);
        if (!repaint) return rememberObserved(visible);
        visible = repaint;
      }
      const eligibility = foldAgyProof(visible, entry.text, at, last, expected, recoveredTools, midTurnPrompts);
      if (eligibility === null) return rememberObserved(visible);
      if (eligibility === "excluded") excludedRows.add(at);
    }
    const prompt = visible.prompt;
    if (!prompt) {
      // Some redraws show real Working after repeating the entire previous transcript, before
      // the new echo arrives. Keep the unbound origin only if this accounts for every row.
      const last = entries[aboveEndIdx - 1];
      const preceding = acquiring ? currentAgyPreceding(acquiring) : null;
      const afterPrefix = baseY + (preceding?.length ?? 0);
      const preEchoFrame = !observeOnly && beforeErase && acquiring && !acquiring.launchHash && !observed.readyFooter &&
        acquiring.row === (acquiring.afterErase ? baseY : afterPrefix) &&
        !visible.fence && !visible.pending && !visible.cancelled && last && !last.startsWrapped &&
        baseY + last.startRawIdx === afterPrefix && last.startRawIdx === last.endRawIdx && frameTop === afterPrefix + 1 &&
        !excludedRows.has(afterPrefix) && isSubstantiveAgyStatusRow(last.text) &&
        (!preceding || verifiedAgyPreceding(preceding, baseY, afterPrefix, physical));
      return acquiring ? {
        boundary: null,
        workingBeforeEcho: preEchoFrame ? { preceding } : undefined,
        commit(working) {
          acquiring.sawWorking ||= working && !observeOnly;
          return false;
        },
      } : null;
    }
    if (!ownsAgyPrompt(visible, owner, reads, baseY, frameTop, observeBefore)) return null;
    rememberAgyFacts(owner, visible);
    if (inferredEditor) return null;
    if (expected && visible.prefix.count < expected.count) return null;
    const tool = visible.latest;
    const renderedTool = tool ? readEntry(tool.absRow) : null;
    const command = renderedTool ? readAgyToolRow(renderedTool.text) : null;
    if (tool && (!command || !command.matchesPrior(tool))) return null;

    const boundary = {
      promptHash: prompt.promptHash, promptAbsRow: prompt.absRow,
      promptEndAbsRow: Math.max(visible.authoredEnd, visible.midTurnEnd),
      toolEndAbsRow: renderedTool?.end ?? null,
      hasRunningTool: visible.earlierToolRunning || command?.running === true,
      canComplete: !visible.cancelled && !previous?.cancelled && !acquiring?.observed?.cancelled && visible.fence === null,
      excludedRows,
    };
    // A provider can split the first Working render before it draws the composer geometry.
    // The verified in-viewport echo followed immediately by one Working row accounts for
    // the whole outgoing transcript here. Other unframed output cannot qualify the clear.
    const last = entries[entries.length - 1];
    const splitWorkingRow = beforeErase && frameTop === null && prompt.absRow >= baseY &&
      visible.prefix.count === 0 && boundary.canComplete && last && !last.startsWrapped &&
      last.startRawIdx === last.endRawIdx && baseY + last.startRawIdx === visible.authoredEnd + 1 &&
      !excludedRows.has(baseY + last.startRawIdx) && isSubstantiveAgyStatusRow(last.text);
    const modalOutgoing = beforeErase && !observeOnly && owner === activeAgy && frameTop === null &&
      prepared.analysis.menu !== null && !prepared.analysis.hasAmbiguousClippedMenu &&
      (status === "needs_approval" || status === "needs_input" || (sawMidTurnWait && status === "working"));
    const verifiedOutgoing = beforeErase && (frameTop !== null || (!observeOnly && splitWorkingRow) || modalOutgoing) &&
      (observeBefore === undefined || (frameTop !== null && frameTop <= observeBefore));
    const replay = previous?.redraw?.replay;
    const candidatePreceding = previous
      ? previous.redraw ? (replay?.used ? replay.preceding : null) : previous.preceding
      : acquiring ? currentAgyPreceding(acquiring) : null;
    const preceding = candidatePreceding && candidatePreceding === verifiedOriginalPreceding
      ? (baseY + candidatePreceding.length <= prompt.absRow ? candidatePreceding : null)
      : verifiedAgyPreceding(candidatePreceding, baseY, prompt.absRow, physical);
    return {
      boundary,
      outgoing: verifiedOutgoing ? {
        retired: scanned, prefix: visible.prefix, reprint,
        preceding,
      } : undefined,
      commit(working) {
        if (observeOnly) return false;
        // A complete, witnessed repaint replaces tool status while keeping the original turn.
        if (reprint && previous) {
          return !working && boundary.canComplete && !boundary.hasRunningTool;
        }
        // A Ready-only repaint cannot acquire first identity. After loss, the pre-submit
        // witness or empty origin must be corroborated anew by substantive Working.
        if (!previous && !working &&
            (!acquiring?.sawWorking || acquiring.launchHash || (acquiring.afterErase && acquiring.witness === null))) return false;
        if (previous?.awaitingFullRedraw) return false;
        if (reused && previous) {
          if (tool && previous.tool?.marker?.line !== tool.absRow) {
            disposeMarker(previous.tool?.marker ?? null);
            previous.tool = mark(tool);
          }
          return true;
        }

        const start = visible.authoredEnd + 1;
        const watermark = registerNormalBufferMarker(term, start);
        const promptMarker = mark(prompt);
        if (!watermark || !promptMarker.marker) {
          disposeMarker(watermark);
          disposeMarker(promptMarker.marker);
          return false;
        }
        // Never re-process the prompt when it was acquired from a clipped first burst.
        const retired = scanned.nextRow >= start ? scanned : newAgyScan(start, prompt, false, visible.authored);
        const scope = owner.scope;
        const retainedMidTurnPrompts = previous?.midTurnPrompts ?? acquiring?.midTurnPrompts ?? [];
        clearAgyTurn(owner);
        owner.scope = scope;
        owner.turn = {
          prompt: promptMarker, tool: tool ? mark(tool) : null, watermark, start, scanned: retired,
          expected: visible.prefix, cancelled: Boolean(previous?.cancelled || acquiring?.observed?.cancelled || visible.cancelled),
          redraw: null, awaitingFullRedraw: false,
          authored: visible.authored,
          preceding,
          midTurnPrompts: retainedMidTurnPrompts,
        };
        mountAgyScroll(term);
        return true;
      },
    };
  }

  function detachTerminal() {
    invalidateAgyMarkers();
    clearAgyTurn();
    for (const disposable of agyInvalidations) disposable.dispose();
    agyInvalidations = [];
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
    breakChooserDisplay();
    retireAgyDraftReceipt();
    if (acknowledgedDraft) acknowledgedDraft.matchedSingle = undefined;
    const newCols = Number.isFinite(rawCols) ? Math.max(0, Math.floor(rawCols)) : 0;
    const newRows = Number.isFinite(rawRows) ? Math.max(0, Math.floor(rawRows)) : 0;
    const prevCols = lastKnownTerminalCols;
    const colsShrunk = prevCols > 0 && newCols > 0 && newCols < prevCols;
    const sameColsResize = prevCols > 0 && newCols === prevCols;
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

    if (!normalAtCapacity && activeBuffer.type === "normal" &&
        (activeAgy.turn || stagedAgy?.ownership.turn ||
          (sameColsResize && (activeAgy.acquisition || stagedAgy?.ownership.acquisition)))) {
      const screen = captureXtermLiveBottomScreen(term);
      const entries = prepareLiveScreenAnalysis(screen).logicalEntries;
      agyScroll?.dispose();
      agyScroll = undefined;
      clearAgyReady();
      let preservedSameColsOwner = false;
      for (const owner of [activeAgy, stagedAgy?.ownership]) {
        if (!owner) continue;
        const turn = owner.turn;
        if (turn) {
          const prompt = turn.prompt;
          const marker = prompt.marker;
          const preservedVertical = Boolean(
            sameColsResize &&
            !turn.awaitingFullRedraw &&
            !turn.redraw &&
            marker && !marker.isDisposed && marker.line === prompt.absRow &&
            turn.watermark && !turn.watermark.isDisposed && turn.watermark.line === turn.start &&
            (!turn.tool || (turn.tool.marker && !turn.tool.marker.isDisposed && turn.tool.marker.line === turn.tool.absRow)),
          );
          if (preservedVertical) {
            // Height-only resize at identical width does not reflow normal-buffer rows.
            turn.preceding = null;
            preservedSameColsOwner = true;
            continue;
          }
          const entry = marker && !marker.isDisposed && entries.find((line) =>
            !line.startsWrapped && line.startRawIdx === marker.line - activeBuffer.baseY,
          );
          if (marker && entry && hashAgyAnchor(entry.text) === prompt.hash) {
            // Reflow may move a live marker. Only retain a complete echo positively re-read
            // at its new position. The old decoder and tool markers cannot survive reflow.
            prompt.marker = null;
            invalidateAgyOwnership(owner);
            prompt.marker = marker;
            prompt.absRow = marker.line;
            prompt.endRow = activeBuffer.baseY + entry.endRawIdx;
          } else {
            invalidateAgyOwnership(owner);
          }
        } else if (owner.acquisition) {
          const acq = owner.acquisition;
          if (sameColsResize && !acq.preWorkErase && acq.cols === newCols &&
              acq.marker && !acq.marker.isDisposed && acq.marker.line === acq.row) {
            acq.rows = newRows;
            acq.pristine = null;
            acq.preceding = null;
            preservedSameColsOwner = true;
          } else {
            invalidateAgyOwnership(owner);
          }
        }
      }
      if (stagedAgy && !stagedAgy.ownership.turn?.prompt.marker && !stagedAgy.ownership.acquisition?.marker) {
        cancelAgySubmission();
      }
      if (preservedSameColsOwner) mountAgyScroll(term);
    } else {
      invalidateAgyMarkers();
    }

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
    const bufferChange = incoming.buffer.onBufferChange?.(() => invalidateAgyMarkers());
    if (bufferChange) agyInvalidations.push(bufferChange);
    if (incoming.parser) {
      agyInvalidations.push(
        incoming.parser.registerCsiHandler({ final: "J" }, ([mode]) => {
          if (mode === 2) observeAgyErase(incoming);
          if (mode === 3) invalidateAgyMarkers();
          return false;
        }),
        incoming.parser.registerEscHandler({ final: "c" }, () => {
          invalidateAgyMarkers();
          return false;
        }),
      );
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
    retireAgyDraftReceipt();
  }

  function acknowledgedDraftScreenHint(draft: AcknowledgedDraftRef | null): readonly string[] | undefined {
    return draft && draft.agentId === agentId && !draft.screenMatchLost && !draft.unretained &&
      (draft.lines.length > 1 || draft.lines[0]) ? draft.lines : undefined;
  }

  function sameAgyScope(left: AgyPreparationScope | undefined, right: AgyPreparationScope): boolean {
    return Boolean(left && left.sessionId === right.sessionId && left.generation === right.generation &&
      left.roleIncarnation === right.roleIncarnation);
  }

  function retireAgyDraftReceipt(): void {
    agyDraftReceipt = null;
    agyDraftRevision += 1;
  }

  function currentAgyDraftReceipt(scope: AgyPreparationScope, draft: AcknowledgedDraftRef | null): AgyDraftReceipt | null {
    const receipt = agyDraftReceipt;
    const term = attachedTerminal;
    return receipt && receipt.draft === draft && draft.exactCaret && !draft.uncertainEdit && !draft.unretained &&
      !draft.screenMatchLost && sameAgyScope(receipt.scope, scope) && term === receipt.terminal &&
      term.buffer.active.type === "normal" && term.rows === receipt.rows && term.cols === receipt.cols ? receipt : null;
  }

  function prepareAgyDraftInput(
    target: CliAgentId | null, scope: AgyPreparationScope,
    field?: { screen: LiveScreenSnapshot; completeEmpty: boolean; body?: { text: string; caretOffset: number }; continueUnseen?: boolean },
  ): AgyDraftInputProof | undefined {
    if (!isAgyAgent(target) || target !== agentId || !scope.sessionId) return;
    const draft = currentAcknowledgedDraft(scope.sessionId, scope.generation);
    const existing = currentAgyDraftReceipt(scope, draft);
    let receipt = existing;
    if (field) {
      const { screen, body } = field;
      const term = getLiveScreenTerminal(screen);
      if (!term || screen.bufferType !== "normal" || term.buffer.active.type !== "normal" ||
          term.rows !== screen.rows || term.cols !== screen.cols || term.buffer.active.baseY !== screen.baseY ||
          term.buffer.active.cursorY !== screen.cursorY || term.buffer.active.cursorX !== screen.cursorX) return;
      const fresh = field.completeEmpty && (!draft || (isExactEmptyDraft(draft) && !draft.unretained && !draft.screenMatchLost));
      const matches = existing && existing.terminal === term && body && draft &&
        draft.lines.join("\n") === body.text && body.caretOffset === draft.cursorCol +
          draft.lines.slice(0, draft.cursorLine).reduce((offset, line) => offset + line.length + 1, 0);
      const unseen = field.continueUnseen && field.completeEmpty && body?.text === "" && body.caretOffset === 0 &&
        draft && !draft.hasMatchedScreen && !draft.matchedSingle && existing?.terminal === term && !existing.seenRendered;
      if (!fresh && !matches && !unseen) {
        retireAgyDraftReceipt();
        return;
      }
      syncAttachedTerminal(term);
      if (matches) {
        existing.seenRendered = true;
        if (draft.lines.length === 1) draft.matchedSingle = true;
      }
      receipt = matches || unseen ? existing : { terminal: term, rows: screen.rows, cols: screen.cols, scope: { ...scope }, seenRendered: false };
    }
    if (!receipt) return;
    const { terminal, rows, cols } = receipt;
    const revision = agyDraftRevision;
    let pending = true;
    return () => {
      if (!pending) return null;
      pending = false;
      return revision === agyDraftRevision && agentId === target && acknowledgedDraft === draft && attachedTerminal === terminal &&
        terminal.buffer.active.type === "normal" && terminal.rows === rows && terminal.cols === cols ? receipt : null;
    };
  }

  function canObserveAgyDraft(
    draft: AcknowledgedDraftRef | null, matchedAcknowledgedDraft: boolean | undefined,
  ): draft is AcknowledgedDraftRef {
    return draft !== null && Boolean(
      agyDraftReceipt || draft.matchedSingle || (!draft.uncertainEdit && draft.hasMatchedScreen) || matchedAcknowledgedDraft,
    );
  }

  function observeAgyDraftReceipt(
    prepared: PreparedLiveScreenAnalysis, rows: AgyTurnRows | null, status: AgentSemanticStatus | undefined,
  ): void {
    const receipt = agyDraftReceipt;
    const draft = acknowledgedDraft;
    const term = attachedTerminal;
    const { screen } = prepared;
    const { editableSpan, menu, hasAmbiguousClippedMenu, matchedAcknowledgedDraft } = prepared.analysis;
    if (!canObserveAgyDraft(draft, matchedAcknowledgedDraft) ||
        !term || getLiveScreenTerminal(screen) !== term ||
        draft.agentId !== agentId || !isAgyAgent(agentId)) return;
    const entry = editableSpan && prepared.logicalEntries[editableSpan.startIdx];
    const buffer = term.buffer.active;
    const stable = screen.bufferType === "normal" && buffer.type === "normal" &&
      term.rows === screen.rows && term.cols === screen.cols && buffer.baseY === screen.baseY &&
      buffer.cursorX === screen.cursorX && buffer.cursorY === screen.cursorY;
    if (receipt && (receipt.draft !== draft || receipt.terminal !== term || !stable ||
        term.rows !== receipt.rows || term.cols !== receipt.cols)) {
      retireAgyDraftReceipt();
      return;
    }
    if (!stable) return;

    const ready = status === "idle" && rows?.readyTop != null;
    const raw = getLiveScreenCursorEvidence(screen);
    const lower = rows?.entries[rows.entries.length - 2];
    const hardEditor = ready && !menu && !hasAmbiguousClippedMenu && lower && entry && !editableSpan.isMultiline &&
      !entry.startsWrapped && entry.startRawIdx === entry.endRawIdx && entry.startRawIdx === screen.cursorY &&
      entry === rows.entries[rows.entries.length - 3] && screen.lines[entry.startRawIdx] === entry.text;
    const empty = hardEditor && /^[❯›>]$/.test(entry.text) && (raw?.emptyFieldThrough ?? -1) >= lower.startRawIdx;
    const occupied = hardEditor && (raw?.unobscuredFieldThrough ?? -1) >= lower.startRawIdx && rows.readyInput;
    const single = occupied && draft.lines.length === 1 && entry.text.replace(/^[❯›>] /, "") === draft.lines[0];
    const tail = editableSpan && prepared.logicalEntries[editableSpan.endIdx];
    const differentMultiline = draft.matchedSingle && ready && !menu && !hasAmbiguousClippedMenu && editableSpan?.isMultiline &&
      entry && tail && lower &&
      rows.entries[editableSpan.startIdx - 1]?.startRawIdx === rows.readyTop &&
      tail === rows.entries[rows.entries.length - 3] && entry.endRawIdx < tail.startRawIdx &&
      screen.cursorY >= entry.startRawIdx && screen.cursorY <= tail.endRawIdx &&
      (raw?.hardFieldStart ?? Infinity) <= entry.startRawIdx && (raw?.hardFieldEnd ?? -1) >= lower.startRawIdx;
    const wrappedMatch = Boolean(
      ready &&
      !menu &&
      !hasAmbiguousClippedMenu &&
      editableSpan &&
      rows.readyInput &&
      !draft.uncertainEdit &&
      !draft.screenMatchLost &&
      !draft.unretained &&
      matchesWrappedAgyDraft(prepared.logicalEntries, editableSpan, draft.lines),
    );
    if (matchedAcknowledgedDraft || wrappedMatch) draft.hasMatchedScreen = true;
    if (single || ((matchedAcknowledgedDraft || wrappedMatch) && (ready || status === "working"))) {
      if (receipt) receipt.seenRendered = true;
      if (single) draft.matchedSingle = true;
      return;
    }
    if (empty && receipt && !receipt.seenRendered && !draft.hasMatchedScreen && !draft.matchedSingle) return;
    if (!matchedAcknowledgedDraft && !wrappedMatch && (draft.matchedSingle && (empty || occupied || differentMultiline) ||
        (!draft.uncertainEdit && draft.hasMatchedScreen) ||
        status === "working" || status === "needs_approval" || status === "needs_input" || status === "blocked")) {
      draft.matchedSingle = undefined;
      draft.hasMatchedScreen = false;
      draft.screenMatchLost = true;
    }
    if (receipt) retireAgyDraftReceipt();
  }

  function prepareAgyScreen(
    screen: LiveScreenSnapshot, target: CliAgentId | null,
    { draft, scope, term, physical, observe, view = screen }: {
      draft: AcknowledgedDraftRef | null;
      scope?: AgyPreparationScope;
      term?: XtermTerminalLike;
      physical?: ReturnType<typeof createAgyRowReader>;
      observe?: boolean;
      view?: LiveScreenSnapshot;
    },
  ): PreparedLiveScreenAnalysis {
    const lines = target === agentId ? acknowledgedDraftScreenHint(draft) : undefined;
    const trusted = lines && draft && !draft.uncertainEdit && isAgyAgent(target) && scope &&
      draft.sessionId === scope.sessionId && draft.generation === scope.generation && sameAgyScope(activeAgy.scope, scope) &&
      term && physical && term === attachedTerminal && getLiveScreenTerminal(screen) === term &&
      screen.bufferType === "normal" && term.buffer.active.type === "normal" && screen.baseY === term.buffer.active.baseY &&
      screen.cols === term.cols && screen.rows === term.rows;
    return prepareLiveScreenAnalysis(view, {
      acknowledgedDraftLines: lines,
      agyDraft: isAgyAgent(target),
      submittedHeading: trusted && term && physical ? (entries): SubmittedHeadingTest => {
        const reads = readAgyRows(view, entries, physical);
        // Only the normal committed observer may adopt a dependency before exposing this analysis.
        if (observe && !stagedAgy) observeAgyReplayBeforePreparation(term, reads, physical);
        const baseY = view.baseY ?? 0;
        const ownerLimit = stagedAgy ? agyProspectiveFloor(stagedAgy.ownership) : Infinity;
        let cutoff: number | null = null;
        let prefix: ReturnType<typeof submittedAgyPrefix> = null;
        return (rows, headerIdx, firstSelectableIdx, acknowledgedHeadIdx) => {
          const acknowledgedEditHead = baseY + rows[acknowledgedHeadIdx]!.startRawIdx;
          const endBefore = Math.min(ownerLimit, acknowledgedEditHead);
          if (cutoff === null) {
            cutoff = endBefore;
            prefix = submittedAgyPrefix(view, entries, term, reads, physical, cutoff, acknowledgedEditHead);
          }
          const heading = rows[headerIdx]!;
          return Boolean(cutoff === endBefore && prefix && baseY + heading.startRawIdx >= prefix.start &&
            baseY + heading.endRawIdx <= prefix.end && prefix.end < baseY + rows[firstSelectableIdx]!.startRawIdx);
        };
      } : undefined,
    });
  }

  function prepareAcknowledgedScreen(screen: LiveScreenSnapshot, target: CliAgentId | null, scope: AgyPreparationScope): PreparedLiveScreenAnalysis {
    const term = getLiveScreenTerminal(screen) ?? undefined;
    const draft = target === agentId ? currentAcknowledgedDraft(scope.sessionId, scope.generation) : null;
    const physical = term && isAgyAgent(target) ? createAgyRowReader(screen, term) : undefined;
    const prepared = prepareAgyScreen(screen, target, { draft, scope, term, physical });
    if (term && physical) {
      const current = {
        prepared, target, scope: { ...scope }, terminal: term, physical, draft,
        owner: activeAgy.turn ?? activeAgy.acquisition, pending: stagedAgy,
      };
      paneAgyPreparation = current;
      queueMicrotask(() => { if (paneAgyPreparation === current) paneAgyPreparation = null; });
    }
    return prepared;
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
    checkChooserDraftScope(ctx);
    retireAgyDraftReceipt();
    acknowledgedDraft = createAcknowledgedDraft(text, cursorOffset, ctx);
  }

  function onAcknowledgedDraftInput(
    data: string,
    ctx: { sessionId: string | null; generation: number; allowUnpositionedDeletionProof?: boolean; agyProof?: AgyDraftInputProof },
  ): void {
    checkChooserDraftScope(ctx);
    const receipt = ctx.agyProof?.();
    retireAgyDraftReceipt();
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
    if (receipt && receipt.scope.sessionId === ctx.sessionId && receipt.scope.generation === ctx.generation &&
        isRetainedExactAgyEdit(updated)) agyDraftReceipt = { ...receipt, draft: acknowledgedDraft };
  }

  function clearTurnTracking() {
    chooserDisplay = null;
    clearAgyTurn();
    clearAgyReady();
    stagedAgySteer = null;
    releaseAgyScrollIfUnused();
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
    pendingUnworkedAgyStop = false;
    readyFreshReplyBeforeStop = false;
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
    opts?: { cleanExit?: boolean; hasInitialPromptArg?: boolean; agySubmission?: AgySubmissionCommit },
  ): AgentTurnTransition {
    const prevAgent = agentId;
    if (prevAgent === nextAgentId) return unchanged();
    stagedAgySteer = null;
    if (stagedAgy && (prevAgent !== null || stagedAgy.originAgent !== null || stagedAgy.agent !== nextAgentId)) {
      cancelAgySubmission();
    }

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
      sawRenderedWorkingSinceSubmit = adoptAgySubmission(opts.agySubmission, false, "launch");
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
  function acknowledgeInitialPromptLaunch(expectedAgentId: CliAgentId, evidence?: AgySubmissionCommit): AgentTurnTransition {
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
    sawRenderedWorkingSinceSubmit = adoptAgySubmission(evidence, true, "launch");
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
    // A parse can invalidate a pre-write field observation, but cannot prove completion.
    if (isAgyAgent(agentId)) agyDraftRevision += 1;
  }

  /**
   * Record a slash command (e.g. `/help`, `/model`, `/compact`) without eagerly flipping to Working.
   * Local commands stay Idle; model-invoking commands promote when verified work evidence arrives.
   */
  function onSlashCommand(evidence?: AgySubmissionCommit): AgentTurnTransition {
    breakChooserDisplay();
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    incarnationHadLifecycleActivity = true;
    pendingSlashActionAt = now();
    if (isAgyAgent(agentId)) {
      const steerSlash = evidence ? consumeAgySteer(evidence, "slash") : null;
      const hasFreshReadySubmission = Boolean(
        !steerSlash && ((evidence?.token && stagedAgy?.token === evidence.token) || (!evidence && agyReady)),
      );
      const isSeparateMidTurnSlash =
        turnActive &&
        status === "working" &&
        !interruptedByUser &&
        !hasFreshReadySubmission &&
        Boolean(steerSlash || (!evidence && sawWorkingDuringTurn && (activeAgy.turn || activeTurnKey !== null)));
      if (isSeparateMidTurnSlash) {
        return unchanged();
      }
      clearAgyTurn();
      if (adoptAgySubmission(evidence, true, "slash")) {
        promotePendingSlashIfRecent(now());
        sawWorkingDuringTurn = true;
        sawRenderedWorkingSinceSubmit = true;
        return applyState({
          status: "working", reason: "Running", confirmedCompletion: false, turnActive: true,
          waitFingerprint: null, source: "lifecycle",
        });
      }
    }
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
    opts?: {
      isWaitResponse?: boolean;
      nextTurnKey?: string | null;
      agySubmission?: AgySubmissionCommit;
      midTurnFallback?: AgyAuthored | null;
      explicitMidTurnText?: boolean;
    },
  ): AgentTurnTransition {
    const t = now();
    const isWaitResponse = Boolean(opts?.isWaitResponse);
    const wasMidTurnWait =
      isWaitResponse &&
      (status === "needs_approval" || status === "needs_input") &&
      !waitingForSetupConsent;
    const steerCommit =
      nextSource === "lifecycle" && !wasMidTurnWait && opts?.agySubmission
        ? consumeAgySteer(opts.agySubmission, "prompt")
        : null;
    const hasFreshAgyReadyOrigin = Boolean(
      isAgyAgent(agentId) &&
        !steerCommit &&
        ((opts?.agySubmission?.token && stagedAgy?.token === opts.agySubmission.token) ||
          (!opts?.agySubmission && agyReady)),
    );
    // Reject unstaged later segments of a single multi-CR physical write (agySubmission.token === null
    // without an explicit mid-turn composer/programmatic text or staged steer).
    const isUnstagedLaterSegment = Boolean(
      opts?.agySubmission && opts.agySubmission.token === null && !opts.explicitMidTurnText,
    );
    const isMidTurnFollowUp =
      nextSource === "lifecycle" &&
      !wasMidTurnWait &&
      !isUnstagedLaterSegment &&
      turnActive &&
      status === "working" &&
      !interruptedByUser &&
      !waitingForSetupConsent &&
      !hasFreshAgyReadyOrigin &&
      Boolean(
        steerCommit ||
          (sawWorkingDuringTurn && (activeAgy.turn || activeTurnKey !== null)),
      );

    const wasWaiting = isWaitResponse || status === "needs_approval" || status === "needs_input" || status === "blocked";
    updateWaitSuppression(t, wasWaiting ? waitFingerprint : null, isWaitResponse, nextSource);

    let observedWork = false;
    if (isMidTurnFollowUp) {
      if (isAgyAgent(agentId)) {
        appendAgyMidTurnPrompt(steerCommit?.authored ?? opts?.midTurnFallback ?? null);
      }
      observedWork = sawRenderedWorkingSinceSubmit;
      prepPendingPostPrepWork = false;
    } else if (!wasMidTurnWait) {
      clearAgyTurn();
      observedWork = adoptAgySubmission(opts?.agySubmission);
      retireCurrentTurnKey();
      clearTurnBaselineAnchor();
      turnBaselineAnchor = lastIdleAnchor;
      lastIdleAnchor = null;
      sawWorkingDuringTurn = observedWork;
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
    sawRenderedWorkingSinceSubmit = observedWork;
    lastProviderWaitAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    pendingUnworkedAgyStop = false;
    readyFreshReplyBeforeStop = false;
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
    opts?: { isWaitResponse?: boolean; agySubmission?: AgySubmissionCommit; midTurnText?: string },
  ): AgentTurnTransition {
    const preClearDraft = acknowledgedDraft;
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    incarnationHadLifecycleActivity = true;
    if (opts?.isWaitResponse && waitingForSetupConsent) {
      updateWaitSuppression(now(), waitFingerprint, true);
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
    const explicitMidTurnText = Boolean(opts?.midTurnText?.trim());
    const midTurnFallback =
      explicitMidTurnText
        ? hashAgyAuthoredLines(opts!.midTurnText!.split("\n"))
        : preClearDraft &&
            !preClearDraft.uncertainEdit &&
            !preClearDraft.unretained &&
            preClearDraft.lines.some((line) => line.trim())
          ? hashAgyAuthoredLines(preClearDraft.lines)
          : null;
    return startDeliberateWork("lifecycle", {
      isWaitResponse: Boolean(opts?.isWaitResponse),
      agySubmission: opts?.agySubmission,
      midTurnFallback,
      explicitMidTurnText,
    });
  }

  function onInterrupt(): AgentTurnTransition {
    clearAcknowledgedDraft();
    if (!agentId) return unchanged();
    interruptedByUser = true;
    clearAgyTurn();
    clearAgyReady();
    cancelAgySubmission();
    releaseAgyScrollIfUnused();
    incarnationHadLifecycleActivity = true;
    pendingSlashActionAt = 0;
    pendingStopObserved = false;
    pendingStopCorrelated = false;
    pendingUnworkedAgyStop = false;
    readyFreshReplyBeforeStop = false;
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
    updateWaitSuppression(now(), waitFingerprint, true);
    return unchanged();
  }

  function breakChooserDisplay(): void {
    if (chooserDisplay !== null) chooserDisplay = "broken";
  }

  function checkChooserDraftScope(scope: Pick<AgyPreparationScope, "sessionId" | "generation">): void {
    if (chooserDisplay && chooserDisplay !== "broken" && (chooserDisplay.scope.sessionId !== scope.sessionId ||
        chooserDisplay.scope.generation !== scope.generation)) breakChooserDisplay();
  }

  function updateWaitSuppression(
    t: number, fingerprint: string | null, sameResponse: boolean, nextSource: AgentTurnSource = "lifecycle",
  ): void {
    if (nextSource !== "lifecycle") chooserDisplay = null;
    if (chooserDisplay === "broken") return;
    if (chooserDisplay?.phase === "response") {
      const responseState = (source === "screen" && status === "needs_input") ||
        (source === "lifecycle" && (status === "working" || status === "unknown"));
      if (!sameResponse || !responseState || chooserDisplay.occurrence !== occurrenceId || t >= suppressedWaitUntil) {
        breakChooserDisplay();
      }
      // Repeated input does not start another window for this display.
      return;
    }
    if (!fingerprint) {
      chooserDisplay = null;
      return;
    }
    suppressedWaitFingerprint = fingerprint;
    suppressedWaitUntil = t + POST_WAIT_RESPONSE_SUPPRESS_MS;
    if (chooserDisplay && status === "needs_input" && source === "screen" && chooserDisplay.occurrence === occurrenceId) {
      chooserDisplay.phase = "response";
    } else {
      breakChooserDisplay();
    }
  }

  function compareChooserDisplay(
    prepared: PreparedLiveScreenAnalysis,
    terminal: XtermTerminalLike,
    retiringDraft: AcknowledgedDraftRef | null,
    t: number,
  ): "same" | "changed" | "stale" | undefined {
    const { screen } = prepared;
    const previous = chooserDisplay;
    const scope = activeAgy.scope;
    const buffer = terminal.buffer.active;
    if (screen.bufferType !== "normal" || buffer.type !== "normal" || screen.baseY !== buffer.baseY ||
        screen.rows !== terminal.rows || screen.cols !== terminal.cols) {
      breakChooserDisplay();
      return previous ? "changed" : undefined;
    }

    if (previous && previous !== "broken" && previous.terminal === terminal && previous.baseY === buffer.baseY &&
        previous.rows === screen.rows && previous.cols === screen.cols && previous.occurrence === occurrenceId &&
        (!scope || sameAgyScope(previous.scope, scope))) {
      const current = readAgyMenuDisplay(prepared, previous);
      if (current) {
        const same = current.matchesPrevious === true;
        if (previous.phase === "response" && same && t < suppressedWaitUntil) return "stale";
        const changed = !same || previous.phase === "response";
        chooserDisplay = { ...previous, ...current, phase: "active" };
        return changed ? "changed" : "same";
      }
    }

    chooserDisplay = null;
    if (scope?.sessionId && retiringDraft?.sessionId === scope.sessionId && retiringDraft.generation === scope.generation) {
      const current = readAgyMenuDisplay(prepared);
      if (current) chooserDisplay = {
        ...current, scope: { ...scope }, terminal, baseY: buffer.baseY, cols: screen.cols,
        rows: screen.rows, phase: "active", occurrence: occurrenceId,
      };
    }
    return previous ? "changed" : undefined;
  }

  function applyWaitState(
    nextStatus: "needs_approval" | "needs_input" | "blocked",
    nextReason: string | null,
    nextFingerprint: string,
    nextSource: AgentTurnSource,
    opts?: { isSetupConsent?: boolean; display?: "same" | "changed" | "stale" },
  ): AgentTurnTransition {
    const display = opts?.display;
    if (nextSource !== "screen") chooserDisplay = null;
    if (display === "stale") {
      return status === nextStatus && source === "screen" && (waitFingerprint !== nextFingerprint || reason !== nextReason)
        ? applyState({ status, reason: nextReason, confirmedCompletion, turnActive, waitFingerprint: nextFingerprint, source })
        : unchanged();
    }
    const t = now();
    if (
      display !== "changed" &&
      suppressedWaitFingerprint &&
      t < suppressedWaitUntil &&
      nextFingerprint === suppressedWaitFingerprint
    ) {
      return unchanged();
    }

    pendingStopObserved = false;
    pendingStopCorrelated = false;
    pendingUnworkedAgyStop = false;
    readyFreshReplyBeforeStop = false;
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

    if (status === nextStatus && (display === "same" || (display !== "changed" && waitFingerprint === nextFingerprint))) {
      waitingForSetupConsent = setupGate;
      if (reason === nextReason && source === nextSource && waitFingerprint === nextFingerprint) return unchanged();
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
        // track its key briefly so a later delayed unkeyed Stop cannot release a subsequent turn.
        addStaleCompletedBoundTurnKey(activeTurnKey, now());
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
    clearAgyTurn();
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
    pendingUnworkedAgyStop = false;
    readyFreshReplyBeforeStop = false;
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
        consumeFreshStaleBoundTurnKey(t)
      ) {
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
      if (consumeFreshStaleBoundTurnKey(t)) {
        return unchanged();
      }
      if (agentId !== "codex" && activeTurnKey !== null) {
        if (sawWorkingAfterProviderBind) {
          pendingStopObserved = true;
          pendingStopCorrelated = true;
          stopObservedAt = t;
          if (readyAfterWorkWhileBound) {
            return applyIdleOrCompletion("screen", true);
          }
        } else if (isAgyAgent(agentId)) {
          // Fast Agy turn or background pane whose working spinner cleared between screen
          // inspections: require a provably fresh reply (never an unchanged pre-submit composer).
          pendingUnworkedAgyStop = true;
          if (readyFreshReplyBeforeStop) {
            sawWorkingDuringTurn = true;
            sawWorkingAfterProviderBind = true;
            pendingStopObserved = true;
            pendingStopCorrelated = true;
            stopObservedAt = t;
            return applyIdleOrCompletion("screen", true);
          }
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
    if (!agentId && !stagedAgy) return unchanged();
    const t = now();
    const incomingTerminal = getLiveScreenTerminal(screen);
    syncAttachedTerminal(incomingTerminal);

    const activeDraft =
      acknowledgedDraft !== null && acknowledgedDraft.agentId === agentId && !isExactEmptyDraft(acknowledgedDraft)
        ? acknowledgedDraft
        : null;
    const liveAgy = isAgyAgent(agentId) && incomingTerminal !== null;
    const requiresAgyProof = isAgyAgent(agentId) && attachedTerminal !== null &&
      hasDeliberateAction && turnActive && !interruptedByUser;
    const pending = stagedAgy;
    const pendingSlashProof = pendingSlashActionAt > 0 && t - pendingSlashActionAt < SLASH_WORK_CORROBORATE_WINDOW_MS;
    const physical = incomingTerminal && (liveAgy || pending) ? createAgyRowReader(screen, incomingTerminal) : undefined;
    const prepared = (activeDraft && !activeDraft.screenMatchLost) || liveAgy || stagedAgy
      ? prepareAgyScreen(screen, agentId, {
        draft: activeDraft, scope: activeAgy.scope, term: incomingTerminal ?? undefined, physical,
        observe: !pending && (requiresAgyProof || pendingSlashProof),
      })
      : undefined;
    const agyRows = (liveAgy || stagedAgy) && prepared ? observeAgyTurnRows(prepared) : null;
    const clippedReady = Boolean(liveAgy && agyRows?.readyFooter &&
      (agyRows.readyTop === null || (activeDraft && activeDraft.lines.length > 1 && !prepared?.analysis.matchedAcknowledgedDraft)) &&
      agyReady?.marker && !agyReady.marker.isDisposed && agyReady.marker.line === agyReady.row &&
      agyReady.row < (screen.baseY ?? 0));
    if (!pending && clippedReady && incomingTerminal && physical && activeDraft &&
        recoverClippedAgyDraft(screen, incomingTerminal, activeDraft, physical, activeAgy.scope)) {
      breakChooserDisplay();
      if (agyRows && prepared) readAgyBoundary(agyRows, prepared, incomingTerminal, activeAgy, physical, false, agyReady?.row ?? -Infinity);
      activeDraft.hasMatchedScreen = true;
      if (agyDraftReceipt?.draft === activeDraft) agyDraftReceipt.seenRendered = true;
      return unchanged();
    }
    let prospectiveWait: ReturnType<typeof classifyLiveBottomWidget> = null;
    if (pending && pending.terminal === incomingTerminal && agyRows && physical && prepared) {
      readAgyBoundary(agyRows, prepared, incomingTerminal, activeAgy, physical, false, agyProspectiveFloor(pending.ownership));
      const owner = pending.ownership;
      const proof = readAgyBoundary(agyRows, prepared, incomingTerminal, owner, physical);
      const widget = classifyLiveBottomWidget(pending.agent, screen, prepared, {
        agyRows, agyTurn: proof?.boundary, agyTranscriptStart: owner.acquisition?.row,
      });
      if (widget?.status === "working" && !widget.isPreparationWork && !widget.isFooterOnlyWork) {
        if (proof?.commit(true)) pending.working = true;
        if (owner.acquisition?.sawWorking && !owner.acquisition.launchHash) pending.working = true;
      } else if (widget?.status === "idle" && agyRows.readyTop !== null) {
        proof?.commit(false);
      }
      // The staged render belongs to a possible new turn. Continue displaying independent
      // wait/error widgets, but do not use that render to change the acknowledged turn.
      if (!agentId || widget?.status === "working" || widget?.status === "idle" || !widget) {
        breakChooserDisplay();
        return unchanged();
      }
      prospectiveWait = widget;
    }
    if (!agentId) return unchanged();
    if (!pendingSlashProof && pendingSlashActionAt > 0 && !hasDeliberateAction) clearAgyTurn();
    const agyProof = !pending && (requiresAgyProof || pendingSlashProof) && agyRows && incomingTerminal && physical && prepared
      ? readAgyBoundary(agyRows, prepared, incomingTerminal, activeAgy, physical) : null;
    const hadDraftHint = Boolean(acknowledgedDraftScreenHint(activeDraft));
    const classified = prospectiveWait ?? classifyLiveBottomWidget(agentId, screen, prepared, {
      agyTurn: agyProof?.boundary, agyRows, agyTranscriptStart: activeAgy.acquisition?.row,
    });
    if (prepared) observeAgyDraftReceipt(prepared, agyRows, classified?.status);
    if (liveAgy && classified?.status !== "idle" && !clippedReady) clearAgyReady();
    if (activeDraft) {
      const matchedWrappedDraft = Boolean(
        liveAgy &&
        !activeDraft.screenMatchLost &&
        !activeDraft.uncertainEdit &&
        !activeDraft.unretained &&
        prepared &&
        agyRows?.readyTop != null &&
        agyRows.readyInput &&
        prepared.analysis.editableSpan &&
        prepared.analysis.menu === null &&
        !prepared.analysis.hasAmbiguousClippedMenu &&
        matchesWrappedAgyDraft(prepared.logicalEntries, prepared.analysis.editableSpan, activeDraft.lines),
      );
      if ((prepared?.analysis.matchedAcknowledgedDraft || matchedWrappedDraft) && !activeDraft.screenMatchLost) {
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
    const currentChooser = !pending && liveAgy && prepared?.analysis.menu && classified?.status === "needs_input" &&
      !classified.isSetupConsent;
    if (!currentChooser) breakChooserDisplay();
    if (!classified) return unchanged();

    if (classified.status === "working") {
      const substantiveWork = !classified.isPreparationWork && !classified.isFooterOnlyWork;
      const boundAgyFooterWork = Boolean(
        classified.isFooterOnlyWork &&
          isAgyAgent(agentId) &&
          activeTurnKey !== null &&
          turnActive &&
          hasDeliberateAction &&
          !interruptedByUser,
      );
      if (substantiveWork) agyProof?.commit(true);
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
      } else if (substantiveWork || boundAgyFooterWork) {
        if (substantiveWork && pendingStopObserved && t - stopObservedAt >= POST_STOP_CONTINUE_MS) {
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
      readyFreshReplyBeforeStop = false;
      suppressedWaitFingerprint = null;
      return applyState({
        status: "working",
        reason: classified.reason,
        confirmedCompletion: false,
        turnActive: substantiveWork || turnActive || hasDeliberateAction,
        waitFingerprint: null,
        source: "screen",
      });
    }

    if (
      classified.status === "needs_approval" ||
      classified.status === "needs_input" ||
      classified.status === "blocked"
    ) {
      const display = currentChooser && prepared && incomingTerminal ? compareChooserDisplay(
        prepared, incomingTerminal, hadDraftHint && activeDraft?.screenMatchLost ? activeDraft : null, t,
      ) : undefined;
      const result = applyWaitState(
        classified.status,
        classified.reason,
        classified.fingerprint ?? `screen:${classified.status}`,
        "screen",
        { isSetupConsent: classified.isSetupConsent, display },
      );
      if (chooserDisplay && chooserDisplay !== "broken" && chooserDisplay.phase === "active") {
        if (status === "needs_input" && source === "screen") chooserDisplay.occurrence = occurrenceId;
        else chooserDisplay = null;
      }
      return result;
    }

    // classified.status === "idle": ready bottom composer evidence.
    const completionEvidence = requiresAgyProof && (agyRows?.readyTop == null || !agyProof?.commit(false))
      ? null : classified.completionEvidence ?? null;
    if (liveAgy && !clippedReady) {
      const authored = prepared && agyRows ? readAgyAuthored(prepared, agyRows, activeDraft) : null;
      cacheAgyReady(agyRows, screen, incomingTerminal, physical ?? null, authored);
    }
    if (pendingSlashProof && !hasDeliberateAction && activeAgy.acquisition) return unchanged();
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

    if (
      hasDeliberateAction &&
      turnActive &&
      !interruptedByUser &&
      !pendingStopCorrelated &&
      isAgyAgent(agentId) &&
      activeTurnKey !== null &&
      agyRows?.readyTop != null &&
      !(agyProof?.boundary && (agyProof.boundary.hasRunningTool || !agyProof.boundary.canComplete))
    ) {
      const hasBoundFreshReply =
        hasFreshAnchoredResult ||
        isFreshAnchoredCompletion(
          classified.completionEvidence ?? null,
          turnBaselineAnchor,
          incomingTerminal,
        );
      if (hasBoundFreshReply) {
        if (pendingUnworkedAgyStop) {
          sawWorkingDuringTurn = true;
          sawWorkingAfterProviderBind = true;
          pendingStopObserved = true;
          pendingStopCorrelated = true;
          stopObservedAt = t;
        } else if (!sawWorkingAfterProviderBind) {
          readyFreshReplyBeforeStop = true;
        }
      }
    }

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
    clearAgyTurn();
    clearAcknowledgedDraft();
    clearTurnBaselineAnchor();
    clearIdleAnchor();
    detachTerminal();
    chooserDisplay = null;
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
    stageAgySubmission,
    cancelAgySubmission,
    hasStagedAgySubmission: () => stagedAgy !== null,
    readClippedAgyExpectedDraft,
    onRealSubmit,
    onInterrupt,
    onProviderEvent,
    onOscProgress,
    onOscNotification,
    onScreenSnapshot,
    prepareAcknowledgedScreen,
    prepareAgyDraftInput,
    canStartAgyDraftWithChunk: (data: string) => isRetainedExactAgyEdit(applyAcknowledgedDraftChunk(null, data, false, false)),
    retireAgyDraftReceipt,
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
