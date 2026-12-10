export interface StructuralMenuRow {
  startRawIdx: number;
  endRawIdx: number;
  startsWrapped: boolean;
  text: string;
}

export interface StructuralMenuMatch {
  startIdx: number;
  endIdx: number;
  hasHeader: boolean;
  hasQuestionCounter: boolean;
}

interface EditableComposerSpan {
  startIdx: number;
  endIdx: number;
  isMultiline: boolean;
}

interface AcknowledgedMenuContext {
  span: EditableComposerSpan;
  physicalEnd: number | null;
  fencedHeadings: ReadonlySet<number>;
  isSubmittedHeading?: SubmittedHeadingTest;
}

export type SubmittedHeadingTest = (
  rows: readonly StructuralMenuRow[], headerIdx: number, firstSelectableIdx: number, acknowledgedHeadIdx: number,
) => boolean;

interface MenuDisplayRoles {
  kind: ParsedChoiceOption["kind"] | "flat";
  first: number;
  last: number;
  selected: number;
  footer: number;
  bareDots?: boolean;
  commonBarDots?: boolean;
}

export interface LiveViewportMenuAnalysis {
  editableSpan: EditableComposerSpan | null;
  fencedIndices: ReadonlySet<number>;
  menu: StructuralMenuMatch | null;
  /** Private display comparison facts, in the chosen projection's logical row coordinates. */
  displayRoles?: MenuDisplayRoles;
  /**
   * True when a tall headerless choice run (numbered, checkbox, or radio) reaches the physical top
   * edge of a scrolled viewport (`isTopClipped && count >= 3`) in an ambiguous state — produces no
   * passive alert or keyboard hijack, but must veto automated GUI writes.
   */
  hasAmbiguousClippedMenu: boolean;
  /** True when the live editable span was corroborated against bounded local acknowledged draft lines. */
  matchedAcknowledgedDraft?: boolean;
}

export const COMPLETED_SUMMARY_LINE_RE =
  /^\s*[│┃]?\s*[·✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒]\s+[A-Z][a-zA-Z\u00C0-\u024F'-]{1,31}\s+for\s+\d+\s*[smh](?:\s+\d+\s*[sm])?\s*[│┃]?\s*$/;
export const CODEX_WORKED_SUMMARY_RE =
  /^\s*[│┃─━═•●◦✻✽✶✢✳✺·\s]*worked\s+for\s+\d+(?:\.\d+)?\s*(?:ms|[smh])(?:\s+\d+\s*[sm])?(?:\s+[•·]\s+(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|(?:0?[1-9]|1[0-2]):[0-5]\d(?::[0-5]\d)?\s*(?:am|pm)))?[│┃─━═\s]*$/i;

export const HOOKS_REVIEW_HEADER_RE =
  /^\s*[│┃]?\s*(?:hooks?\s+need\s+review|\d+\s+hooks?\s+(?:are|is)\s+(?:new|changed|new\s+or\s+changed)\b|hooks?\s+can\s+run\s+outside\s+the\s+sandbox\s+after\s+you\s+trust\s+them)\b/i;

export const APPROVAL_PROMPT_RE =
  /\b(?:run\s+(?:this\s+)?command\?(?!\w)|(?:do\s+you\s+want\s+to\s+(?:run|execute|create|edit|modify|delete|write|proceed|allow|make|use)|would\s+you\s+like\s+to\s+(?:run|execute|make|apply|allow|approve|proceed)|allow\s+(?:this\s+)?(?:command|tool|edit|action|write|access|mcp|bash|shell|powershell|execution|claude|codex|agy)|approve\s+(?:this\s+)?(?:command|tool|edit|patch|action|execution|changes)|permission\s+(?:required|needed|requested)|approval\s+(?:required|requested|needed)|quick\s+safety\s+check|is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust|do\s+you\s+trust\s+(?:the\s+files\s+in\s+)?this\s+(?:folder|workspace|directory|project))\b)/i;

export function isQuotedApprovalPhrase(line: string): boolean {
  const match = APPROVAL_PROMPT_RE.exec(line);
  if (!match) return false;
  const before = line.slice(0, match.index);
  if (/["'`]\s*$/.test(before)) return true;
  let doubleQuotes = 0;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] === '"') doubleQuotes += 1;
  }
  return doubleQuotes % 2 === 1;
}

export const PICKER_CONTROL_HINT_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:enter\s+(?:to\s+)?(?:select|submit|confirm)|up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle|submit\s+answers?|type\s+something|type\s+your\s+answer|select\s+an\s+option|question\s+\d+\s*\/\s*\d+|esc\s+(?:to\s+)?skip)\b|\[\s*(?:Next|Previous|Done)\s*\])/i;

export const FREE_TEXT_SUBMIT_HINT_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:enter\s+(?:to\s+)?(?:select|submit|confirm)|up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle|esc\s+(?:to\s+)?(?:cancel|skip)|submit\s+answers?)\b)/i;

export const SELECTION_ONLY_FOOTER_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:enter\s+(?:to\s+)?select|up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle|select\s+an\s+option)\b)/i;

const SELECTION_OR_CONFIRM_FOOTER_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:enter\s+(?:to\s+)?(?:select|confirm)|up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle|select\s+an\s+option)\b)/i;

export const CHOICE_VERB_HEADER_RE =
  /^(?:step\s+\d+(?:\s*(?:of|\/)\s*\d+)?\s*[:·—–-]\s*)?(?:please\s+)?(?:select|choose|pick)\s+(?:an?\s+|the\s+|your\s+)?[a-z][a-z0-9\s/_-]{1,48}[:?]?$/i;
export const MAX_CHOICE_HEADING_LENGTH = 140;

export const NON_EDITABLE_SELECTOR_ROW_RE = /^\s*[│┃]?\s*[▸▶●]\s*\S/;

export const PICKER_HINT_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:enter\s+(?:to\s+)?(?:select|submit|confirm)|up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle|esc\s+(?:to\s+)?(?:cancel|skip)|submit\s+answers?|type\s+something|type\s+your\s+answer|select\s+an\s+option|question\s+\d+\s*\/\s*\d+)\b)/i;

export const SLASH_COMMAND_OPTION_RE = /^\s*[│┃]?\s*(?:[❯›▸▶●○>]\s*)?\/(?:[a-z0-9_-]*)(?:\s|$)/i;
export const ASSISTANT_BULLET_RE = /^\s*[•●◦]\s+\S/;
export const PROSE_COMMENTARY_RE =
  /\b(?:i\s+(?:fixed|handled|updated|checked|resolved|found|reproduced|tested)|is\s+handled\s+in|in\s+[a-z0-9_/-]+\.[a-z0-9]{1,6}\b|documented\s+in|you\s+can\s+press)\b/i;

const STANDALONE_IDLE_FOOTER_STRONG_SEGMENT_RE =
  /^(?:(?:press\s+)?\?\s*for\s+shortcuts(?:\s*\([^)\n]{1,32}\))?|\d{1,3}%\s+(?:context\s+)?left|\(?\s*shift\+tab\s+to\s+cycle\s*\)?|(?:[⏵⏸▸▶][\ufe0e\ufe0f]?\s*)+(?:plan\s+mode|manual\s+mode|accept\s+edits|bypass\s+permissions|auto-accept(?:\s+edits)?)(?:\s+(?:on|off))?(?:\s*\([^)\n]{1,40}\))?|(?:plan\s+mode|manual\s+mode|accept\s+edits|bypass\s+permissions|auto-accept(?:\s+edits)?)(?:\s+(?:on|off)|\s*\([^)\n]{1,40}\))|enter\s+to\s+send(?:\s*\([^)\n]{1,32}\))?|type\s+\/help(?:\s+(?:for|to)\s+[a-z0-9\s-]{1,28})?|\/help\s+for\s+(?:commands|shortcuts|help)|(?:type\s+a\s+message|ask\s+anything)(?:…|\.{3})?)$/i;
const STANDALONE_IDLE_FOOTER_BARE_MODE_RE =
  /^(?:plan\s+mode|manual\s+mode|accept\s+edits|bypass\s+permissions)$/i;
const STANDALONE_IDLE_SHORTCUTS_SEGMENT_RE =
  /^(?:press\s+)?\?\s*for\s+shortcuts(?:\s*\([^)\n]{1,32}\))?$/i;
const STANDALONE_IDLE_FOOTER_MODE_CHIP_RE =
  /^(?:plan|manual|auto(?:-accept)?|accept[- ]edits|normal|vim|default|yolo|ask)$/i;
const STANDALONE_IDLE_FOOTER_COMPANION_RE =
  /^(?:←\s*for\s+agents|(?:↑\/↓|▲\/▼)\s+(?:(?:for|to\s+browse|to\s+cycle|to\s+recall)\s+)?history|(?:f\d+|tab|esc|enter|space|(?:ctrl|alt|shift|cmd|meta)\+[a-z0-9]+)\s+(?:for|to)\s+[a-z0-9][a-z0-9\s-]{0,27}|⚠[\ufe0e\ufe0f]?\s*\d+\s+(?:warnings?|errors?)|plan|manual|auto(?:-accept)?|accept[- ]edits|normal|vim|default|yolo|ask|fast|off|minimal|none|low|medium|high|xhigh|max|[lmh])$/i;
const STANDALONE_IDLE_FOOTER_MODEL_SEGMENT_RE =
  /^(?:(?:gemini|claude|gpt|codex|o[134]|sonnet|opus|haiku|deepseek|qwen|llama|orchestrator)(?:(?:[-.\s](?:v?\d+(?:[.-]\d+)*\.?|\d+b|pro|flash|mini|nano|max|lite|turbo|thinking|sonnet|opus|haiku|codex|preview|exp|oss|neon|carbon|hydrogen|argon|ultra|low|medium|high|xhigh|fast|default|latest|auto|off|minimal|none))|\s*\((?:low|medium|high|xhigh|max|fast|default|auto|thinking|off|minimal|none|neon|carbon|hydrogen|argon)\)){0,4}|[a-z][a-z0-9._-]{1,20}[\s-]\d+(?:\.\d+)+(?:[\s-](?:pro|flash|mini|nano|max|lite|turbo|thinking|sonnet|opus|haiku|codex|preview|oss|neon|carbon|hydrogen|argon|ultra|low|medium|high|xhigh|fast)){0,2})$/i;
const PASSIVE_STATUS_GROUP_RE =
  /^[a-z0-9][a-z0-9._\s/-]{1,40}\s+[·•|]\s+(?:[^·•|\r\n]{1,32}\s+[·•|]\s+)?(?:[~./\\]|\S*(?:\/|\\)\S*)$/i;
const MAX_EXTERNAL_FOOTER_SEMANTIC_CHARS = 220;
const MAX_EXTERNAL_FOOTER_GROUPS = 8;

interface ParsedIdleComposerFooter {
  hasShortcuts: boolean;
}

/**
 * Extracts non-empty column groups separated by >= 2 horizontal spaces in one linear pass without
 * charging horizontal alignment padding against the semantic character budget. Early-aborts as
 * soon as non-alignment semantic characters or column count exceed the bounded limits.
 */
function extractAlignedExternalGroups(
  inner: string,
  maxSemanticChars: number,
  maxGroups: number,
): { groups: string[]; semanticChars: number } | null {
  const len = inner.length;
  if (len === 0) return null;
  const groups: string[] = [];
  let semanticChars = 0;
  let i = 0;

  while (i < len) {
    while (i < len) {
      const c = inner.charCodeAt(i);
      if (c === 10 || c === 13) return null;
      if (c !== 32 && c !== 9) break;
      i += 1;
    }
    if (i >= len) break;
    if (groups.length >= maxGroups) return null;

    const groupStart = i;
    let groupEnd = i;
    while (i < len) {
      const c = inner.charCodeAt(i);
      if (c === 10 || c === 13) return null;
      if (c === 9) break;
      if (c === 32) {
        if (i + 1 < len && (inner.charCodeAt(i + 1) === 32 || inner.charCodeAt(i + 1) === 9)) {
          break;
        }
        i += 1;
        semanticChars += 1;
        if (semanticChars > maxSemanticChars) return null;
        continue;
      }
      i += 1;
      groupEnd = i;
      semanticChars += 1;
      if (semanticChars > maxSemanticChars) return null;
    }
    if (groupEnd > groupStart) {
      groups.push(inner.slice(groupStart, groupEnd));
    }
  }

  return groups.length > 0 ? { groups, semanticChars } : null;
}

function parseStandaloneIdleComposerFooter(text: string): ParsedIdleComposerFooter | null {
  if (
    !text ||
    PROMPT_LINE_RE.test(text) ||
    COMPOSER_PROMPT_PREFIX_RE.test(text) ||
    ASSISTANT_BULLET_RE.test(text) ||
    QUOTED_OR_TOOL_OUTPUT_RE.test(text)
  ) {
    return null;
  }
  const inner = unwrapBoxedRow(text);
  if (!inner || ASSISTANT_BULLET_RE.test(inner)) {
    return null;
  }

  const extracted = extractAlignedExternalGroups(
    inner,
    MAX_EXTERNAL_FOOTER_SEMANTIC_CHARS,
    MAX_EXTERNAL_FOOTER_GROUPS,
  );
  if (!extracted) return null;
  const { groups } = extracted;

  let hasStrong = false;
  let hasBareMode = false;
  let hasModeChip = false;
  let hasModelSegment = false;
  let hasCompanion = false;
  let hasShortcuts = false;
  let chromeSegmentCount = 0;

  for (let groupIdx = 0; groupIdx < groups.length; groupIdx += 1) {
    const group = groups[groupIdx]!;
    if (PROSE_COMMENTARY_RE.test(group)) return null;
    if (groups.length > 1 && PASSIVE_STATUS_GROUP_RE.test(group)) {
      hasCompanion = true;
      continue;
    }
    // Right-aligned status columns can be clipped at the terminal's right margin during narrow
    // resize (e.g. `? for shortcuts   plan · Gemini 3.1 Pro ·`), leaving one trailing separator.
    const normalizedGroup =
      groupIdx > 0 ? group.replace(/\s*[·•|—–]\s*$/, "").trim() : group;
    if (!normalizedGroup) return null;
    const rawSegments = normalizedGroup.split(/\s*[·•|—–]\s*/);
    if (rawSegments.length === 0) return null;
    for (const rawSeg of rawSegments) {
      const seg = rawSeg.trim();
      if (!seg) return null;
      if (/^(?:esc|ctrl\+c)\s+to\s+(?:cancel|interrupt|stop)$/i.test(seg)) return null;
      chromeSegmentCount += 1;
      if (STANDALONE_IDLE_FOOTER_STRONG_SEGMENT_RE.test(seg)) {
        hasStrong = true;
        if (STANDALONE_IDLE_SHORTCUTS_SEGMENT_RE.test(seg)) {
          hasShortcuts = true;
        }
      } else if (STANDALONE_IDLE_FOOTER_BARE_MODE_RE.test(seg)) {
        hasBareMode = true;
      } else if (STANDALONE_IDLE_FOOTER_MODEL_SEGMENT_RE.test(seg)) {
        hasModelSegment = true;
        hasCompanion = true;
      } else if (STANDALONE_IDLE_FOOTER_COMPANION_RE.test(seg)) {
        if (STANDALONE_IDLE_FOOTER_MODE_CHIP_RE.test(seg)) {
          hasModeChip = true;
        }
        hasCompanion = true;
      } else {
        return null;
      }
    }
  }

  if (hasStrong) return { hasShortcuts };
  if (hasBareMode && (chromeSegmentCount === 1 || hasCompanion)) {
    return { hasShortcuts: false };
  }
  if (groups.length === 1 && hasModeChip && hasModelSegment) {
    return { hasShortcuts: false };
  }
  return null;
}

export function isStandaloneIdleComposerFooter(text: string): boolean {
  return parseStandaloneIdleComposerFooter(text) !== null;
}

export const PROMPT_LINE_RE = /^\s*[│┃]?\s*[❯›>](?:\s|$)/;
export const COMPOSER_PROMPT_PREFIX_RE = /^\s*[│┃]?\s*[❯›>]/;
export const EXIT_CONFIRM_RE = /press\s+ctrl\+d\s+again\s+to\s+exit/i;

const QUESTION_COUNTER_RE = /\bquestion\s+\d+\s*\/\s*\d+/i;
const EXPLICIT_CHOICE_HEADER_RE =
  /(?:\b(?:waiting\s+for\s+(?:your\s+)?(?:answer|input|response)|type\s+your\s+answer|enter\s+your\s+(?:answer|response))\b|^(?:step\s+\d+(?:\s*(?:of|\/)\s*\d+)?\s*[:·—–-]\s*)?(?:please\s+)?(?:select|choose|pick)\s+(?:an?\s+|the\s+|your\s+)?[a-z][a-z0-9\s/_-]{1,48}[:?]?$)/i;
const PASSIVE_STATUS_BAR_RE =
  /^\s{1,4}(?:[│┃]\s*)?[a-z0-9][a-z0-9._\s/-]{1,40}\s+[·•|]\s+(?:[^·•|\r\n]{1,32}\s+[·•|]\s+)?(?:[~./\\]|[a-z]:\\|\S*(?:\/|\\)\S*)/i;
