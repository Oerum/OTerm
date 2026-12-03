import type { IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";
import {
  prepareLiveScreenAnalysis,
  type LiveScreenSnapshot,
  type PreparedLiveScreenAnalysis,
} from "./agentBottomWidgetClassifier";
import {
  PICKER_CONTROL_HINT_RE,
  classifyWrappedExternalComponent,
  isCertifiedContextStatusWithRightLabel,
  isCertifiedPassiveStatusRow,
  isPassiveStatusBarContinuationLine,
  isStandaloneIdleComposerFooter,
  leadingSpaceCount,
  shouldBreakWrappedExternalFooterRow,
  type StructuralMenuRow,
} from "./agentStructuralMenu";
import { isAgentExitCommand } from "./terminalAgentMode";
import { rawIndexForStrippedIndex, stripAnsiForPrompt } from "./terminalPrompt";

const START_PROMPT_PREFIXES = [
  /^PS\s+[A-Za-z]:\\[^\r\n>]+>\s*/,
  /^[A-Za-z]:\\[^>\r\n]*>\s*/,
  /^(?:\/[\w.-]+)+>\s*/,
  /^[\w.-]+@[\w.-]+:(?:\/[\w.-]+)+[$#]\s*/,
] as const;

const START_PROMPTS = START_PROMPT_PREFIXES;
const MAX_PROMPT_PREFIX_LEN = 120;
const MUTED_PALETTE_MIN = 238;
const MUTED_PALETTE_MAX = 252;

/** Shell inline suggestions (fish/zsh/PSReadLine) often use dim, italic, or muted palette fg. */
export function isGhostSuggestionCell(cell: IBufferCell): boolean {
  const isDim = typeof cell.isDim === "function" && Boolean(cell.isDim());
  const isItalic = typeof cell.isItalic === "function" && Boolean(cell.isItalic());
  if (isDim || isItalic) return true;

  if (typeof cell.isFgPalette === "function" && cell.isFgPalette()) {
    const fg = typeof cell.getFgColor === "function" ? cell.getFgColor() : 0;
    if (fg >= MUTED_PALETTE_MIN && fg <= MUTED_PALETTE_MAX) return true;
  }
  return false;
}

function strippedPromptOffset(lineText: string): { stripped: string; trimOffset: number; trimmed: string } {
  const stripped = stripAnsiForPrompt(lineText);
  const trimmed = stripped.trimStart();
  return { stripped, trimOffset: stripped.length - trimmed.length, trimmed };
}

/** Column where typed command text starts on a prompt line (0-based buffer column). */
export function commandColumnOnLine(lineText: string, command: string): number {
  const { trimmed, trimOffset } = strippedPromptOffset(lineText);
  const cmd = command.trim();
  if (!cmd) return 0;

  let strippedIndex = trimOffset;
  const input = extractInputAfterPrompt(trimmed);
  if (input) {
    const inputStart = trimmed.length - input.length;
    const offsetInInput = input.indexOf(cmd);
    if (offsetInInput >= 0) {
      strippedIndex = trimOffset + inputStart + offsetInInput;
    }
  } else {
    const index = trimmed.indexOf(cmd);
    strippedIndex = index >= 0 ? trimOffset + index : trimOffset;
  }

  return rawIndexForStrippedIndex(lineText, strippedIndex);
}

/** Buffer column where typed input begins — works even before PTY echo catches up. */
export function commandInputStartColumn(lineText: string): number | null {
  const { trimmed, trimOffset } = strippedPromptOffset(lineText);

  for (const regex of START_PROMPT_PREFIXES) {
    const match = trimmed.match(regex);
    if (match) {
      return rawIndexForStrippedIndex(lineText, trimOffset + match[0].length);
    }
  }

  const cmdTail = trimmed.match(/^[A-Za-z]:\\[^>\r\n]*>/);
  if (cmdTail) {
    return rawIndexForStrippedIndex(lineText, trimOffset + cmdTail[0].length);
  }

  return null;
}

/** Column for live input: prefer echoed text, else anchor after the shell prompt. */
export function resolveActiveCommandColumn(lineText: string, command: string): number {
  const cmd = command.trim();
  if (!cmd) return 0;

  const stripped = stripAnsiForPrompt(lineText).trimStart();
  if (stripped.includes(cmd)) {
    return commandColumnOnLine(lineText, cmd);
  }

  return commandInputStartColumn(lineText) ?? 0;
}

/** Text after the shell prompt on the cursor row (or wrapped block). */
export function extractInputAfterPrompt(line: string): string {
  const stripped = stripAnsiForPrompt(line).trimStart();

  for (const regex of START_PROMPTS) {
    const match = stripped.match(regex);
    if (match) {
      return stripped.slice(match[0].length).trimEnd();
    }
  }

  const trimmed = stripped.trimEnd();
  for (let i = 0; i < Math.min(trimmed.length, MAX_PROMPT_PREFIX_LEN); i++) {
    const ch = trimmed[i];
    if (ch === ">") {
      return trimmed.slice(i + 1).trimStart();
    }
    if (ch === "$" || ch === "#") {
      if (i === trimmed.length - 1 || trimmed[i + 1] === " ") {
        return trimmed.slice(i + 1).trimStart();
      }
    }
  }

  return trimmed.trim();
}

function readLineToString(
  line: IBufferLine,
  endColumn: number,
  stopAtGhost: boolean,
): string {
  let raw = "";
  for (let x = 0; x < endColumn; x++) {
    const current = line.getCell(x);
    if (!current) break;
    if (stopAtGhost && isGhostSuggestionCell(current)) break;
    raw += current.getChars();
  }
  return raw;
}

export function readTerminalCurrentInput(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const cursorY = buffer.baseY + buffer.cursorY;

  let startY = cursorY;
  while (startY > 0) {
    const line = buffer.getLine(startY);
    if (!line || !line.isWrapped) {
      break;
    }
    startY--;
  }

  let endY = cursorY;
  while (true) {
    const next = buffer.getLine(endY + 1);
    if (!next || !next.isWrapped) {
      break;
    }
    endY++;
  }

  let raw = "";
  for (let y = startY; y <= endY; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    // Read the full logical command line (including text to the right of a mid-line cursor)
    // while still stopping before inline ghost suggestion cells on/after the cursor row.
    raw += readLineToString(line, line.length, y >= cursorY);
  }

  return extractInputAfterPrompt(raw);
}

/** Merge xterm buffer text with the local keystroke draft (echo can lag; shell can complete ahead). */
export function mergeTerminalDraftSources(fromBuffer: string, fromDraft: string): string {
  if (!fromBuffer) return fromDraft;
  if (!fromDraft) return fromBuffer;
  if (fromBuffer === fromDraft) return fromBuffer;
  if (fromBuffer.startsWith(fromDraft)) return fromBuffer;
  if (fromDraft.startsWith(fromBuffer)) return fromDraft;
  // When both sources diverge non-monotonically (e.g. mid-line edits, history recall, or
  // readline bindings), the rendered terminal buffer is authoritative over keystroke heuristics.
  return fromBuffer;
}

export function resolveTerminalDraftInput(
  terminal: Terminal | null,
  draftFallback: string,
): string {
  const fromBuffer = terminal ? readTerminalCurrentInput(terminal).trim() : "";
  const fromDraft = draftFallback.trim();
  return mergeTerminalDraftSources(fromBuffer, fromDraft);
}

/** Typed input only — ignores shell ghost suggestions that may inflate the buffer read. */
export function resolveTerminalAutocompleteInput(
  terminal: Terminal | null,
  draftFallback: string,
): string {
  const fromDraft = draftFallback.trim();
  if (fromDraft) return fromDraft;
  return terminal ? readTerminalCurrentInput(terminal).trim() : "";
}

const PROMPT_LINE_HINT =
  /PS\s+[A-Za-z]:\\|[A-Za-z]:\\[^>\r\n]*>|[\w.-]+@[\w.-]+:[^\r\n]+[$#]|(?:\/[\w.-]+)+>/;

const COMPOSER_BOX_RULE_RE = /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼]+$/;
const PROVIDER_COMPOSER_PROMPT_PREFIX_RE = /^[ ]*(?:[│┃][ ]*)?[❯›>](?:[ ]|$)/;
const COMPOSER_PLACEHOLDER_RE =
  /^(?:ask\s+(?:codex|claude|agy|gemini|copilot|anything)\b.*|type\s+a\s+message.*|send\s+a\s+message.*|message\s+(?:claude|codex|agy|gemini)\b.*|try\s+"[^"]+".*|plan\s+mode:\s+.*|enter\s+a\s+prompt.*)$/i;
const COMPOSER_SLASH_COMMAND_RE = /^\/[a-z0-9_-]+(?:\s|$)/i;
const BELOW_DISALLOWED_PROMPT_RE = /^\s*(?:[│┃]\s*)?[❯›>](?:\s|$)/;
const BELOW_DISALLOWED_BULLET_RE = /^\s*[•●◦]\s+\S/;
const PICKER_CANCEL_HINT_RE = /\besc\s+to\s+cancel\b/i;
const MAX_FOOTER_LINES_BELOW_COMPOSER = 4;
const MAX_LIVE_VIEWPORT_SCAN_ROWS = 500;

export type OpaqueAgentComposerInputKind = "empty" | "prompt" | "slash" | "exit" | "unknown";

export type LiveAgentFieldMatchState =
  | "empty"
  | "exact_expected"
  | "foreign_occupied"
  | "unverified";

export interface OpaqueAgentComposerInspection {
  kind: OpaqueAgentComposerInputKind;
  isPicker: boolean;
  /** True when a headerless scrolled-off tall numbered chooser sits at the viewport top. */
  ambiguousChooser?: boolean;
  /**
   * Same-operation field ownership verification against actual live rendered xterm cells.
   * Populated only when caller passes verification `options`.
   */
  fieldMatch?: LiveAgentFieldMatchState;
  /** Empty is complete enough to retire a previously acknowledged, potentially multiline edit. */
  hasCompleteEmptyField?: true;
  /** Previously acknowledged head and trailing hard blanks are physically visible. */
  hasAcknowledgedDraftAtBlankCaret?: true;
  /**
   * True when `fieldMatch` is `"foreign_occupied"` because the current live editor holds a strict
   * non-empty prefix of `options.expectedText` (e.g. mid-paint multi-chunk bracketed echo).
   * Never authorizes Enter on its own; lets bounded Codex echo observation wait for completion.
   */
  isPartialExpectedPrefix?: boolean;
  /**
   * Verified physical authored body and caret offset for deliberate insertion callers (e.g.
   * Explorer path insertion). Populated ONLY when `options.captureEditableBody === true` on a
   * confirmed editable field so passive/status inspections never retain user text.
   */
  verifiedEditableBody?: {
    text: string;
    caretOffset: number;
  };
  /**
   * Per-logical-line count of right-rail ASCII padding spaces on a closed box when
   * `captureEditableBody` is requested, allowing deliberate callers to reconcile non-opaque
   * post-caret acknowledged spaces up to physically available padding without guessing filler.
   */
  boxTrailingPaddingCounts?: readonly number[];
}

function isComposerBoxRule(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 4 && COMPOSER_BOX_RULE_RE.test(trimmed);
}

function isAnyBoxRuleSegment(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && COMPOSER_BOX_RULE_RE.test(trimmed);
}

function isMutedPlaceholderCell(cell: IBufferCell): boolean {
  if (isGhostSuggestionCell(cell)) return true;
  if (typeof cell.isFgPalette === "function" && cell.isFgPalette()) {
    const fg = typeof cell.getFgColor === "function" ? cell.getFgColor() : 0;
    // ANSI bright-black (\x1b[90m, palette 8) is commonly used for empty composer placeholders.
    if (fg === 8) return true;
  }
  return false;
}

function trimTrailingAsciiSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === " ") {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

function cellVisibleChars(cell: IBufferCell | undefined): string {
  if (!cell || cell.getWidth() === 0) return "";
  if (typeof cell.isInvisible === "function" && cell.isInvisible() !== 0) return "";
  return cell.getChars();
}

function findFrameRuleRightCornerCol(
  line: IBufferLine | undefined,
  leftCol: number,
  leftCorners: string,
  rightCorners: string,
): number | null {
  if (!line || leftCol < 0 || leftCol >= line.length) return null;
  const leftCh = cellVisibleChars(line.getCell(leftCol));
  if (!leftCh || !leftCorners.includes(leftCh)) return null;
  let rightCol: number | null = null;
  for (let x = leftCol + 1; x < line.length; x += 1) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const ch = cellVisibleChars(cell);
    if (rightCol === null) {
      if (ch && rightCorners.includes(ch)) {
        rightCol = x;
      } else if (!ch || !"─━═┬┴┼".includes(ch)) {
        return null;
      }
    } else if (ch && ch !== " ") {
      return null;
    }
  }
  return rightCol;
}

function findCorroboratedRightBorderCol(
  buffer: Terminal["buffer"]["active"],
  baseY: number,
  viewportScanEnd: number,
  readStartY: number,
  readEndY: number,
  leftBarCol: number,
  inputStartCol: number,
): number | null {
  if (leftBarCol < 0) return null;
  // Walk continuously along aligned `│`/`┃` frame edges within the bounded visible viewport;
  // stop immediately at the first corner, break, mismatch, or viewport edge.
  let topRow = -1;
  let topRightCol: number | null = null;
  for (let y = readStartY - 1; y >= baseY; y -= 1) {
    const line = buffer.getLine(y);
    const ch = cellVisibleChars(line?.getCell(leftBarCol));
    if (ch === "│" || ch === "┃") continue;
    topRightCol = findFrameRuleRightCornerCol(line, leftBarCol, "╭┌├", "╮┐┤");
    topRow = y;
    break;
  }
  if (topRightCol === null || topRightCol <= inputStartCol) return null;

  let bottomRow = -1;
  let bottomRightCol: number | null = null;
  for (let y = readEndY + 1; y <= viewportScanEnd; y += 1) {
    const line = buffer.getLine(y);
    const ch = cellVisibleChars(line?.getCell(leftBarCol));
    if (ch === "│" || ch === "┃") continue;
    bottomRightCol = findFrameRuleRightCornerCol(line, leftBarCol, "╰└├", "╯┘┤");
    bottomRow = y;
    break;
  }
  if (bottomRightCol !== topRightCol) return null;

  for (let y = topRow + 1; y < bottomRow; y += 1) {
    const line = buffer.getLine(y);
    const nextLine = y + 1 < bottomRow ? buffer.getLine(y + 1) : undefined;
    if (!line || line.isWrapped || nextLine?.isWrapped) continue;
    if (!hasConfirmedRightBorderAt(line, topRightCol)) return null;
  }
  return topRightCol;
}

function hasConfirmedRightBorderAt(line: IBufferLine, rightBorderCol: number): boolean {
  if (rightBorderCol < 0 || rightBorderCol >= line.length) return false;
  const borderCh = cellVisibleChars(line.getCell(rightBorderCol));
  if (borderCh !== "│" && borderCh !== "┃") return false;
  for (let x = rightBorderCol + 1; x < line.length; x += 1) {
    const ch = cellVisibleChars(line.getCell(x));
    if (ch && ch !== " ") return false;
  }
  return true;
}

function matchEditableComposerPrefix(
  lineText: string,
  allowShellPromptFallback = false,
): {
  prefixLength: number;
  indentCols: number;
  hasBoxBorder: boolean;
  boxBodyIndent: number;
  isProviderPrompt: boolean;
  hasSeparatorSpace: boolean;
} | null {
  // Only positive provider composer prompts (`›`, `❯`, `>`) may certify an agent editor for
  // automated writes (`wantFieldMatch`); generic shell prefixes are excluded whenever write
  // authority is inspected and kept only for legacy 1-arg passive Up-recall classification.
  const providerMatch = PROVIDER_COMPOSER_PROMPT_PREFIX_RE.exec(lineText);
  if (providerMatch) {
    const rawPrefix = providerMatch[0];
    const hasBoxBorder = /^[ ]*[│┃]/.test(rawPrefix);
    const hasSeparatorSpace = rawPrefix.endsWith(" ");
    const indentCols = hasSeparatorSpace ? rawPrefix.length : rawPrefix.length + 1;
    const barIdx = hasBoxBorder ? rawPrefix.search(/[│┃]/) : -1;
    return {
      prefixLength: rawPrefix.length,
      indentCols,
      hasBoxBorder,
      boxBodyIndent: hasBoxBorder && barIdx >= 0 ? indentCols - (barIdx + 1) : 0,
      isProviderPrompt: true,
      hasSeparatorSpace,
    };
  }
  if (!allowShellPromptFallback) return null;
  const leadingSpaces = leadingSpaceCount(lineText);
  const trimmedStart = lineText.slice(leadingSpaces);
  for (const regex of START_PROMPT_PREFIXES) {
    const match = regex.exec(trimmedStart);
    if (match) {
      const prefixLength = leadingSpaces + match[0].length;
      return {
        prefixLength,
        indentCols: prefixLength,
        hasBoxBorder: false,
        boxBodyIndent: 0,
        isProviderPrompt: false,
        hasSeparatorSpace: true,
      };
    }
  }
  return null;
}

interface ObservedLogicalLine {
  text: string;
  hasIndistinguishableTrailingAsciiPadding: boolean;
  trailingAsciiPaddingCount: number;
}

function readVisibleRowText(line: IBufferLine, preserveTrailingSpaces: boolean): string {
  if (typeof line.getCell !== "function") {
    return line.translateToString(!preserveTrailingSpaces);
  }
  let row = "";
  let pendingSpaces = "";
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x);
    if (!cell) {
      pendingSpaces += " ";
      continue;
    }
    const width = typeof cell.getWidth === "function" ? cell.getWidth() : 1;
    if (width === 0) continue;
    if (typeof cell.isInvisible === "function" && cell.isInvisible() !== 0) {
      row += pendingSpaces + " ".repeat(Math.max(1, width));
      pendingSpaces = "";
      continue;
    }
    const chars = cell.getChars();
    if (!chars) {
      pendingSpaces += " ";
      continue;
    }
    row += pendingSpaces + chars;
    pendingSpaces = "";
  }
  return preserveTrailingSpaces ? row : row.trimEnd();
}

