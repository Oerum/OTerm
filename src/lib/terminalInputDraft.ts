import { stripAnsiForPrompt } from "./terminalPrompt";

const BACKSPACE = new Set(["\x7f", "\b"]);
const WORD_DELETE = "\x17";
const LINE_CLEAR = "\x15";
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const CSI_SEQ_RE = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;
const SS3_SEQ_RE = /^\x1bO[0-9;]*[A-Za-z]/;
const CSI_UP_RE = /^\x1b\[(?:1;[2-9])?A$/;
const CSI_DOWN_RE = /^\x1b\[(?:1;[2-9])?B$/;
const MAX_RECORDABLE_COMMAND_LEN = 200;

export interface TerminalDraftCursorState {
  cursor: number;
  navigated: boolean;
  opaque: boolean;
}

export interface TerminalDraftOpaqueEvent {
  /** End index inside `data` of the last opaque/history control consumed, or -1 if none. */
  lastOpaqueEnd: number;
  /** True if any consumed opaque control was a history-replacement sequence. */
  historyReplaced: boolean;
}

export type HorizontalNavAction =
  | "left"
  | "right"
  | "home"
  | "end"
  | "word_left"
  | "word_right";

export type HorizontalEditAction =
  | "backspace"
  | "delete_forward"
  | "delete_word_backward"
  | "delete_word_forward"
  | "kill_to_end"
  | "kill_to_start";

export type HorizontalLineAction = HorizontalNavAction | HorizontalEditAction;

export interface HorizontalLineBuffer {
  before: string;
  after: string;
}

export type TerminalInputToken =
  | { kind: HorizontalNavAction }
  | { kind: HorizontalEditAction; isCtrlD?: boolean }
  | { kind: "text"; text: string; inBracketedPaste: boolean }
  | { kind: "newline"; alt: boolean; inBracketedPaste: boolean; carriageReturn: boolean; endIndex: number }
  | { kind: "up" | "down"; modified: boolean; endIndex: number }
  | { kind: "clear" }
  | { kind: "opaque"; isHistory: boolean; endIndex: number }
  | { kind: "unknown_escape"; endIndex: number };

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapCursorToCodePointBoundary(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(pos)));
  if (
    clamped > 0 &&
    clamped < text.length &&
    isHighSurrogate(text.charCodeAt(clamped - 1)) &&
    isLowSurrogate(text.charCodeAt(clamped))
  ) {
    return clamped - 1;
  }
  return clamped;
}

function prevCodePointBoundary(text: string, cursor: number): number {
  const pos = snapCursorToCodePointBoundary(text, cursor);
  if (pos <= 0) return 0;
  if (
    pos >= 2 &&
    isHighSurrogate(text.charCodeAt(pos - 2)) &&
    isLowSurrogate(text.charCodeAt(pos - 1))
  ) {
    return pos - 2;
  }
  return pos - 1;
}

function nextCodePointBoundary(text: string, cursor: number): number {
  const pos = snapCursorToCodePointBoundary(text, cursor);
  if (pos >= text.length) return text.length;
  if (
    pos + 1 < text.length &&
    isHighSurrogate(text.charCodeAt(pos)) &&
    isLowSurrogate(text.charCodeAt(pos + 1))
  ) {
    return pos + 2;
  }
  return pos + 1;
}

type GraphemeSegmenter = {
  segment(text: string): {
    containing(index: number): { index: number; segment: string } | undefined;
  };
};

let graphemeSegmenter: GraphemeSegmenter | null | undefined;

/** An ordinary ASCII pair forms a boundary without examining the rest of the line. */
function hasSimpleGraphemeEdge(text: string, start: boolean, caret = start ? 0 : text.length): boolean {
  if (start ? caret === text.length : caret === 0) return true;
  const index = start ? caret : caret - 1;
  const outer = text.charCodeAt(index);
  const inner = text.charCodeAt(start ? caret + 1 : caret - 2);
  return outer >= 0x20 && outer <= 0x7e &&
    (Number.isNaN(inner) || (inner >= 0x20 && inner <= 0x7e));
}