const MARKDOWN_FENCE_OPEN_RE = /^\s*(?:[│┃]\s*)?(`{3,})[^`]*$/;
const MARKDOWN_FENCE_CLOSE_RE = /^\s*(?:[│┃]\s*)?(`{3,})\s*(?:[│┃]\s*)?$/;
const TILDE_FENCE_OPEN_RE = /^\s*(?:[│┃]\s*)?(~{3,})[^~]*$/;
const TILDE_FENCE_CLOSE_RE = /^\s*(?:[│┃]\s*)?(~{3,})\s*(?:[│┃]\s*)?$/;
const BOX_RULE_RE = /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼]+$/;
const QUOTED_OR_TOOL_OUTPUT_RE =
  /^\s*(?:[+-](?!\s*\d+\.)\s|@@\s|```|"[a-zA-Z0-9_-]+"\s*:|[\[{},]\s*$|⎿|expect\(|assert\b|console\.|logger\.|(?:INFO|WARN|ERROR|DEBUG|TRACE)\b)/;

export function isBoxRuleLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= 4 && BOX_RULE_RE.test(trimmed);
}

export function isQuotedOrToolOutputLine(line: string): boolean {
  return QUOTED_OR_TOOL_OUTPUT_RE.test(line);
}

export function unwrapBoxedRow(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length >= 2 && /^[│┃]/.test(trimmed) && /[│┃]$/.test(trimmed)) {
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.length >= 1 && /^[│┃]/.test(trimmed)) {
    return trimmed.slice(1).trim();
  }
  return trimmed;
}

export function leadingSpaceCount(text: string): number {
  let count = 0;
  while (count < text.length && text[count] === " ") count += 1;
  return count;
}

export function isTranscriptOrProseBoundary(line: string): boolean {
  const inner = unwrapBoxedRow(line);
  return (
    isQuotedOrToolOutputLine(line) ||
    ASSISTANT_BULLET_RE.test(line) ||
    ASSISTANT_BULLET_RE.test(inner) ||
    COMPLETED_SUMMARY_LINE_RE.test(line) ||
    CODEX_WORKED_SUMMARY_RE.test(line) ||
    PROSE_COMMENTARY_RE.test(inner) ||
    isStandaloneIdleComposerFooter(line) ||
    EXIT_CONFIRM_RE.test(inner)
  );
}

export function isExplicitChoiceHeaderLine(inner: string): {
  isHeader: boolean;
  hasQuestionCounter: boolean;
} {
  if (!inner || inner.length > MAX_CHOICE_HEADING_LENGTH) {
    return { isHeader: false, hasQuestionCounter: false };
  }
  if (QUESTION_COUNTER_RE.test(inner)) {
    return { isHeader: true, hasQuestionCounter: true };
  }
  const isHeader =
    EXPLICIT_CHOICE_HEADER_RE.test(inner) ||
    APPROVAL_PROMPT_RE.test(inner) ||
    HOOKS_REVIEW_HEADER_RE.test(inner);
  return { isHeader, hasQuestionCounter: false };
}

interface ParsedChoiceOption {
  kind: "numbered" | "checkbox" | "radio";
  ordinal: number | null;
  hasActiveSelector: boolean;
  bodyCol: number;
  stateEnd: number;
}

interface StructuralMenuContext {
  isWorkingLine: (line: string) => boolean;
  isBorderedCancelFooter: (rows: readonly StructuralMenuRow[], idx: number) => boolean;
  isExactCancelFooter?: (row: StructuralMenuRow) => boolean;
}

const FLAT_ACTIVE_SELECTOR_RE = /^(?:[❯›▸▶●]\s*\S|>\s+\S)/;
const HOLLOW_MENU_SELECTOR_RE = /^○\s+\S/;

function parseChoiceOptionRow(row: StructuralMenuRow): ParsedChoiceOption | null {
  if (
    row.startsWrapped ||
    isBoxRuleLine(row.text) ||
    isQuotedOrToolOutputLine(row.text) ||
    EXIT_CONFIRM_RE.test(row.text) ||
    /^\s*[•◦]\s+\S/.test(row.text) ||
    SLASH_COMMAND_OPTION_RE.test(row.text)
  ) {
    return null;
  }

  const inner = unwrapBoxedRow(row.text);
  if (!inner || /^(?:[❯›▸▶●○>]\s*)?\//.test(inner)) {
    return null;
  }

  let hasActiveSelector = false;
  let body = inner;
  const activeMatch = /^(?:([❯›▸▶●])\s*(.+)|(>)\s+(.+))$/.exec(inner);
  if (activeMatch) {
    hasActiveSelector = true;
    body = (activeMatch[2] ?? activeMatch[4] ?? "").trim();
  } else if (HOLLOW_MENU_SELECTOR_RE.test(inner)) {
    body = inner.replace(/^○\s+/, "");
  }

  const bodyIdx = row.text.indexOf(body);
  const bodyCol = bodyIdx >= 0 ? bodyIdx : leadingSpaceCount(row.text);

  const numbered = /^(\d+)\.\s+\S/.exec(body);
  if (numbered) {
    return { kind: "numbered", ordinal: Number(numbered[1]), hasActiveSelector, bodyCol, stateEnd: 0 };
  }
  if (/^(?:\[[ xX✓✔●]\]|[☐☑☒])\s+\S/.test(body)) {
    return { kind: "checkbox", ordinal: null, hasActiveSelector, bodyCol, stateEnd: body[0] === "[" ? 3 : 1 };
  }
  if (/^\([ ●xX✓✔]\)\s+\S/.test(body)) {
    return { kind: "radio", ordinal: null, hasActiveSelector, bodyCol, stateEnd: 3 };
  }
  return null;
}

const MENU_DISPLAY_RAIL_RE = /^[│┃]$/;
// Measure a right column only when every captured character has a known single-cell width.
export const MENU_DISPLAY_CELL_TEXT_RE = /^[ -~│┃─━═╭╮╰╯┌┐└┘├┤┬┴┼❯›▸▶●○☐☑☒✓✔·↑↓▲▼]+$/;
const BARRED_DOT_CONTROL_RE = /^\s*[│┃]\s*([●○])\s+\S/;

function readMenuDisplayRight(row: StructuralMenuRow, measuredRight?: (row: StructuralMenuRow) => number): number {
  if (row.startsWrapped || row.startRawIdx !== row.endRawIdx) return -1;
  return MENU_DISPLAY_CELL_TEXT_RE.test(row.text) ? row.text.length - 1 : measuredRight?.(row) ?? -1;
}

function readMenuDisplayOption(row: StructuralMenuRow, idx: number, roles: MenuDisplayRoles, provedLeft = false) {
  if (idx < roles.first || idx > roles.last) return null;
  // The marked pass can span descriptions, but only parsed choices own control slots.
  const choice = roles.kind === "flat" ? null : parseChoiceOptionRow(row);
  const selected = idx === roles.selected;
  if (roles.kind !== "flat" && (choice?.kind !== roles.kind || choice.hasActiveSelector !== selected)) return null;

  const raw = row.text;
  const firstInk = raw.search(/\S|$/);
  const hasRail = MENU_DISPLAY_RAIL_RE.test(raw[firstInk] ?? "");
  const left = hasRail && firstInk === leadingSpaceCount(raw) ? firstInk : -1;
  const start = hasRail ? firstInk + 1 + raw.slice(firstInk + 1).search(/\S|$/) : firstInk;
  const inner = raw.slice(start);
  const active = selected && FLAT_ACTIVE_SELECTOR_RE.test(inner);
  const passive = !selected && (choice || (roles.bareDots && (!hasRail || provedLeft || roles.commonBarDots))) &&
    HOLLOW_MENU_SELECTOR_RE.test(inner);
  const selector = active || passive ? start : -1;
  const marker = selector < 0 ? start : selector + 1 + raw.slice(selector + 1).search(/\S|$/);
  const stateEnd = choice?.stateEnd ? marker + choice.stateEnd : marker;
  return { left, selector, marker, stateEnd };
}

interface MenuDisplaySide {
  column: number;
  first: number;
  last: number;
}

/** Prove decoration only in the covered portion of the final winning menu. */
export function observeMenuDisplayFrame(
  rows: readonly StructuralMenuRow[], startIdx: number, analysis: LiveViewportMenuAnalysis,
  measuredRight?: (row: StructuralMenuRow) => number,
  screen?: { readonly lines: readonly string[]; readonly wrappedLines?: readonly boolean[] },
) {
  const { menu, displayRoles: roles } = analysis;
  if (!menu || !roles) return null;
  const headingIdx = menu.hasHeader ? menu.startIdx : -1;
  const footerIdx = roles.footer;
  let left = -1;
  let right = -1;
  let count = 0;
  for (let idx = roles.first; idx <= roles.last; idx += 1) {
    const row = rows[idx]!;
    const option = readMenuDisplayOption(row, idx, roles);
    if (!option) continue;
    const optionRight = MENU_DISPLAY_RAIL_RE.test(row.text[row.text.length - 1] ?? "")
      ? readMenuDisplayRight(row, measuredRight) : -1;
    if (count === 0) {
      left = option.left;
      right = optionRight;
    } else {
      if (left !== option.left) left = -1;
      if (right !== optionRight) right = -1;
    }
    count += 1;
  }
  const selectedSingleton = count === 1 && roles.kind === "flat" && roles.first === roles.last && roles.first === roles.selected;
  if ((!selectedSingleton && count < 2) || (left < 0 && right < 0)) return null;

  let segmenter: { segment(line: string): { containing(index: number): { segment: string } | undefined } } | undefined;
  function hasBareRail(line: string, column: number): boolean {
    const rail = line[column] ?? "";
    if (!MENU_DISPLAY_RAIL_RE.test(rail)) return false;
    if (column + 1 === line.length || line.charCodeAt(column + 1) <= 0x7e) return true;
    // A captured cell can start with a rail glyph and still contain an attached modifier.
    const Segmenter = (Intl as typeof Intl & {
      Segmenter?: new (locale?: string, options?: { granularity: "grapheme" }) => NonNullable<typeof segmenter>;
    }).Segmenter;
    return Segmenter !== undefined &&
      (segmenter ??= new Segmenter(undefined, { granularity: "grapheme" })).segment(line).containing(column)?.segment === rail;
  }

  function hasContinuousPhysicalLeft(row: StructuralMenuRow, column: number): boolean {
    const { startRawIdx, endRawIdx } = row;
    if (!screen || !Number.isInteger(startRawIdx) || !Number.isInteger(endRawIdx) ||
        startRawIdx < 0 || endRawIdx >= screen.lines.length || startRawIdx > endRawIdx) return false;
    let offset = 0;
    for (let raw = startRawIdx; raw <= endRawIdx; raw += 1) {
      const line = screen.lines[raw];
      if (typeof line !== "string" || screen.wrappedLines?.[raw] !== (raw > startRawIdx) ||
          leadingSpaceCount(line) !== column || !hasBareRail(line, column)) return false;
      const fragment = raw === endRawIdx ? line.trimEnd() : line;
      if (!row.text.startsWith(fragment, offset)) return false;
      offset += fragment.length;
    }
    return offset === row.text.length;
  }

  function proveSide(column: number, isRight: boolean, leftSide?: MenuDisplaySide | null): MenuDisplaySide | null {
    if (column < 0 || !roles || !menu) return null;
    let supported = false;
    function inspect(idx: number, direction: -1 | 0 | 1): "edge" | "rail" | null {
      const row = rows[idx]!;
      if (row.startsWrapped || isRowInEditableOrFence(idx, analysis) ||
          (direction < 0 && row.endRawIdx + 1 !== rows[idx + 1]!.startRawIdx) ||
          (direction > 0 && row.startRawIdx !== rows[idx - 1]!.endRawIdx + 1)) return null;
      if (column !== (isRight ? readMenuDisplayRight(row, measuredRight) : leadingSpaceCount(row.text))) return null;
      if (row.startRawIdx !== row.endRawIdx && (isRight || !hasContinuousPhysicalLeft(row, column))) return null;
      const last = row.text.length - 1;
      const edge = row.text[isRight ? last : column] ?? "";
      if (isStructuralFrameBoxRule(row.text)) {
        const opening = /[╭╮┌┐]/.test(row.text);
        const closing = /[╰╯└┘]/.test(row.text);
        if ((direction < 0 && closing) || (direction > 0 && opening)) return null;
        if ((isRight ? /^[╮┐┤╯┘]$/ : /^[╭┌├╰└]$/).test(edge)) supported = true;
        return opening || closing ? "edge" : "rail";
      }
      if (!isRight && row.startRawIdx === row.endRawIdx ? !hasBareRail(row.text, column) : !MENU_DISPLAY_RAIL_RE.test(edge)) return null;
      if (idx === headingIdx || idx === footerIdx) {
        if ((!isRight && idx === headingIdx) || (left >= 0 && right >= 0 &&
            (!isRight || (leftSide && idx >= leftSide.first && idx <= leftSide.last)) &&
            left === leadingSpaceCount(row.text) && right === readMenuDisplayRight(row, measuredRight) &&
            MENU_DISPLAY_RAIL_RE.test(row.text[left] ?? "") && MENU_DISPLAY_RAIL_RE.test(row.text[last] ?? ""))) supported = true;
      } else if (direction !== 0 && isTranscriptOrProseBoundary(row.text)) {
        return null;
      }
      return "rail";
    }

    for (let idx = roles.first; idx <= roles.last; idx += 1) {
      // Check physical continuity without letting an option's literal text serve as a boundary.
      if ((idx > roles.first && rows[idx - 1]!.endRawIdx + 1 !== rows[idx]!.startRawIdx) || inspect(idx, 0) !== "rail") return null;
    }
    let first = roles.first;
    let last = roles.last;
    for (let idx = first - 1; idx >= startIdx; idx -= 1) {
      const kind = inspect(idx, -1);
      if (!kind) break;
      first = idx;
      if (kind === "edge") break;
    }
    for (let idx = last + 1; idx <= menu.endIdx; idx += 1) {
      const kind = inspect(idx, 1);
      if (!kind) break;
      last = idx;
      if (kind === "edge") break;
    }
    return supported ? { column, first, last } : null;
  }
  const leftSide = proveSide(left, false);
  return { left: leftSide, right: proveSide(right, true, leftSide) };
}

/** Locate the existing winning control on a hard row whose leading rail stays in the body. */
export function readMenuDisplayControlSlot(
  row: StructuralMenuRow, idx: number, roles: NonNullable<LiveViewportMenuAnalysis["displayRoles"]>,
  frame: ReturnType<typeof observeMenuDisplayFrame>,
) {
  const left = frame?.left;
  if (row.startsWrapped || row.startRawIdx !== row.endRawIdx || (left && idx >= left.first && idx <= left.last)) return null;
  const option = readMenuDisplayOption(row, idx, roles);
  if (!option || option.left < 0) return null;
  const { selector, marker } = option;
  const start = option.left + 1;
  for (let i = start; i < marker; i += 1) {
    if (i !== selector && row.text.charCodeAt(i) !== 0x20) return null;
  }
  return { start, selector, marker };
}

export function readMenuDisplayBody(
  row: StructuralMenuRow, idx: number, roles: LiveViewportMenuAnalysis["displayRoles"],
  frame: ReturnType<typeof observeMenuDisplayFrame>,
  projectedSlot?: { from: number; width: number },
): string {
  const left = frame?.left;
  const right = frame?.right;
  const raw = row.text;
  const start = left && idx >= left.first && idx <= left.last ? left.column + 1 : 0;
  const end = right && idx >= right.first && idx <= right.last ? raw.length - 1 : raw.length;
  const option = roles && readMenuDisplayOption(row, idx, roles, start > 0);
  if (!option) return raw.slice(start, end).trim();

  const { selector, marker, stateEnd } = option;
  const prefix = projectedSlot ? raw.slice(start, projectedSlot.from) + " ".repeat(projectedSlot.width)
    : selector < 0 ? raw.slice(start, marker) : raw.slice(start, selector) + " " + raw.slice(selector + 1, marker);
  const content = raw.slice(stateEnd, end);
  return (prefix + (stateEnd > marker ? content.trimStart() : content)).trim();
}

function areCompatibleChoiceOptions(
  prev: ParsedChoiceOption,
  curr: ParsedChoiceOption,
): boolean {
  if (prev.kind !== curr.kind) return false;
  if (prev.kind === "numbered") {
    return prev.ordinal !== null && curr.ordinal !== null && curr.ordinal === prev.ordinal + 1;
  }
  return true;
}

function hasTrailingPaddingOrBoxBorder(line: string): boolean {
  const len = line.length;
  if (len >= 2 && line[len - 1] === " " && line[len - 2] === " ") {
    return true;
  }
  let end = len - 1;
  while (end >= 0 && line[end] === " ") end -= 1;
  return end >= 0 && (line[end] === "│" || line[end] === "┃");
}

type PaddedPlainRowKind = "header" | "flat_selected" | "flat_unselected" | "footer" | "none";

function classifyPaddedPlainRow(rawLine: string): PaddedPlainRowKind {
  const trimmed = rawLine.trimEnd();
  if (
    !trimmed ||
    isBoxRuleLine(trimmed) ||
    isTranscriptOrProseBoundary(trimmed) ||
    SLASH_COMMAND_OPTION_RE.test(trimmed)
  ) {
    return "none";
  }
  const inner = unwrapBoxedRow(trimmed);
  if (!inner) return "none";
  if (PICKER_CONTROL_HINT_RE.test(inner)) return "footer";
  if (isExplicitChoiceHeaderLine(inner).isHeader) return "header";
  if (/^(?:[❯›▸▶●]\s*\S|>\s+\S)/.test(inner)) return "flat_selected";
  if (leadingSpaceCount(trimmed) >= 2 && inner.length <= 100 && !/^[•◦]\s/.test(inner)) {
    return "flat_unselected";
  }
  return "none";
}