function readVisibleViewportSnapshot(
  terminal: Terminal,
  baseY: number,
  viewportScanEnd: number,
  cursorAbsY: number,
): LiveScreenSnapshot {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  const wrappedLines: boolean[] = [];
  for (let y = baseY; y <= viewportScanEnd; y += 1) {
    const line = buffer.getLine(y);
    const nextLine = y < viewportScanEnd ? buffer.getLine(y + 1) : undefined;
    const willContinueWrapped = Boolean(nextLine?.isWrapped);
    lines.push(line ? readVisibleRowText(line, willContinueWrapped) : "");
    wrappedLines.push(Boolean(line?.isWrapped));
  }
  return {
    lines,
    wrappedLines,
    baseY,
    cursorY: Math.max(0, cursorAbsY - baseY),
    cursorX: Math.max(0, Math.floor(buffer.cursorX)),
    rows: Math.max(0, viewportScanEnd - baseY + 1),
    cols: Number.isFinite(terminal.cols) ? Math.max(0, Math.floor(terminal.cols)) : 0,
    bufferType: buffer.type,
  };
}

function inspectExplicitBlankRow(line: IBufferLine | undefined): {
  explicitLen: number;
  hasNonAsciiWhitespace: boolean;
  hasConcealed: boolean;
  isFullWidthStyledBgFill: boolean;
} {
  if (!line) {
    return {
      explicitLen: 0,
      hasNonAsciiWhitespace: false,
      hasConcealed: false,
      isFullWidthStyledBgFill: false,
    };
  }
  let explicitLen = 0;
  let hasNonAsciiWhitespace = false;
  let hasConcealed = false;
  let visibleCellCount = 0;
  let nonDefaultBgCount = 0;
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    visibleCellCount += 1;
    if (typeof cell.isBgDefault === "function" && !cell.isBgDefault()) {
      nonDefaultBgCount += 1;
    }
    if (typeof cell.isInvisible === "function" && cell.isInvisible() !== 0) {
      hasConcealed = true;
      explicitLen = x + 1;
      continue;
    }
    const chars = cell.getChars();
    if (chars.length > 0) {
      explicitLen = x + 1;
      if (chars !== " ") {
        hasNonAsciiWhitespace = true;
      }
    }
  }
  const isFullWidthStyledBgFill =
    visibleCellCount > 0 &&
    explicitLen >= line.length &&
    nonDefaultBgCount === visibleCellCount &&
    !hasNonAsciiWhitespace &&
    !hasConcealed;
  return { explicitLen, hasNonAsciiWhitespace, hasConcealed, isFullWidthStyledBgFill };
}