function graphemeAt(text: string, start: boolean) {
  if (hasSimpleGraphemeEdge(text, start)) return;
  if (graphemeSegmenter === undefined) {
    const Segmenter = (Intl as typeof Intl & {
      Segmenter?: new (locale?: string, options?: { granularity: "grapheme" }) => GraphemeSegmenter;
    }).Segmenter;
    graphemeSegmenter = Segmenter ? new Segmenter(undefined, { granularity: "grapheme" }) : null;
  }
  return graphemeSegmenter?.segment(text).containing(start ? 0 : text.length - 1);
}

export function needsCodexDeletionConfirmation(text: string, start: boolean, removed: number): boolean {
  if (hasSimpleGraphemeEdge(text, start)) return false;
  const scalar = start ? nextCodePointBoundary(text, 0) : text.length - prevCodePointBoundary(text, text.length);
  return removed !== scalar || graphemeSegmenter === null;
}

function prevWordStart(text: string, cursor: number): number {
  let i = snapCursorToCodePointBoundary(text, cursor);
  while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) {
    i = prevCodePointBoundary(text, i);
  }
  while (i > 0 && text[i - 1] !== " " && text[i - 1] !== "\t") {
    i = prevCodePointBoundary(text, i);
  }
  return i;
}

function nextWordEnd(text: string, cursor: number): number {
  let i = snapCursorToCodePointBoundary(text, cursor);
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    i = nextCodePointBoundary(text, i);
  }
  while (i < text.length && text[i] !== " " && text[i] !== "\t") {
    i = nextCodePointBoundary(text, i);
  }
  return i;
}

/**
 * Shared single-line horizontal navigation/edit primitive operating on a split `(before, after)`
 * buffer at UTF-16 code-point boundaries. Returns `true` if handled within the line, or `false`
 * when at a line boundary (`before` empty on backward ops, `after` empty on forward ops) so 2D
 * multiline consumers can join or cross adjacent lines without duplicating intra-line logic.
 */
export function applyHorizontalLineEdit(
  buf: HorizontalLineBuffer,
  action: HorizontalLineAction,
  codexText = false,
): boolean {
  const previous = (thaiBackspace = false) => {
    const end = buf.before.length;
    if (codexText && !(thaiBackspace && /[\u0e31\u0e34-\u0e3a\u0e47-\u0e4e]$/.test(buf.before))) {
      const grapheme = graphemeAt(buf.before, false);
      if (grapheme) return grapheme.index;
    }
    return prevCodePointBoundary(buf.before, end);
  };
  const next = () =>
    (codexText ? graphemeAt(buf.after, true)?.segment.length : undefined) ??
    nextCodePointBoundary(buf.after, 0);
  switch (action) {
    case "left": {
      if (buf.before.length === 0) return false;
      const prev = previous();
      buf.after = buf.before.slice(prev) + buf.after;
      buf.before = buf.before.slice(0, prev);
      return true;
    }
    case "right": {
      if (buf.after.length === 0) return false;
      const boundary = next();
      buf.before += buf.after.slice(0, boundary);
      buf.after = buf.after.slice(boundary);
      return true;
    }
    case "home":
      if (buf.before.length > 0) {
        buf.after = buf.before + buf.after;
        buf.before = "";
      }
      return true;
    case "end":
      if (buf.after.length > 0) {
        buf.before += buf.after;
        buf.after = "";
      }
      return true;
    case "word_left": {
      if (buf.before.length === 0) return false;
      const start = prevWordStart(buf.before, buf.before.length);
      buf.after = buf.before.slice(start) + buf.after;
      buf.before = buf.before.slice(0, start);
      return true;
    }
    case "word_right": {
      if (buf.after.length === 0) return false;
      const end = nextWordEnd(buf.after, 0);
      buf.before += buf.after.slice(0, end);
      buf.after = buf.after.slice(end);
      return true;
    }
    case "backspace":
      if (buf.before.length === 0) return false;
      buf.before = buf.before.slice(0, previous(true));
      return true;
    case "delete_forward":
      if (buf.after.length === 0) return false;
      buf.after = buf.after.slice(next());
      return true;
    case "delete_word_backward":
      if (buf.before.length === 0) return false;
      buf.before = buf.before.slice(0, prevWordStart(buf.before, buf.before.length));
      return true;
    case "delete_word_forward":
      if (buf.after.length === 0) return false;
      buf.after = buf.after.slice(nextWordEnd(buf.after, 0));
      return true;
    case "kill_to_end":
      buf.after = "";
      return true;
    case "kill_to_start":
      buf.before = "";
      return true;
  }
}