function parsePhysicalChoiceOption(rawLine: string, rawIdx: number): ParsedChoiceOption | null {
  return parseChoiceOptionRow({
    startRawIdx: rawIdx,
    endRawIdx: rawIdx,
    startsWrapped: false,
    text: rawLine.trimEnd(),
  });
}

function joinRawSlice(rawLines: readonly string[], startIdx: number, endIdx: number): string {
  if (startIdx === endIdx) return (rawLines[startIdx] ?? "").trimEnd();
  const parts: string[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    parts.push(rawLines[i] ?? "");
  }
  return parts.join("").trimEnd();
}

/**
 * Control-local physical-option decomposition for ConPTY-padded rows: when a stitched multi-row
 * logical entry contains separately drawn physical choice options marked `isWrapped`, split ONLY
 * at compatible option boundaries with trailing right-padding / box border / matching option column
 * alignment (including plain non-numbered choice/approval modals when right-padded). Parses each
 * physical row once (O(N) over entry length) without re-parsing a growing concatenated prefix.
 * Callers adopt the split strictly when corroborated as an active structural menu.
 */
export function expandConPtyWrappedOptions(
  rows: readonly StructuralMenuRow[],
  rawLines: readonly string[],
  wrappedLines?: readonly boolean[],
): StructuralMenuRow[] | null {
  if (!wrappedLines || wrappedLines.length === 0) return null;
  let didSplit = false;
  const out: StructuralMenuRow[] = [];

  for (const entry of rows) {
    if (
      entry.endRawIdx <= entry.startRawIdx ||
      entry.startRawIdx < 0 ||
      entry.endRawIdx >= rawLines.length
    ) {
      out.push(entry);
      continue;
    }

    let entryDidSplit = false;
    const entryOut: StructuralMenuRow[] = [];
    let currStart = entry.startRawIdx;
    let currEnd = entry.startRawIdx;
    let currStartsWrapped = entry.startsWrapped;
    const firstRaw = rawLines[entry.startRawIdx] ?? "";
    let currHeadOpt: ParsedChoiceOption | null = currStartsWrapped
      ? null
      : parsePhysicalChoiceOption(firstRaw, entry.startRawIdx);
    let currHeadPlain: PaddedPlainRowKind | null = null;
    let entryHasPaddedFlatSelector: boolean | null = null;

    const hasPaddedFlatSelector = (): boolean => {
      if (entryHasPaddedFlatSelector !== null) return entryHasPaddedFlatSelector;
      entryHasPaddedFlatSelector = false;
      for (let k = entry.startRawIdx; k <= entry.endRawIdx; k += 1) {
        if (classifyPaddedPlainRow(rawLines[k] ?? "") === "flat_selected") {
          entryHasPaddedFlatSelector = true;
          break;
        }
      }
      return entryHasPaddedFlatSelector;
    };

    for (let r = entry.startRawIdx + 1; r <= entry.endRawIdx; r += 1) {
      const nextPhysical = rawLines[r] ?? "";
      const prevPhysical = rawLines[r - 1] ?? "";
      let shouldSplit = false;
      let nextOpt: ParsedChoiceOption | null = null;
      let nextPlain: PaddedPlainRowKind | null = null;

      if (wrappedLines[r]) {
        const prevPaddedOrBoxed = hasTrailingPaddingOrBoxBorder(prevPhysical);
        if (prevPaddedOrBoxed || currHeadOpt !== null) {
          nextOpt = parsePhysicalChoiceOption(nextPhysical, r);
          if (currHeadOpt && nextOpt && areCompatibleChoiceOptions(currHeadOpt, nextOpt)) {
            if (
              prevPaddedOrBoxed ||
              (nextOpt.bodyCol === currHeadOpt.bodyCol && nextOpt.bodyCol >= 2)
            ) {
              shouldSplit = true;
            }
          } else if (!currHeadOpt && nextOpt && prevPaddedOrBoxed) {
            const followingRaw = r + 1 < rawLines.length ? rawLines[r + 1] ?? "" : "";
            const followingOpt = followingRaw
              ? parsePhysicalChoiceOption(followingRaw, r + 1)
              : null;
            if (followingOpt && areCompatibleChoiceOptions(nextOpt, followingOpt)) {
              shouldSplit = true;
            }
          } else if (currHeadOpt && !nextOpt && prevPaddedOrBoxed) {
            const nextTrimmed = nextPhysical.trimEnd();
            const nextInner = unwrapBoxedRow(nextTrimmed);
            if (
              nextInner &&
              !isTranscriptOrProseBoundary(nextTrimmed) &&
              PICKER_CONTROL_HINT_RE.test(nextInner)
            ) {
              shouldSplit = true;
            }
          } else if (!currHeadOpt && !nextOpt && prevPaddedOrBoxed && hasPaddedFlatSelector()) {
            if (currHeadPlain === null) {
              currHeadPlain = currStartsWrapped
                ? "none"
                : classifyPaddedPlainRow(rawLines[currStart] ?? "");
            }
            nextPlain = classifyPaddedPlainRow(nextPhysical);
            if (
              (currHeadPlain === "header" &&
                (nextPlain === "flat_selected" || nextPlain === "flat_unselected")) ||
              ((currHeadPlain === "flat_selected" || currHeadPlain === "flat_unselected") &&
                (nextPlain === "flat_selected" ||
                  nextPlain === "flat_unselected" ||
                  nextPlain === "footer"))
            ) {
              shouldSplit = true;
            }
          }
        }
      }

      if (shouldSplit) {
        const trimmed = joinRawSlice(rawLines, currStart, currEnd);
        if (trimmed.trim().length > 0) {
          entryOut.push({
            startRawIdx: currStart,
            endRawIdx: currEnd,
            startsWrapped: currStartsWrapped,
            text: trimmed,
          });
        }
        currStart = r;
        currEnd = r;
        currStartsWrapped = false;
        currHeadOpt = nextOpt;
        currHeadPlain = nextPlain;
        entryDidSplit = true;
        didSplit = true;
      } else {
        currEnd = r;
      }
    }

    if (!entryDidSplit) {
      out.push(entry);
    } else {
      const finalTrimmed = joinRawSlice(rawLines, currStart, currEnd);
      if (finalTrimmed.trim().length > 0) {
        entryOut.push({
          startRawIdx: currStart,
          endRawIdx: currEnd,
          startsWrapped: currStartsWrapped,
          text: finalTrimmed,
        });
      }
      for (const piece of entryOut) out.push(piece);
    }
  }

  return didSplit ? out : null;
}

function isAnchoredMenuFooterLine(
  rows: readonly StructuralMenuRow[],
  idx: number,
  allowCancelOnly: boolean,
  ctx: StructuralMenuContext,
): boolean {
  const row = rows[idx]!;
  if (row.startsWrapped || isBoxRuleLine(row.text) || isTranscriptOrProseBoundary(row.text)) {
    return false;
  }
  const inner = unwrapBoxedRow(row.text);
  if (!inner || PROSE_COMMENTARY_RE.test(inner)) {
    return false;
  }
  if (PICKER_CONTROL_HINT_RE.test(inner)) {
    return true;
  }
  return (
    allowCancelOnly &&
    /\besc\s+(?:to\s+)?(?:cancel|skip)\b/i.test(inner) &&
    !ctx.isBorderedCancelFooter(rows, idx)
  );
}

function isAttachedAssistantContinuation(
  rows: readonly StructuralMenuRow[],
  idx: number,
): boolean {
  const row = rows[idx]!;
  if (leadingSpaceCount(row.text) < 2 || /^\s*[│┃]/.test(row.text)) {
    return false;
  }
  let prevStartRawIdx = row.startRawIdx;
  for (let k = idx - 1; k >= Math.max(0, idx - 6); k -= 1) {
    const prev = rows[k]!;
    if (prevStartRawIdx - prev.endRawIdx > 1) return false;
    if (isBoxRuleLine(prev.text)) return false;
    if (ASSISTANT_BULLET_RE.test(prev.text)) return true;
    if (leadingSpaceCount(prev.text) < 2 || /^\s*[│┃]/.test(prev.text)) return false;
    prevStartRawIdx = prev.startRawIdx;
  }
  return false;
}