/**
 * Inspect ONLY the current live editable composer row(s) anchored at `buffer.active.cursorY`
 * within the live viewport (`baseY .. baseY + rows - 1`) when local draft tracking is opaque
 * (e.g. provider history recall via Up/Down or Readline bindings).
 *
 * Returns a transient non-content classification so private recalled text is never retained,
 * transmitted, or synthesized; rejects scrollback, old transcript/quoted rows, blank prompts,
 * dim/muted or known placeholders, picker selectors, and ambiguous alternate-screen editors.
 */
export function inspectOpaqueAgentComposerDetail(
  terminal: Terminal,
  prepared?: PreparedLiveScreenAnalysis,
  options?: {
    expectedText?: string | null;
    allowFreeTextQuestionField?: boolean;
    captureEditableBody?: boolean;
    priorEditedDraftLines?: readonly string[];
    deletionOnlyDraftLines?: readonly string[];
    acknowledgedDraftAtCaret?: {
      lines: readonly string[];
      cursorLine: number;
      cursorCol: number;
      exactCaret: boolean;
    } | null;
  },
): OpaqueAgentComposerInspection {
  const wantFieldMatch = options !== undefined;
  const allowFreeTextQuestionField = Boolean(options?.allowFreeTextQuestionField);
  const captureEditableBody = Boolean(options?.captureEditableBody);
  const expectedLines =
    typeof options?.expectedText === "string" && options.expectedText.length > 0
      ? options.expectedText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")
      : null;

  let hasAcknowledgedDraftAtBlankCaret = false;
  const finish = (
    detail: OpaqueAgentComposerInspection,
    fieldMatch: LiveAgentFieldMatchState,
  ): OpaqueAgentComposerInspection => wantFieldMatch
    ? { ...detail, fieldMatch, ...(hasAcknowledgedDraftAtBlankCaret ? { hasAcknowledgedDraftAtBlankCaret: true } : {}) }
    : detail;

  const buffer = terminal.buffer.active;
  const rows = Number.isFinite(terminal.rows) ? Math.floor(terminal.rows) : 0;
  if (rows <= 0 || buffer.cursorY < 0 || buffer.cursorY >= rows) {
    return finish({ kind: "unknown", isPicker: false }, "unverified");
  }

  const baseY = Math.max(0, Math.floor(buffer.baseY));
  const cursorAbsY = baseY + Math.floor(buffer.cursorY);
  const viewportEndY = Math.min(buffer.length - 1, baseY + rows - 1);
  if (cursorAbsY < baseY || cursorAbsY > viewportEndY) {
    return finish({ kind: "unknown", isPicker: false }, "unverified");
  }

  // Share the caller's single fresh rendered live-viewport snapshot and structural menu analysis
  // (e.g. from `captureXtermLiveBottomScreen` + `prepareLiveScreenAnalysis`) so status and editor
  // agree identically on concealed text, wrapped rules, tall 12–20+ menus, and multiline drafts.
  const viewportScanEnd = Math.min(viewportEndY, baseY + MAX_LIVE_VIEWPORT_SCAN_ROWS - 1);
  const preparedScreen =
    prepared ??
    prepareLiveScreenAnalysis(
      readVisibleViewportSnapshot(terminal, baseY, viewportScanEnd, cursorAbsY),
    );
  const preparedBaseY =
    typeof preparedScreen.screen.baseY === "number" && Number.isFinite(preparedScreen.screen.baseY)
      ? Math.max(0, Math.floor(preparedScreen.screen.baseY))
      : baseY;
  const renderedLineAt = (absY: number): string => {
    const relY = absY - preparedBaseY;
    return relY >= 0 && relY < preparedScreen.screen.lines.length
      ? preparedScreen.screen.lines[relY]!
      : "";
  };

  // The caret can sit on an unboxed trailing blank beyond the structurally recognized body.
  // Propose the exact visible prompt head and hard blank cells for the same bottom-field scan.
  let acknowledgedBlankSpan: { start: number; end: number } | null = null;
  const acknowledged = options?.acknowledgedDraftAtCaret;
  if (
    acknowledged?.exactCaret && acknowledged.cursorLine > 0 &&
    acknowledged.cursorLine < acknowledged.lines.length &&
    acknowledged.lines.slice(1).every((line) => !line.trim())
  ) {
    const headY = cursorAbsY - acknowledged.cursorLine;
    const endY = headY + acknowledged.lines.length - 1;
    const headLine = headY >= baseY ? buffer.getLine(headY) : undefined;
    const headText = headLine && !headLine.isWrapped ? readVisibleRowText(headLine, true) : "";
    const prefix = matchEditableComposerPrefix(headText, false);
    const caretLine = acknowledged.lines[acknowledged.cursorLine]!;
    const leadingCaretCells = caretLine.slice(0, acknowledged.cursorCol);
    if (headLine && prefix?.isProviderPrompt && !prefix.hasBoxBorder &&
      !inspectExplicitBlankRow(headLine).hasConcealed && endY <= viewportScanEnd &&
      (caretLine.length === 0
        ? acknowledged.cursorCol === 0 && buffer.cursorX <= prefix.indentCols
        : /^[ \u00a0]*$/.test(leadingCaretCells) && buffer.cursorX === prefix.indentCols + acknowledged.cursorCol) &&
      headText.slice(prefix.prefixLength) === acknowledged.lines[0]) {
      acknowledgedBlankSpan = { start: headY, end: endY };
      for (let y = headY + 1; y <= endY; y += 1) {
        const line = buffer.getLine(y);
        const expected = acknowledged.lines[y - headY]!;
        const blank = inspectExplicitBlankRow(line);
        if (!line || line.isWrapped || renderedLineAt(y).trim() || blank.hasConcealed ||
          (expected.length > 0
            ? readVisibleRowText(line, true) !== " ".repeat(prefix.indentCols) + expected
            : blank.hasNonAsciiWhitespace || blank.explicitLen > prefix.indentCols)) {
          acknowledgedBlankSpan = null;
          break;
        }
      }
    }
  }

  // Stay strictly within the cursor's own wrapped logical line inside [baseY, viewportEndY].
  let startY = cursorAbsY;
  while (startY > baseY) {
    const line = buffer.getLine(startY);
    if (!line || !line.isWrapped) break;
    if (isAnyBoxRuleSegment(renderedLineAt(startY - 1))) break;
    startY -= 1;
  }

  let endY = cursorAbsY;
  while (endY < viewportEndY) {
    const next = buffer.getLine(endY + 1);
    if (!next || !next.isWrapped) break;
    if (isAnyBoxRuleSegment(renderedLineAt(endY + 1))) break;
    endY += 1;
  }

  const cursorRelY = cursorAbsY - preparedBaseY;
  const logicalMenuRows = preparedScreen.logicalEntries;
  const {
    editableSpan,
    menu: structuralMenu,
    hasAmbiguousClippedMenu,
  } = preparedScreen.analysis;
  if (
    structuralMenu &&
    cursorRelY >= logicalMenuRows[structuralMenu.startIdx]!.startRawIdx &&
    cursorRelY <= logicalMenuRows[structuralMenu.endIdx]!.endRawIdx + 1
  ) {
    return finish({ kind: "empty", isPicker: true }, "unverified");
  }
  const withAmbiguous = (
    detail: OpaqueAgentComposerInspection,
  ): OpaqueAgentComposerInspection =>
    hasAmbiguousClippedMenu ? { ...detail, ambiguousChooser: true } : detail;

  let composerStartY =
    editableSpan?.isMultiline
      ? Math.min(startY, preparedBaseY + logicalMenuRows[editableSpan.startIdx]!.startRawIdx)
      : startY;
  let composerEndY =
    editableSpan?.isMultiline
      ? Math.max(endY, preparedBaseY + logicalMenuRows[editableSpan.endIdx]!.endRawIdx)
      : endY;
  if (acknowledgedBlankSpan && !allowFreeTextQuestionField) {
    composerStartY = Math.min(composerStartY, acknowledgedBlankSpan.start);
    composerEndY = Math.max(composerEndY, acknowledgedBlankSpan.end);
  }
  let extendedBlankContinuation = false;
  let hasLowerFieldBoundary = false;
  let hasStandaloneFooter = false;
  let hasPossibleContinuation = false;
  const canBeEditedDraft = (row: string) => {
    const lines = options?.deletionOnlyDraftLines;
    if (!lines) return true;
    // A destructive edit can join old rows and discard characters. It cannot create a new
    // passive status row containing characters unrelated to the complete, previously owned body.
    const text = row.trim();
    let matched = 0;
    for (const line of lines) {
      for (let i = 0; i < line.length && matched < text.length; i += 1) {
        if (line.charCodeAt(i) === text.charCodeAt(matched)) matched += 1;
      }
      if (matched === text.length) return true;
    }
    return false;
  };

  if (allowFreeTextQuestionField) {
    if (!editableSpan || structuralMenu !== null || hasAmbiguousClippedMenu) {
      return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
    }
    composerStartY = preparedBaseY + logicalMenuRows[editableSpan.startIdx]!.startRawIdx;
    composerEndY = preparedBaseY + logicalMenuRows[editableSpan.endIdx]!.endRawIdx;
    if (
      composerStartY < baseY ||
      composerEndY > viewportEndY ||
      cursorAbsY < composerStartY ||
      cursorAbsY > composerEndY
    ) {
      return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
    }
  } else {
    // Include contiguous unboxed continuation rows below an earlier-row caret that contain
    // explicit written whitespace cells (e.g. blank row 1 + authored spaces on row 2), while
    // leaving genuinely empty rows and full-width styled background padding strips outside.
    const peekFirstLine = buffer.getLine(composerStartY);
    if (peekFirstLine) {
      const peekFirstText = renderedLineAt(composerStartY);
      const peekLeadingRule =
        peekFirstLine.isWrapped &&
        composerStartY > baseY &&
        isAnyBoxRuleSegment(renderedLineAt(composerStartY - 1))
          ? /^([─━═]+)/.exec(peekFirstText)?.[1] ?? ""
          : "";
      const peekMatchText = peekLeadingRule
        ? peekFirstText.slice(peekLeadingRule.length)
        : peekFirstText;
      const peekPrefix = matchEditableComposerPrefix(peekMatchText, !wantFieldMatch);
      if (peekPrefix && !peekPrefix.hasBoxBorder) {
        const effectiveIndent = peekLeadingRule.length + peekPrefix.indentCols;
        let trailingBlankEndY = composerEndY;
        for (let y = composerEndY + 1; y <= viewportEndY; y += 1) {
          const candidateLine = buffer.getLine(y);
          if (!candidateLine || candidateLine.isWrapped) break;
          if (renderedLineAt(y).trim().length > 0) break;
          const blankInfo = inspectExplicitBlankRow(candidateLine);
          if (blankInfo.isFullWidthStyledBgFill) break;
          if (
            blankInfo.explicitLen >= effectiveIndent ||
            blankInfo.hasNonAsciiWhitespace ||
            blankInfo.hasConcealed
          ) {
            trailingBlankEndY = y;
            continue;
          }
          break;
        }
        if (trailingBlankEndY > composerEndY) {
          composerEndY = trailingBlankEndY;
          extendedBlankContinuation = true;
        }
      }
    }

    // Field geometry is derived strictly from the shared panel analysis (`editableSpan` and the
    // cursor's wrapped line) independently of `expectedText`. Verify the cursor sits inside the
    // bottom live composer (not scrolled into an old transcript row) and that only recognized
    // composer chrome/footers appear below `composerEndY`.
    let nonBlankBelow = 0;
    const hasBoxRuleAbove =
      composerStartY > baseY && isComposerBoxRule(renderedLineAt(composerStartY - 1));
    let hasBoxRuleBelow = false;
    let hasFooterOrRuleAnchor = hasBoxRuleAbove;
    let lastPassiveStatusRow: StructuralMenuRow | null = null;
    let passiveContinuationDepth = 0;
    for (let y = composerEndY + 1; y <= viewportEndY; y += 1) {
      const rowStartY = y;
      let text = renderedLineAt(y);
      if (!isAnyBoxRuleSegment(text)) {
        let externalKind = classifyWrappedExternalComponent(text);
        let wrappedRows = 1;
        while (y < viewportEndY && buffer.getLine(y + 1)?.isWrapped) {
          const nextText = renderedLineAt(y + 1);
          if (isAnyBoxRuleSegment(nextText)) break;
          const nextAfterText = y + 2 <= viewportEndY ? renderedLineAt(y + 2) : null;
          if (
            externalKind !== "none" &&
            shouldBreakWrappedExternalFooterRow(externalKind, nextText, nextAfterText)
          ) {
            break;
          }
          y += 1;
          text += nextText;
          wrappedRows += 1;
          if (externalKind === "none" && wrappedRows === 2) {
            externalKind = classifyWrappedExternalComponent(text);
          }
        }
      }
      if (!text.trim()) {
        lastPassiveStatusRow = null;
        passiveContinuationDepth = 0;
        continue;
      }
      nonBlankBelow += 1;
      if (nonBlankBelow > MAX_FOOTER_LINES_BELOW_COMPOSER) {
        return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
      }
      if (isAnyBoxRuleSegment(text)) {
        lastPassiveStatusRow = null;
        passiveContinuationDepth = 0;
        if (isComposerBoxRule(text)) {
          hasFooterOrRuleAnchor = true;
          hasBoxRuleBelow = true;
          hasLowerFieldBoundary = true;
        }
        continue;
      }
      if (PICKER_CONTROL_HINT_RE.test(text)) {
        return finish({ kind: "empty", isPicker: true }, "unverified");
      }
      if (PICKER_CANCEL_HINT_RE.test(text) && !(hasBoxRuleAbove && hasBoxRuleBelow)) {
        return finish({ kind: "empty", isPicker: true }, "unverified");
      }
      if (
        BELOW_DISALLOWED_PROMPT_RE.test(text) ||
        BELOW_DISALLOWED_BULLET_RE.test(text) ||
        START_PROMPT_PREFIXES.some((re) => re.test(text.trimStart()))
      ) {
        return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
      }
      const currMenuRow: StructuralMenuRow = {
        startRawIdx: rowStartY - preparedBaseY,
        endRawIdx: y - preparedBaseY,
        startsWrapped: false,
        text,
      };
      if (isCertifiedPassiveStatusRow(text)) {
        hasPossibleContinuation ||= canBeEditedDraft(text);
        if (isCertifiedContextStatusWithRightLabel(text)) {
          let hasTrailingIdleFooter = false;
          for (
            let scanY = y + 1;
            scanY <= viewportEndY && scanY <= y + MAX_FOOTER_LINES_BELOW_COMPOSER;
            scanY += 1
          ) {
            const scanText = renderedLineAt(scanY);
            if (!scanText.trim()) continue;
            if (isStandaloneIdleComposerFooter(scanText)) {
              hasTrailingIdleFooter = true;
              break;
            }
            if (
              isAnyBoxRuleSegment(scanText) ||
              BELOW_DISALLOWED_PROMPT_RE.test(scanText) ||
              BELOW_DISALLOWED_BULLET_RE.test(scanText)
            ) {
              break;
            }
          }
          if (!hasTrailingIdleFooter) {
            lastPassiveStatusRow = null;
            passiveContinuationDepth = 0;
            if (wantFieldMatch) {
              return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
            }
            continue;
          }
        }
        hasFooterOrRuleAnchor = true;
        lastPassiveStatusRow = currMenuRow;
        passiveContinuationDepth = 1;
        continue;
      }
      if (isStandaloneIdleComposerFooter(text)) {
        if (hasStandaloneFooter || options?.priorEditedDraftLines?.some((line) => line.trim() === text.trim())) {
          hasPossibleContinuation = true;
        }
        hasStandaloneFooter = true;
        lastPassiveStatusRow = null;
        passiveContinuationDepth = 0;
        hasFooterOrRuleAnchor = true;
        hasLowerFieldBoundary = true;
        continue;
      }
      const nextRawText = y < viewportEndY ? renderedLineAt(y + 1) : "";
      const nextMenuRow: StructuralMenuRow | null = nextRawText.trim()
        ? {
            startRawIdx: y + 1 - preparedBaseY,
            endRawIdx: y + 1 - preparedBaseY,
            startsWrapped: Boolean(buffer.getLine(y + 1)?.isWrapped),
            text: nextRawText,
          }
        : null;
      if (
        lastPassiveStatusRow &&
        passiveContinuationDepth <= 2 &&
        isPassiveStatusBarContinuationLine(
          lastPassiveStatusRow,
          currMenuRow,
          passiveContinuationDepth > 1,
          nextMenuRow,
        )
      ) {
        hasFooterOrRuleAnchor = true;
        lastPassiveStatusRow = currMenuRow;
        passiveContinuationDepth += 1;
        continue;
      }
      lastPassiveStatusRow = null;
      passiveContinuationDepth = 0;
      if (wantFieldMatch) {
        return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
      }
    }

    if (buffer.type === "alternate" && !hasFooterOrRuleAnchor) {
      return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
    }
  }

  const readStartY =
    allowFreeTextQuestionField || editableSpan?.isMultiline || acknowledgedBlankSpan ? composerStartY : startY;
  const readEndY =
    allowFreeTextQuestionField || editableSpan?.isMultiline || extendedBlankContinuation || acknowledgedBlankSpan
      ? composerEndY
      : endY;
  if (wantFieldMatch && (cursorAbsY < readStartY || cursorAbsY > readEndY)) {
    return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
  }
  const firstLine = buffer.getLine(readStartY);
  if (!firstLine) return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");

  const firstLineText = renderedLineAt(readStartY);
  const leadingWrappedRule =
    firstLine.isWrapped && readStartY > baseY && isAnyBoxRuleSegment(renderedLineAt(readStartY - 1))
      ? /^([─━═]+)/.exec(firstLineText)?.[1] ?? ""
      : "";
  const prefixMatchText = leadingWrappedRule
    ? firstLineText.slice(leadingWrappedRule.length)
    : firstLineText;
  const matchedPrefix = matchEditableComposerPrefix(prefixMatchText, !wantFieldMatch);
  if (!matchedPrefix) return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
  const prefix = {
    prefixLength: leadingWrappedRule.length + matchedPrefix.prefixLength,
    indentCols: leadingWrappedRule.length + matchedPrefix.indentCols,
    hasBoxBorder: matchedPrefix.hasBoxBorder,
    boxBodyIndent: matchedPrefix.boxBodyIndent,
  };

  // Locate exact cell column right after the matched editable prompt prefix.
  let prefixChars = 0;
  let inputStartCol = 0;
  while (inputStartCol < firstLine.length && prefixChars < prefix.prefixLength) {
    const cell = firstLine.getCell(inputStartCol);
    if (!cell) break;
    const width = cell.getWidth();
    if (width > 0) {
      if (typeof cell.isInvisible === "function" && cell.isInvisible() !== 0) {
        prefixChars += Math.max(1, width);
      } else {
        const chars = cell.getChars();
        prefixChars += chars.length > 0 ? chars.length : 1;
      }
    }
    inputStartCol += 1;
  }
  while (inputStartCol < firstLine.length && firstLine.getCell(inputStartCol)?.getWidth() === 0) {
    inputStartCol += 1;
  }

  // When `renderedLineAt` trimmed trailing ASCII spaces on an empty or whitespace-only prompt row
  // (e.g. `› ` or `›   `), inspect the single physical cell directly after the prompt glyph so we
  // consume at most ONE provider ASCII separator space without swallowing authored spaces or NBSP.
  if (matchedPrefix.isProviderPrompt && !matchedPrefix.hasSeparatorSpace && inputStartCol < firstLine.length) {
    const sepCell = firstLine.getCell(inputStartCol);
    const sepInvisible =
      sepCell && typeof sepCell.isInvisible === "function" && sepCell.isInvisible() !== 0;
    const sepChars = sepCell && sepCell.getWidth() > 0 && !sepInvisible ? sepCell.getChars() : "";
    if (sepChars === " ") {
      inputStartCol += 1;
    } else if (
      sepChars === "" &&
      cursorAbsY === readStartY &&
      buffer.cursorX === inputStartCol + 1
    ) {
      inputStartCol += 1;
    }
  }

  if (wantFieldMatch && cursorAbsY === readStartY && buffer.cursorX < inputStartCol) {
    return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
  }

  // Only recognize and strip a right box border (`│`/`┃`) at an exact column corroborated by
  // matching top and bottom frame corners (`╭─╮`/`╰─╯`, `┌─┐`/`└─┘`, or `├─┤`); any other `│`/`┃`
  // inside a left-only or accent frame is preserved as a literal user character.
  let corroboratedRightBorderCol: number | null = null;
  let hasClosedSingleRowBox = false;
  if (prefix.hasBoxBorder) {
    let leftBarCol = -1;
    for (let x = 0; x < inputStartCol && x < firstLine.length; x += 1) {
      const ch = cellVisibleChars(firstLine.getCell(x));
      if (ch === "│" || ch === "┃") {
        leftBarCol = x;
        break;
      }
    }
    corroboratedRightBorderCol = findCorroboratedRightBorderCol(
      buffer,
      baseY,
      viewportScanEnd,
      readStartY,
      readEndY,
      leftBarCol,
      inputStartCol,
    );
    hasClosedSingleRowBox =
      corroboratedRightBorderCol !== null && readStartY === readEndY &&
      findFrameRuleRightCornerCol(buffer.getLine(readStartY - 1), leftBarCol, "╭┌├", "╮┐┤") === corroboratedRightBorderCol &&
      findFrameRuleRightCornerCol(buffer.getLine(readEndY + 1), leftBarCol, "╰└├", "╯┘┤") === corroboratedRightBorderCol;
  }

  // Read only non-ghost, non-invisible editable cells after the prompt prefix, simultaneously
  // building exact physical logical lines (distinguishing explicit written space/NBSP cells from
  // unused xterm cells, preserving soft wraps and hard blank rows, flagging painted box-edge
  // filler only at a corroborated right border, and verifying any ghost/placeholder suffix remains
  // uniformly muted to EOL) when same-operation field verification is requested.
  let rawEditable = "";
  let inGhostOnLogicalLine = false;
  let hasNonSpaceCell = false;
  let allNonSpaceMuted = true;
  let hasConcealedEditableCell = false;
  let hasUnmutedTailAfterGhost = false;
  const logicalLines: ObservedLogicalLine[] = [];
  let continuationIndentValid = true;
  let caretLogicalLineIdx = -1;
  let caretCharInLogicalLine = 0;
  for (let y = readStartY; y <= readEndY; y += 1) {
    const line = buffer.getLine(y);
    if (!line) {
      inGhostOnLogicalLine = false;
      if (wantFieldMatch && y > readStartY) {
        logicalLines.push({
          text: "",
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        });
      }
      continue;
    }
    const isWrappedContinuation = y > readStartY && Boolean(line.isWrapped);
    if (!isWrappedContinuation) {
      inGhostOnLogicalLine = false;
    } else if (inGhostOnLogicalLine && !wantFieldMatch) {
      continue;
    }
    const startCol = y === readStartY ? inputStartCol : 0;
    const nextLine = y < readEndY ? buffer.getLine(y + 1) : undefined;
    const willContinueWrapped = Boolean(nextLine?.isWrapped);
    const hasRowRightBorder =
      corroboratedRightBorderCol !== null &&
      !willContinueWrapped &&
      hasConfirmedRightBorderAt(line, corroboratedRightBorderCol);
    const rowScanEndCol = hasRowRightBorder ? corroboratedRightBorderCol! : line.length;
    if (wantFieldMatch && y === cursorAbsY) {
      if (corroboratedRightBorderCol !== null && !willContinueWrapped) {
        if (buffer.cursorX >= corroboratedRightBorderCol) {
          return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
        }
      } else if (buffer.cursorX > line.length) {
        return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
      }
      if (y > readStartY && !isWrappedContinuation) {
        if (prefix.hasBoxBorder) {
          let rowLeftBarCol = -1;
          for (let lx = 0; lx < rowScanEndCol; lx += 1) {
            const lch = cellVisibleChars(line.getCell(lx));
            if (lch === "│" || lch === "┃") {
              rowLeftBarCol = lx;
              break;
            }
            if (lch && lch !== " ") break;
          }
          const minBoxBodyCol = rowLeftBarCol + 1 + Math.max(1, prefix.boxBodyIndent);
          if (rowLeftBarCol === -1 || buffer.cursorX < minBoxBodyCol) {
            return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
          }
        } else if (buffer.cursorX < prefix.indentCols && !acknowledgedBlankSpan) {
          return finish(withAmbiguous({ kind: "unknown", isPicker: false }), "unverified");
        }
      }
    }
    let rowExplicit = "";
    let pendingUnusedSpaces = "";
    let unmutedTailAfterGhost = "";
    let pendingUnusedTailSpaces = "";
    let rawRowCaretOffset: number | null = null;
    for (let x = startCol; x < rowScanEndCol; x += 1) {
      if (wantFieldMatch && y === cursorAbsY && x === buffer.cursorX && rawRowCaretOffset === null) {
        rawRowCaretOffset = rowExplicit.length + pendingUnusedSpaces.length;
      }
      const cell = line.getCell(x);
      if (!cell) {
        if (inGhostOnLogicalLine) {
          pendingUnusedTailSpaces += " ";
        } else {
          pendingUnusedSpaces += " ";
        }
        continue;
      }
      if (cell.getWidth() === 0) continue;
      if (typeof cell.isInvisible === "function" && cell.isInvisible() !== 0) {
        hasConcealedEditableCell = true;
        continue;
      }
      if (inGhostOnLogicalLine) {
        const tailChars = cell.getChars();
        if (!tailChars) {
          pendingUnusedTailSpaces += " ";
          continue;
        }
        if (isMutedPlaceholderCell(cell)) {
          pendingUnusedTailSpaces = "";
          continue;
        }
        unmutedTailAfterGhost += pendingUnusedTailSpaces + tailChars;
        pendingUnusedTailSpaces = "";
        continue;
      }
      const isGhostAtOrAfterCursor =
        (y === cursorAbsY && x >= buffer.cursorX) ||
        (y > cursorAbsY && isWrappedContinuation);
      if (isGhostAtOrAfterCursor && isGhostSuggestionCell(cell)) {
        inGhostOnLogicalLine = true;
        if (!wantFieldMatch) {
          break;
        }
        continue;
      }
      const chars = cell.getChars();
      const ch = chars.length > 0 ? chars : " ";
      if (ch.trim().length > 0) {
        hasNonSpaceCell = true;
        if (!isMutedPlaceholderCell(cell)) {
          allNonSpaceMuted = false;
        }
      }
      rawEditable += ch;
      if (wantFieldMatch) {
        if (!chars) {
          pendingUnusedSpaces += " ";
        } else {
          rowExplicit += pendingUnusedSpaces + chars;
          pendingUnusedSpaces = "";
        }
      }
    }
    if (!wantFieldMatch) continue;
    if (wantFieldMatch && y === cursorAbsY && rawRowCaretOffset === null) {
      rawRowCaretOffset = rowExplicit.length;
    }
    if (unmutedTailAfterGhost.length > 0) {
      const remainingTail = hasRowRightBorder
        ? trimTrailingAsciiSpaces(unmutedTailAfterGhost)
        : unmutedTailAfterGhost;
      if (remainingTail.length > 0) {
        hasUnmutedTailAfterGhost = true;
      }
    }
    if (willContinueWrapped && !inGhostOnLogicalLine && pendingUnusedSpaces.length > 0) {
      const nextStartsWide = nextLine?.getCell(0)?.getWidth() === 2;
      if (!(pendingUnusedSpaces.length === 1 && nextStartsWide)) {
        rowExplicit += pendingUnusedSpaces;
      }
    }
    const trimBoxRowPadding = (
      raw: string,
      minPreservedLen = 0,
    ): {
      body: string;
      hasIndistinguishableTrailingAsciiPadding: boolean;
      trailingAsciiPaddingCount: number;
    } => {
      if (!hasRowRightBorder) {
        return {
          body: raw,
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        };
      }
      const trimmed = trimTrailingAsciiSpaces(raw);
      const clampedMin = Math.max(0, Math.min(raw.length, minPreservedLen));
      const preservedEnd = Math.max(trimmed.length, clampedMin);
      const body = preservedEnd === raw.length ? raw : raw.slice(0, preservedEnd);
      const trailingAsciiPaddingCount = raw.length - body.length;
      return {
        body,
        hasIndistinguishableTrailingAsciiPadding: trailingAsciiPaddingCount > 0,
        trailingAsciiPaddingCount,
      };
    };
    if (y === readStartY) {
      const caretMinLen = y === cursorAbsY && rawRowCaretOffset !== null ? rawRowCaretOffset : 0;
      const stripped = trimBoxRowPadding(rowExplicit, caretMinLen);
      logicalLines.push({
        text: stripped.body,
        hasIndistinguishableTrailingAsciiPadding: stripped.hasIndistinguishableTrailingAsciiPadding,
        trailingAsciiPaddingCount: stripped.trailingAsciiPaddingCount,
      });
      if (captureEditableBody && y === cursorAbsY) {
        caretLogicalLineIdx = logicalLines.length - 1;
        caretCharInLogicalLine = Math.max(0, Math.min(stripped.body.length, rawRowCaretOffset ?? stripped.body.length));
      }
    } else if (isWrappedContinuation && logicalLines.length > 0) {
      const last = logicalLines[logicalLines.length - 1]!;
      const prevLen = last.text.length;
      const caretMinLen = y === cursorAbsY && rawRowCaretOffset !== null ? rawRowCaretOffset : 0;
      const stripped = trimBoxRowPadding(rowExplicit, caretMinLen);
      last.text += stripped.body;
      last.hasIndistinguishableTrailingAsciiPadding = stripped.hasIndistinguishableTrailingAsciiPadding;
      last.trailingAsciiPaddingCount = stripped.trailingAsciiPaddingCount;
      if (captureEditableBody && y === cursorAbsY) {
        caretLogicalLineIdx = logicalLines.length - 1;
        caretCharInLogicalLine = Math.max(
          0,
          Math.min(last.text.length, prevLen + (rawRowCaretOffset ?? stripped.body.length)),
        );
      }
    } else if (prefix.hasBoxBorder) {
      const leftMatch = /^[ ]*[│┃]/.exec(rowExplicit);
      if (!leftMatch) {
        continuationIndentValid = false;
        logicalLines.push({
          text: rowExplicit,
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        });
      } else {
        const afterLeft = rowExplicit.slice(leftMatch[0].length);
        const boxMargin = Math.max(1, prefix.boxBodyIndent);
        const caretMinLen =
          y === cursorAbsY && rawRowCaretOffset !== null
            ? Math.max(0, rawRowCaretOffset - leftMatch[0].length)
            : 0;
        const stripped = trimBoxRowPadding(afterLeft, caretMinLen);
        const strippedLeadingSpaces = leadingSpaceCount(stripped.body);
        if (
          stripped.body.length === 0 ||
          (strippedLeadingSpaces === stripped.body.length && stripped.body.length <= boxMargin)
        ) {
          const unusedAfterMargin = Math.max(0, afterLeft.length - Math.max(stripped.body.length, boxMargin));
          logicalLines.push({
            text: "",
            hasIndistinguishableTrailingAsciiPadding: stripped.hasIndistinguishableTrailingAsciiPadding,
            trailingAsciiPaddingCount: hasRowRightBorder ? unusedAfterMargin : 0,
          });
          if (captureEditableBody && y === cursorAbsY) {
            caretLogicalLineIdx = logicalLines.length - 1;
            caretCharInLogicalLine = 0;
          }
        } else {
          if (strippedLeadingSpaces < boxMargin) {
            continuationIndentValid = false;
            logicalLines.push({
              text: stripped.body,
              hasIndistinguishableTrailingAsciiPadding: stripped.hasIndistinguishableTrailingAsciiPadding,
              trailingAsciiPaddingCount: stripped.trailingAsciiPaddingCount,
            });
          } else {
            const lineBody = stripped.body.slice(boxMargin);
            logicalLines.push({
              text: lineBody,
              hasIndistinguishableTrailingAsciiPadding: stripped.hasIndistinguishableTrailingAsciiPadding,
              trailingAsciiPaddingCount: stripped.trailingAsciiPaddingCount,
            });
            if (captureEditableBody && y === cursorAbsY) {
              caretLogicalLineIdx = logicalLines.length - 1;
              caretCharInLogicalLine = Math.max(
                0,
                Math.min(
                  lineBody.length,
                  (rawRowCaretOffset ?? rowExplicit.length) - (leftMatch[0].length + boxMargin),
                ),
              );
            }
          }
        }
      }
    } else {
      const leadingAscii = leadingSpaceCount(rowExplicit);
      if (rowExplicit.length === 0 || (leadingAscii === rowExplicit.length && rowExplicit.length <= prefix.indentCols)) {
        logicalLines.push({
          text: "",
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        });
        if (captureEditableBody && y === cursorAbsY) {
          caretLogicalLineIdx = logicalLines.length - 1;
          caretCharInLogicalLine = 0;
        }
      } else if (leadingAscii < prefix.indentCols) {
        continuationIndentValid = false;
        logicalLines.push({
          text: rowExplicit,
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        });
      } else {
        const lineBody = rowExplicit.slice(prefix.indentCols);
        logicalLines.push({
          text: lineBody,
          hasIndistinguishableTrailingAsciiPadding: false,
          trailingAsciiPaddingCount: 0,
        });
        if (captureEditableBody && y === cursorAbsY) {
          caretLogicalLineIdx = logicalLines.length - 1;
          caretCharInLogicalLine = Math.max(
            0,
            Math.min(lineBody.length, (rawRowCaretOffset ?? rowExplicit.length) - prefix.indentCols),
          );
        }
      }
    }
  }

  const buildVerifiedEditableBody = (
    fieldMatch: LiveAgentFieldMatchState,
  ): { text: string; caretOffset: number } | undefined => {
    if (!captureEditableBody || fieldMatch === "unverified") return undefined;
    if (fieldMatch === "empty") return { text: "", caretOffset: 0 };
    if (!continuationIndentValid || hasUnmutedTailAfterGhost || logicalLines.length === 0) {
      return undefined;
    }
    const text = logicalLines.map((l) => l.text).join("\n");
    if (caretLogicalLineIdx < 0 || caretLogicalLineIdx >= logicalLines.length) {
      return { text, caretOffset: text.length };
    }
    let offset = 0;
    for (let idx = 0; idx < caretLogicalLineIdx; idx += 1) {
      offset += logicalLines[idx]!.text.length + 1;
    }
    offset += Math.max(
      0,
      Math.min(logicalLines[caretLogicalLineIdx]!.text.length, caretCharInLogicalLine),
    );
    return { text, caretOffset: offset };
  };

  const buildBoxTrailingPaddingCounts = (
    verifiedEditableBody: { text: string; caretOffset: number } | undefined,
  ): readonly number[] | undefined => {
    if (
      !captureEditableBody ||
      !verifiedEditableBody ||
      !logicalLines.some((l) => l.trailingAsciiPaddingCount > 0)
    ) {
      return undefined;
    }
    return logicalLines.map((l) => l.trailingAsciiPaddingCount);
  };

  const cursorAtExactInputStart = cursorAbsY === readStartY && buffer.cursorX === inputStartCol;
  const cursorAtInputStart = cursorAbsY === readStartY && buffer.cursorX <= inputStartCol;
  const isSingleLogicalRow = !editableSpan?.isMultiline && readEndY === endY;
  hasAcknowledgedDraftAtBlankCaret = Boolean(acknowledgedBlankSpan &&
    readStartY === acknowledgedBlankSpan.start && readEndY === acknowledgedBlankSpan.end &&
    hasLowerFieldBoundary && !hasPossibleContinuation && !hasAmbiguousClippedMenu &&
    !hasConcealedEditableCell && continuationIndentValid && !hasUnmutedTailAfterGhost);
  const hasCompleteEmptyField =
    hasClosedSingleRowBox ||
    (!prefix.hasBoxBorder && hasLowerFieldBoundary && !hasPossibleContinuation &&
      viewportEndY === viewportScanEnd && readEndY < viewportScanEnd &&
      (readStartY > baseY || !firstLine.isWrapped));
  const emptyFieldBoundary = (match: LiveAgentFieldMatchState) =>
    wantFieldMatch && match === "empty" && hasCompleteEmptyField ? { hasCompleteEmptyField: true as const } : {};

  const editable = rawEditable.trim();
  if (!editable) {
    let emptyFieldMatch: LiveAgentFieldMatchState = "unverified";
    if (!hasAmbiguousClippedMenu && !hasConcealedEditableCell && wantFieldMatch) {
      const hasAnyExplicitBody = logicalLines.some((l) => l.text.length > 0);
      if (hasAnyExplicitBody || hasUnmutedTailAfterGhost) {
        emptyFieldMatch = "foreign_occupied";
      } else if (
        continuationIndentValid &&
        logicalLines.length === 1 &&
        cursorAtExactInputStart
      ) {
        emptyFieldMatch = "empty";
      } else {
        emptyFieldMatch = "unverified";
      }
    }
    const resolvedEmptyMatch: LiveAgentFieldMatchState =
      hasAmbiguousClippedMenu || hasConcealedEditableCell ? "unverified" : emptyFieldMatch;
    const verifiedEditableBody = buildVerifiedEditableBody(resolvedEmptyMatch);
    const boxTrailingPaddingCounts = buildBoxTrailingPaddingCounts(verifiedEditableBody);
    return finish(
      verifiedEditableBody
        ? {
            kind: "empty",
            isPicker: false,
            verifiedEditableBody,
            ...emptyFieldBoundary(resolvedEmptyMatch),
            ...(boxTrailingPaddingCounts ? { boxTrailingPaddingCounts } : {}),
          }
        : { kind: "empty", isPicker: false, ...emptyFieldBoundary(resolvedEmptyMatch) },
      resolvedEmptyMatch,
    );
  }

  const startsWithAuthoredBlank =
    wantFieldMatch &&
    logicalLines.length > 0 &&
    (logicalLines[0]!.text.startsWith(" ") || logicalLines[0]!.text.startsWith("\u00a0"));

  const isStyledPlaceholder = hasNonSpaceCell && allNonSpaceMuted && !hasUnmutedTailAfterGhost;
  const isPhrasePlaceholder = COMPOSER_PLACEHOLDER_RE.test(editable);

  if (
    cursorAtInputStart &&
    isSingleLogicalRow &&
    !startsWithAuthoredBlank &&
    (isStyledPlaceholder || (!wantFieldMatch && isPhrasePlaceholder))
  ) {
    const resolvedPlaceholderMatch: LiveAgentFieldMatchState =
      hasAmbiguousClippedMenu || hasConcealedEditableCell ? "unverified" : "empty";
    const verifiedEditableBody = buildVerifiedEditableBody(resolvedPlaceholderMatch);
    return finish(
      verifiedEditableBody
        ? { kind: "empty", isPicker: false, verifiedEditableBody, ...emptyFieldBoundary(resolvedPlaceholderMatch) }
        : { kind: "empty", isPicker: false, ...emptyFieldBoundary(resolvedPlaceholderMatch) },
      resolvedPlaceholderMatch,
    );
  }

  let computedFieldMatch: LiveAgentFieldMatchState = "foreign_occupied";
  let isPartialExpectedPrefix = false;
  if (hasAmbiguousClippedMenu || hasConcealedEditableCell) {
    computedFieldMatch = "unverified";
  } else if (
    wantFieldMatch &&
    expectedLines !== null &&
    continuationIndentValid &&
    !hasUnmutedTailAfterGhost
  ) {
    if (logicalLines.length === expectedLines.length) {
      let allExact = true;
      let unverifiedDueToBoxPadding = false;
      for (let idx = 0; idx < expectedLines.length; idx += 1) {
        const obs = logicalLines[idx]!;
        const exp = expectedLines[idx]!;
        if (obs.hasIndistinguishableTrailingAsciiPadding && exp.endsWith(" ")) {
          if (trimTrailingAsciiSpaces(exp) === trimTrailingAsciiSpaces(obs.text)) {
            unverifiedDueToBoxPadding = true;
          }
          allExact = false;
          break;
        }
        if (obs.text !== exp) {
          allExact = false;
          break;
        }
      }
      if (allExact) {
        computedFieldMatch = "exact_expected";
      } else if (unverifiedDueToBoxPadding) {
        computedFieldMatch = "unverified";
      }
    }
    if (
      computedFieldMatch === "foreign_occupied" &&
      logicalLines.length >= 1 &&
      logicalLines.length <= expectedLines.length
    ) {
      let prefixMatches = true;
      for (let idx = 0; idx < logicalLines.length - 1; idx += 1) {
        if (logicalLines[idx]!.text !== expectedLines[idx]!) {
          prefixMatches = false;
          break;
        }
      }
      if (prefixMatches) {
        const lastIdx = logicalLines.length - 1;
        const obsLast = logicalLines[lastIdx]!.text;
        const expLast = expectedLines[lastIdx]!;
        if (
          obsLast.length > 0 &&
          expLast.startsWith(obsLast) &&
          (logicalLines.length < expectedLines.length || obsLast.length < expLast.length)
        ) {
          isPartialExpectedPrefix = true;
        }
      }
    }
  }

  const verifiedEditableBody = buildVerifiedEditableBody(computedFieldMatch);
  const boxTrailingPaddingCounts = buildBoxTrailingPaddingCounts(verifiedEditableBody);
  const attachExtras = (base: OpaqueAgentComposerInspection): OpaqueAgentComposerInspection => {
    let detail = withAmbiguous(base);
    if (isPartialExpectedPrefix) {
      detail = { ...detail, isPartialExpectedPrefix: true };
    }
    if (verifiedEditableBody) {
      detail = { ...detail, verifiedEditableBody };
    }
    if (boxTrailingPaddingCounts) {
      detail = { ...detail, boxTrailingPaddingCounts };
    }
    return detail;
  };

  if (isAgentExitCommand(editable)) {
    return finish(attachExtras({ kind: "exit", isPicker: false }), computedFieldMatch);
  }
  if (COMPOSER_SLASH_COMMAND_RE.test(editable)) {
    return finish(attachExtras({ kind: "slash", isPicker: false }), computedFieldMatch);
  }
  return finish(attachExtras({ kind: "prompt", isPicker: false }), computedFieldMatch);
}