export function mayEditAgentDraft(
  data: string,
  draft?: { lines: readonly string[]; exactCaret: boolean; cursorCol: number; uncertainEdit: boolean; unretained?: unknown } | null,
  pendingEdit = false,
): { mayReplace: boolean; mayAddText: boolean; observesEdit: boolean; movesCaretOnly: boolean } | null {
  const captureMotion = !!draft && Boolean(draft.unretained || draft.lines.length > 1 || draft.lines[0]);
  if (!pendingEdit && !/[\x04\x08\x0b\x15\x17\x1b\x7f]/.test(data) &&
    !(captureMotion && /[\x01\x02\x05\x06]/.test(data))) return null;
  const multilineOrUncertain = !!draft && (draft.lines.length > 1 || draft.uncertainEdit || !draft.exactCaret);
  const line = draft?.lines[0] ?? "";
  let mayReplace = false;
  let mayAddText = false;
  let priorInput = false;
  let edited = false;
  let motion = false;
  let modifies = false;
  forEachTerminalInputToken(data, ({ kind }) => {
    switch (kind) {
      case "up":
      case "down":
      case "opaque":
      case "unknown_escape":
        mayReplace = true;
        break;
      case "text":
      case "newline":
        mayAddText = true;
        priorInput = true;
        break;
      case "home":
      case "end":
      case "left":
      case "right":
        motion = true;
        priorInput = true;
        break;
      case "word_left":
      case "word_right":
        motion = true;
        edited ||= !!draft;
        priorInput = true;
        break;
      case "backspace":
      case "delete_forward":
        modifies = true;
        edited ||= multilineOrUncertain || mayReplace || priorInput ||
          !hasSimpleGraphemeEdge(line, kind === "delete_forward", draft?.cursorCol ?? 0);
        priorInput = true;
        break;
      case "delete_word_backward":
      case "delete_word_forward":
        modifies = true;
        edited = true;
        priorInput = true;
        break;
      case "kill_to_end":
      case "kill_to_start":
        modifies = true;
        edited ||= multilineOrUncertain || mayReplace || priorInput;
        priorInput = true;
        break;
      case "clear":
        modifies = true;
        break;
    }
  });
  const observesEdit = edited || pendingEdit;
  const movesCaretOnly = captureMotion && motion && !modifies && !mayReplace && !mayAddText;
  return observesEdit || movesCaretOnly ? { mayReplace, mayAddText, observesEdit, movesCaretOnly } : null;
}

/**
 * Single shared terminal input decoder normalizing bracketed paste, CSI, SS3, OSC/DCS, Meta/Alt
 * chords, C0 controls, and surrogate-safe printable Unicode runs in one linear pass. Returning
 * `false` from `onToken` stops decoding immediately.
 */