function hasClosingFramedIdleFooterBelow(
  rows: readonly StructuralMenuRow[],
  fromIdx: number,
): boolean {
  for (let k = fromIdx + 1; k < rows.length; k += 1) {
    const row = rows[k]!;
    if (
      leadingSpaceCount(row.text) === 0 &&
      isBoxRuleLine(row.text) &&
      !/[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(row.text)
    ) {
      for (let m = k + 1; m < Math.min(rows.length, k + 3); m += 1) {
        if (isStandaloneIdleComposerFooter(rows[m]!.text)) {
          return true;
        }
      }
      return false;
    }
  }
  return false;
}

type AnchoredChoiceHeader = { headerIdx: number; hasQuestionCounter: boolean; qualified?: CompetingHeading };

function findLocallyAnchoredHeaderAbove(
  rows: readonly StructuralMenuRow[],
  optionStartIdx: number,
  isIgnored?: (idx: number) => boolean,
  qualify?: (headerIdx: number, text: string) => CompetingHeading | null,
): AnchoredChoiceHeader | null {
  let nonBlankNonRuleAbove = 0;
  let boxRulesCrossed = 0;
  let prevStartRawIdx = rows[optionStartIdx]!.startRawIdx;

  for (let i = optionStartIdx - 1; i >= 0 && nonBlankNonRuleAbove < 2; i -= 1) {
    if (isIgnored?.(i)) break;
    const row = rows[i]!;
    if (prevStartRawIdx - row.endRawIdx > 2) break;
    if (isBoxRuleLine(row.text)) {
      if (/[╰└]/.test(row.text)) break;
      // Never borrow a heading across the top horizontal rule of a framed idle composer panel
      // (`────\n❯ ...\n────\n  ? for shortcuts`).
      if (
        leadingSpaceCount(row.text) === 0 &&
        !/[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(row.text) &&
        hasClosingFramedIdleFooterBelow(rows, optionStartIdx)
      ) {
        break;
      }
      boxRulesCrossed += 1;
      if (boxRulesCrossed > 1) break;
      prevStartRawIdx = row.startRawIdx;
      continue;
    }
    if (
      row.startsWrapped ||
      isTranscriptOrProseBoundary(row.text) ||
      PROMPT_LINE_RE.test(row.text) ||
      COMPOSER_PROMPT_PREFIX_RE.test(row.text)
    ) {
      break;
    }
    // Never borrow an indented continuation line directly attached (no blank gap) beneath an
    // assistant reply bullet (`• Assistant reply:\n  Select an option:`).
    if (isAttachedAssistantContinuation(rows, i)) {
      break;
    }
    const inner = unwrapBoxedRow(row.text);
    // Treat empty boxed interior rows (`│       │`) like unboxed blank lines: do not burn the
    // non-blank header lookback budget, while keeping `prevStartRawIdx` unchanged so at most one
    // blank separator row (`prevStartRawIdx - row.endRawIdx <= 2`) is bridged.
    if (!inner) {
      continue;
    }
    nonBlankNonRuleAbove += 1;
    prevStartRawIdx = row.startRawIdx;

    if (qualify) {
      const qualified = qualify(i, inner);
      if (qualified) return { headerIdx: i, hasQuestionCounter: qualified.counter, qualified };
    } else {
      const check = isExplicitChoiceHeaderLine(inner);
      if (check.isHeader) return { headerIdx: i, hasQuestionCounter: check.hasQuestionCounter };
    }
  }
  return null;
}

function evaluateTrailingRowsAfterOptions(
  rows: readonly StructuralMenuRow[],
  optionEndIdx: number,
  ctx: StructuralMenuContext,
  isIgnored?: (idx: number) => boolean,
  isExactCancelFooter?: StructuralMenuContext["isExactCancelFooter"],
): {
  valid: boolean;
  footerIdx: number;
  exactCancelIdx: number;
  hasIdleFooterAfter: boolean;
  onlySinglePassiveStatusBar: boolean;
  trailingNonRuleCount: number;
} {
  let nonBlankNonRuleBelow = 0;
  let footerIdx = -1;
  let exactCancelIdx = -1;
  let hasIdleFooterAfter = false;
  let lastTrailingText = "";
  let prevEndRawIdx = rows[optionEndIdx]!.endRawIdx;

  for (let j = optionEndIdx + 1; j < rows.length; j += 1) {
    const row = rows[j]!;
    if (isBoxRuleLine(row.text)) continue;

    if (
      isIgnored?.(j) ||
      (!row.startsWrapped &&
        (PROMPT_LINE_RE.test(row.text) || COMPOSER_PROMPT_PREFIX_RE.test(row.text))) ||
      ASSISTANT_BULLET_RE.test(row.text) ||
      COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
      CODEX_WORKED_SUMMARY_RE.test(row.text) ||
      EXIT_CONFIRM_RE.test(row.text) ||
      isQuotedOrToolOutputLine(row.text) ||
      ctx.isWorkingLine(row.text)
    ) {
      return {
        valid: false,
        footerIdx: -1,
        exactCancelIdx: -1,
        hasIdleFooterAfter,
        onlySinglePassiveStatusBar: false,
        trailingNonRuleCount: nonBlankNonRuleBelow,
      };
    }

    nonBlankNonRuleBelow += 1;
    if (nonBlankNonRuleBelow > 4) {
      return {
        valid: false,
        footerIdx: -1,
        exactCancelIdx: -1,
        hasIdleFooterAfter,
        onlySinglePassiveStatusBar: false,
        trailingNonRuleCount: nonBlankNonRuleBelow,
      };
    }
    if (nonBlankNonRuleBelow <= 3 && row.startRawIdx - prevEndRawIdx <= 3) {
      if (isAnchoredMenuFooterLine(rows, j, true, ctx)) footerIdx = j;
      else if (isExactCancelFooter?.(row)) exactCancelIdx = j;
    }
    if (isStandaloneIdleComposerFooter(row.text)) {
      hasIdleFooterAfter = true;
    }
    lastTrailingText = row.text;
    prevEndRawIdx = row.endRawIdx;
  }

  const onlySinglePassiveStatusBar =
    nonBlankNonRuleBelow === 1 &&
    !hasIdleFooterAfter &&
    PASSIVE_STATUS_BAR_RE.test(lastTrailingText);

  return {
    valid: true,
    footerIdx,
    exactCancelIdx,
    hasIdleFooterAfter,
    onlySinglePassiveStatusBar,
    trailingNonRuleCount: nonBlankNonRuleBelow,
  };
}

interface EditablePromptHeadMatch {
  prefixLen: number;
  indentCols: number;
  leadingSpaces: number;
  hasBoxBorder: boolean;
  /** Column offset after the leading box border (`│`/`┃`) where the prompt body begins. */
  boxBodyIndent: number;
  /** Spaces between the leading box border (`│`/`┃`) and the prompt glyph (`❯`/`›`/`>`). */
  boxPromptGap: number;
}

function matchEditablePromptHead(text: string): EditablePromptHeadMatch | null {
  if (isBoxRuleLine(text) || ASSISTANT_BULLET_RE.test(text) || isQuotedOrToolOutputLine(text)) {
    return null;
  }
  const match = /^([ ]*(?:[│┃][ ]*)?[❯›>](?:[ ]|$))/.exec(text);
  if (!match) return null;
  const rawPrefix = match[1]!;
  const hasBoxBorder = /^[ ]*[│┃]/.test(rawPrefix);
  const indentCols = /[❯›>]$/.test(rawPrefix) ? rawPrefix.length + 1 : rawPrefix.length;
  let boxBodyIndent = 0;
  let boxPromptGap = 0;
  if (hasBoxBorder) {
    const barIdx = rawPrefix.search(/[│┃]/);
    const glyphIdx = rawPrefix.search(/[❯›>]/);
    boxBodyIndent = barIdx >= 0 ? indentCols - (barIdx + 1) : 0;
    boxPromptGap = barIdx >= 0 && glyphIdx > barIdx ? glyphIdx - (barIdx + 1) : 0;
  }
  return {
    prefixLen: rawPrefix.length,
    indentCols,
    leadingSpaces: leadingSpaceCount(text),
    hasBoxBorder,
    boxBodyIndent,
    boxPromptGap,
  };
}

export function isOuterEditablePromptHead(text: string): boolean {
  const head = matchEditablePromptHead(text);
  return head !== null && isOuterDraftHead(head);
}

function isOuterDraftHead(head: EditablePromptHeadMatch): boolean {
  return head.hasBoxBorder ? head.boxPromptGap < 2 : head.leadingSpaces === 0;
}

function findRowIndexAtRawY(rows: readonly StructuralMenuRow[], cy: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const row = rows[mid]!;
    if (cy < row.startRawIdx) {
      hi = mid - 1;
    } else if (cy > row.endRawIdx) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function hasSupersedingRowAfter(
  rows: readonly StructuralMenuRow[],
  endIdx: number,
  ctx: StructuralMenuContext,
  rejectChoiceOptions: boolean,
): boolean {
  for (let k = endIdx + 1; k < rows.length; k += 1) {
    const row = rows[k]!;
    if (isStructuralFrameBoxRule(row.text)) continue;
    if (
      (!row.startsWrapped &&
        (PROMPT_LINE_RE.test(row.text) || COMPOSER_PROMPT_PREFIX_RE.test(row.text))) ||
      ASSISTANT_BULLET_RE.test(row.text) ||
      COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
      CODEX_WORKED_SUMMARY_RE.test(row.text) ||
      ctx.isWorkingLine(row.text) ||
      (rejectChoiceOptions && parseChoiceOptionRow(row) !== null)
    ) {
      return true;
    }
  }
  return false;
}

function isDraftInternalHorizontalRule(
  row: StructuralMenuRow,
  minIndent: number,
  hasBoxBorder: boolean,
): boolean {
  if (hasBoxBorder) return false;
  if (leadingSpaceCount(row.text) < minIndent) return false;
  if (!isBoxRuleLine(row.text)) return false;
  return !/[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(row.text);
}

export function isStructuralFrameBoxRule(text: string): boolean {
  return isBoxRuleLine(text) && (leadingSpaceCount(text) < 2 || /[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(text));
}

function updateFenceState(text: string, openTickLen: number): number {
  if (openTickLen === 0) {
    const open = MARKDOWN_FENCE_OPEN_RE.exec(text);
    return open ? open[1]!.length : 0;
  }
  const close = MARKDOWN_FENCE_CLOSE_RE.exec(text);
  return close && close[1]!.length >= openTickLen ? 0 : openTickLen;
}

function computeMenuFences(rows: readonly StructuralMenuRow[], collectHeadingFences: boolean) {
  const fencedIndices = new Set<number>();
  const fencedHeadings = new Set<number>();
  let openIdx = -1;
  let openTickLen = 0;
  let headingFence: string | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const text = rows[i]!.text;
    const open: string | undefined = openIdx === -1 || (collectHeadingFences && headingFence === null)
      ? MARKDOWN_FENCE_OPEN_RE.exec(text)?.[1] : undefined;
    const close: string | undefined = openIdx !== -1 || headingFence?.[0] === "`"
      ? MARKDOWN_FENCE_CLOSE_RE.exec(text)?.[1] : undefined;
    if (openIdx === -1) {
      if (open) {
        openIdx = i;
        openTickLen = open.length;
      }
    } else if (close && close.length >= openTickLen) {
      for (let k = openIdx; k <= i; k += 1) fencedIndices.add(k);
      openIdx = -1;
      openTickLen = 0;
    }
    if (!collectHeadingFences) continue;
    if (headingFence === null) {
      headingFence = open ?? TILDE_FENCE_OPEN_RE.exec(text)?.[1] ?? null;
      if (headingFence) fencedHeadings.add(i);
    } else {
      fencedHeadings.add(i);
      const end = headingFence[0] === "`" ? close : TILDE_FENCE_CLOSE_RE.exec(text)?.[1];
      if (end && end.length >= headingFence.length) headingFence = null;
    }
  }
  return { fencedIndices, fencedHeadings };
}

function isComposerIndentedRow(text: string, minIndent: number, hasBoxBorder: boolean): boolean {
  return hasBoxBorder ? /^\s*[│┃]/.test(text) : leadingSpaceCount(text) >= minIndent;
}

function isPickerOrSubmitFooterRow(row: StructuralMenuRow): boolean {
  const inner = unwrapBoxedRow(row.text);
  return PICKER_CONTROL_HINT_RE.test(inner) || FREE_TEXT_SUBMIT_HINT_RE.test(inner);
}

const PASSIVE_STATUS_PATH_TRAIL_RE = /(?:[/\\._-]|\b[a-z]:\\)$/i;
const PASSIVE_STATUS_BAR_COL0_RE =
  /^(?:[│┃]\s*)?[a-z0-9][a-z0-9._\s/-]{1,40}\s+[·•|]\s+(?:[^·•|\r\n]{1,32}\s+[·•|]\s+)?(?:[~./\\]|[a-z]:\\|\S*(?:\/|\\)\S*)/i;
const PASSIVE_CONTEXT_STATUS_BARE_RE =
  /^\s{1,4}(?:[│┃]\s*)?\d{1,3}%\s+(?:context\s+)?left(?:\s*[│┃])?\s*$/i;
const PASSIVE_CONTEXT_STATUS_PREFIX_RE =
  /^\s{1,4}([│┃]\s*)?\d{1,3}%\s+(?:context\s+)?left/i;
const MAX_CONTEXT_RIGHT_LABEL_CHARS = 200;
const MAX_PASSIVE_STATUS_SEMANTIC_PREFIX_CHARS = 260;

export type WrappedExternalComponentKind = "none" | "passive_status" | "context_status";

/**
 * Collapses interior horizontal alignment runs (>= 2 spaces) into two spaces for external
 * passive-status prefix classification without charging alignment whitespace against the bounded
 * semantic prefix budget. Never alters user-authored draft text.
 */
function normalizeExternalPassivePrefix(text: string, maxChars: number): string {
  const len = text.length;
  if (len === 0) return "";
  let out = "";
  let i = 0;
  // Preserve leading indentation (up to 4 spaces) verbatim for anchor checks.
  while (i < len && i < 4 && text.charCodeAt(i) === 32) {
    out += " ";
    i += 1;
  }
  while (i < len && out.length < maxChars) {
    const c = text.charCodeAt(i);
    if (c === 32) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 32) {
        out += "  ";
        i += 2;
        while (i < len && text.charCodeAt(i) === 32) i += 1;
        continue;
      }
      out += " ";
      i += 1;
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

export function isCertifiedContextStatusWithRightLabel(text: string): boolean {
  if (text.length < 18) return false;
  const prefixMatch = PASSIVE_CONTEXT_STATUS_PREFIX_RE.exec(text.slice(0, 32));
  if (!prefixMatch) return false;
  let pos = prefixMatch[0].length;
  const len = text.length;
  while (pos < len && text.charCodeAt(pos) === 32) {
    pos += 1;
  }
  const gap = pos - prefixMatch[0].length;
  if (gap < 8 || pos >= len) return false;
  let end = len;
  while (end > pos && text.charCodeAt(end - 1) === 32) {
    end -= 1;
  }
  if (end <= pos) return false;
  if (prefixMatch[1]) {
    const lastCh = text[end - 1];
    if (lastCh === "│" || lastCh === "┃") {
      end -= 1;
      while (end > pos && text.charCodeAt(end - 1) === 32) {
        end -= 1;
      }
    }
  }
  const labelLen = end - pos;
  if (labelLen === 0 || labelLen > MAX_CONTEXT_RIGHT_LABEL_CHARS) return false;
  const rightLabel = text.slice(pos, end);
  if (/[\r\n]/.test(rightLabel) || /^[│┃]$/.test(rightLabel)) return false;
  return true;
}

export function isCertifiedPassiveStatusRow(text: string): boolean {
  if (!text) return false;
  if (
    PASSIVE_CONTEXT_STATUS_BARE_RE.test(text) ||
    isCertifiedContextStatusWithRightLabel(text)
  ) {
    return true;
  }
  return PASSIVE_STATUS_BAR_RE.test(
    normalizeExternalPassivePrefix(text, MAX_PASSIVE_STATUS_SEMANTIC_PREFIX_CHARS),
  );
}

/**
 * Classifies a leading physical row (or 2-row wrapped status prefix) as an anchored passive status
 * bar or right-labeled context-status bar across the full supported terminal width without
 * charging horizontal alignment padding against semantic bounds or scanning growing wrapped drafts.
 */
export function classifyWrappedExternalComponent(text: string): WrappedExternalComponentKind {
  if (text.length === 0) return "none";
  if (COMPOSER_PROMPT_PREFIX_RE.test(text) || isBoxRuleLine(text) || ASSISTANT_BULLET_RE.test(text)) {
    return "none";
  }
  if (PASSIVE_CONTEXT_STATUS_BARE_RE.test(text) || isCertifiedContextStatusWithRightLabel(text)) {
    return "context_status";
  }
  const normalizedPrefix = normalizeExternalPassivePrefix(
    text,
    MAX_PASSIVE_STATUS_SEMANTIC_PREFIX_CHARS,
  );
  if (PASSIVE_STATUS_BAR_RE.test(normalizedPrefix) || PASSIVE_STATUS_BAR_COL0_RE.test(normalizedPrefix)) {
    return "passive_status";
  }
  return "none";
}

/**
 * Recognizes a ConPTY/xterm soft-wrap seam between a previously classified passive/context status
 * component and a distinct anchored external footer row (standalone shortcuts/warning footer, or an
 * indented detail row directly above a standalone idle footer) across all supported terminal
 * widths without reparsing accumulated wrapped text.
 */
export function shouldBreakWrappedExternalFooterRow(
  prevKind: WrappedExternalComponentKind,
  rowText: string,
  nextRowText?: string | null,
): boolean {
  if (prevKind === "none") return false;
  if (isStandaloneIdleComposerFooter(rowText)) {
    return true;
  }
  if (
    prevKind === "context_status" &&
    nextRowText !== undefined &&
    nextRowText !== null &&
    isStandaloneIdleComposerFooter(nextRowText)
  ) {
    const indent = leadingSpaceCount(rowText);
    const trimmed = unwrapBoxedRow(rowText);
    if (
      indent >= 1 &&
      indent <= 4 &&
      trimmed.length > 0 &&
      normalizeExternalPassivePrefix(trimmed, 121).length <= 120 &&
      !/^[│┃]/.test(rowText.trimStart()) &&
      !/[.!?]$/.test(trimmed) &&
      !isBoxRuleLine(rowText) &&
      !PROMPT_LINE_RE.test(rowText) &&
      !COMPOSER_PROMPT_PREFIX_RE.test(rowText) &&
      !ASSISTANT_BULLET_RE.test(rowText) &&
      !PICKER_CONTROL_HINT_RE.test(trimmed) &&
      !FREE_TEXT_SUBMIT_HINT_RE.test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Recognizes an adjacent hard-painted continuation or detail line directly beneath a certified
 * passive status bar (e.g. `  gpt-5.4 high · 100% left · C:\Demo\` followed by
 * `  fixture\worktree`, or `  100% context left ...` followed by a short detail row directly above
 * `? for shortcuts`, with `isWrapped === false`). Requires certified passive-status provenance on
 * the preceding row; never matches uncertified prose, prompts, bullets, or pickers.
 */
export function isPassiveStatusBarContinuationLine(
  prevRow: StructuralMenuRow,
  row: StructuralMenuRow,
  prevWasAlreadyContinuation = false,
  nextRow?: StructuralMenuRow | null,
): boolean {
  if (row.startsWrapped) return false;
  if (row.startRawIdx - prevRow.endRawIdx !== 1) return false;
  if (!prevWasAlreadyContinuation && !isCertifiedPassiveStatusRow(prevRow.text)) return false;

  const indent = leadingSpaceCount(row.text);
  if (indent < 1 || indent > 4) return false;

  const trimmed = unwrapBoxedRow(row.text);
  if (!trimmed || normalizeExternalPassivePrefix(trimmed, 121).length > 120) return false;
  if (
    isBoxRuleLine(row.text) ||
    PROMPT_LINE_RE.test(row.text) ||
    COMPOSER_PROMPT_PREFIX_RE.test(row.text) ||
    ASSISTANT_BULLET_RE.test(row.text) ||
    isStandaloneIdleComposerFooter(row.text) ||
    PASSIVE_STATUS_BAR_RE.test(row.text) ||
    PICKER_CONTROL_HINT_RE.test(trimmed) ||
    FREE_TEXT_SUBMIT_HINT_RE.test(trimmed) ||
    EXIT_CONFIRM_RE.test(trimmed) ||
    COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
    CODEX_WORKED_SUMMARY_RE.test(row.text)
  ) {
    return false;
  }

  if (/^(?:[·•|]\s*\S|\d+%\s+(?:context\s+)?left\b)/i.test(trimmed)) {
    return true;
  }
  const prevEndsPathSegment = PASSIVE_STATUS_PATH_TRAIL_RE.test(prevRow.text.trimEnd());
  if (!/\s/.test(trimmed) && (/[/\\]/.test(trimmed) || prevEndsPathSegment)) {
    return true;
  }
  if (prevEndsPathSegment && /[/\\]/.test(trimmed) && !/[.!?]$/.test(trimmed)) {
    return true;
  }
  if (
    !prevWasAlreadyContinuation &&
    !/^[│┃]/.test(row.text.trimStart()) &&
    !/[.!?]$/.test(trimmed) &&
    nextRow &&
    nextRow.startRawIdx - row.endRawIdx <= 1 &&
    isStandaloneIdleComposerFooter(nextRow.text)
  ) {
    return true;
  }
  return false;
}

function hasExplicitIdleEditorFooterAfter(
  rows: readonly StructuralMenuRow[],
  fromIdx: number,
  ctx: StructuralMenuContext,
): boolean {
  let prevEndRawIdx = rows[fromIdx]!.endRawIdx;
  let nonRuleCount = 0;
  let boxRulesCrossed = 0;
  for (let k = fromIdx + 1; k < rows.length; k += 1) {
    const row = rows[k]!;
    if (row.startRawIdx - prevEndRawIdx > 3) return false;
    if (isStructuralFrameBoxRule(row.text)) {
      boxRulesCrossed += 1;
      if (boxRulesCrossed > 1) return false;
      prevEndRawIdx = row.endRawIdx;
      continue;
    }
    if (
      (!row.startsWrapped &&
        (PROMPT_LINE_RE.test(row.text) || COMPOSER_PROMPT_PREFIX_RE.test(row.text))) ||
      ASSISTANT_BULLET_RE.test(row.text) ||
      COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
      CODEX_WORKED_SUMMARY_RE.test(row.text) ||
      ctx.isWorkingLine(row.text) ||
      EXIT_CONFIRM_RE.test(row.text)
    ) {
      return false;
    }
    const inner = unwrapBoxedRow(row.text);
    if (isStandaloneIdleComposerFooter(row.text) || isCertifiedPassiveStatusRow(row.text)) {
      return true;
    }
    if (PICKER_CONTROL_HINT_RE.test(inner) || FREE_TEXT_SUBMIT_HINT_RE.test(inner)) {
      return false;
    }
    nonRuleCount += 1;
    if (nonRuleCount > 2) return false;
    prevEndRawIdx = row.endRawIdx;
  }
  return false;
}

function isBottomChromeLikeRow(row: StructuralMenuRow, ctx: StructuralMenuContext): boolean {
  return (
    isStandaloneIdleComposerFooter(row.text) ||
    isCertifiedPassiveStatusRow(row.text) ||
    EXIT_CONFIRM_RE.test(row.text) ||
    ctx.isWorkingLine(row.text) ||
    ASSISTANT_BULLET_RE.test(row.text) ||
    COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
    CODEX_WORKED_SUMMARY_RE.test(row.text)
  );
}

function hasIndependentEditorFooterAfter(
  rows: readonly StructuralMenuRow[],
  fromIdx: number,
  ctx: StructuralMenuContext,
): boolean {
  let prevEndRawIdx = rows[fromIdx]!.endRawIdx;
  let nonRuleCount = 0;
  for (let k = fromIdx + 1; k < rows.length; k += 1) {
    const row = rows[k]!;
    if (row.startRawIdx - prevEndRawIdx > 3) return false;
    if (isStructuralFrameBoxRule(row.text)) {
      return true;
    }
    if (
      (!row.startsWrapped &&
        (PROMPT_LINE_RE.test(row.text) || COMPOSER_PROMPT_PREFIX_RE.test(row.text))) ||
      ASSISTANT_BULLET_RE.test(row.text) ||
      COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
      CODEX_WORKED_SUMMARY_RE.test(row.text) ||
      ctx.isWorkingLine(row.text) ||
      EXIT_CONFIRM_RE.test(row.text)
    ) {
      return false;
    }
    nonRuleCount += 1;
    if (nonRuleCount > 3) return false;
    if (isStandaloneIdleComposerFooter(row.text) || isCertifiedPassiveStatusRow(row.text)) {
      return true;
    }
    prevEndRawIdx = row.endRawIdx;
  }
  return false;
}

function isUnindentedRelativeToHead(text: string, head: EditablePromptHeadMatch): boolean {
  if (!head.hasBoxBorder) {
    return leadingSpaceCount(text) < head.indentCols;
  }
  const barMatch = /^[ ]*[│┃]([ ]*)/.exec(text);
  if (!barMatch) {
    // Row outside the box border (e.g. a real picker footer rendered below `╰───╯`).
    return true;
  }
  return barMatch[1]!.length < Math.max(1, head.boxBodyIndent);
}

function breaksMultilineDraftBody(
  row: StructuralMenuRow,
  minIndent: number,
  hasBoxBorder: boolean,
  inOpenFence: boolean,
  headLeadingSpaces: number,
  headBoxBodyIndent = 0,
): boolean {
  if (isBoxRuleLine(row.text) && !isDraftInternalHorizontalRule(row, minIndent, hasBoxBorder)) {
    return true;
  }
  if (!isComposerIndentedRow(row.text, minIndent, hasBoxBorder)) return true;
  if (inOpenFence || row.startsWrapped) return false;
  const subHead = matchEditablePromptHead(row.text);
  if (!subHead) return false;
  // Under an unboxed column-0 prompt head (`› ...`), indented Markdown blockquotes (`  > ...`)
  // and interior quoted selector examples (`  › ...` / `  ❯ ...`) remain part of the draft body.
  if (!hasBoxBorder && headLeadingSpaces === 0 && !subHead.hasBoxBorder && subHead.leadingSpaces >= minIndent) {
    return false;
  }
  // Inside a boxed editor (`│ › ...`), interior Markdown blockquotes (`│   > ...`) and quoted
  // selectors (`│   › ...` / `│   ❯ ...`) aligned at or past the box body indent belong to the draft.
  if (hasBoxBorder && subHead.hasBoxBorder && subHead.boxPromptGap >= Math.max(2, headBoxBodyIndent)) {
    return false;
  }
  return true;
}

function findActiveEditableComposerSpan(
  rows: readonly StructuralMenuRow[],
  cursorRawY: number,
  cursorX: number,
  balancedFencedIndices: ReadonlySet<number>,
  ctx: StructuralMenuContext,
): EditableComposerSpan | null {
  if (!Number.isFinite(cursorRawY) || !Number.isFinite(cursorX) || cursorRawY < 0 || cursorX < 0) {
    return null;
  }
  const cy = Math.floor(cursorRawY);
  const cx = Math.floor(cursorX);
  const cursorIdx = findRowIndexAtRawY(rows, cy);
  if (cursorIdx === -1) return null;

  let headIdx = -1;
  let head: EditablePromptHeadMatch | null = null;
  let crossedLargeGapUpward = false;
  let crossedStructuredOptionPair = false;

  const cursorRow = rows[cursorIdx]!;
  const directHead = !cursorRow.startsWrapped ? matchEditablePromptHead(cursorRow.text) : null;

  const searchEnclosingHeadAbove = (
    requireOuterHead: "none" | "unboxed_col0" | "boxed_outer",
    nestedBoxPromptGap = 0,
  ): {
    headIdx: number;
    head: EditablePromptHeadMatch;
    crossedLargeGap: boolean;
    crossedStructuredOptionPair: boolean;
  } | null => {
    let fallback: {
      headIdx: number;
      head: EditablePromptHeadMatch;
      crossedLargeGap: boolean;
      crossedStructuredOptionPair: boolean;
    } | null = null;
    let prevStartRawIdx = cursorRow.startRawIdx;
    let crossedGap = false;
    for (let i = cursorIdx - 1; i >= 0; i -= 1) {
      const candidate = rows[i]!;
      if (isStructuralFrameBoxRule(candidate.text)) break;
      if (prevStartRawIdx - candidate.endRawIdx > 4) {
        crossedGap = true;
      }
      const matched = !candidate.startsWrapped ? matchEditablePromptHead(candidate.text) : null;
      if (matched) {
        const isIndentedNestedCandidate =
          (!matched.hasBoxBorder && matched.leadingSpaces >= 2) ||
          (matched.hasBoxBorder && matched.boxPromptGap >= 2);
        if (requireOuterHead === "unboxed_col0" && (matched.hasBoxBorder || matched.leadingSpaces !== 0)) {
          prevStartRawIdx = candidate.startRawIdx;
          continue;
        }
        if (
          requireOuterHead === "boxed_outer" &&
          (!matched.hasBoxBorder ||
            matched.boxPromptGap >= nestedBoxPromptGap ||
            nestedBoxPromptGap < Math.max(2, matched.boxBodyIndent))
        ) {
          prevStartRawIdx = candidate.startRawIdx;
          continue;
        }
        const minCaret = matched.hasBoxBorder ? 1 : matched.indentCols;
        const caretOk = !(cy === cursorRow.startRawIdx && cx < minCaret);
        let isStructuredOptionPair = false;
        const headOpt = parseChoiceOptionRow(candidate);
        if (headOpt) {
          const nextOpt = i + 1 <= cursorIdx ? parseChoiceOptionRow(rows[i + 1]!) : null;
          const prevOpt =
            i > 0 && candidate.startRawIdx - rows[i - 1]!.endRawIdx <= 2
              ? parseChoiceOptionRow(rows[i - 1]!)
              : null;
          if (
            (nextOpt && areCompatibleChoiceOptions(headOpt, nextOpt)) ||
            (prevOpt && areCompatibleChoiceOptions(prevOpt, headOpt))
          ) {
            isStructuredOptionPair = true;
          }
        }

        let validChain = caretOk;
        if (validChain) {
          let fenceTicks = 0;
          for (let k = i + 1; k <= cursorIdx; k += 1) {
            const bodyRow = rows[k]!;
            if (
              breaksMultilineDraftBody(
                bodyRow,
                matched.indentCols,
                matched.hasBoxBorder,
                fenceTicks > 0,
                matched.leadingSpaces,
                matched.boxBodyIndent,
              )
            ) {
              validChain = false;
              break;
            }
            fenceTicks = updateFenceState(bodyRow.text, fenceTicks);
          }
        }

        if (validChain) {
          if (!isIndentedNestedCandidate) {
            return {
              headIdx: i,
              head: matched,
              crossedLargeGap: crossedGap,
              crossedStructuredOptionPair: isStructuredOptionPair,
            };
          }
          if (!fallback) {
            fallback = {
              headIdx: i,
              head: matched,
              crossedLargeGap: crossedGap,
              crossedStructuredOptionPair: isStructuredOptionPair,
            };
          }
        }
        // Indented unboxed `  > ` / `  › ` or interior boxed `│   > ` / `│   › ` rows may be
        // blockquotes or selector examples inside an enclosing multiline draft — keep walking upward.
        if (!isIndentedNestedCandidate) {
          break;
        }
        prevStartRawIdx = candidate.startRawIdx;
        continue;
      }
      if (!candidate.startsWrapped && !/^\s*[│┃]/.test(candidate.text) && leadingSpaceCount(candidate.text) < 2) {
        break;
      }
      prevStartRawIdx = candidate.startRawIdx;
    }
    return fallback;
  };

  if (directHead) {
    const enclosing =
      !directHead.hasBoxBorder && directHead.leadingSpaces >= 2
        ? searchEnclosingHeadAbove("unboxed_col0")
        : directHead.hasBoxBorder && directHead.boxPromptGap >= 2
          ? searchEnclosingHeadAbove("boxed_outer", directHead.boxPromptGap)
          : null;
    if (enclosing) {
      headIdx = enclosing.headIdx;
      head = enclosing.head;
      crossedLargeGapUpward = enclosing.crossedLargeGap;
      crossedStructuredOptionPair = enclosing.crossedStructuredOptionPair;
    } else {
      if (cy === cursorRow.startRawIdx && cx < directHead.prefixLen) {
        return null;
      }
      headIdx = cursorIdx;
      head = directHead;
    }
  } else {
    const found = searchEnclosingHeadAbove("none");
    if (found) {
      headIdx = found.headIdx;
      head = found.head;
      crossedLargeGapUpward = found.crossedLargeGap;
      crossedStructuredOptionPair = found.crossedStructuredOptionPair;
    }
  }

  if (headIdx === -1 || !head) return null;

  let openFenceTicks = 0;
  for (let k = headIdx + 1; k <= cursorIdx; k += 1) {
    openFenceTicks = updateFenceState(rows[k]!.text, openFenceTicks);
  }

  const nextAfterHead = headIdx + 1 < rows.length ? rows[headIdx + 1]! : null;
  const nextOpensFence =
    nextAfterHead !== null &&
    MARKDOWN_FENCE_OPEN_RE.test(nextAfterHead.text) &&
    isComposerIndentedRow(nextAfterHead.text, head.indentCols, head.hasBoxBorder);
  const hasNearbyUnindentedPickerFooter = (() => {
    for (let k = headIdx + 1; k < Math.min(rows.length, headIdx + 5); k += 1) {
      const text = rows[k]!.text;
      if (isBoxRuleLine(text)) continue;
      if (isUnindentedRelativeToHead(text, head) && PICKER_CONTROL_HINT_RE.test(unwrapBoxedRow(text))) {
        return true;
      }
    }
    return false;
  })();

  const headIsChoiceOption = parseChoiceOptionRow(rows[headIdx]!) !== null;
  const headerAboveHead = findLocallyAnchoredHeaderAbove(rows, headIdx);
  const allowDownwardExtension =
    cursorIdx > headIdx ||
    nextOpensFence ||
    (headerAboveHead === null && !hasNearbyUnindentedPickerFooter);

  // Single O(N) forward pass: absorb interior chrome-looking lines when ordinary/fenced indented
  // draft rows continue below them, when enclosed strictly above an independent closing editor
  // frame rule, or when a separate external footer stack sits strictly beneath quoted footer lines,
  // while leaving a genuine single trailing external footer stack out. Indented picker/submit hint
  // rows at the tail are only absorbed if an explicit idle composer footer sits directly below them.
  let endIdx = cursorIdx;
  let endIdxBeforeLargeGap = cursorIdx;
  let endIdxWithQuotedHints = cursorIdx;
  let endIdxWithQuotedHintsBeforeLargeGap = cursorIdx;
  let hasNonChromeDraftBelowCursor = false;
  let hasNonChromeBeforeLargeGap = false;
  let crossedLargeGapDownward = false;
  let crossedLargeGapWithQuotedHints = false;
  let lastEnclosedSafeIdx = cursorIdx;
  let lastEnclosedSafeBeforeLargeGap = cursorIdx;
  let crossedLargeGapEnclosedSafe = false;
  let lastEnclosedNonPickerIdx = cursorIdx;
  let lastEnclosedNonPickerBeforeLargeGap = cursorIdx;
  let crossedLargeGapEnclosedNonPicker = false;
  let lastEnclosedAnyIdx = cursorIdx;
  let lastEnclosedAnyBeforeLargeGap = cursorIdx;
  let crossedLargeGapEnclosedAny = false;
  let breakIdx = -1;
  const candidateChromeMeta: Array<{
    idx: number;
    isPassiveStatus: boolean;
    isPassiveContinuation: boolean;
    isShortcutsFooter: boolean;
    isIdleFooter: boolean;
    beforeLargeGap: boolean;
  }> = [];
  if (allowDownwardExtension) {
    // Precompute O(N) suffix footer visibility once so right-hand context-status rows and
    // repeated footer-shaped draft rows never rescan the viewport suffix quadratically.
    const suffixHasPassive = new Uint8Array(rows.length);
    const suffixHasShortcuts = new Uint8Array(rows.length);
    const parsedIdleByRow: Array<ParsedIdleComposerFooter | null | undefined> = new Array(
      rows.length,
    );
    const passiveStatusByRow = new Int8Array(rows.length);
    const otherBarrierByRow = new Int8Array(rows.length);
    const getParsedIdle = (idx: number): ParsedIdleComposerFooter | null => {
      const cached = parsedIdleByRow[idx];
      if (cached !== undefined) return cached;
      const parsed = parseStandaloneIdleComposerFooter(rows[idx]!.text);
      parsedIdleByRow[idx] = parsed;
      return parsed;
    };
    const isRowPassive = (idx: number): boolean => {
      const cached = passiveStatusByRow[idx]!;
      if (cached !== 0) return cached === 1;
      const val = isCertifiedPassiveStatusRow(rows[idx]!.text);
      passiveStatusByRow[idx] = val ? 1 : -1;
      return val;
    };
    const isRowOtherBarrier = (idx: number): boolean => {
      const cached = otherBarrierByRow[idx]!;
      if (cached !== 0) return cached === 1;
      const r = rows[idx]!;
      const val =
        isStructuralFrameBoxRule(r.text) ||
        (!r.startsWrapped &&
          (PROMPT_LINE_RE.test(r.text) || COMPOSER_PROMPT_PREFIX_RE.test(r.text))) ||
        ASSISTANT_BULLET_RE.test(r.text) ||
        COMPLETED_SUMMARY_LINE_RE.test(r.text) ||
        CODEX_WORKED_SUMMARY_RE.test(r.text) ||
        ctx.isWorkingLine(r.text);
      otherBarrierByRow[idx] = val ? 1 : -1;
      return val;
    };

    const hasContiguousShortcutsStackAt = (idx: number): boolean => {
      if (idx + 1 >= rows.length) return false;
      const next = rows[idx + 1]!;
      if (next.startRawIdx - rows[idx]!.endRawIdx !== 1) return false;
      if (getParsedIdle(idx + 1)?.hasShortcuts === true) return true;
      return (
        idx + 2 < rows.length &&
        rows[idx + 2]!.startRawIdx - next.endRawIdx === 1 &&
        getParsedIdle(idx + 2)?.hasShortcuts === true &&
        isPassiveStatusBarContinuationLine(rows[idx]!, next, false, rows[idx + 2]!)
      );
    };

    let trailingPassiveVisible = false;
    let trailingShortcutsVisible = false;
    for (let k = rows.length - 1; k > cursorIdx; k -= 1) {
      suffixHasPassive[k] = trailingPassiveVisible ? 1 : 0;
      suffixHasShortcuts[k] = trailingShortcutsVisible ? 1 : 0;
      if (isRowOtherBarrier(k)) {
        trailingPassiveVisible = false;
        trailingShortcutsVisible = false;
      } else {
        if (
          isRowPassive(k) &&
          (!isCertifiedContextStatusWithRightLabel(rows[k]!.text) ||
            (suffixHasShortcuts[k] === 1 &&
              (rows[k]!.startRawIdx - rows[k - 1]!.endRawIdx >= 2 ||
                hasContiguousShortcutsStackAt(k))))
        ) {
          trailingPassiveVisible = true;
        }
        if (getParsedIdle(k)?.hasShortcuts === true) {
          trailingShortcutsVisible = true;
        }
      }
    }

    let scanFenceTicks = openFenceTicks;
    let prevEndRawIdx = rows[cursorIdx]!.endRawIdx;
    let pendingLargeGap = false;
    let passiveStatusTailDepth = 0;
    for (let j = cursorIdx + 1; j < rows.length; j += 1) {
      const row = rows[j]!;
      if (
        breaksMultilineDraftBody(
          row,
          head.indentCols,
          head.hasBoxBorder,
          scanFenceTicks > 0,
          head.leadingSpaces,
          head.boxBodyIndent,
        )
      ) {
        breakIdx = j;
        break;
      }
      const maxNormalGap = scanFenceTicks > 0 ? 4 : 2;
      if (!pendingLargeGap && row.startRawIdx - prevEndRawIdx > maxNormalGap) {
        pendingLargeGap = true;
        endIdxBeforeLargeGap = endIdx;
        endIdxWithQuotedHintsBeforeLargeGap = endIdxWithQuotedHints;
        hasNonChromeBeforeLargeGap = hasNonChromeDraftBelowCursor;
        lastEnclosedSafeBeforeLargeGap = lastEnclosedSafeIdx;
        lastEnclosedNonPickerBeforeLargeGap = lastEnclosedNonPickerIdx;
        lastEnclosedAnyBeforeLargeGap = lastEnclosedAnyIdx;
      }
      const isBalancedFenced = balancedFencedIndices.has(j);
      const rawPassiveStatus = !isBalancedFenced && scanFenceTicks === 0 && isRowPassive(j);
      // Right-hand aligned context-status labels (e.g. `  100% context left     Café Notes`) are
      // treated as external only when corroborated by a lower shortcuts footer AND positive
      // external topology: detached above by a blank row, OR preceded by already non-empty editor
      // content while immediately contiguous with the lower [optional detail +] shortcuts stack.
      const hasNonEmptyDraftAbove =
        hasNonChromeDraftBelowCursor ||
        cursorIdx > headIdx ||
        (cy === rows[headIdx]!.startRawIdx && cx > head.prefixLen);
      const isPassiveStatus =
        rawPassiveStatus &&
        (!isCertifiedContextStatusWithRightLabel(row.text) ||
          (suffixHasShortcuts[j] === 1 &&
            (row.startRawIdx - prevEndRawIdx >= 2 ||
              (hasNonEmptyDraftAbove && hasContiguousShortcutsStackAt(j)))));
      const isPassiveContinuation =
        !isBalancedFenced &&
        scanFenceTicks === 0 &&
        j > cursorIdx + 1 &&
        passiveStatusTailDepth > 0 &&
        passiveStatusTailDepth <= 2 &&
        isPassiveStatusBarContinuationLine(
          rows[j - 1]!,
          row,
          passiveStatusTailDepth > 1,
          rows[j + 1] ?? null,
        );
      if (isPassiveStatus) {
        passiveStatusTailDepth = 1;
      } else if (isPassiveContinuation) {
        passiveStatusTailDepth += 1;
      } else {
        passiveStatusTailDepth = 0;
      }
      const parsedIdle = isBalancedFenced ? null : getParsedIdle(j);
      const isShortcuts = parsedIdle?.hasShortcuts === true;
      const isIdleFooter = parsedIdle !== null;
      const isOtherBottomChrome =
        !isBalancedFenced &&
        (EXIT_CONFIRM_RE.test(row.text) ||
          ctx.isWorkingLine(row.text) ||
          ASSISTANT_BULLET_RE.test(row.text) ||
          COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
          CODEX_WORKED_SUMMARY_RE.test(row.text));
      const isBottomChrome = isPassiveStatus || isIdleFooter || isOtherBottomChrome;
      const isPickerHint = !isBalancedFenced && isPickerOrSubmitFooterRow(row);

      candidateChromeMeta.push({
        idx: j,
        isPassiveStatus,
        isPassiveContinuation,
        isShortcutsFooter: isShortcuts,
        isIdleFooter,
        beforeLargeGap: !pendingLargeGap,
      });

      lastEnclosedAnyIdx = j;
      if (pendingLargeGap) {
        crossedLargeGapEnclosedAny = true;
      }
      if (!isPickerHint) {
        lastEnclosedNonPickerIdx = j;
        if (pendingLargeGap) {
          crossedLargeGapEnclosedNonPicker = true;
        }
        if (!isOtherBottomChrome) {
          lastEnclosedSafeIdx = j;
          if (pendingLargeGap) {
            crossedLargeGapEnclosedSafe = true;
          }
        }
      }

      if (balancedFencedIndices.has(j) || (!isPassiveContinuation && !isBottomChrome)) {
        endIdxWithQuotedHints = j;
        if (pendingLargeGap) {
          crossedLargeGapWithQuotedHints = true;
        }
        if (balancedFencedIndices.has(j) || !isPickerHint) {
          endIdx = j;
          hasNonChromeDraftBelowCursor = true;
          if (pendingLargeGap) {
            crossedLargeGapDownward = true;
          }
        }
      }
      scanFenceTicks = updateFenceState(row.text, scanFenceTicks);
      prevEndRawIdx = row.endRawIdx;
    }

    // Respect an independent closing editor frame rule (`╰───╯` / `────────`): indented or boxed
    // rows sitting strictly before that closing rule are enclosed user content (never the terminal's
    // external footer, which renders below the closing rule).
    const hasClosingFrameRule = breakIdx !== -1 && isStructuralFrameBoxRule(rows[breakIdx]!.text);
    if (hasClosingFrameRule) {
      const allowEnclosedOtherChrome =
        head.hasBoxBorder || hasExplicitIdleEditorFooterAfter(rows, breakIdx - 1, ctx);
      const enclosedTarget = allowEnclosedOtherChrome
        ? lastEnclosedNonPickerIdx
        : lastEnclosedSafeIdx;
      const enclosedBeforeGap = allowEnclosedOtherChrome
        ? lastEnclosedNonPickerBeforeLargeGap
        : lastEnclosedSafeBeforeLargeGap;
      const enclosedCrossedGap = allowEnclosedOtherChrome
        ? crossedLargeGapEnclosedNonPicker
        : crossedLargeGapEnclosedSafe;
      if (enclosedTarget > endIdx) {
        endIdx = enclosedTarget;
        endIdxBeforeLargeGap = enclosedBeforeGap;
        hasNonChromeDraftBelowCursor = true;
        crossedLargeGapDownward = enclosedCrossedGap;
      }
      if (lastEnclosedAnyIdx > endIdxWithQuotedHints) {
        endIdxWithQuotedHints = lastEnclosedAnyIdx;
        endIdxWithQuotedHintsBeforeLargeGap = lastEnclosedAnyBeforeLargeGap;
        crossedLargeGapWithQuotedHints = crossedLargeGapEnclosedAny;
      }
    } else if (lastEnclosedSafeIdx > endIdx && candidateChromeMeta.length > 0) {
      // In an unboxed editor without a closing rule, retain an indented passive-status block or
      // shortcuts-footer line as quoted user content ONLY when a separate external footer of the
      // corresponding class appears strictly below it (O(1) lookup from precomputed suffix tables).
      let quotedUnboxedEnd = endIdx;
      let quotedUnboxedBeforeGap = endIdxBeforeLargeGap;
      let quotedUnboxedCrossedGap = crossedLargeGapDownward;
      for (let m = 0; m < candidateChromeMeta.length; m += 1) {
        const entry = candidateChromeMeta[m]!;
        if (entry.idx <= endIdx) continue;
        if (entry.isPassiveStatus) {
          let blockEnd = entry.idx;
          let blockBeforeGap = entry.beforeLargeGap;
          while (
            m + 1 < candidateChromeMeta.length &&
            candidateChromeMeta[m + 1]!.isPassiveContinuation
          ) {
            m += 1;
            blockEnd = candidateChromeMeta[m]!.idx;
            blockBeforeGap = blockBeforeGap && candidateChromeMeta[m]!.beforeLargeGap;
          }
          if (suffixHasPassive[blockEnd] === 1) {
            quotedUnboxedEnd = blockEnd;
            if (blockBeforeGap) {
              quotedUnboxedBeforeGap = blockEnd;
            } else {
              quotedUnboxedCrossedGap = true;
            }
          } else {
            break;
          }
        } else if (entry.isShortcutsFooter) {
          if (suffixHasShortcuts[entry.idx] === 1) {
            quotedUnboxedEnd = entry.idx;
            if (entry.beforeLargeGap) {
              quotedUnboxedBeforeGap = entry.idx;
            } else {
              quotedUnboxedCrossedGap = true;
            }
          } else {
            break;
          }
        } else if (
          entry.isIdleFooter &&
          entry.idx + 1 < rows.length &&
          rows[entry.idx + 1]!.startRawIdx - rows[entry.idx]!.endRawIdx >= 2 &&
          suffixHasShortcuts[entry.idx] === 1
        ) {
          quotedUnboxedEnd = entry.idx;
          if (entry.beforeLargeGap) {
            quotedUnboxedBeforeGap = entry.idx;
          } else {
            quotedUnboxedCrossedGap = true;
          }
        } else {
          break;
        }
      }
      if (quotedUnboxedEnd > endIdx) {
        endIdx = quotedUnboxedEnd;
        endIdxBeforeLargeGap = quotedUnboxedBeforeGap;
        hasNonChromeDraftBelowCursor = true;
        crossedLargeGapDownward = quotedUnboxedCrossedGap;
      }
    }
  }

  if (
    endIdxWithQuotedHints > endIdx &&
    hasExplicitIdleEditorFooterAfter(rows, endIdxWithQuotedHints, ctx)
  ) {
    endIdx = endIdxWithQuotedHints;
    endIdxBeforeLargeGap = endIdxWithQuotedHintsBeforeLargeGap;
    hasNonChromeDraftBelowCursor = true;
    crossedLargeGapDownward = crossedLargeGapWithQuotedHints;
  }

  let hasFooterAfterDraft = hasIndependentEditorFooterAfter(rows, endIdx, ctx);
  if (crossedLargeGapDownward && !hasFooterAfterDraft) {
    endIdx = endIdxBeforeLargeGap;
    hasNonChromeDraftBelowCursor = hasNonChromeBeforeLargeGap;
    hasFooterAfterDraft = hasIndependentEditorFooterAfter(rows, endIdx, ctx);
  }

  // Choice-shaped multiline spans (`1. ... / 2. ...`, `[ ] / [ ]`, `( ) / ( )`) are resolved from
  // current panel geometry independently of any expected payload: allow genuine multiline list
  // prompts under an explicit idle editor footer (or with non-option prose continuations), while
  // keeping header-anchored or bare headerless/footerless choice runs conservative.
  if (headIsChoiceOption) {
    const headOpt = parseChoiceOptionRow(rows[headIdx]!)!;
    let prevOpt: ParsedChoiceOption | null = headOpt;
    let hasCompatibleOptionContinuation = false;
    let hasNonOptionContinuation = false;
    for (let k = headIdx + 1; k <= endIdx; k += 1) {
      const opt = parseChoiceOptionRow(rows[k]!);
      if (opt && prevOpt && areCompatibleChoiceOptions(prevOpt, opt)) {
        hasCompatibleOptionContinuation = true;
        prevOpt = opt;
      } else {
        hasNonOptionContinuation = true;
        prevOpt = null;
      }
    }
    if (crossedStructuredOptionPair || hasCompatibleOptionContinuation) {
      if (headerAboveHead !== null) {
        return null;
      }
      const hasExplicitIdleFooter = hasExplicitIdleEditorFooterAfter(rows, endIdx, ctx);
      if (!hasExplicitIdleFooter && !hasNonOptionContinuation) {
        if (cursorIdx > headIdx) {
          return null;
        }
        endIdx = cursorIdx;
        hasNonChromeDraftBelowCursor = false;
        hasFooterAfterDraft = hasIndependentEditorFooterAfter(rows, endIdx, ctx);
      }
    }
  }

  // Do not swallow a standalone question/picker's own indented submit/control footer (e.g.
  // `  Question 1/1: Enter your answer\n› \n  Enter to submit · Esc to cancel` with caret on the
  // footer row) as a multiline draft continuation when no independent editor footer sits below it.
  if (
    cursorIdx > headIdx &&
    !balancedFencedIndices.has(cursorIdx) &&
    !hasNonChromeDraftBelowCursor &&
    !hasFooterAfterDraft &&
    PICKER_CONTROL_HINT_RE.test(unwrapBoxedRow(cursorRow.text))
  ) {
    const headBody = unwrapBoxedRow(rows[headIdx]!.text).replace(/^[❯›>]\s*/, "").trim();
    if (headBody.length === 0 || headerAboveHead !== null) {
      return null;
    }
  }

  // Require positive live-editor corroboration when crossing a blank-paragraph gap (>4 physical
  // rows) upward or when the live caret sits directly on a chrome-shaped continuation line
  // (e.g. final indented `• Working (...)` inside a multiline doc draft with an independent footer).
  const cursorIsChromeContinuation =
    cursorIdx > headIdx &&
    !balancedFencedIndices.has(cursorIdx) &&
    isBottomChromeLikeRow(cursorRow, ctx);
  if (
    cursorIsChromeContinuation &&
    (headIsChoiceOption || (!hasNonChromeDraftBelowCursor && !hasFooterAfterDraft))
  ) {
    return null;
  }
  if (crossedLargeGapUpward && (headIsChoiceOption || (!hasFooterAfterDraft && openFenceTicks === 0))) {
    return null;
  }

  if (hasSupersedingRowAfter(rows, endIdx, ctx, false)) {
    return null;
  }

  return { startIdx: headIdx, endIdx, isMultiline: endIdx > headIdx };
}

interface ExpectedDraftItem {
  body: string;
  blanksBefore: number;
}

function compileExpectedDraftItems(
  acknowledgedDraftLines: readonly string[] | null | undefined,
): { items: ExpectedDraftItem[]; trailingBlanks: number; maxInteriorBlanks: number } | null {
  if (!acknowledgedDraftLines || acknowledgedDraftLines.length < 2) return null;
  const headBody = acknowledgedDraftLines[0]!.trimEnd();
  const items: ExpectedDraftItem[] = [{ body: headBody, blanksBefore: 0 }];
  let pendingBlanks = 0;
  let maxInteriorBlanks = 0;
  for (let i = 1; i < acknowledgedDraftLines.length; i += 1) {
    const body = acknowledgedDraftLines[i]!.trimEnd();
    if (body.length === 0) {
      pendingBlanks += 1;
      continue;
    }
    if (pendingBlanks > maxInteriorBlanks) {
      maxInteriorBlanks = pendingBlanks;
    }
    items.push({ body, blanksBefore: pendingBlanks });
    pendingBlanks = 0;
  }
  if (items.length === 1 && (!headBody.trim() || pendingBlanks === 0)) return null;
  return { items, trailingBlanks: pendingBlanks, maxInteriorBlanks };
}

function extractExactDraftRowBody(
  text: string,
  head: EditablePromptHeadMatch,
  isHeadRow: boolean,
): string | null {
  if (isHeadRow) {
    let body = text.slice(head.prefixLen);
    if (head.hasBoxBorder) {
      body = body.replace(/[│┃]\s*$/, "");
    }
    return body.trimEnd();
  }
  if (!head.hasBoxBorder) {
    if (leadingSpaceCount(text) < head.indentCols) return null;
    return text.slice(head.indentCols).trimEnd();
  }
  const barIdx = text.search(/[│┃]/);
  if (barIdx === -1) return null;
  let afterBar = text.slice(barIdx + 1).replace(/[│┃]\s*$/, "");
  // Strip only the documented provider box margin (`boxBodyIndent`, or leading box padding up to
  // `boxBodyIndent` spaces) while preserving every interior space and tab verbatim.
  let strip = 0;
  const maxStrip = Math.max(1, head.boxBodyIndent);
  while (strip < maxStrip && strip < afterBar.length && afterBar[strip] === " ") {
    strip += 1;
  }
  if (strip === 0) return null;
  afterBar = afterBar.slice(strip);
  return afterBar.trimEnd();
}

/**
 * Caret-anchored, linear O(N) corroboration of bounded local acknowledged draft lines against
 * rendered live viewport rows. Preserves exact interior characters/spaces/tabs and hard physical
 * blank-row continuity; tests at most one enclosing prompt head (plus a col-0 enclosing head if
 * the caret sits on an indented blockquote/selector line), avoiding overlapping prefix re-scans.
 */
function matchAcknowledgedDraftSpan(
  rows: readonly StructuralMenuRow[],
  cursorRawY: number,
  cursorX: number,
  acknowledgedDraftLines: readonly string[] | null | undefined,
  ctx: StructuralMenuContext,
  rawRowCount?: number,
): { span: EditableComposerSpan; physicalEnd: number | null } | null {
  const compiled = compileExpectedDraftItems(acknowledgedDraftLines);
  if (!compiled || compiled.items.length > rows.length) return null;
  if (!Number.isFinite(cursorRawY) || !Number.isFinite(cursorX) || cursorRawY < 0 || cursorX < 0) {
    return null;
  }

  const { items, trailingBlanks, maxInteriorBlanks } = compiled;
  const cy = Math.floor(cursorRawY);
  const cx = Math.floor(cursorX);

  // Locate the logical row at or directly above `cy` (allowing caret on an authored interior or
  // trailing blank line).
  let anchorIdx = findRowIndexAtRawY(rows, cy);
  if (anchorIdx === -1 && (trailingBlanks > 0 || maxInteriorBlanks > 0)) {
    for (let k = rows.length - 1; k >= 0; k -= 1) {
      const row = rows[k]!;
      if (row.endRawIdx < cy) {
        const nextRow = k + 1 < rows.length ? rows[k + 1]! : null;
        if (nextRow && cy < nextRow.startRawIdx && cy - row.endRawIdx <= maxInteriorBlanks) {
          anchorIdx = k;
        } else if (trailingBlanks > 0 && cy <= row.endRawIdx + trailingBlanks) {
          anchorIdx = k;
        }
        break;
      }
      if (row.startRawIdx < cy) break;
    }
  }
  if (anchorIdx === -1) return null;

  const verifyHeadAt = (headIdx: number, head: EditablePromptHeadMatch) => {
    const endIdx = headIdx + items.length - 1;
    if (headIdx < 0 || endIdx >= rows.length) return null;
    const headRow = rows[headIdx]!;
    const endRow = rows[endIdx]!;
    if (cy < headRow.startRawIdx || cy > endRow.endRawIdx + trailingBlanks) return null;
    if (cy === headRow.startRawIdx && cx < head.prefixLen) return null;
    if (extractExactDraftRowBody(headRow.text, head, true) !== items[0]!.body) return null;

    // Fast O(1) tail check before scanning interior rows.
    const lastExpected = items[items.length - 1]!;
    if (
      isStructuralFrameBoxRule(endRow.text) ||
      extractExactDraftRowBody(endRow.text, head, headIdx === endIdx) !== lastExpected.body
    ) {
      return null;
    }

    for (let k = 1; k < items.length; k += 1) {
      const row = rows[headIdx + k]!;
      const prev = rows[headIdx + k - 1]!;
      const actualBlanks = row.startRawIdx - prev.endRawIdx - 1;
      if (actualBlanks !== items[k]!.blanksBefore) return null;
      if (isStructuralFrameBoxRule(row.text)) return null;
      if (extractExactDraftRowBody(row.text, head, false) !== items[k]!.body) return null;
    }

    let physicalEnd: number | null = endRow.endRawIdx;
    if (trailingBlanks > 0) {
      const next = rows[endIdx + 1];
      const gap = next ? next.startRawIdx - endRow.endRawIdx - 1
        : rawRowCount === undefined ? null : rawRowCount - endRow.endRawIdx - 1;
      if (items.length === 1 && (!next || next.startsWrapped || !isStructuralFrameBoxRule(next.text) || gap !== trailingBlanks)) return null;
      if (gap !== null && gap < trailingBlanks) return null;
      physicalEnd = gap === null ? null : endRow.endRawIdx + trailingBlanks;
    }

    if (hasSupersedingRowAfter(rows, endIdx, ctx, true)) return null;
    return { span: { startIdx: headIdx, endIdx, isMultiline: endIdx > headIdx }, physicalEnd };
  };

  // Single bounded upward walk from `anchorIdx` (at most `items.length - 1` logical rows):
  // find the unique enclosing prompt head (preferring a column-0 unboxed head if `anchorIdx` is an
  // indented continuation/blockquote, and stopping immediately at the first boxed or col-0 head).
  const minHeadIdx = Math.max(0, anchorIdx - (items.length - 1));
  const anchorRow = rows[anchorIdx]!;
  const directHead = !anchorRow.startsWrapped ? matchEditablePromptHead(anchorRow.text) : null;
  if (directHead && isOuterDraftHead(directHead)) {
    return verifyHeadAt(anchorIdx, directHead);
  }

  let indentedFallback: { idx: number; head: EditablePromptHeadMatch } | null =
    directHead ? { idx: anchorIdx, head: directHead } : null;

  for (let i = anchorIdx - 1; i >= minHeadIdx; i -= 1) {
    const candidate = rows[i]!;
    if (isStructuralFrameBoxRule(candidate.text)) break;
    const matched = !candidate.startsWrapped ? matchEditablePromptHead(candidate.text) : null;
    if (matched) {
      if (isOuterDraftHead(matched)) {
        return verifyHeadAt(i, matched);
      }
      if (!indentedFallback) {
        indentedFallback = { idx: i, head: matched };
      }
      continue;
    }
    if (!candidate.startsWrapped && !/^\s*[│┃]/.test(candidate.text) && leadingSpaceCount(candidate.text) < 2) {
      break;
    }
  }

  return indentedFallback ? verifyHeadAt(indentedFallback.idx, indentedFallback.head) : null;
}

export function unquotedHeadingText(text: string): { shadow: string; literalEnds: ReadonlyMap<number, number> | null } {
  if (!/['"`]/.test(text)) return { shadow: text, literalEnds: null };
  const chars = Array.from(text);
  const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{M}\p{N}\p{Pc}]/u.test(char);
  const escaped: boolean[] = [];
  const offsets = [0];
  let backslash = false;
  for (const char of chars) {
    escaped.push(backslash);
    backslash = char === "\\" && !backslash;
    offsets.push(offsets[offsets.length - 1]! + char.length);
  }
  const nextTick = (i: number) => {
    let end = i + 1;
    while (chars[end] === "`") end += 1;
    return end;
  };
  // Pair completed outside atoms for the provisional single-quote reading. Strict
  // openers replace orphan openers of the same family. Each candidate is pushed
  // and popped at most once, including tentative openers inside a completed atom.
  const pairedEnds: number[] = [];
  if (text.includes("'")) {
    const active = new Map<number, number>();
    const starts: { position: number; kind: number }[] = [];
    for (let i = 0; i < chars.length;) {
      const char = chars[i];
      if (char !== "`" && (char !== '"' || escaped[i])) { i += 1; continue; }
      const end = char === "`" ? nextTick(i) : i + 1;
      const before = chars[i - 1], after = chars[end];
      const leftSpace = before === undefined || /\s/.test(before);
      const rightSpace = after === undefined || /\s/.test(after);
      const canClose = leftSpace ? rightSpace : rightSpace || !isWord(after);
      const canOpen = !isWord(before) && (!rightSpace || leftSpace);
      const kind = char === '"' ? 0 : end - i;
      const opener = active.get(kind);
      if (canClose && opener !== undefined) {
        pairedEnds[opener] = end;
        while (starts.length && starts[starts.length - 1]!.position >= opener) {
          const entry = starts.pop()!;
          if (active.get(entry.kind) === entry.position) active.delete(entry.kind);
        }
      } else if (canOpen) {
        const position = i + Number(Boolean(escaped[i]));
        if (position < end) {
          const key = char === '"' ? 0 : end - position;
          active.set(key, position);
          starts.push({ position, kind: key });
        }
      }
      i = end;
    }
  }

  // Suffix decisions preserve the shorter-item policy without scanning ahead at
  // each plural apostrophe. Skipped atoms have already been resolved to the right.
  const closer: boolean[] = [];
  const hasSingle: boolean[] = [];
  let nextContent = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const end = pairedEnds[i] ?? i + 1;
    closer[i] = Boolean(closer[end]);
    hasSingle[i] = Boolean(hasSingle[end]);
    const before = chars[i - 1], after = chars[i + 1];
    if (chars[i] === "'" && !escaped[i] && !(isWord(before) && isWord(after))) {
      hasSingle[i] = true;
      if (before === "s" || before === "S") {
        closer[i] ||= nextContent === chars.length ||
          (/[.,;:!?)}\]>·•|—–-]/.test(chars[nextContent]!) &&
            (nextContent + 1 === chars.length || /\s/.test(chars[nextContent + 1]!)));
      } else {
        const opensItem = !isWord(before) && (isWord(after) || Boolean(
          hasSingle[i + 1] && before && /[\s\p{Ps}\p{Pi}<:=/-]/u.test(before) && after && !/[\s,;:!?)}\]>]/.test(after) &&
          (after !== "." || (chars[i + 2] !== undefined && !/\s/.test(chars[i + 2]!))),
        ));
        closer[i] = !opensItem;
      }
    }
    if (!/\s/.test(chars[i]!)) nextContent = i;
  }

  const parts: string[] = [];
  const literalEnds = new Map<number, number>();
  let literalStart = 0;
  let quote = "";
  let ticks = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    if (char === "`" && (ticks > 0 || (!quote && !escaped[i]))) {
      const end = nextTick(i);
      const length = end - i;
      if (ticks === 0) {
        ticks = length;
        literalStart = offsets[i]!;
      } else if (ticks === length) {
        ticks = 0;
        literalEnds.set(literalStart, offsets[end]!);
      }
      parts.push("\0".repeat(length));
      i = end - 1;
      continue;
    }
    if (!ticks && !escaped[i] && (char === "'" || char === '"')) {
      const before = chars[i - 1];
      const apostrophe = char === "'" && isWord(before) && (!quote || isWord(chars[i + 1]) ||
        (quote === "'" && (before === "s" || before === "S") && closer[i + 1]));
      if (!apostrophe && (!quote || quote === char)) {
        if (quote) literalEnds.set(literalStart, offsets[i + 1]!);
        else literalStart = offsets[i]!;
        quote = quote ? "" : char;
        parts.push("\0");
        continue;
      }
    }
    parts.push(quote || ticks ? "\0".repeat(char.length) : char);
  }
  return { shadow: parts.join(""), literalEnds };
}