const CODEX_ECHO_OBSERVATION_TIMEOUT_MS = 1500;
const CODEX_ECHO_POLL_INTERVAL_MS = 40;

export type CodexEchoObservationDecision =
  | { state: "ready" }
  | { state: "wait" }
  | { state: "abort"; reason: string };

/**
 * Bounded, cancellable observation waiting for Codex to consume and visibly render an already-ACKed
 * bracketed payload into the exact current editable field before automatic Enter.
 *
 * Inspects immediately (zero wait when echo is already rendered), then re-evaluates synchronously
 * on every xterm `onWriteParsed` update plus a short invalidation check interval until positive
 * same-operation ownership is confirmed, an abort condition fires, or the bounded timeout expires.
 */
export function waitForObservedCodexPayloadEcho(
  terminal: Terminal | null,
  evaluate: () => CodexEchoObservationDecision,
  timeoutMs = CODEX_ECHO_OBSERVATION_TIMEOUT_MS,
): Promise<void> {
  const initial = evaluate();
  if (initial.state === "ready") return Promise.resolve();
  if (initial.state === "abort") return Promise.reject(new Error(initial.reason));

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let parsedDisposable: { dispose: () => void } | null = null;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (parsedDisposable) {
        parsedDisposable.dispose();
        parsedDisposable = null;
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    };

    const settle = (ok: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (ok) {
        resolve();
      } else {
        reject(new Error(reason ?? "Finish the current terminal prompt before sending."));
      }
    };

    const checkNow = () => {
      if (settled) return;
      let decision: CodexEchoObservationDecision;
      try {
        decision = evaluate();
      } catch (err) {
        settle(false, err instanceof Error ? err.message : String(err));
        return;
      }
      if (decision.state === "ready") {
        settle(true);
      } else if (decision.state === "abort") {
        settle(false, decision.reason);
      }
    };

    if (terminal && typeof terminal.onWriteParsed === "function") {
      parsedDisposable = terminal.onWriteParsed(() => {
        checkNow();
      });
    }
    pollTimer = setInterval(checkNow, CODEX_ECHO_POLL_INTERVAL_MS);
    deadlineTimer = setTimeout(() => {
      checkNow();
      if (!settled) {
        settle(
          false,
          "Timed out waiting for Codex to display the input before pressing Enter.",
        );
      }
    }, Math.max(0, timeoutMs));

    checkNow();
  });
}