export function forEachTerminalInputToken(
  data: string,
  onToken: (token: TerminalInputToken) => boolean | void,
): void {
  let inBracketedPaste = false;

  const emit = (token: TerminalInputToken): boolean => onToken(token) !== false;

  for (let i = 0; i < data.length; i += 1) {
    const ch = data[i]!;

    if (ch === "\x1b") {
      if (data.startsWith(BRACKETED_PASTE_START, i)) {
        inBracketedPaste = true;
        i += BRACKETED_PASTE_START.length - 1;
        continue;
      }
      if (data.startsWith(BRACKETED_PASTE_END, i)) {
        inBracketedPaste = false;
        i += BRACKETED_PASTE_END.length - 1;
        continue;
      }

      const remaining = data.slice(i);
      const csiMatch = CSI_SEQ_RE.exec(remaining);
      if (csiMatch) {
        const seq = csiMatch[0];
        const endIndex = i + seq.length;
        i = endIndex - 1;
        if (seq === "\x1b[I" || seq === "\x1b[O") continue;
        if (seq === "\x1b[D") {
          if (!emit({ kind: "left" })) return;
        } else if (seq === "\x1b[C") {
          if (!emit({ kind: "right" })) return;
        } else if (seq === "\x1b[H" || seq === "\x1b[1~" || seq === "\x1b[7~") {
          if (!emit({ kind: "home" })) return;
        } else if (seq === "\x1b[F" || seq === "\x1b[4~" || seq === "\x1b[8~") {
          if (!emit({ kind: "end" })) return;
        } else if (seq === "\x1b[1;5D" || seq === "\x1b[5D" || seq === "\x1b[1;3D") {
          if (!emit({ kind: "word_left" })) return;
        } else if (seq === "\x1b[1;5C" || seq === "\x1b[5C" || seq === "\x1b[1;3C") {
          if (!emit({ kind: "word_right" })) return;
        } else if (seq === "\x1b[3~" || seq === "\x1b[3;2~") {
          if (!emit({ kind: "delete_forward" })) return;
        } else if (seq === "\x1b[3;5~") {
          if (!emit({ kind: "delete_word_forward" })) return;
        } else if (CSI_UP_RE.test(seq)) {
          if (!emit({ kind: "up", modified: seq !== "\x1b[A", endIndex })) return;
        } else if (CSI_DOWN_RE.test(seq)) {
          if (!emit({ kind: "down", modified: seq !== "\x1b[B", endIndex })) return;
        } else if (!emit({ kind: "unknown_escape", endIndex })) {
          return;
        }
        continue;
      }

      const ss3Match = SS3_SEQ_RE.exec(remaining);
      if (ss3Match) {
        const seq = ss3Match[0];
        const endIndex = i + seq.length;
        i = endIndex - 1;
        if (seq === "\x1bOD") {
          if (!emit({ kind: "left" })) return;
        } else if (seq === "\x1bOC") {
          if (!emit({ kind: "right" })) return;
        } else if (seq === "\x1bOH") {
          if (!emit({ kind: "home" })) return;
        } else if (seq === "\x1bOF") {
          if (!emit({ kind: "end" })) return;
        } else if (seq === "\x1bOA") {
          if (!emit({ kind: "up", modified: false, endIndex })) return;
        } else if (seq === "\x1bOB") {
          if (!emit({ kind: "down", modified: false, endIndex })) return;
        } else if (!emit({ kind: "unknown_escape", endIndex })) {
          return;
        }
        continue;
      }

      if (i + 1 >= data.length) {
        // Standalone Escape clears the active draft.
        emit({ kind: "clear" });
        return;
      }

      const nextCh = data[i + 1]!;
      if (nextCh === "]" || nextCh === "P") {
        const belIdx = data.indexOf("\x07", i + 2);
        const stIdx = data.indexOf("\x1b\\", i + 2);
        if (belIdx !== -1 && (stIdx === -1 || belIdx < stIdx)) {
          i = belIdx;
        } else if (stIdx !== -1) {
          i = stIdx + 1;
        } else {
          return;
        }
        continue;
      }

      const endIndex = i + 2;
      i += 1;
      if (nextCh === "\r" || nextCh === "\n") {
        if (!emit({ kind: "newline", alt: true, inBracketedPaste, carriageReturn: nextCh === "\r", endIndex })) return;
      } else if (BACKSPACE.has(nextCh)) {
        if (!emit({ kind: "delete_word_backward" })) return;
      } else if (nextCh === "d" || nextCh === "D") {
        if (!emit({ kind: "delete_word_forward" })) return;
      } else if (nextCh === "b" || nextCh === "B") {
        if (!emit({ kind: "word_left" })) return;
      } else if (nextCh === "f" || nextCh === "F") {
        if (!emit({ kind: "word_right" })) return;
      } else if (nextCh === "<" || nextCh === ">" || nextCh === "r" || nextCh === "R") {
        if (!emit({ kind: "opaque", isHistory: true, endIndex })) return;
      } else if (!emit({ kind: "unknown_escape", endIndex })) {
        return;
      }
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && data[i + 1] === "\n") {
        i += 1;
      }
      if (!emit({ kind: "newline", alt: false, inBracketedPaste, carriageReturn: ch === "\r", endIndex: i + 1 })) return;
      continue;
    }
    if (BACKSPACE.has(ch)) {
      if (!emit({ kind: "backspace" })) return;
      continue;
    }
    if (ch === WORD_DELETE) {
      if (!emit({ kind: "delete_word_backward" })) return;
      continue;
    }
    if (ch === "\x01") {
      if (!emit({ kind: "home" })) return;
      continue;
    }
    if (ch === "\x05") {
      if (!emit({ kind: "end" })) return;
      continue;
    }
    if (ch === "\x02") {
      if (!emit({ kind: "left" })) return;
      continue;
    }
    if (ch === "\x06") {
      if (!emit({ kind: "right" })) return;
      continue;
    }
    if (ch === "\x0b") {
      if (!emit({ kind: "kill_to_end" })) return;
      continue;
    }
    if (ch === "\x04") {
      if (!emit({ kind: "delete_forward", isCtrlD: true })) return;
      continue;
    }
    if (ch === LINE_CLEAR) {
      if (!emit({ kind: "kill_to_start" })) return;
      continue;
    }
    if (ch === "\x03") {
      if (!emit({ kind: "clear" })) return;
      continue;
    }
    if (ch === "\t" && !inBracketedPaste) {
      if (!emit({ kind: "opaque", isHistory: false, endIndex: i + 1 })) return;
      continue;
    }
    if (ch === "\x0e" || ch === "\x10" || ch === "\x12" || ch === "\x13") {
      if (!emit({ kind: "opaque", isHistory: true, endIndex: i + 1 })) return;
      continue;
    }
    if (ch === "\x14" || ch === "\x18" || ch === "\x19" || ch === "\x1f") {
      if (!emit({ kind: "opaque", isHistory: false, endIndex: i + 1 })) return;
      continue;
    }

    const code = data.charCodeAt(i);
    if ((code < 0x20 && !(inBracketedPaste && code === 0x09)) || code === 0x7f) continue;

    // Emit contiguous printable Unicode runs (including surrogate pairs and bracketed-paste tabs)
    // in a single bulk slice instead of splicing one code unit at a time.
    let runEnd = i;
    while (runEnd < data.length) {
      const c = data.charCodeAt(runEnd);
      if (c === 0x7f || (c < 0x20 && !(inBracketedPaste && c === 0x09))) {
        break;
      }
      if (
        isHighSurrogate(c) &&
        runEnd + 1 < data.length &&
        isLowSurrogate(data.charCodeAt(runEnd + 1))
      ) {
        runEnd += 2;
        continue;
      }
      runEnd += 1;
    }
    if (!emit({ kind: "text", text: data.slice(i, runEnd), inBracketedPaste })) return;
    i = runEnd - 1;
  }
}