type CompetingHeading = { approval: boolean; hooks: boolean; choice: boolean; answer: boolean; counter: boolean };
const COMPETING_ANSWER_HEADER_RE =
  /\b(?:waiting\s+for\s+(?:your\s+)?(?:answer|input|response)|type\s+your\s+answer|enter\s+your\s+(?:answer|response))\b/i;

function readCompetingHeading(value: string): CompetingHeading | null {
  if (!value || value.length > MAX_CHOICE_HEADING_LENGTH) return null;
  const { shadow, literalEnds } = unquotedHeadingText(value);
  const first = shadow.search(/[^\0\s]/);
  if (first < 0) return null;
  let last = shadow.length;
  while (/[\0\s]/.test(shadow[last - 1]!)) last -= 1;
  const text = shadow.slice(first, last);
  const rawChoice = CHOICE_VERB_HEADER_RE.test(text);
  let choice = rawChoice;
  if (literalEnds) {
    // Keep literal holes out of every fixed phrase. Only the variable subject
    // advances across a whole closed literal, counting that extent as one unit.
    const prefix = /^(?:step\s+\d+(?:\s*(?:of|\/)\s*\d+)?\s*[:·—–-]\s*)?(?:please\s+)?(?:select|choose|pick)\s+/i.exec(text);
    choice = false;
    if (prefix) {
      let start = first + prefix[0].length;
      const end = /[:?]/.test(shadow[last - 1]!) ? last - 1 : shadow.trimEnd().length;
      const article = /^(?:an?|the|your)\s+/i.exec(shadow.slice(start, end));
      if (article) start += article[0].length;
      let units = 0;
      let started = false;
      let noun = false;
      let valid = true;
      for (let i = start; i < end;) {
        const literalEnd = literalEnds.get(i);
        if (literalEnd !== undefined && literalEnd <= end) {
          if (/[a-z0-9]/i.test(shadow[i - 1] ?? "") || /[a-z0-9]/i.test(shadow[literalEnd] ?? "")) valid = false;
          i = literalEnd;
          units += 1;
          started = true;
        } else if ((started ? /[a-z0-9]/i : /[a-z]/i).test(shadow[i]!)) {
          const wordStart = i;
          let lastAlnumEnd = i;
          let hasLetter = false;
          while (i < end && /[a-z0-9/_-]/i.test(shadow[i]!)) {
            const char = shadow[i]!;
            if (/[a-z0-9]/i.test(char)) lastAlnumEnd = i + 1;
            hasLetter ||= /[a-z]/i.test(char);
            i += 1;
          }
          noun ||= hasLetter && !/^(?:an?|the|your)$/i.test(shadow.slice(wordStart, lastAlnumEnd));
          units += i - wordStart;
          started = true;
        } else {
          const char = shadow[i++]!;
          if (!/\s/.test(char) && (!started || !/[0-9/_-]/.test(char))) valid = false;
          units += 1;
        }
        if (!valid || units > 49) break;
      }
      choice = valid && noun && units >= 2 && units <= 49;
    }
  }
  return {
    approval: APPROVAL_PROMPT_RE.test(text), hooks: HOOKS_REVIEW_HEADER_RE.test(text), choice,
    answer: COMPETING_ANSWER_HEADER_RE.test(text), counter: QUESTION_COUNTER_RE.test(text),
  };
}