export function inspectOpaqueAgentComposerInput(
  terminal: Terminal,
  prepared?: PreparedLiveScreenAnalysis,
): OpaqueAgentComposerInputKind {
  return inspectOpaqueAgentComposerDetail(terminal, prepared).kind;
}

/** Infer the most recent command block from scrollback when keystroke capture missed it. */
export function inferLastCommandBlock(
  terminal: Terminal,
  promptLine?: number,
): { command: string; commandLine: number; endLine: number } | null {
  const buffer = terminal.buffer.active;
  const cursorLine = promptLine ?? buffer.baseY + buffer.cursorY;

  let endLine = cursorLine - 1;
  while (endLine >= 0) {
    const text = buffer.getLine(endLine)?.translateToString(true) ?? "";
    if (text.trim()) break;
    endLine -= 1;
  }
  if (endLine < 0) return null;

  for (let line = endLine; line >= Math.max(0, endLine - 200); line -= 1) {
    const raw = buffer.getLine(line)?.translateToString(false) ?? "";
    const command = extractInputAfterPrompt(raw);
    if (!command) continue;
    const plain = stripAnsiForPrompt(raw);
    if (!PROMPT_LINE_HINT.test(plain)) continue;
    return { command, commandLine: line, endLine };
  }

  return null;
}