/** Exclusive offsets of unquoted Enter boundaries in the original xterm callback. */
export function getTerminalSubmitBoundaries(data: string): number[] {
  const ends: number[] = [];
  if (!data.includes("\r")) return ends;
  forEachTerminalInputToken(data, (token) => {
    if (token.kind === "newline" && token.carriageReturn && !token.alt && !token.inBracketedPaste) {
      ends.push(token.endIndex);
    }
  });
  return ends;
}

export function normalizeSubmittedCommand(raw: string): string {
  return stripAnsiForPrompt(raw).replace(/\x07/g, "").replace(/[\r\n]+/g, "").trim();
}

export function isRecordableCommand(command: string): boolean {
  return command.length > 0 && command.length <= MAX_RECORDABLE_COMMAND_LEN;
}

export function applyTerminalInputDraft(
  draft: string,
  data: string,
  cursorState?: TerminalDraftCursorState,
  opaqueEvent?: TerminalDraftOpaqueEvent,
  codexText = false,
): string {
  const initialCursor = snapCursorToCodePointBoundary(
    draft,
    cursorState ? cursorState.cursor : draft.length,
  );
  // Maintain a two-half split around the caret so contiguous Unicode run insertions and
  // multiline bracketed pastes in the middle of large drafts run in O(n + m) without
  // re-copying the suffix on every code unit.
  const buf: HorizontalLineBuffer = {
    before: draft.slice(0, initialCursor),
    after: draft.slice(initialCursor),
  };
  let navigated = Boolean(cursorState?.navigated);
  let opaque = Boolean(cursorState?.opaque);
  let cleared = false;
  if (opaqueEvent) {
    opaqueEvent.lastOpaqueEnd = -1;
    opaqueEvent.historyReplaced = false;
  }

  const noteOpaque = (endIndex: number, isHistory: boolean) => {
    navigated = true;
    opaque = true;
    if (opaqueEvent) {
      opaqueEvent.lastOpaqueEnd = endIndex;
      if (isHistory) {
        opaqueEvent.historyReplaced = true;
      }
    }
  };

  const commit = (
    nextText: string,
    nextCursor: number,
    nextNavigated: boolean,
    nextOpaque: boolean,
  ): string => {
    if (cursorState) {
      cursorState.cursor = snapCursorToCodePointBoundary(nextText, nextCursor);
      cursorState.navigated = nextNavigated;
      cursorState.opaque = nextOpaque;
    }
    return nextText;
  };

  forEachTerminalInputToken(data, (token) => {
    switch (token.kind) {
      case "left":
      case "right":
      case "home":
      case "end":
      case "word_left":
      case "word_right":
        applyHorizontalLineEdit(buf, token.kind, codexText && !opaque);
        navigated = true;
        return;
      case "backspace":
      case "delete_forward":
      case "delete_word_backward":
      case "delete_word_forward":
      case "kill_to_end":
      case "kill_to_start":
        applyHorizontalLineEdit(buf, token.kind, codexText && !opaque);
        return;
      case "text":
        buf.before += token.text;
        return;
      case "newline":
        if (!token.alt && !token.inBracketedPaste) {
          cleared = true;
          return false;
        }
        // Shell 1D shadow flattens Alt+Enter and pasted newlines into a single space without arming an empty draft.
        if (
          (buf.before.length > 0 || buf.after.length > 0) &&
          (buf.before.length === 0 || buf.before[buf.before.length - 1] !== " ")
        ) {
          buf.before += " ";
        }
        return;
      case "up":
      case "down":
        noteOpaque(token.endIndex, true);
        return;
      case "opaque":
        noteOpaque(token.endIndex, token.isHistory);
        return;
      case "unknown_escape":
        navigated = true;
        return;
      case "clear":
        cleared = true;
        return false;
    }
  });

  if (cleared) {
    return commit("", 0, false, false);
  }
  const finalText = buf.after.length === 0 ? buf.before : buf.before + buf.after;
  return commit(finalText, buf.before.length, navigated, opaque);
}