function qualifiesCompetingHeading(heading: CompetingHeading, exactCancel: boolean): boolean {
  return heading.approval || (!heading.counter && (heading.choice || heading.hooks || (!exactCancel && heading.answer)));
}

function isOwnFreeTextChoiceRun(
  rows: readonly StructuralMenuRow[],
  optionStartIdx: number,
  optionEndIdx: number,
  explicitHeading: boolean,
  footerInner: string,
  span: EditableComposerSpan | null,
): boolean {
  if (span?.startIdx !== optionStartIdx || span.endIdx !== optionEndIdx ||
      SELECTION_OR_CONFIRM_FOOTER_RE.test(footerInner)) return false;
  if (explicitHeading) return false;
  const text = rows[optionStartIdx]!.text;
  const head = !NON_EDITABLE_SELECTOR_ROW_RE.test(text) ? matchEditablePromptHead(text) : null;
  if (!head) return false;
  for (let k = optionStartIdx + 1; k <= optionEndIdx; k += 1) {
    if (!isComposerIndentedRow(rows[k]!.text, head.indentCols, head.hasBoxBorder)) return false;
  }
  return true;
}

function findAnchoredStructuralMenu(
  rows: readonly StructuralMenuRow[],
  ctx: StructuralMenuContext,
  isIgnored: (idx: number) => boolean,
  topRawIdx: number,
  isTopClipped: boolean,
  tentativeEditableSpan: EditableComposerSpan | null = null,
  acknowledged?: AcknowledgedMenuContext,
): Pick<LiveViewportMenuAnalysis, "menu" | "displayRoles" | "hasAmbiguousClippedMenu"> {
  if (rows.length < 2) return { menu: null, hasAmbiguousClippedMenu: false };
  const span = acknowledged?.span;
  const inDraft = (idx: number) => span !== undefined && idx >= span.startIdx && idx <= span.endIdx;
  const masked = acknowledged ? (idx: number) => isIgnored(idx) || inDraft(idx) : isIgnored;
  const overlaps = (start: number, end: number) => span !== undefined && start <= span.endIdx && end >= span.startIdx;
  const isExactCancelFooter = acknowledged ? ctx.isExactCancelFooter : undefined;
  const competingHeadings = new Map<number, CompetingHeading | null>();
  const competingHeading = (idx: number, text: string) => {
    if (!competingHeadings.has(idx)) competingHeadings.set(idx, readCompetingHeading(text));
    return competingHeadings.get(idx) ?? null;
  };
  const canOverrideDraft = (
    start: number, end: number, headerIdx: number, text: string, footerIdx: number, exactCancel: boolean,
  ): CompetingHeading | null => {
    if (!acknowledged || !span || start > span.startIdx || end < span.endIdx || acknowledged.physicalEnd === null ||
        rows[start]!.startRawIdx > rows[span.startIdx]!.startRawIdx || rows[end]!.endRawIdx < acknowledged.physicalEnd ||
        headerIdx >= span.startIdx || acknowledged.fencedHeadings.has(headerIdx)) return null;
    const heading = competingHeading(headerIdx, text);
    if (!heading || !qualifiesCompetingHeading(heading, exactCancel)) return null;
    if (footerIdx !== -1 && isOwnFreeTextChoiceRun(rows, start, end, heading.approval || heading.hooks || heading.choice,
      unwrapBoxedRow(rows[footerIdx]!.text), span)) return null;
    return acknowledged.isSubmittedHeading?.(rows, headerIdx, start, span.startIdx) ? null : heading;
  };
  const hasExactCancelFrame = (start: number, end: number, footerIdx: number): boolean => {
    if (start >= end || footerIdx !== end + 2) return false;
    const upper = rows[start - 1];
    const lower = rows[end + 1]!;
    return Boolean(upper && !upper.startsWrapped && !lower.startsWrapped &&
      !isIgnored(start - 1) && !isIgnored(end + 1) &&
      isStructuralFrameBoxRule(upper.text) && isStructuralFrameBoxRule(lower.text) &&
      rows[start]!.startRawIdx === upper.endRawIdx + 1 &&
      lower.startRawIdx === rows[end]!.endRawIdx + 1 && rows[footerIdx]!.startRawIdx === lower.endRawIdx + 1);
  };
  if (rows.some((row, idx) => !masked(idx) && EXIT_CONFIRM_RE.test(row.text))) {
    return { menu: null, hasAmbiguousClippedMenu: false };
  }

  let best: { menu: StructuralMenuMatch; displayRoles: MenuDisplayRoles } | null = null;
  let hasAmbiguousClippedMenu = false;
  let i = 0;
  while (i < rows.length) {
    if (isIgnored(i)) {
      i += 1;
      continue;
    }
    const first = parseChoiceOptionRow(rows[i]!);
    if (!first) {
      i += 1;
      continue;
    }

    let j = i;
    let prevParsed: ParsedChoiceOption | null = null;
    let prevOptionIdx = -1;
    let optionCount = 0;
    let unselectedCount = 0;
    let activeSelectorCount = 0;
    let activeSelectorIdx = -1;
    let lastOptionEndIdx = i;
    while (j < rows.length) {
      if (isIgnored(j)) break;
      const currRow = rows[j]!;
      const currParsed = parseChoiceOptionRow(currRow);
      if (currParsed) {
        if (prevParsed !== null) {
          if (currRow.startRawIdx - rows[j - 1]!.endRawIdx > 2) break;
          if (!areCompatibleChoiceOptions(prevParsed, currParsed)) break;
        }
        if (currParsed.hasActiveSelector) {
          if (activeSelectorCount >= 1) break;
          activeSelectorCount += 1;
          activeSelectorIdx = j;
        } else {
          unselectedCount += 1;
        }
        prevParsed = currParsed;
        prevOptionIdx = j;
        lastOptionEndIdx = j;
        optionCount += 1;
        j += 1;
        continue;
      }
      // Permit a single deeper-indented option description subline directly beneath a choice row
      // without swallowing navigation footers, prompts, or working chrome.
      if (
        prevParsed !== null &&
        prevOptionIdx === j - 1 &&
        !currRow.startsWrapped &&
        currRow.startRawIdx - rows[j - 1]!.endRawIdx <= 1 &&
        leadingSpaceCount(currRow.text) > prevParsed.bodyCol &&
        !isBoxRuleLine(currRow.text) &&
        !isTranscriptOrProseBoundary(currRow.text) &&
        !PROMPT_LINE_RE.test(currRow.text) &&
        !COMPOSER_PROMPT_PREFIX_RE.test(currRow.text) &&
        !ctx.isWorkingLine(currRow.text) &&
        !isAnchoredMenuFooterLine(rows, j, true, ctx)
      ) {
        const nextRow = j + 1 < rows.length && !isIgnored(j + 1) ? rows[j + 1]! : null;
        const nextParsed = nextRow ? parseChoiceOptionRow(nextRow) : null;
        if (
          nextParsed &&
          nextRow!.startRawIdx - currRow.endRawIdx <= 2 &&
          areCompatibleChoiceOptions(prevParsed, nextParsed)
        ) {
          j += 1;
          continue;
        }
        if (optionCount >= 2) {
          lastOptionEndIdx = j;
          j += 1;
        }
        break;
      }
      break;
    }

    const optionStartIdx = i;
    const optionEndIdx = lastOptionEndIdx;
    if (optionCount >= 2 && unselectedCount >= 1 && activeSelectorCount <= 1) {
      const competing = overlaps(optionStartIdx, optionEndIdx);
      const trailing = evaluateTrailingRowsAfterOptions(rows, optionEndIdx, ctx,
        competing ? isIgnored : masked, competing ? isExactCancelFooter : undefined);
      if (trailing.valid) {
        const exactCancel = trailing.footerIdx === -1 && trailing.exactCancelIdx !== -1 && activeSelectorCount === 1 &&
          !trailing.hasIdleFooterAfter && hasExactCancelFrame(optionStartIdx, prevOptionIdx, trailing.exactCancelIdx);
        const footerIdx = exactCancel ? trailing.exactCancelIdx : trailing.footerIdx;
        const header = findLocallyAnchoredHeaderAbove(rows, optionStartIdx, masked, competing
          ? (candidate, text) => canOverrideDraft(optionStartIdx, prevOptionIdx, candidate, text, footerIdx, exactCancel)
          : undefined);
        const hasPassiveOrEmptyTail =
          !trailing.hasIdleFooterAfter &&
          (trailing.trailingNonRuleCount === 0 || trailing.onlySinglePassiveStatusBar);
        // A trailing option description contributes to the public menu span. It cannot
        // demonstrate that a selectable option occupies the last acknowledged row.
        if ((footerIdx !== -1 || (header !== null && hasPassiveOrEmptyTail)) && (!competing || header !== null)) {
          best = {
            menu: {
              startIdx: header ? header.headerIdx : optionStartIdx,
              endIdx: footerIdx === -1 ? optionEndIdx : footerIdx,
              hasHeader: header !== null,
              hasQuestionCounter: header?.hasQuestionCounter ?? false,
            },
            displayRoles: { kind: first.kind, first: optionStartIdx, last: prevOptionIdx, selected: activeSelectorIdx, footer: footerIdx },
          };
        } else if (
          !competing &&
          isTopClipped &&
          optionCount >= 3 &&
          activeSelectorCount === 1 &&
          hasPassiveOrEmptyTail
        ) {
          // Require physical top-edge contact (`startRawIdx === topRawIdx`), either directly on
          // an option row or directly beneath a clipped soft-wrapped header/option tail
          // (`rows[0].startsWrapped && rows[0].startRawIdx === topRawIdx`). Visible leading blank
          // rows (`rows[0].startRawIdx > topRawIdx`) disprove physical header clipping.
          // Applies uniformly across numbered, checkbox, and radio option runs; ambiguous clips
          // (header-only numbered ordinal === 1, bottom-row selector, or direct checkbox/radio
          // top-edge clips) set `hasAmbiguousClippedMenu` to hold GUI writes without passive alerts.
          const directPhysicalTopEdge =
            optionStartIdx === 0 &&
            rows[0]!.startRawIdx === topRawIdx &&
            (first.kind !== "numbered" || (first.ordinal !== null && first.ordinal >= 1));
          const wrappedHeaderPhysicalTopEdge =
            optionStartIdx === 1 &&
            rows[0]!.startsWrapped &&
            rows[0]!.startRawIdx === topRawIdx &&
            !isTranscriptOrProseBoundary(rows[0]!.text) &&
            rows[1]!.startRawIdx - rows[0]!.endRawIdx <= 2;
          if (directPhysicalTopEdge || wrappedHeaderPhysicalTopEdge) {
            const definitivelyClippedOption =
              wrappedHeaderPhysicalTopEdge ||
              (first.kind === "numbered" && first.ordinal !== null && first.ordinal > 1);
            if (activeSelectorIdx < prevOptionIdx && definitivelyClippedOption) {
              best = {
                menu: { startIdx: optionStartIdx, endIdx: optionEndIdx, hasHeader: false, hasQuestionCounter: false },
                displayRoles: { kind: first.kind, first: optionStartIdx, last: prevOptionIdx, selected: activeSelectorIdx, footer: -1 },
              };
            } else {
              hasAmbiguousClippedMenu = true;
            }
          }
        }
      }
    }

    i = j > i ? j : i + 1;
  }

  if (best) return { ...best, hasAmbiguousClippedMenu: false };

  let footerIdx = -1;
  let exactCancelIdx = -1;
  let nonRuleFromBottom = 0;
  for (let idx = rows.length - 1; idx >= 0 && nonRuleFromBottom < 4; idx -= 1) {
    if (masked(idx)) break;
    const row = rows[idx]!;
    if (isBoxRuleLine(row.text)) continue;
    nonRuleFromBottom += 1;
    if (isAnchoredMenuFooterLine(rows, idx, false, ctx)) {
      footerIdx = idx;
      break;
    }
    if (exactCancelIdx === -1 && isExactCancelFooter?.(row)) exactCancelIdx = idx;
    if (
      (!row.startsWrapped &&
        (PROMPT_LINE_RE.test(row.text) || COMPOSER_PROMPT_PREFIX_RE.test(row.text))) ||
      isStandaloneIdleComposerFooter(row.text) ||
      ASSISTANT_BULLET_RE.test(row.text) ||
      COMPLETED_SUMMARY_LINE_RE.test(row.text) ||
      CODEX_WORKED_SUMMARY_RE.test(row.text) ||
      ctx.isWorkingLine(row.text)
    ) {
      break;
    }
  }
  const exactCancel = footerIdx === -1 && exactCancelIdx !== -1;
  if (exactCancel) footerIdx = exactCancelIdx;
  if (footerIdx < 1) return { menu: null, hasAmbiguousClippedMenu };

  let optionEndIdx = -1;
  let optionStartIdx = -1;
  let activeSelectorCount = 0;
  let activeSelectorIdx = -1;
  let unselectedCount = 0;
  let prevStartRawIdx = rows[footerIdx]!.startRawIdx;
  let hasSlashOption = false;
  let selectedBodyCol = -1;
  let deepestOptionBodyCol = 0;
  let disjoint: { start: number; selectors: number; selected: number; unselected: number } | null = null;

  for (let idx = footerIdx - 1; idx >= 0; idx -= 1) {
    if (isIgnored(idx)) break;
    if (inDraft(idx) && !disjoint && optionStartIdx !== -1) {
      disjoint = { start: optionStartIdx, selectors: activeSelectorCount, selected: activeSelectorIdx, unselected: unselectedCount };
    }
    const row = rows[idx]!;
    if (prevStartRawIdx - row.endRawIdx > 2) break;
    if (isBoxRuleLine(row.text)) {
      if (optionEndIdx !== -1 || (/[╰└]/.test(row.text) && !(exactCancel && idx === footerIdx - 1))) break;
      prevStartRawIdx = row.startRawIdx;
      continue;
    }
    if (SLASH_COMMAND_OPTION_RE.test(row.text)) {
      hasSlashOption = true;
      break;
    }
    const inner = unwrapBoxedRow(row.text);
    const isSymbolFlatSelector =
      !row.startsWrapped &&
      activeSelectorCount === 0 &&
      /^●\s+\S/.test(inner) &&
      inner.length <= 80 &&
      !PROSE_COMMENTARY_RE.test(inner) &&
      SELECTION_ONLY_FOOTER_RE.test(unwrapBoxedRow(rows[footerIdx]!.text));
    if (row.startsWrapped || (!isSymbolFlatSelector && isTranscriptOrProseBoundary(row.text))) {
      break;
    }
    const localHeading = span && idx < span.startIdx &&
      optionStartIdx !== -1 && overlaps(optionStartIdx, optionEndIdx) ? competingHeading(idx, inner) : null;
    if (!inner || (!inDraft(idx) && (isExplicitChoiceHeaderLine(inner).isHeader ||
      (localHeading && qualifiesCompetingHeading(localHeading, exactCancel))))) {
      break;
    }
    const hasActiveSelector = FLAT_ACTIVE_SELECTOR_RE.test(inner);
    if (hasActiveSelector) {
      if (activeSelectorCount >= 1) break;
      activeSelectorCount += 1;
      activeSelectorIdx = idx;
    } else {
      unselectedCount += 1;
    }
    if (acknowledged) {
      const bodyCol = row.text.indexOf(inner);
      if (hasActiveSelector) selectedBodyCol = bodyCol + inner.length - inner.slice(1).trimStart().length;
      else deepestOptionBodyCol = Math.max(deepestOptionBodyCol, bodyCol);
    }
    if (optionEndIdx === -1) optionEndIdx = idx;
    optionStartIdx = idx;
    prevStartRawIdx = row.startRawIdx;
  }

  const competing = overlaps(optionStartIdx, optionEndIdx);
  let header = optionStartIdx === -1 ? null : findLocallyAnchoredHeaderAbove(rows, optionStartIdx, masked, competing
    ? (candidate, text) => canOverrideDraft(optionStartIdx, optionEndIdx, candidate, text, footerIdx, exactCancel)
    : undefined);
  if (exactCancel && (optionStartIdx === -1 || !competing || activeSelectorCount !== 1 ||
      deepestOptionBodyCol > selectedBodyCol ||
      parseChoiceOptionRow(rows[optionStartIdx]!) !== null ||
      !header || !hasExactCancelFrame(optionStartIdx, optionEndIdx, footerIdx))) {
    return { menu: null, hasAmbiguousClippedMenu };
  }
  // Pass 1 already evaluated numbered/marked choices with exact selectable bounds.
  // Pass 2's flat labels must not promote their trailing description to an option.
  if (!exactCancel && ((hasSlashOption && disjoint) || (competing &&
      (deepestOptionBodyCol > selectedBodyCol || parseChoiceOptionRow(rows[optionStartIdx]!) !== null ||
        !header)))) {
    if (!disjoint) return { menu: null, hasAmbiguousClippedMenu };
    // Keep the already parsed suffix that the ordinary masked scan would have used.
    optionStartIdx = disjoint.start;
    activeSelectorCount = disjoint.selectors;
    activeSelectorIdx = disjoint.selected;
    unselectedCount = disjoint.unselected;
    hasSlashOption = false;
    header = findLocallyAnchoredHeaderAbove(rows, optionStartIdx, masked);
  }
  if (hasSlashOption || optionStartIdx === -1 || activeSelectorCount !== 1) {
    return { menu: null, hasAmbiguousClippedMenu };
  }

  const flatCount = optionEndIdx - optionStartIdx + 1;
  const footerInner = unwrapBoxedRow(rows[footerIdx]!.text);
  const headingText = header && !header.qualified ? unwrapBoxedRow(rows[header.headerIdx]!.text) : null;
  const choiceHeading = header?.qualified?.choice ?? (headingText !== null && CHOICE_VERB_HEADER_RE.test(headingText));

  // When no explicit choice/approval/question header anchors a Pass-2 flat candidate and an
  // independent composer footer (`? for shortcuts` or passive model/cwd status bar) sits directly
  // below the editable span, an active multiline draft whose indented continuation rows extend
  // through `footerIdx` is quoting literal UI copy — not rendering an independent flat menu.
  if (
    header === null &&
    tentativeEditableSpan !== null &&
    tentativeEditableSpan.startIdx === optionStartIdx &&
    tentativeEditableSpan.endIdx >= footerIdx &&
    hasExplicitIdleEditorFooterAfter(rows, tentativeEditableSpan.endIdx, ctx)
  ) {
    const firstRowText = rows[optionStartIdx]!.text;
    const editableHead = !NON_EDITABLE_SELECTOR_ROW_RE.test(firstRowText)
      ? matchEditablePromptHead(firstRowText)
      : null;
    if (editableHead) {
      let allDraftContinuations = true;
      for (let k = optionStartIdx + 1; k <= footerIdx; k += 1) {
        const rowText = rows[k]!.text;
        if (editableHead.hasBoxBorder) {
          const barIdx = rowText.search(/[│┃]/);
          if (
            barIdx === -1 ||
            leadingSpaceCount(rowText.slice(barIdx + 1)) < editableHead.boxBodyIndent
          ) {
            allDraftContinuations = false;
            break;
          }
        } else if (leadingSpaceCount(rowText) < editableHead.indentCols) {
          allDraftContinuations = false;
          break;
        }
      }
      if (allDraftContinuations) {
        return { menu: null, hasAmbiguousClippedMenu };
      }
    }
  }

  // Doubly-anchored single remaining selected option (e.g. `Select a language:\n› English\nEnter to select · Esc to cancel`,
  // or clipped `› English\nEnter to select · Esc to cancel`) is a selection control, not free text.
  if (flatCount === 1) {
    const optionRowText = rows[optionStartIdx]!.text;
    const hasSelectionCue =
      SELECTION_ONLY_FOOTER_RE.test(footerInner) ||
      NON_EDITABLE_SELECTOR_ROW_RE.test(optionRowText) ||
      choiceHeading;
    if ((header === null && !isTopClipped) || !hasSelectionCue) {
      return { menu: null, hasAmbiguousClippedMenu };
    }
  } else if (unselectedCount < 1) {
    return { menu: null, hasAmbiguousClippedMenu };
  }

  // Own multiline free-text answer echo (`Question 1/1: Enter your answer\n› Line one\n  Line two\nEnter to submit · Esc to cancel`)
  // must stay editable rather than matching as a flat choice menu when the header is a free-text
  // question, the footer is submit-only (no selection/confirm/nav cue), and the live caret sits
  // inside the echoed indented answer rows.
  const explicitHeading = header?.qualified
    ? header.qualified.approval || header.qualified.hooks || header.qualified.choice
    : headingText !== null && (choiceHeading || APPROVAL_PROMPT_RE.test(headingText) || HOOKS_REVIEW_HEADER_RE.test(headingText));
  if (flatCount > 1 && header && isOwnFreeTextChoiceRun(rows, optionStartIdx, optionEndIdx, explicitHeading, footerInner, tentativeEditableSpan)) {
    return { menu: null, hasAmbiguousClippedMenu };
  }

  let bareDots = flatCount > 1 && /^●\s+\S/.test(unwrapBoxedRow(rows[activeSelectorIdx]!.text));
  let commonBarDots = bareDots;
  for (let idx = optionStartIdx; bareDots && idx <= optionEndIdx; idx += 1) {
    const text = rows[idx]!.text;
    const selected = idx === activeSelectorIdx;
    if (!selected && !HOLLOW_MENU_SELECTOR_RE.test(unwrapBoxedRow(text))) bareDots = false;
    if (commonBarDots && BARRED_DOT_CONTROL_RE.exec(text)?.[1] !== (selected ? "●" : "○")) commonBarDots = false;
  }
  return {
    menu: {
      startIdx: header ? header.headerIdx : optionStartIdx,
      endIdx: footerIdx,
      hasHeader: header !== null,
      hasQuestionCounter: header?.hasQuestionCounter ?? false,
    },
    displayRoles: { kind: "flat", first: optionStartIdx, last: optionEndIdx, selected: activeSelectorIdx, footer: footerIdx, bareDots, commonBarDots },
    hasAmbiguousClippedMenu: false,
  };
}

/**
 * Shared full-live-viewport structural evaluator computing editable-row ownership, balanced
 * Markdown fences, and the active un-superseded menu decision in one linear pass over normalized
 * logical rows (strictly within the captured live viewport, never scrollback).
 */
export function analyzeLiveViewportMenu(
  rows: readonly StructuralMenuRow[],
  opts: {
    cursorRawY: number;
    cursorX: number;
    topRawIdx: number;
    isTopClipped: boolean;
    isWorkingLine: (line: string) => boolean;
    isBorderedCancelFooter: (rows: readonly StructuralMenuRow[], idx: number) => boolean;
    isExactCancelFooter?: (row: StructuralMenuRow) => boolean;
    acknowledgedDraftLines?: readonly string[] | null;
    rawRowCount?: number;
    isSubmittedHeading?: SubmittedHeadingTest;
  },
): LiveViewportMenuAnalysis {
  const ctx: StructuralMenuContext = {
    isWorkingLine: opts.isWorkingLine,
    isBorderedCancelFooter: opts.isBorderedCancelFooter,
    isExactCancelFooter: opts.isExactCancelFooter,
  };
  const acknowledged = matchAcknowledgedDraftSpan(
    rows,
    opts.cursorRawY,
    opts.cursorX,
    opts.acknowledgedDraftLines,
    ctx,
    opts.rawRowCount,
  );
  const { fencedIndices, fencedHeadings } = computeMenuFences(rows, acknowledged !== null);
  const isFenced = (idx: number): boolean => fencedIndices.has(idx);

  if (acknowledged !== null) {
    const acknowledgedSpan = acknowledged.span;
    const found = findAnchoredStructuralMenu(
      rows,
      ctx,
      isFenced,
      opts.topRawIdx,
      opts.isTopClipped,
      acknowledgedSpan,
      { ...acknowledged, fencedHeadings, isSubmittedHeading: opts.isSubmittedHeading },
    );
    // The parser admits an overlapping menu only after checking its actual options.
    if (found.menu && found.menu.startIdx <= acknowledgedSpan.startIdx && found.menu.endIdx >= acknowledgedSpan.endIdx) {
      return { ...found, editableSpan: null, fencedIndices, hasAmbiguousClippedMenu: false };
    }
    return {
      ...found,
      editableSpan: acknowledgedSpan,
      fencedIndices,
      matchedAcknowledgedDraft: true,
    };
  }

  const tentativeEditableSpan = findActiveEditableComposerSpan(
    rows,
    opts.cursorRawY,
    opts.cursorX,
    fencedIndices,
    ctx,
  );

  if (tentativeEditableSpan === null) {
    const found = findAnchoredStructuralMenu(
      rows,
      ctx,
      isFenced,
      opts.topRawIdx,
      opts.isTopClipped,
      null,
    );
    return { ...found, editableSpan: null, fencedIndices };
  }

  // Evaluate independently corroborated structural candidates before a tentative editor span can
  // consume a selected menu option or footer. A corroborated choice/approval menu containing the
  // tentative span (including same-row flat menus) takes priority; genuine enclosing prose drafts
  // start strictly above any inner menu, and own free-text echoes already return `menu: null`.
  const unignored = findAnchoredStructuralMenu(
    rows,
    ctx,
    isFenced,
    opts.topRawIdx,
    opts.isTopClipped,
    tentativeEditableSpan,
  );
  if (
    unignored.menu !== null &&
    unignored.menu.startIdx <= tentativeEditableSpan.startIdx &&
    unignored.menu.endIdx >= tentativeEditableSpan.endIdx
  ) {
    return {
      ...unignored,
      editableSpan: null,
      fencedIndices,
      hasAmbiguousClippedMenu: false,
    };
  }

  if (!tentativeEditableSpan.isMultiline) {
    return {
      ...unignored,
      editableSpan: tentativeEditableSpan,
      fencedIndices,
    };
  }

  const isIgnoredForMenu = (idx: number): boolean =>
    fencedIndices.has(idx) ||
    (idx >= tentativeEditableSpan.startIdx && idx <= tentativeEditableSpan.endIdx);
  const found = findAnchoredStructuralMenu(
    rows,
    ctx,
    isIgnoredForMenu,
    opts.topRawIdx,
    opts.isTopClipped,
    tentativeEditableSpan,
  );
  return {
    ...found,
    editableSpan: tentativeEditableSpan,
    fencedIndices,
    hasAmbiguousClippedMenu: unignored.hasAmbiguousClippedMenu || found.hasAmbiguousClippedMenu,
  };
}

/** True when row `idx` belongs to an active editable draft or balanced Markdown code fence. */
export function isRowInEditableOrFence(
  idx: number,
  analysis: LiveViewportMenuAnalysis,
): boolean {
  if (analysis.fencedIndices.has(idx)) return true;
  const { editableSpan } = analysis;
  return editableSpan !== null && idx >= editableSpan.startIdx && idx <= editableSpan.endIdx;
}

/**
 * True when row `idx` MUST NOT supply approval-dialog evidence. Balanced code fences, unrelated
 * rows above a confirmed menu that already has its own explicit header, and editable draft rows
 * outside `[menu.startIdx .. menu.endIdx]` stay excluded; only rows belonging to the active
 * confirmed structural menu remain visible so genuine approval choosers stay recognized.
 */
export function isRowExcludedFromApproval(
  idx: number,
  analysis: LiveViewportMenuAnalysis,
): boolean {
  if (analysis.fencedIndices.has(idx)) return true;
  const { editableSpan, menu } = analysis;
  if (menu !== null && menu.hasHeader && idx < menu.startIdx) {
    return true;
  }
  if (!editableSpan || idx < editableSpan.startIdx || idx > editableSpan.endIdx) {
    return false;
  }
  return !(menu !== null && idx >= menu.startIdx && idx <= menu.endIdx);
}
