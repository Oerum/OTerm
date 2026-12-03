import type { AgentSemanticStatus } from "../types/terminal";
import type { CliAgentId } from "./terminalAgentMode";
import {
  APPROVAL_PROMPT_RE,
  ASSISTANT_BULLET_RE,
  CHOICE_VERB_HEADER_RE,
  CODEX_WORKED_SUMMARY_RE,
  COMPLETED_SUMMARY_LINE_RE,
  COMPOSER_PROMPT_PREFIX_RE,
  EXIT_CONFIRM_RE,
  FREE_TEXT_SUBMIT_HINT_RE,
  HOOKS_REVIEW_HEADER_RE,
  NON_EDITABLE_SELECTOR_ROW_RE,
  PICKER_CONTROL_HINT_RE,
  PICKER_HINT_RE,
  PROMPT_LINE_RE,
  PROSE_COMMENTARY_RE,
  SELECTION_ONLY_FOOTER_RE,
  SLASH_COMMAND_OPTION_RE,
  analyzeLiveViewportMenu,
  classifyWrappedExternalComponent,
  expandConPtyWrappedOptions,
  isBoxRuleLine,
  isExplicitChoiceHeaderLine,
  isQuotedOrToolOutputLine,
  isRowExcludedFromApproval,
  isRowInEditableOrFence,
  isStandaloneIdleComposerFooter,
  isTranscriptOrProseBoundary,
  leadingSpaceCount,
  shouldBreakWrappedExternalFooterRow,
  unwrapBoxedRow,
  type LiveViewportMenuAnalysis,
  type StructuralMenuRow,
  type WrappedExternalComponentKind,
} from "./agentStructuralMenu";

export interface LiveScreenSnapshot {
  /** Displayed live lines anchored at xterm buffer.baseY (not scrollback history). */
  lines: string[];
  /** Parallel xterm `IBufferLine.isWrapped` flags for `lines` (`true` = soft-wrapped continuation). */
  wrappedLines?: boolean[];
  /** Physical xterm buffer row index of `lines[0]` (`buffer.active.baseY`), when captured from xterm. */
  baseY?: number;
  cursorY: number;
  cursorX: number;
  rows: number;
  cols: number;
  bufferType: "normal" | "alternate";
}

export interface AnchoredCompletionEvidence {
  /** Non-reversible 64-bit digest of the provider-shaped logical reply/summary lines for the current turn. */
  replyHash: string;
  /** Non-reversible 64-bit digest of the immediately preceding logical user prompt line, if unclipped in viewport. */
  promptHash: string | null;
  /** Non-reversible 64-bit digest of the last logical reply line (used to re-anchor after capacity-trim reflow). */
  tailLineHash: string;
  /** Captured xterm buffer.baseY offset at snapshot time. */
  baseY: number;
  /** Physical xterm buffer row (`baseY + startRawIdx`) of the leading non-wrapped reply/summary line. */
  replyAbsRow: number;
  /** Physical xterm buffer row (`baseY + startRawIdx`) of the last logical reply line (stable non-wrapped marker row). */
  replyEndLogicalStartAbsRow: number;
  /** Physical xterm buffer row (`baseY + endRawIdx`) of the last physical reply/summary line above the composer. */
  replyEndAbsRow: number;
  /** Physical xterm buffer row (`baseY + startRawIdx`) of the bounding non-wrapped user prompt line, or null. */
  promptAbsRow: number | null;
  /** Active xterm buffer type at capture so normal and alternate coordinates are never cross-compared. */
  bufferType: "normal" | "alternate";
  /** Viewport geometry at capture so resize/clipping/reflow shifts of an old turn never forge completion. */
  cols: number;
  rows: number;
}

export interface PreFooterContentLineAnchor {
  logicalStartAbsRow: number;
  endAbsRow: number;
  lineHash: string;
}

export interface PreFooterAnchor {
  evidence: AnchoredCompletionEvidence | null;
  lastContentEntry: PreFooterContentLineAnchor | null;
}

export interface BottomWidgetClassification {
  status: Exclude<AgentSemanticStatus, "unknown">;
  reason: string | null;
  fingerprint: string | null;
  /** True for startup setup/consent dialogs (e.g. workspace trust) that must not mark a completed turn. */
  isSetupConsent?: boolean;
  /** True only for a positively identified standalone free-text question (not a choice picker or approval). */
  isFreeTextQuestion?: boolean;
  /**
   * Exact canonical JSON encoding of the bounded authorial free-text question rows (excluding box
   * borders and verified editable answer echo; preserving case, digits, durations, suffixes past
   * 240 chars, and unambiguous row boundaries). Populated ONLY when explicitly requested via
   * `{ includeExactFreeTextKey: true }` for manual-write confirmation; never created on the
   * general published status path and never retained or emitted to status, MCP, logs, or hooks.
   */
  exactFreeTextKey?: string | null;
  /**
   * True for narrowly structured hook/preparation chrome (e.g. Codex `Working (... esc to interrupt)`
   * paired with `Running [1] hook[s]`) — visual Working only, NOT proof of substantive model turn progress.
   */
  isPreparationWork?: boolean;
  /**
   * True when an anchored provider assistant reply already appears above a hook/preparation working
   * stripe in the current turn (e.g. final `Stop` hook running after model output, not pre-inference).
   */
  hasReplyBeforePrep?: boolean;
  /**
   * Bounded non-reversible positional & content evidence of a provider-shaped assistant reply or
   * finished-turn summary anchored immediately above the live ready composer (never crossing a prompt echo).
   */
  completionEvidence?: AnchoredCompletionEvidence | null;
}

const SPINNER_CHARS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✽✶✻✢✳✺◐◓◑◒]/;
const WORKING_INTERRUPT_RE =
  /\b(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)|tab\s+to\s+queue)\b/i;
const WORKING_STATUS_LINE_RE =
  /\b(?:working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting|calling\s+tool|waiting\s+for\s+tool)\b/i;
const WORKING_TIMER_RE =
  /^\s*[│┃]?\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✽✶✻✢✳✺◐◓◑◒*]\s*)?(?:working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting)(?:…|\.{3})?\s*\(\d+\s*[smh]\b/i;
// Tightly anchored Codex bulleted working timer (e.g. `• Working (4 s • esc to interrupt)`).
// Checked before generic assistant-bullet prose exclusion so real Codex status chrome is never dropped.
const CODEX_BULLET_WORKING_RE =
  /^\s*[│┃]?\s*[•●◦]\s+(?:working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting)\s*\(\s*\d+\s*[smh](?:\s+\d+\s*[sm])?\s*[·•|]\s*(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop))\s*\)\s*[│┃]?\s*$/i;
// Tightly anchored hook-execution preparation chrome (e.g. Codex `Running 1 hook`, `Running 2 hooks`,
// `Running UserPromptSubmit hook`), either standalone/adjacent or combined on the same status row as
// `Working (... esc to interrupt)`. Treated as visual Working only — never completion evidence.
const HOOK_PROGRESS_BADGE_INLINE_RE =
  /\brunning\s+(?:(?:\d+(?:\s*\/\s*\d+)?\s+)?(?:[a-z][a-z0-9_-]{1,31}\s+)?hooks?)(?:\s*(?:\([a-z0-9_ -]{1,32}\)|:\s*[a-z0-9_-]{1,32}))?(?:\s*(?:…|\.{3}))?/i;
const HOOK_PROGRESS_CHROME_LINE_RE =
  /^\s*[│┃└├╰]?\s*(?:[•●◦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✽✶✻✢✳✺◐◓◑◒·]\s+)?running\s+(?:(?:\d+(?:\s*\/\s*\d+)?\s+)?(?:[a-z][a-z0-9_-]{1,31}\s+)?hooks?)(?:\s*(?:\([a-z0-9_ -]{1,32}\)|:\s*[a-z0-9_-]{1,32}))?(?:\s*(?:…|\.{3}))?(?:\s*\(\s*\d+\s*[smh](?:\s+\d+\s*[sm])?(?:\s*[·•|]\s*(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)))?\s*\))?\s*[│┃]?\s*$/i;
const STRICT_WORKING_TIMER_LINE_RE =
  /^\s*[│┃]?\s*(?:[•●◦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✽✶✻✢✳✺◐◓◑◒·*]\s+)?(?:working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting)(?:…|\.{3})?\s*\(\s*(?:\d+\s*[smh](?:\s+\d+\s*[sm])?(?:\s*[·•|]\s*(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)))?|(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)))\s*\)\s*[│┃]?\s*$/i;
// Claude Code 2.x whimsical active spinner line (e.g. `· Caramelizing…`, `* Caramelizing…`, `✻ Tinkering… (4s · ↓ 120 tokens)`).
// Narrowly admits ASCII `*` (U+002A) only in this provider-shaped single-gerund ellipsis grammar — never in generic bullets or summaries.
const CLAUDE_WHIMSICAL_WORKING_RE =
  /^\s*[│┃]?\s*[·✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒*]\s+[A-Z][a-zA-Z\u00C0-\u024F'-]{2,31}ing(?:…|\.{3})(?:\s*\([^)\n]{1,60}\))?\s*[│┃]?\s*$/;
// Agy 1.5.20 8-dot braille active spinner line (U+287F..U+28FE, e.g. `⣷ Generating...`, `⣻ Generating...`).
// Narrowly anchored to start-of-line braille glyph + status verb so prose mentions never match.
const AGY_BRAILLE_WORKING_RE =
  /^\s*[│┃]?\s*[\u287f\u28bf\u28df\u28ef\u28f7\u28fb\u28fd\u28fe]\s+(?:generating|working|thinking|planning|reasoning|running|executing|streaming|searching|reading|editing|analyzing|compacting)(?:…|\.{3})?(?:\s*\([^)\n]{1,60}\))?\s*[│┃]?\s*$/i;
// Agy/Gemini active cancel footer anchored at col 0 directly beneath a bordered `>` composer
// (e.g. `esc to cancel          plan · Gemini 3.1 Pro · l`). Never matches picker/approval hints.
const AGY_BORDERED_CANCEL_FOOTER_RE =
  /^esc\s+to\s+cancel(?:\s{2,}\S.*|\s*[·•|—–]\s*\S.*|\s*)$/i;
const AGY_SUBMITTED_PROMPT_RE = /^[❯›>]\s+\S/;
const AGY_INDENTED_REPLY_LINE_RE = /^  \S/;
const AGY_CANCELLED_REPLY_RE =
  /^\s*(?:(?:request|generation|operation|turn|response)\s+cancell?ed|cancell?ed(?:\s+by\s+user)?|interrupted(?:\s+by\s+user)?|aborted)\b[.!]?\s*$/i;
const WORKING_CHROME_SEGMENT_RE =
  /^(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)|tab\s+to\s+queue|press\s+esc\s+to\s+(?:interrupt|stop)|(?:(?:[⏵⏸▸▶][\ufe0e\ufe0f]?)+\s*)?(?:manual|plan|auto(?:-accept)?|normal|vim|insert|default|yolo|accept\s+edits?|bypass\s+permissions?)(?:\s+mode)?(?:\s+(?:on|off))?(?:\s*\([^)\n]{1,32}\))?|(?:[←→↑↓]|shift\+tab|ctrl\+[a-z]|alt\+[a-z]|esc|tab|\?)\s+(?:for|to)\s+[a-z0-9][a-z0-9\s-]{1,28}|(?:[↑↓]\s*)?\d+(?:\.\d+)?k?\s*tokens?|\d+%\s*context\s+left|\d+\s*[smh](?:\s+\d+\s*[sm])?|thought\s+for\s+\d+\s*[smh](?:\s+\d+\s*[sm])?|working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting|calling\s+tool|waiting\s+for\s+tool)$/i;

const WORKSPACE_TRUST_PROMPT_RE =
  /\b(?:accessing\s+workspace|quick\s+safety\s+check|is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust|do\s+you\s+trust\s+(?:the\s+files\s+in\s+)?this\s+(?:folder|workspace|directory|project)|trust\s+this\s+(?:folder|workspace|project))\b/i;

// Agy 1.5.20 first-run wizard controls (Step 1 color scheme chooser, Step 2 Terms/Data consent).
const WIZARD_COLOR_SCHEME_TITLE_RE =
  /^\s*[│┃]?\s*(?:(?:step\s+\d+(?:\s*(?:of|\/)\s*\d+)?\s*[:·—–-]\s*)|(?:\d+\.\s+))?choose\s+your\s+color\s+scheme\b/i;
const WIZARD_CONSENT_TITLE_RE =
  /^\s*[│┃]?\s*(?:(?:step\s+\d+(?:\s*(?:of|\/)\s*\d+)?\s*[:·—–-]\s*)|(?:\d+\.\s+))?(?:terms\s+of\s+service|data\s+use|privacy|consent|help\s+improve)\b/i;
const WIZARD_CHECKBOX_ROW_RE =
  /^\s*[│┃]?\s*(?:[❯›▸▶●>]\s*)?(?:\[[ xX✓✔●]\]|[☐☑☒])\s+\S/;
const WIZARD_HIGHLIGHTED_OPTION_RE =
  /^\s*[│┃]?\s*(?:[❯›▸▶●✓✔]\s*(?!\/)\S|>\s+(?!\/)\S|\([●xX✓✔]\)\s+\S|\[[●xX✓✔]\]\s+\S)/;
const WIZARD_PROSE_BULLET_RE = /^\s*[•◦]\s+\S/;
const WIZARD_NEXT_BTN_RE = /\[\s*Next\s*\]/;
const WIZARD_PREV_BTN_RE = /\[\s*(?:Previous|Back)\s*\]/;
const WIZARD_DONE_BTN_RE = /\[\s*(?:Done|Continue|Finish|Accept)\s*\]/;
const WIZARD_NAV_HINT_RE = /(?:[↑↓▲▼]|↑\/↓|up\/down)\s*.*?\bnavigate\b/i;
const WIZARD_CONFIRM_HINT_RE = /(?:\benter\b|↵)\s*(?:to\s+)?(?:confirm|select)\b/i;
const WIZARD_TOGGLE_HINT_RE = /(?:\benter\b|\bspace\b|↵)\s*(?:to\s+)?(?:toggle|confirm)\b/i;

// Codex native Hooks Review / Trust startup chooser (`Hooks need review` ... `enter confirm · esc skip`).
const HOOKS_REVIEW_CHOICE_RE =
  /^\s*[│┃]?\s*(?:[❯›▸▶●○>]\s*)?(?:\d+\.\s*)?(?:review\s+hooks\b|trust\s+all\s+and\s+continue\b|continue\s+without\s+trusting\b)/i;
const HOOKS_REVIEW_SKIP_HINT_RE = /\besc\b\s*(?:to\s+)?(?:skip|cancel)\b/i;

const APPROVAL_POSITIVE_OPTION_RE =
  /(?:^|\s)(?:[❯›▸▶●>]\s*)?(?:\d+\.\s*)?(?:yes\b|allow\b|approve\b|proceed\b|run\b|always\s+allow\b)/i;
const APPROVAL_NEGATIVE_OPTION_RE =
  /(?:^|\s)(?:[❯›▸▶●○>]\s*)?(?:\d+\.\s*)?(?:no\b|deny\b|reject\b|cancel\b|don't\s+ask\s+again|tell\s+(?:codex|claude|agy)\s+what\s+to\s+do)/i;
const APPROVAL_INLINE_CONTROL_RE =
  /(?:\[(?:y\/n|Y\/n|y\/N)\]|\(y\)es\s*\/\s*\(n\)o|\bpress\s+enter\s+to\s+confirm\b|\benter\s+to\s+confirm\b|\by\s+to\s+allow\b)/i;

const ACTIVE_SELECTOR_GLYPH_RE =
  /^\s*[│┃]?\s*(?:[❯›▸▶●]\s*\S|>\s*(?:\d+\.\s+\S|\[[ xX✓✔●]\]\s+\S|\([ ●xX✓✔]\)\s+\S|[☐☑☒]\s+\S|(?:yes|no|allow|deny|approve|reject|cancel|proceed|run|always)\b))/i;

const BLOCKED_AUTH_RE =
  /\b(?:please\s+log\s+in|authentication\s+required|not\s+authenticated|sign\s+in\s+to\s+continue|run\s+\/login|invalid\s+api\s+key|login\s+required)\b/i;
const BLOCKED_QUOTA_RE =
  /\b(?:rate\s+limit\s+(?:exceeded|reached)|usage\s+limit\s+reached|insufficient[_\s]+quota|credits?\s+exhausted|quota\s+exceeded|exceeded\s+your\s+current\s+quota)\b/i;
const BLOCKED_FATAL_RE =
  /\b(?:fatal\s+error|connection\s+lost|cannot\s+continue|session\s+blocked|retry\s*\/\s*abort)\b/i;
const PROVIDER_SQUARE_ERROR_RE = /^\s*[│┃]?\s*[■▪]\s+(.+)$/;
const PROVIDER_ERROR_CHROME_RE =
  /^\s*[│┃]?\s*(?:[■▪✖✕✗✘⚠]\s+|(?:error|fatal|blocked|auth(?:entication)?|rate\s*limit|quota)\s*:\s*|(?:please\s+log\s+in|authentication\s+required|not\s+authenticated|sign\s+in\s+to\s+continue|invalid\s+api\s+key|login\s+required|rate\s+limit\s+(?:exceeded|reached)|usage\s+limit\s+reached|insufficient[_\s]+quota|credits?\s+exhausted|quota\s+exceeded|you\s+have\s+exceeded\s+your\s+current\s+quota|fatal\s+error|connection\s+lost|session\s+blocked)\b)/i;
const IDLE_SHORTCUTS_HINT_RE = /(?:\?\s*for\s+shortcuts|\bfor\s+shortcuts\b)/i;

function stripDecorationsForFingerprint(line: string): string {
  return line
    .replace(/[│┃─━═╭╮╰╯┌┐└┘├┤]/g, " ")
    .replace(/[❯›▸▶●○■▪>]/g, " ")
    .replace(/\[[ xX✓✔●]\]|\([ xX✓✔●]\)|[☐☑☒]/g, " ")
    .replace(/\(\s*\d+\s*(?:ms|s|m|h)\b[^)]*\)/gi, "")
    .replace(/\b\d+\s*(?:ms|s|m|h)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function buildWidgetFingerprint(kind: string, lines: string[]): string {
  const normalized = lines
    .map(stripDecorationsForFingerprint)
    .filter((line) => line.length > 0)
    .slice(0, 8)
    .join("|")
    .slice(0, 240);
  return `${kind}:${normalized}`;
}

function classifyApprovalReason(lines: string[]): { reason: string; isSetupConsent: boolean } {
  const joined = lines.join(" ");
  if (WORKSPACE_TRUST_PROMPT_RE.test(joined)) {
    return { reason: "Workspace approval required", isSetupConsent: true };
  }
  if (/\b(?:command|shell|bash|powershell|pwsh|exec|run\s+this\s+command)\b/i.test(joined)) {
    return { reason: "Command approval required", isSetupConsent: false };
  }
  if (/\b(?:edit|edits|patch|file|write|modify|create|delete)\b/i.test(joined)) {
    return { reason: "Edit approval required", isSetupConsent: false };
  }
  if (/\b(?:tool|mcp)\b/i.test(joined)) {
    return { reason: "Tool approval required", isSetupConsent: false };
  }
  return { reason: "Approval required", isSetupConsent: false };
}

function isStandaloneWorkingChromeLine(line: string): boolean {
  const cleaned = line
    .replace(/^[│┃\s]+|[│┃\s]+$/g, "")
    .replace(/^\((.+)\)$/, "$1")
    .trim();
  if (!cleaned || cleaned.length > 140) return false;
  if (PROSE_COMMENTARY_RE.test(cleaned)) return false;
  if (!WORKING_INTERRUPT_RE.test(cleaned)) return false;

  const segments = cleaned
    .split(/[·•|—–]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every((segment) => WORKING_CHROME_SEGMENT_RE.test(segment));
}

type BottomWorkingSignal = "working" | "preparation" | null;

function isCombinedWorkingAndHookLine(line: string): boolean {
  const cleaned = line.replace(/^[│┃\s]+|[│┃\s]+$/g, "").trim();
  if (!cleaned || cleaned.length > 180) return false;
  if (PROSE_COMMENTARY_RE.test(cleaned)) return false;

  const hookMatch = HOOK_PROGRESS_BADGE_INLINE_RE.exec(cleaned);
  if (!hookMatch) return false;

  const before = cleaned.slice(0, hookMatch.index);
  const after = cleaned.slice(hookMatch.index + hookMatch[0].length);
  const beforeTrimmed = before.replace(/[\s·•|—–;:-]+$/, "");
  const wrappedInParens = /\(\s*$/.test(beforeTrimmed) && /^\s*\)/.test(after);
  const left = wrappedInParens
    ? beforeTrimmed.replace(/\(\s*$/, "").trimEnd()
    : beforeTrimmed;
  const right = (wrappedInParens ? after.replace(/^\s*\)/, "") : after).replace(
    /^[\s·•|—–;:-]+/,
    "",
  );

  let remainder: string;
  if (left.endsWith("(") && right.startsWith(")")) {
    remainder = `${left.slice(0, -1).trimEnd()} ${right.slice(1).trimStart()}`.trim();
  } else if (left.endsWith("(") && right.length > 0) {
    remainder = `${left}${right}`.trim();
  } else if (right.startsWith(")") && left.length > 0) {
    remainder = `${left}${right}`.trim();
  } else if (left.length > 0 && right.length > 0) {
    const insideParens = /\([^)]*$/.test(left) && /^[^(]*\)/.test(right);
    remainder = insideParens ? `${left} • ${right}`.trim() : `${left} ${right}`.trim();
  } else {
    remainder = (left || right).trim();
  }

  if (!remainder) return false;
  return (
    STRICT_WORKING_TIMER_LINE_RE.test(remainder) ||
    isStandaloneWorkingChromeLine(remainder)
  );
}

type LogicalLineEntry = StructuralMenuRow;

function hasBorderedComposerCancelFooter(
  entries: readonly StructuralMenuRow[],
  footerIdx: number,
): boolean {
  if (footerIdx < 3) return false;
  const entry = entries[footerIdx]!;
  if (entry.startsWrapped || isQuotedOrToolOutputLine(entry.text) || PROSE_COMMENTARY_RE.test(entry.text)) {
    return false;
  }
  if (!AGY_BORDERED_CANCEL_FOOTER_RE.test(entry.text)) {
    return false;
  }
  if (APPROVAL_INLINE_CONTROL_RE.test(entry.text) || PICKER_CONTROL_HINT_RE.test(entry.text)) {
    return false;
  }
  // Require the cancel footer to sit directly beneath a bordered `─ / > / ─` composer frame.
  const bottomRuleIdx = footerIdx - 1;
  if (!isBoxRuleLine(entries[bottomRuleIdx]!.text)) return false;
  const searchFloor = Math.max(1, bottomRuleIdx - 3);
  for (let p = bottomRuleIdx - 1; p >= searchFloor; p -= 1) {
    const candidate = entries[p]!;
    if (isBoxRuleLine(candidate.text)) return false;
    if (
      !candidate.startsWrapped &&
      !isQuotedOrToolOutputLine(candidate.text) &&
      COMPOSER_PROMPT_PREFIX_RE.test(candidate.text)
    ) {
      return isBoxRuleLine(entries[p - 1]!.text);
    }
  }
  return false;
}

function classifyBottomWorkingSignal(
  bottomEntries: readonly LogicalLineEntry[],
  bottomStartIdx: number,
  analysis: LiveViewportMenuAnalysis,
): BottomWorkingSignal {
  const windowStartInBottom = Math.max(0, bottomEntries.length - 8);
  const window = bottomEntries.slice(windowStartInBottom);
  let whimsicalIdx = -1;
  let lastIdleShortcutsIdx = -1;
  let lastCompletedSummaryIdx = -1;
  let lastRegularWorkingIdx = -1;
  let lastHookPrepIdx = -1;
  let hasCombinedWorkingHook = false;

  for (let i = 0; i < window.length; i += 1) {
    if (isRowInEditableOrFence(bottomStartIdx + windowStartInBottom + i, analysis)) {
      continue;
    }
    const entry = window[i]!;
    const line = entry.text;
    if (isBoxRuleLine(line) || isQuotedOrToolOutputLine(line)) {
      continue;
    }
    if (PROSE_COMMENTARY_RE.test(line)) continue;
    if (COMPLETED_SUMMARY_LINE_RE.test(line) || CODEX_WORKED_SUMMARY_RE.test(line)) {
      lastCompletedSummaryIdx = i;
      continue;
    }

    // Detect narrowly anchored hook/preparation chrome BEFORE generic bullet exclusion and
    // regular working chrome so combined/adjacent `Working (...)` + `Running N hook(s)` frames
    // surface as visual Working without counting as completed-turn model work.
    if (isCombinedWorkingAndHookLine(line)) {
      hasCombinedWorkingHook = true;
      lastHookPrepIdx = i;
      continue;
    }
    if (HOOK_PROGRESS_CHROME_LINE_RE.test(line)) {
      lastHookPrepIdx = i;
      continue;
    }

    // Detect authentic Codex bulleted working chrome narrowly before generic bullet exclusion.
    if (CODEX_BULLET_WORKING_RE.test(line)) {
      lastRegularWorkingIdx = i;
      continue;
    }
    if (ASSISTANT_BULLET_RE.test(line)) {
      continue;
    }
    // Check anchored bordered-composer cancel footer BEFORE PICKER_HINT_RE (which matches
    // modal `esc to cancel` lines lacking a bordered `─ / > / ─` composer frame).
    if (hasBorderedComposerCancelFooter(window, i)) {
      lastRegularWorkingIdx = i;
      continue;
    }
    if (PICKER_HINT_RE.test(line) || APPROVAL_INLINE_CONTROL_RE.test(line)) continue;
    if (
      WORKING_TIMER_RE.test(line) ||
      STRICT_WORKING_TIMER_LINE_RE.test(line) ||
      (!entry.startsWrapped && AGY_BRAILLE_WORKING_RE.test(line))
    ) {
      lastRegularWorkingIdx = i;
      continue;
    }
    if (
      SPINNER_CHARS_RE.test(line) &&
      (WORKING_STATUS_LINE_RE.test(line) || WORKING_INTERRUPT_RE.test(line))
    ) {
      lastRegularWorkingIdx = i;
      continue;
    }
    if (isStandaloneWorkingChromeLine(line)) {
      lastRegularWorkingIdx = i;
      continue;
    }
    if (CLAUDE_WHIMSICAL_WORKING_RE.test(line)) {
      whimsicalIdx = i;
    }
    if (IDLE_SHORTCUTS_HINT_RE.test(line)) {
      lastIdleShortcutsIdx = i;
    }
  }

  if (lastRegularWorkingIdx !== -1) {
    // An adjacent hook-progress badge paired with the working stripe marks the frame as
    // pre-inference preparation work rather than substantive model turn work.
    if (lastHookPrepIdx !== -1 && Math.abs(lastHookPrepIdx - lastRegularWorkingIdx) <= 2) {
      return "preparation";
    }
    if (lastRegularWorkingIdx > lastHookPrepIdx) {
      return "working";
    }
  }
  if (hasCombinedWorkingHook && lastCompletedSummaryIdx < lastHookPrepIdx) {
    return "preparation";
  }
  if (lastHookPrepIdx !== -1 && lastCompletedSummaryIdx < lastHookPrepIdx) {
    return "preparation";
  }

  // Claude 2.x whimsical active spinner line (e.g. `· Caramelizing…`) above a framed composer
  // counts as working unless contradicted by a newer idle `? for shortcuts` footer below it.
  return whimsicalIdx !== -1 && lastIdleShortcutsIdx < whimsicalIdx ? "working" : null;
}

/**
 * Detect structured startup setup/wizard screens (e.g. Agy 1.5.20 first-run wizard):
 * - Step 1: "Choose your color scheme" + highlighted option + arrow Navigate / enter Confirm footer
 *   (optionally with `[Next]` and a tall 17+ line split-column theme preview) -> `needs_input` (`isSetupConsent: true`)
 * - Step 2: Consent checkbox + `[Previous]`/`[Done]` + arrow Navigate / enter Toggle footer -> `needs_approval` (`isSetupConsent: true`)
 *
 * Uses a footer-gated full live-viewport scan anchored at `baseY` (never scrollback) so tall theme
 * previews do not push header/options out of range while keeping stale/prose mentions rejected.
 */
interface WizardViewportEntry {
  text: string;
  isSingleEditable: boolean;
}

function classifySetupWizardWidget(
  entries: WizardViewportEntry[],
): BottomWidgetClassification | null {
  const viewportEntries = entries.filter((entry) => !isBoxRuleLine(entry.text));
  if (viewportEntries.length < 3) return null;

  const isWizardControlEntry = (entry: WizardViewportEntry): boolean =>
    !isQuotedOrToolOutputLine(entry.text) && !WIZARD_PROSE_BULLET_RE.test(entry.text);

  // Gate strictly on a current bottom navigation footer within the last 4 structural lines.
  const navSearchFloor = Math.max(0, viewportEntries.length - 4);
  let footerNavIdx = -1;
  for (let i = viewportEntries.length - 1; i >= navSearchFloor; i -= 1) {
    const entry = viewportEntries[i]!;
    if (!entry.isSingleEditable && isWizardControlEntry(entry) && WIZARD_NAV_HINT_RE.test(entry.text)) {
      footerNavIdx = i;
      break;
    }
  }
  if (footerNavIdx === -1) return null;

  // Reject stale wizard footers if a live composer or active working indicator appears below them.
  const trailingAfterFooter = viewportEntries.slice(footerNavIdx + 1);
  if (
    trailingAfterFooter.some(
      ({ text: line }) =>
        isStandaloneIdleComposerFooter(line) ||
        PROMPT_LINE_RE.test(line) ||
        WORKING_TIMER_RE.test(line) ||
        CODEX_BULLET_WORKING_RE.test(line) ||
        isStandaloneWorkingChromeLine(line),
    )
  ) {
    return null;
  }

  const footerStart = Math.max(0, viewportEntries.length - 6);
  const footerLines = viewportEntries
    .slice(footerStart)
    .filter((entry) => !entry.isSingleEditable && isWizardControlEntry(entry))
    .map((entry) => entry.text);
  if (footerLines.length === 0) return null;

  const bodyEntries = viewportEntries.slice(0, footerNavIdx + 1).filter(isWizardControlEntry);
  if (bodyEntries.length < 3) return null;

  // Step 2: Consent screen with checkbox, [Previous]/[Done], arrow Navigate, enter Toggle/Confirm.
  const hasPrev = footerLines.some((line) => WIZARD_PREV_BTN_RE.test(line));
  const hasDone = footerLines.some((line) => WIZARD_DONE_BTN_RE.test(line));
  const hasToggleOrConfirm = footerLines.some((line) => WIZARD_TOGGLE_HINT_RE.test(line));
  if (hasToggleOrConfirm && (hasPrev || hasDone)) {
    const checkboxIdx = bodyEntries.findIndex((entry) => WIZARD_CHECKBOX_ROW_RE.test(entry.text));
    const consentTitleIdx = bodyEntries.findIndex(
      (entry) => !entry.isSingleEditable && WIZARD_CONSENT_TITLE_RE.test(entry.text),
    );
    if (checkboxIdx !== -1 && ((hasPrev && hasDone) || consentTitleIdx !== -1)) {
      const fingerprintLines: string[] = [];
      if (consentTitleIdx !== -1) fingerprintLines.push(bodyEntries[consentTitleIdx]!.text);
      fingerprintLines.push(bodyEntries[checkboxIdx]!.text);
      fingerprintLines.push(
        ...footerLines.filter(
          (line) =>
            WIZARD_PREV_BTN_RE.test(line) ||
            WIZARD_DONE_BTN_RE.test(line) ||
            WIZARD_NAV_HINT_RE.test(line),
        ),
      );
      return {
        status: "needs_approval",
        reason: "Consent approval required",
        fingerprint: buildWidgetFingerprint("setup-consent", fingerprintLines),
        isSetupConsent: true,
      };
    }
  }

  // Step 1: Color scheme chooser ("Choose your color scheme") with highlighted option,
  // bounded navigation/confirm footer, and optional [Next] / tall split-column preview.
  const hasNext = footerLines.some((line) => WIZARD_NEXT_BTN_RE.test(line));
  const hasConfirm = footerLines.some((line) => WIZARD_CONFIRM_HINT_RE.test(line));
  if (hasConfirm) {
    let titleIdx = -1;
    for (let i = bodyEntries.length - 1; i >= 0; i -= 1) {
      const entry = bodyEntries[i]!;
      if (!entry.isSingleEditable && WIZARD_COLOR_SCHEME_TITLE_RE.test(entry.text)) {
        titleIdx = i;
        break;
      }
    }
    if (titleIdx !== -1) {
      const nextIdxInBody = bodyEntries.findIndex(
        (entry, idx) => idx > titleIdx && !entry.isSingleEditable && WIZARD_NEXT_BTN_RE.test(entry.text),
      );
      const optionEnd = nextIdxInBody === -1 ? Math.max(titleIdx + 1, bodyEntries.length - 1) : nextIdxInBody;
      const optionRegion = bodyEntries.slice(titleIdx + 1, optionEnd);
      const hasOption = optionRegion.some((entry) => WIZARD_HIGHLIGHTED_OPTION_RE.test(entry.text));
      if (hasOption && (hasNext || optionRegion.length >= 2)) {
        const fingerprintLines = [
          bodyEntries[titleIdx]!.text,
          ...footerLines.filter(
            (line) => WIZARD_NEXT_BTN_RE.test(line) || WIZARD_NAV_HINT_RE.test(line),
          ),
        ];
        return {
          status: "needs_input",
          reason: "Setup selection required",
          fingerprint: buildWidgetFingerprint("setup-chooser", fingerprintLines),
          isSetupConsent: true,
        };
      }
    }
  }

  return null;
}

/**
 * Detect Codex's native startup Hooks Review / Trust chooser (`Hooks need review`, choice rows
 * `Review hooks` / `Trust all and continue` / `Continue without trusting`, and `enter confirm · esc skip`).
 * Always marks `isSetupConsent: true` so selecting a choice stays startup and never emits Working/Done.
 */
function classifyHooksReviewSetupWidget(
  entries: WizardViewportEntry[],
): BottomWidgetClassification | null {
  const viewportEntries = entries.filter((entry) => !isBoxRuleLine(entry.text));
  if (viewportEntries.length < 3) return null;

  const isControlEntry = (entry: WizardViewportEntry): boolean =>
    !isQuotedOrToolOutputLine(entry.text) && !WIZARD_PROSE_BULLET_RE.test(entry.text);

  const footerFloor = Math.max(0, viewportEntries.length - 4);
  let footerIdx = -1;
  for (let i = viewportEntries.length - 1; i >= footerFloor; i -= 1) {
    const entry = viewportEntries[i]!;
    if (
      !entry.isSingleEditable &&
      isControlEntry(entry) &&
      WIZARD_CONFIRM_HINT_RE.test(entry.text) &&
      HOOKS_REVIEW_SKIP_HINT_RE.test(entry.text)
    ) {
      footerIdx = i;
      break;
    }
  }
  if (footerIdx === -1) return null;

  const trailingAfterFooter = viewportEntries.slice(footerIdx + 1);
  if (
    trailingAfterFooter.some(
      ({ text: line }) =>
        isStandaloneIdleComposerFooter(line) ||
        PROMPT_LINE_RE.test(line) ||
        WORKING_TIMER_RE.test(line) ||
        CODEX_BULLET_WORKING_RE.test(line) ||
        isStandaloneWorkingChromeLine(line),
    )
  ) {
    return null;
  }

  const candidateStart = Math.max(0, footerIdx - 14);
  const bodyEntries = viewportEntries.slice(candidateStart, footerIdx).filter(isControlEntry);
  const titleIdx = bodyEntries.findIndex(
    (entry) => !entry.isSingleEditable && HOOKS_REVIEW_HEADER_RE.test(entry.text),
  );
  if (titleIdx === -1) return null;

  const fromTitle = bodyEntries.slice(titleIdx);
  const choiceRows = fromTitle.filter((entry) => HOOKS_REVIEW_CHOICE_RE.test(entry.text)).map((e) => e.text);
  if (choiceRows.length < 2) return null;

  const hasTrustAction = choiceRows.some((line) =>
    /\b(?:trust\s+all\s+and\s+continue|continue\s+without\s+trusting)\b/i.test(line),
  );
  if (!hasTrustAction) return null;

  return {
    status: "needs_approval",
    reason: "Hook approval required",
    fingerprint: buildWidgetFingerprint("setup-hooks-review", [
      fromTitle[0]!.text,
      ...choiceRows,
      viewportEntries[footerIdx]!.text,
    ]),
    isSetupConsent: true,
  };
}

function hasBottomIdleComposer(
  bottomEntries: readonly LogicalLineEntry[],
  agentId: CliAgentId,
  bottomStartIdx: number,
  analysis: LiveViewportMenuAnalysis,
): boolean {
  const windowStartInBottom = Math.max(0, bottomEntries.length - 6);
  const windowEntries = bottomEntries.slice(windowStartInBottom);
  if (windowEntries.length === 0) return false;

  let promptIdx = -1;
  let footerCueIdx = -1;
  let hasBoxFrame = false;

  for (let i = 0; i < windowEntries.length; i += 1) {
    const entry = windowEntries[i]!;
    const globalIdx = bottomStartIdx + windowStartInBottom + i;
    if (isQuotedOrToolOutputLine(entry.text)) continue;
    if (isBoxRuleLine(entry.text)) {
      if (!isRowInEditableOrFence(globalIdx, analysis)) {
        hasBoxFrame = true;
      }
      continue;
    }
    if (!entry.startsWrapped && PROMPT_LINE_RE.test(entry.text)) promptIdx = i;
    if (!isRowInEditableOrFence(globalIdx, analysis) && isStandaloneIdleComposerFooter(entry.text)) {
      footerCueIdx = i;
    }
  }

  // Only veto idle composer when an independent non-editor picker/approval control appears at or
  // below the active prompt (or when no ready footer cue sits beneath the prompt). Quotes inside
  // the active editable prompt or transcript prose above a bordered idle composer never suppress Ready.
  const vetoFloor = promptIdx !== -1 && footerCueIdx > promptIdx ? promptIdx : 0;
  for (let i = vetoFloor; i < windowEntries.length; i += 1) {
    const globalIdx = bottomStartIdx + windowStartInBottom + i;
    if (isRowInEditableOrFence(globalIdx, analysis)) continue;
    const entry = windowEntries[i]!;
    if (isQuotedOrToolOutputLine(entry.text) || PROSE_COMMENTARY_RE.test(entry.text)) {
      continue;
    }
    if (PICKER_HINT_RE.test(entry.text) || APPROVAL_INLINE_CONTROL_RE.test(entry.text)) {
      return false;
    }
  }

  if (promptIdx !== -1 && (footerCueIdx !== -1 || hasBoxFrame)) {
    return true;
  }

  return (
    (agentId === "claude" || agentId === "codex" || agentId === "agy" || agentId === "gemini") &&
    footerCueIdx !== -1 &&
    windowEntries.some(
      (entry) =>
        !entry.startsWrapped &&
        !isQuotedOrToolOutputLine(entry.text) &&
        COMPOSER_PROMPT_PREFIX_RE.test(entry.text),
    )
  );
}

const FREE_TEXT_DISALLOWED_NAV_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle)\b)/i;

function isQuotedApprovalPhrase(line: string): boolean {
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

function classifyBottomApprovalWidget(
  entries: readonly LogicalLineEntry[],
  menuStartRawIdx: number | null,
): BottomWidgetClassification | null {
  const candidates = entries.filter(
    (entry) => !isBoxRuleLine(entry.text) && !isQuotedOrToolOutputLine(entry.text),
  );
  if (candidates.length === 0) return null;

  // Ignore stale prior-turn content above the latest assistant/tool bullet or completed-turn
  // summary, while preserving blank-row-separated indented approval headings (e.g. Codex modal
  // heading/environment/reason/command beneath `• Running ...`), inline `[y/N]` controls, and
  // headings directly above a corroborated active choice menu.
  let activeFloor = 0;
  let boundaryBulletIdx = -1;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const line = candidates[i]!.text;
    if (COMPLETED_SUMMARY_LINE_RE.test(line) || CODEX_WORKED_SUMMARY_RE.test(line)) {
      activeFloor = i + 1;
      break;
    }
    if (ASSISTANT_BULLET_RE.test(line)) {
      activeFloor = i + 1;
      boundaryBulletIdx = i;
      break;
    }
  }
  if (boundaryBulletIdx !== -1) {
    let prevEndRawIdx = candidates[boundaryBulletIdx]!.endRawIdx;
    while (activeFloor < candidates.length) {
      const next = candidates[activeFloor]!;
      // A physical blank line ends the bullet's own indented continuation block.
      if (next.startRawIdx > prevEndRawIdx + 1) break;
      if (leadingSpaceCount(next.text) < 2) break;
      const isUnquotedApproval =
        !PROMPT_LINE_RE.test(next.text) &&
        !PROSE_COMMENTARY_RE.test(next.text) &&
        APPROVAL_PROMPT_RE.test(next.text) &&
        !isQuotedApprovalPhrase(next.text);
      if (
        (isUnquotedApproval &&
          (APPROVAL_INLINE_CONTROL_RE.test(next.text) || menuStartRawIdx !== null)) ||
        (menuStartRawIdx !== null && next.startRawIdx >= menuStartRawIdx)
      ) {
        break;
      }
      prevEndRawIdx = next.endRawIdx;
      activeFloor += 1;
    }
  }

  const activeLines = candidates.slice(activeFloor).map((entry) => entry.text);
  if (activeLines.length === 0) return null;

  const promptIndex = activeLines.findIndex(
    (line) =>
      !PROMPT_LINE_RE.test(line) &&
      !PROSE_COMMENTARY_RE.test(line) &&
      APPROVAL_PROMPT_RE.test(line) &&
      !isQuotedApprovalPhrase(line),
  );
  if (promptIndex === -1) return null;

  const fromPrompt = activeLines.slice(promptIndex);
  const hasPositive = fromPrompt.some((line) => APPROVAL_POSITIVE_OPTION_RE.test(line));
  const hasNegative = fromPrompt.some((line) => APPROVAL_NEGATIVE_OPTION_RE.test(line));
  const hasInline = fromPrompt.some((line) => APPROVAL_INLINE_CONTROL_RE.test(line));
  const hasActiveSelector = fromPrompt.some((line) => ACTIVE_SELECTOR_GLYPH_RE.test(line));
  const hasPickerHint = fromPrompt.some((line) => PICKER_HINT_RE.test(line));

  if (!hasInline && !(hasPositive && (hasNegative || hasActiveSelector || hasPickerHint))) {
    return null;
  }

  const approvalMeta = classifyApprovalReason(fromPrompt);
  return {
    status: "needs_approval",
    reason: approvalMeta.reason,
    fingerprint: buildWidgetFingerprint("approval", fromPrompt),
    ...(approvalMeta.isSetupConsent ? { isSetupConsent: true } : {}),
  };
}

function classifyBottomInputWidget(
  logicalEntries: readonly LogicalLineEntry[],
  bottomEntries: readonly LogicalLineEntry[],
  bottomStartIdx: number,
  analysis: LiveViewportMenuAnalysis,
  includeExactFreeTextKey = false,
): BottomWidgetClassification | null {
  if (logicalEntries.length === 0) return null;

  // Reuse the single full-live-viewport structural menu BEFORE free-text fallback so footerless
  // explicit choices, boxed pickers, and tall 14-20+ choice menus are recognized regardless of
  // caret position or selected item index.
  if (analysis.menu !== null) {
    const widgetLines = logicalEntries
      .slice(analysis.menu.startIdx, analysis.menu.endIdx + 1)
      .filter((entry) => !isBoxRuleLine(entry.text))
      .map((entry) => entry.text);
    return {
      status: "needs_input",
      reason: analysis.menu.hasQuestionCounter ? "Question waiting for answer" : "Selection required",
      fingerprint: buildWidgetFingerprint("input", widgetLines),
    };
  }

  // Fallback for standalone free-text questions: require independent non-editor question header
  // AND a real submit/navigation/cancel cue outside the active editable composer and code fences.
  const candidateEntries: LogicalLineEntry[] = [];
  const startInBottom = Math.max(0, bottomEntries.length - 12);
  for (let i = startInBottom; i < bottomEntries.length; i += 1) {
    if (isRowInEditableOrFence(bottomStartIdx + i, analysis)) continue;
    const entry = bottomEntries[i]!;
    if (EXIT_CONFIRM_RE.test(entry.text)) return null;
    if (!isBoxRuleLine(entry.text) && !isQuotedOrToolOutputLine(entry.text)) {
      candidateEntries.push(entry);
    }
  }
  if (candidateEntries.length === 0) return null;
  const candidateLines = candidateEntries.map((entry) => entry.text);
  if (candidateLines.some((line) => SLASH_COMMAND_OPTION_RE.test(line))) return null;

  let headerIdx = -1;
  for (let i = candidateEntries.length - 1; i >= 0; i -= 1) {
    const entry = candidateEntries[i]!;
    const inner = unwrapBoxedRow(entry.text);
    const isBareEmptyAnswerPrompt = !entry.startsWrapped && /^[❯›>]$/.test(inner);
    if (isBareEmptyAnswerPrompt) {
      continue;
    }
    if (
      entry.startsWrapped ||
      isTranscriptOrProseBoundary(entry.text) ||
      PROMPT_LINE_RE.test(entry.text)
    ) {
      break;
    }
    const check = isExplicitChoiceHeaderLine(inner);
    if (check.isHeader) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) return null;

  const tailLines = candidateLines
    .slice(headerIdx)
    .filter((line) => !/^[❯›>]$/.test(unwrapBoxedRow(line)));
  const hasSubmitOrNavHint = tailLines.some(
    (line) => !isTranscriptOrProseBoundary(line) && FREE_TEXT_SUBMIT_HINT_RE.test(line),
  );
  if (hasSubmitOrNavHint) {
    const headerInner = unwrapBoxedRow(candidateEntries[headerIdx]!.text);
    const hasEditableAnswerField =
      analysis.editableSpan !== null &&
      !NON_EDITABLE_SELECTOR_ROW_RE.test(logicalEntries[analysis.editableSpan.startIdx]!.text);
    const hasDisallowedSelectionCue =
      CHOICE_VERB_HEADER_RE.test(headerInner) ||
      tailLines.some(
        (line) =>
          FREE_TEXT_DISALLOWED_NAV_RE.test(line) ||
          SELECTION_ONLY_FOOTER_RE.test(line) ||
          NON_EDITABLE_SELECTOR_ROW_RE.test(line),
      );
    const isFreeTextQuestion =
      hasEditableAnswerField &&
      !analysis.hasAmbiguousClippedMenu &&
      !hasDisallowedSelectionCue;
    const exactFreeTextKey =
      isFreeTextQuestion && includeExactFreeTextKey
        ? JSON.stringify(tailLines.map(unwrapBoxedRow).filter((line) => line.length > 0))
        : undefined;
    return {
      status: "needs_input",
      reason: "Question waiting for answer",
      fingerprint: buildWidgetFingerprint("input", tailLines),
      ...(isFreeTextQuestion ? { isFreeTextQuestion: true } : {}),
      ...(exactFreeTextKey !== undefined ? { exactFreeTextKey } : {}),
    };
  }

  return null;
}

function classifyQuotaOrAuthError(
  joined: string,
  fingerprintLines: string[],
): BottomWidgetClassification | null {
  if (BLOCKED_AUTH_RE.test(joined)) {
    return {
      status: "blocked",
      reason: "Authentication required",
      fingerprint: buildWidgetFingerprint("blocked-auth", fingerprintLines),
    };
  }
  if (BLOCKED_QUOTA_RE.test(joined)) {
    return {
      status: "blocked",
      reason: /\b(?:quota|billing|credits?)\b/i.test(joined)
        ? "Quota exceeded"
        : "Rate limit reached",
      fingerprint: buildWidgetFingerprint("blocked-quota", fingerprintLines),
    };
  }
  if (BLOCKED_FATAL_RE.test(joined)) {
    return {
      status: "blocked",
      reason: "Intervention required",
      fingerprint: buildWidgetFingerprint("blocked-fatal", fingerprintLines),
    };
  }
  return null;
}

/**
 * Detect a fresh UI-styled terminal provider error (square marker `■`/`▪` + provider-specific
 * quota/auth/fatal error) sitting immediately above the live ready composer.
 * Ignores quoted/ordinary prose, stale errors separated by a newer prompt or assistant reply,
 * and errors farther up in the buffer.
 */
function classifyProviderErrorAboveComposer(
  bottomLines: string[],
): BottomWidgetClassification | null {
  const composerSearchStart = Math.max(0, bottomLines.length - 6);
  let promptIdx = -1;
  for (let i = bottomLines.length - 1; i >= composerSearchStart; i -= 1) {
    const line = bottomLines[i]!;
    if (!isQuotedOrToolOutputLine(line) && COMPOSER_PROMPT_PREFIX_RE.test(line)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx <= 0) return null;

  let aboveEnd = promptIdx;
  while (aboveEnd > 0 && isBoxRuleLine(bottomLines[aboveEnd - 1]!)) {
    aboveEnd -= 1;
  }
  if (aboveEnd <= 0) return null;

  const inspectFloor = Math.max(0, aboveEnd - 3);
  for (let i = aboveEnd - 1; i >= inspectFloor; i -= 1) {
    const line = bottomLines[i]!;
    if (isBoxRuleLine(line)) continue;
    if (
      isQuotedOrToolOutputLine(line) ||
      ASSISTANT_BULLET_RE.test(line) ||
      PROMPT_LINE_RE.test(line)
    ) {
      return null;
    }
    const markerMatch = line.match(PROVIDER_SQUARE_ERROR_RE);
    if (markerMatch) {
      const errorLines = bottomLines
        .slice(i, aboveEnd)
        .filter((entry) => !isBoxRuleLine(entry));
      const joined = errorLines.join(" ");
      return classifyQuotaOrAuthError(joined, errorLines);
    }
  }
  return null;
}

function classifyBottomBlockedWidget(bottomLines: string[]): BottomWidgetClassification | null {
  const window = bottomLines
    .slice(-8)
    .filter(
      (line) =>
        !isBoxRuleLine(line) &&
        !isQuotedOrToolOutputLine(line) &&
        !ASSISTANT_BULLET_RE.test(line),
    );

  for (const line of window) {
    if (PROSE_COMMENTARY_RE.test(line)) continue;
    if (!PROVIDER_ERROR_CHROME_RE.test(line)) continue;
    const match = classifyQuotaOrAuthError(line, window.slice(-4));
    if (match) return match;
  }
  return null;
}

const MAX_LIVE_VIEWPORT_EVIDENCE_SCAN = 64;

function hashBoundedInMemoryEvidence(lines: string[]): string {
  // Non-reversible 64-bit FNV-1a pair joining distinct logical lines with spaces while raw
  // viewport text is never retained or persisted. Soft-wrapped rows are already stitched
  // without inserted spaces before hashing, so CJK/double-space/mid-word wraps stay invariant.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const normalized = lines
    .map((line) => line.replace(/[│┃─━═╭╮╰╯┌┐└┘├┤]/g, " ").replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .slice(0, 640);
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `ev:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function isAssistantReplyBulletLine(line: string): boolean {
  return (
    ASSISTANT_BULLET_RE.test(line) &&
    !CODEX_BULLET_WORKING_RE.test(line) &&
    !HOOK_PROGRESS_CHROME_LINE_RE.test(line) &&
    !isCombinedWorkingAndHookLine(line)
  );
}

function isWorkingFooterChromeLine(line: string): boolean {
  if (PROSE_COMMENTARY_RE.test(line) || isQuotedOrToolOutputLine(line)) return false;
  if (COMPLETED_SUMMARY_LINE_RE.test(line) || CODEX_WORKED_SUMMARY_RE.test(line)) return false;
  if (
    isCombinedWorkingAndHookLine(line) ||
    HOOK_PROGRESS_CHROME_LINE_RE.test(line) ||
    CODEX_BULLET_WORKING_RE.test(line)
  ) {
    return true;
  }
  if (ASSISTANT_BULLET_RE.test(line)) return false;
  if (PICKER_HINT_RE.test(line) || APPROVAL_INLINE_CONTROL_RE.test(line)) return false;
  return (
    WORKING_TIMER_RE.test(line) ||
    STRICT_WORKING_TIMER_LINE_RE.test(line) ||
    AGY_BRAILLE_WORKING_RE.test(line) ||
    (SPINNER_CHARS_RE.test(line) &&
      (WORKING_STATUS_LINE_RE.test(line) || WORKING_INTERRUPT_RE.test(line))) ||
    isStandaloneWorkingChromeLine(line) ||
    CLAUDE_WHIMSICAL_WORKING_RE.test(line)
  );
}

const HORIZONTAL_RULE_SPLIT_RE = /([─━═]{4,})/;
const HORIZONTAL_RULE_LEADING_RE = /^\s*[─━═]{4,}/;
const HORIZONTAL_RULE_TRAILING_RE = /[─━═]\s*$/;
const MAX_BOTTOM_COMPOSER_SPLIT_WINDOW = 4;

function isVerifiedComposerFooter(text: string): boolean {
  if (
    isQuotedOrToolOutputLine(text) ||
    PROSE_COMMENTARY_RE.test(text) ||
    isAssistantReplyBulletLine(text) ||
    COMPLETED_SUMMARY_LINE_RE.test(text) ||
    CODEX_WORKED_SUMMARY_RE.test(text)
  ) {
    return false;
  }
  return (
    isStandaloneIdleComposerFooter(text) ||
    isWorkingFooterChromeLine(text) ||
    AGY_BORDERED_CANCEL_FOOTER_RE.test(text.trim())
  );
}

function isVerifiedComposerPrompt(text: string): boolean {
  return !isQuotedOrToolOutputLine(text) && COMPOSER_PROMPT_PREFIX_RE.test(text);
}

type RuleLedComposerKind =
  | "rule_footer"
  | "rule_prompt"
  | "rule_prompt_rule"
  | "rule_prompt_footer"
  | "full_composer";

function parseRuleLedComposerEntry(
  entry: LogicalLineEntry,
): { kind: RuleLedComposerKind; pieces: string[] } | null {
  if (
    entry.startsWrapped ||
    entry.endRawIdx <= entry.startRawIdx ||
    !HORIZONTAL_RULE_LEADING_RE.test(entry.text)
  ) {
    return null;
  }

  const pieces = entry.text
    .split(HORIZONTAL_RULE_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (pieces.length < 2 || !isBoxRuleLine(pieces[0]!)) {
    return null;
  }

  const tags: Array<"rule" | "prompt" | "footer"> = [];
  for (const piece of pieces) {
    if (isBoxRuleLine(piece)) {
      tags.push("rule");
    } else if (isVerifiedComposerPrompt(piece)) {
      tags.push("prompt");
    } else if (isVerifiedComposerFooter(piece)) {
      tags.push("footer");
    } else {
      return null;
    }
  }

  const sig = tags.join(",");
  if (sig === "rule,footer") return { kind: "rule_footer", pieces };
  if (sig === "rule,prompt") return { kind: "rule_prompt", pieces };
  if (sig === "rule,prompt,rule") return { kind: "rule_prompt_rule", pieces };
  if (sig === "rule,prompt,footer") return { kind: "rule_prompt_footer", pieces };
  if (sig === "rule,prompt,rule,footer") return { kind: "full_composer", pieces };
  return null;
}

/**
 * Reconstruct logical lines from ONLY the captured live viewport rows (`baseY .. baseY + rows`)
 * using xterm's `isWrapped` flags. Soft-wrapped continuation rows are concatenated directly
 * without injecting spaces (preserving wrapped divider tails and transcript continuity alike);
 * a continuation at `rawIdx === 0` (`startsWrapped: true`) indicates its logical start scrolled
 * above `baseY` and is never treated as a fresh prompt/reply marker.
 *
 * Within the verified bottom composer frame only, multi-row entries beginning with a horizontal
 * box rule whose segments are strictly structural composer prompts/rules/footers (ConPTY full-width
 * auto-wrap) are expanded back into their logical composer rows, while transcript lines such as
 * rule+bullet never split or gain a fresh anchor.
 */
function isFreshWrappedFrameRule(rowText: string, cols: number): boolean {
  if (!isBoxRuleLine(rowText) || leadingSpaceCount(rowText) > 0) return false;
  if (/[╭╮╰╯┌┐└┘├┤┬┴┼]/.test(rowText)) return true;
  const trimmedLen = rowText.trim().length;
  const minFullWidth = cols > 0 ? Math.max(20, Math.floor(cols * 0.6)) : 32;
  return trimmedLen >= minFullWidth;
}

function collectLogicalNonEmptyEntries(
  lines: string[],
  wrappedLines?: boolean[],
  rawIdxOffset = 0,
  cols = 0,
): LogicalLineEntry[] {
  const rawLogical: LogicalLineEntry[] = [];
  let prevExternalKind: WrappedExternalComponentKind = "none";
  let prevRowCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawIdx = rawIdxOffset + i;
    const rowText = lines[i] ?? "";
    const isWrapped = Boolean(wrappedLines?.[i]);
    const prev = rawLogical.length > 0 ? rawLogical[rawLogical.length - 1]! : null;
    // Preserve a fresh full-width column-0 box rule after non-rule content that touched the right
    // margin, without breaking mid-rule continuations or short pasted dividers soft-wrapped from a
    // draft line.
    const startsFreshBoxRule =
      prev !== null &&
      !isBoxRuleLine(prev.text) &&
      !HORIZONTAL_RULE_TRAILING_RE.test(prev.text) &&
      isFreshWrappedFrameRule(rowText, cols);
    const nextRowText = i + 1 < lines.length ? (lines[i + 1] ?? null) : null;
    const prevKind: WrappedExternalComponentKind = prevExternalKind;
    const startsFreshWrappedFooterComponent: boolean =
      isWrapped &&
      prev !== null &&
      prev.endRawIdx === rawIdx - 1 &&
      !startsFreshBoxRule &&
      prevKind !== "none" &&
      shouldBreakWrappedExternalFooterRow(prevKind, rowText, nextRowText);
    const startsFreshComponent: boolean = startsFreshBoxRule || startsFreshWrappedFooterComponent;
    if (isWrapped && prev !== null && prev.endRawIdx === rawIdx - 1 && !startsFreshComponent) {
      prev.text += rowText;
      prev.endRawIdx = rawIdx;
      prevRowCount += 1;
      if (prevExternalKind === "none" && prevRowCount === 2) {
        prevExternalKind = classifyWrappedExternalComponent(prev.text);
      }
    } else {
      rawLogical.push({
        startRawIdx: rawIdx,
        endRawIdx: rawIdx,
        startsWrapped: isWrapped && !startsFreshComponent,
        text: rowText,
      });
      prevExternalKind =
        isWrapped && !startsFreshComponent ? "none" : classifyWrappedExternalComponent(rowText);
      prevRowCount = 1;
    }
  }

  const stitched: LogicalLineEntry[] = [];
  for (const entry of rawLogical) {
    const trimmedEnd = entry.text.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      stitched.push({
        startRawIdx: entry.startRawIdx,
        endRawIdx: entry.endRawIdx,
        startsWrapped: entry.startsWrapped,
        text: trimmedEnd,
      });
    }
  }
  if (stitched.length === 0) return stitched;

  // Recover ConPTY soft-wrapped composer chrome strictly within the bottom-most live composer
  // frame. Transcript lines above the live composer (including rule+bullet wraps) stay stitched.
  const composerWindowStart = Math.max(0, stitched.length - MAX_BOTTOM_COMPOSER_SPLIT_WINDOW);
  const parsedWindow = new Map<number, { kind: RuleLedComposerKind; pieces: string[] }>();
  for (let i = composerWindowStart; i < stitched.length; i += 1) {
    const parsed = parseRuleLedComposerEntry(stitched[i]!);
    if (parsed) {
      parsedWindow.set(i, parsed);
    }
  }
  if (parsedWindow.size === 0) return stitched;

  const isOnlyComposerTailAfter = (idx: number, allowRuleFooter: boolean): boolean => {
    for (let j = idx + 1; j < stitched.length; j += 1) {
      const trailing = stitched[j]!;
      if (isBoxRuleLine(trailing.text) || isVerifiedComposerFooter(trailing.text)) {
        continue;
      }
      const trailingParsed = parsedWindow.get(j);
      if (allowRuleFooter && trailingParsed?.kind === "rule_footer") {
        continue;
      }
      return false;
    }
    return true;
  };

  const out: LogicalLineEntry[] = [];
  for (let i = 0; i < stitched.length; i += 1) {
    const entry = stitched[i]!;
    const parsed = parsedWindow.get(i);
    if (!parsed) {
      out.push(entry);
      continue;
    }

    const canExpand =
      parsed.kind === "full_composer" || parsed.kind === "rule_prompt_footer"
        ? isOnlyComposerTailAfter(i, false)
        : parsed.kind === "rule_footer"
          ? isOnlyComposerTailAfter(i, true)
          : i + 1 < stitched.length && isOnlyComposerTailAfter(i, true);

    if (!canExpand) {
      out.push(entry);
      continue;
    }

    for (let p = 0; p < parsed.pieces.length; p += 1) {
      const pieceRawIdx =
        p === 0
          ? entry.startRawIdx
          : p === parsed.pieces.length - 1
            ? entry.endRawIdx
            : Math.min(entry.endRawIdx, entry.startRawIdx + p);
      out.push({
        startRawIdx: pieceRawIdx,
        endRawIdx: pieceRawIdx,
        startsWrapped: false,
        text: parsed.pieces[p]!,
      });
    }
  }
  return out;
}

/**
 * Check whether an anchored provider assistant reply already sits above a hook/preparation working
 * row within the current turn (e.g. a final `Stop` hook running after model output, as opposed to
 * pre-inference `UserPromptSubmit` hook preparation before any reply exists).
 */
function hasAnchoredReplyBeforePrepWorking(entries: readonly LogicalLineEntry[]): boolean {
  const searchFloor = Math.max(0, entries.length - 10);
  let prepRowIdx = -1;
  for (let i = entries.length - 1; i >= searchFloor; i -= 1) {
    const text = entries[i]!.text;
    if (
      !isQuotedOrToolOutputLine(text) &&
      (isCombinedWorkingAndHookLine(text) ||
        HOOK_PROGRESS_CHROME_LINE_RE.test(text) ||
        CODEX_BULLET_WORKING_RE.test(text) ||
        WORKING_TIMER_RE.test(text))
    ) {
      prepRowIdx = i;
      break;
    }
  }
  if (prepRowIdx <= 0) return false;

  const scanFloor = Math.max(0, prepRowIdx - MAX_LIVE_VIEWPORT_EVIDENCE_SCAN);
  for (let i = prepRowIdx - 1; i >= scanFloor; i -= 1) {
    const entry = entries[i]!;
    if (isBoxRuleLine(entry.text)) continue;
    if (!entry.startsWrapped && PROMPT_LINE_RE.test(entry.text)) {
      return false;
    }
    if (isQuotedOrToolOutputLine(entry.text)) continue;
    if (!entry.startsWrapped && isAssistantReplyBulletLine(entry.text)) {
      return true;
    }
  }
  return false;
}

function hasBorderedAgyComposerFrame(
  entries: readonly LogicalLineEntry[],
  footerIdx: number,
  allowWorkingFooter: boolean,
): boolean {
  if (footerIdx <= 0 || footerIdx + 2 >= entries.length) return false;
  if (!isBoxRuleLine(entries[footerIdx - 1]!.text)) return false;
  if (!isBoxRuleLine(entries[footerIdx + 1]!.text)) return false;
  const footerLine = entries[footerIdx + 2]!;
  if (footerLine.startsWrapped || isQuotedOrToolOutputLine(footerLine.text)) return false;
  return (
    isStandaloneIdleComposerFooter(footerLine.text) ||
    (allowWorkingFooter && AGY_BORDERED_CANCEL_FOOTER_RE.test(footerLine.text))
  );
}

function findAboveFooterEndIndex(
  entries: readonly LogicalLineEntry[],
  allowWorkingFooter: boolean,
): { aboveEndIdx: number; footerIdx: number } {
  const composerSearchStart = Math.max(0, entries.length - 6);
  let footerIdx = -1;
  for (let i = entries.length - 1; i >= composerSearchStart; i -= 1) {
    const entry = entries[i]!;
    if (
      !entry.startsWrapped &&
      !isQuotedOrToolOutputLine(entry.text) &&
      COMPOSER_PROMPT_PREFIX_RE.test(entry.text)
    ) {
      footerIdx = i;
      break;
    }
  }

  if (footerIdx === -1 && allowWorkingFooter) {
    for (let i = entries.length - 1; i >= composerSearchStart; i -= 1) {
      if (isWorkingFooterChromeLine(entries[i]!.text)) {
        footerIdx = i;
        break;
      }
    }
  }
  if (footerIdx <= 0) return { aboveEndIdx: -1, footerIdx: -1 };

  let aboveEndIdx = footerIdx;
  while (aboveEndIdx > 0) {
    const prevText = entries[aboveEndIdx - 1]!.text;
    if (isBoxRuleLine(prevText) || (allowWorkingFooter && isWorkingFooterChromeLine(prevText))) {
      aboveEndIdx -= 1;
      continue;
    }
    break;
  }
  return aboveEndIdx > 0 ? { aboveEndIdx, footerIdx } : { aboveEndIdx: -1, footerIdx: -1 };
}

function isValidAgyIndentedReplyLine(text: string): boolean {
  if (!AGY_INDENTED_REPLY_LINE_RE.test(text)) return false;
  if (
    isBoxRuleLine(text) ||
    isQuotedOrToolOutputLine(text) ||
    PROMPT_LINE_RE.test(text) ||
    isStandaloneIdleComposerFooter(text) ||
    WORKING_INTERRUPT_RE.test(text) ||
    AGY_BORDERED_CANCEL_FOOTER_RE.test(text.trim()) ||
    AGY_BRAILLE_WORKING_RE.test(text) ||
    AGY_CANCELLED_REPLY_RE.test(text)
  ) {
    return false;
  }
  return true;
}

function extractAnchoredCompletionEvidenceAbove(
  screen: LiveScreenSnapshot,
  entries: readonly LogicalLineEntry[],
  aboveEndIdx: number,
  opts?: { agentId?: CliAgentId | null; hasFramedAgyComposer?: boolean },
): AnchoredCompletionEvidence | null {
  if (aboveEndIdx <= 0) return null;

  const isAgyProvider = opts?.agentId === "agy" || opts?.agentId === "gemini";
  const scanFloor = Math.max(0, aboveEndIdx - MAX_LIVE_VIEWPORT_EVIDENCE_SCAN);
  let leadingMarkerEntryIdx = -1;
  let boundingPromptEntry: LogicalLineEntry | null = null;
  let boundingPromptIdx = -1;

  for (let i = aboveEndIdx - 1; i >= scanFloor; i -= 1) {
    const entry = entries[i]!;
    if (isBoxRuleLine(entry.text)) continue;
    // Current turn's echoed user prompt bounds the region — never cross into earlier turns.
    // For Agy/Gemini, only an unwrapped column-0 submitted prompt (`> prompt`) terminates a turn
    // (indented `  >` inside reply content is never a turn header).
    const isPromptBoundary = isAgyProvider
      ? !entry.startsWrapped && AGY_SUBMITTED_PROMPT_RE.test(entry.text)
      : !entry.startsWrapped && PROMPT_LINE_RE.test(entry.text);
    if (isPromptBoundary) {
      boundingPromptEntry = entry;
      boundingPromptIdx = i;
      break;
    }
    if (isQuotedOrToolOutputLine(entry.text)) {
      continue;
    }
    if (
      !entry.startsWrapped &&
      (COMPLETED_SUMMARY_LINE_RE.test(entry.text) ||
        CODEX_WORKED_SUMMARY_RE.test(entry.text) ||
        isAssistantReplyBulletLine(entry.text))
    ) {
      leadingMarkerEntryIdx = i;
    }
  }

  let useAgyIndentedReply = false;
  if (
    leadingMarkerEntryIdx === -1 &&
    isAgyProvider &&
    opts?.hasFramedAgyComposer &&
    boundingPromptEntry !== null &&
    boundingPromptIdx >= 0 &&
    (boundingPromptIdx === 0 || isBoxRuleLine(entries[boundingPromptIdx - 1]!.text))
  ) {
    // Agy 1.5.20 renders ordinary completed replies as plain two-column-indented lines directly
    // below the divider + column-0 submitted prompt and above the bordered ready composer.
    // Require positive indented reply content, and veto if the final turn line reports cancel.
    let lastNonRuleText: string | null = null;
    for (let i = boundingPromptIdx + 1; i < aboveEndIdx; i += 1) {
      const entry = entries[i]!;
      if (isBoxRuleLine(entry.text)) continue;
      lastNonRuleText = entry.text;
      if (leadingMarkerEntryIdx === -1 && !entry.startsWrapped && isValidAgyIndentedReplyLine(entry.text)) {
        leadingMarkerEntryIdx = i;
      }
    }
    if (lastNonRuleText !== null && AGY_CANCELLED_REPLY_RE.test(lastNonRuleText)) {
      return null;
    }
    if (leadingMarkerEntryIdx !== -1) {
      useAgyIndentedReply = true;
    }
  }

  if (leadingMarkerEntryIdx === -1) return null;

  const replyLines: string[] = [];
  let lastReplyEntryIdx = leadingMarkerEntryIdx;
  for (let i = leadingMarkerEntryIdx; i < aboveEndIdx; i += 1) {
    const text = entries[i]!.text;
    if (isBoxRuleLine(text) || isQuotedOrToolOutputLine(text)) continue;
    if (
      useAgyIndentedReply &&
      (isStandaloneIdleComposerFooter(text) ||
        WORKING_INTERRUPT_RE.test(text) ||
        AGY_BORDERED_CANCEL_FOOTER_RE.test(text.trim()) ||
        AGY_BRAILLE_WORKING_RE.test(text) ||
        AGY_CANCELLED_REPLY_RE.test(text))
    ) {
      continue;
    }
    replyLines.push(text);
    lastReplyEntryIdx = i;
  }
  if (replyLines.length === 0) return null;

  const baseY =
    typeof screen.baseY === "number" && Number.isFinite(screen.baseY)
      ? Math.max(0, Math.floor(screen.baseY))
      : 0;
  const cols = Number.isFinite(screen.cols) ? Math.max(0, Math.floor(screen.cols)) : 0;
  const rows = Number.isFinite(screen.rows) ? Math.max(0, Math.floor(screen.rows)) : 0;
  const leadingEntry = entries[leadingMarkerEntryIdx]!;
  const lastReplyEntry = entries[lastReplyEntryIdx]!;

  return {
    replyHash: hashBoundedInMemoryEvidence(replyLines),
    promptHash: boundingPromptEntry
      ? hashBoundedInMemoryEvidence([boundingPromptEntry.text])
      : null,
    tailLineHash: hashBoundedInMemoryEvidence([lastReplyEntry.text]),
    baseY,
    replyAbsRow: baseY + leadingEntry.startRawIdx,
    replyEndLogicalStartAbsRow: baseY + lastReplyEntry.startRawIdx,
    replyEndAbsRow: baseY + lastReplyEntry.endRawIdx,
    promptAbsRow: boundingPromptEntry ? baseY + boundingPromptEntry.startRawIdx : null,
    bufferType: screen.bufferType,
    cols,
    rows,
  };
}

/**
 * Derive bounded non-reversible positional & content evidence of a provider-shaped assistant reply
 * or completed-turn summary (`• reply`, `● reply`, `Worked for Ns`, `✻ Crunched for Ns`, or Agy
 * divider + prompt + two-column-indented reply above a bordered ready composer) anchored directly
 * above the live ready composer across the captured live viewport. Stops immediately at any user
 * prompt echo line so prior turns never leak into the current turn, and rejects quoted/unrelated output.
 */
function extractAnchoredCompletionEvidence(
  screen: LiveScreenSnapshot,
  entries: readonly LogicalLineEntry[],
  agentId: CliAgentId | null,
): AnchoredCompletionEvidence | null {
  const { aboveEndIdx, footerIdx } = findAboveFooterEndIndex(entries, false);
  if (aboveEndIdx <= 0) return null;
  return extractAnchoredCompletionEvidenceAbove(screen, entries, aboveEndIdx, {
    agentId,
    hasFramedAgyComposer: hasBorderedAgyComposerFrame(entries, footerIdx, false),
  });
}

/**
 * Read-only synchronous helper for `xterm.onResize`: inspect ONLY the captured live viewport
 * immediately above the active composer/working footer so pre-output stale rows can be anchored
 * or projected at the new geometry without scanning historical scrollback.
 */
export function extractPreFooterAnchor(
  screen: LiveScreenSnapshot,
  agentId?: CliAgentId | null,
): PreFooterAnchor {
  const entries = collectLogicalNonEmptyEntries(screen.lines, screen.wrappedLines, 0, screen.cols);
  if (entries.length === 0) {
    return { evidence: null, lastContentEntry: null };
  }

  const { aboveEndIdx, footerIdx } = findAboveFooterEndIndex(entries, true);
  if (aboveEndIdx <= 0) {
    return { evidence: null, lastContentEntry: null };
  }

  const evidence = extractAnchoredCompletionEvidenceAbove(screen, entries, aboveEndIdx, {
    agentId: agentId ?? null,
    hasFramedAgyComposer: hasBorderedAgyComposerFrame(entries, footerIdx, true),
  });
  const baseY =
    typeof screen.baseY === "number" && Number.isFinite(screen.baseY)
      ? Math.max(0, Math.floor(screen.baseY))
      : 0;

  let lastContentEntry: PreFooterContentLineAnchor | null = null;
  for (let i = aboveEndIdx - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (isBoxRuleLine(entry.text) || isQuotedOrToolOutputLine(entry.text)) continue;
    if (entry.startsWrapped || PROMPT_LINE_RE.test(entry.text)) break;
    lastContentEntry = {
      logicalStartAbsRow: baseY + entry.startRawIdx,
      endAbsRow: baseY + entry.endRawIdx,
      lineHash: hashBoundedInMemoryEvidence([entry.text]),
    };
    break;
  }

  return { evidence, lastContentEntry };
}

export interface PreparedLiveScreenAnalysis {
  readonly screen: LiveScreenSnapshot;
  readonly logicalEntries: readonly StructuralMenuRow[];
  readonly analysis: LiveViewportMenuAnalysis;
}

/**
 * Normalize one fresh live-viewport snapshot and compute its editable-row, code-fence, and
 * structural-menu analysis ONCE so both status classification and opaque composer/Send inspection
 * share identical rendered lines, caret coordinates, and menu evidence.
 */
export function prepareLiveScreenAnalysis(
  screen: LiveScreenSnapshot,
  options?: { acknowledgedDraftLines?: readonly string[] | null },
): PreparedLiveScreenAnalysis {
  const baseEntries = collectLogicalNonEmptyEntries(
    screen.lines,
    screen.wrappedLines,
    0,
    screen.cols,
  );
  const isTopClipped = typeof screen.baseY === "number" && screen.baseY > 0;
  const analyzeOpts = {
    cursorRawY: screen.cursorY,
    cursorX: screen.cursorX,
    topRawIdx: 0,
    isTopClipped,
    isWorkingLine: isWorkingFooterChromeLine,
    isBorderedCancelFooter: hasBorderedComposerCancelFooter,
    acknowledgedDraftLines: options?.acknowledgedDraftLines ?? null,
  };
  const splitEntries = expandConPtyWrappedOptions(baseEntries, screen.lines, screen.wrappedLines);
  if (splitEntries !== null) {
    const splitAnalysis = analyzeLiveViewportMenu(splitEntries, analyzeOpts);
    if (splitAnalysis.menu !== null || splitAnalysis.hasAmbiguousClippedMenu) {
      return { screen, logicalEntries: splitEntries, analysis: splitAnalysis };
    }
  }
  const analysis = analyzeLiveViewportMenu(baseEntries, analyzeOpts);
  return { screen, logicalEntries: baseEntries, analysis };
}

/**
 * Inspect only the live bottom screen anchored at `baseY` (post-xterm parse).
 * Never reads scrollback history or raw PTY chunks.
 */
export function classifyLiveBottomWidget(
  agentId: CliAgentId | null,
  screen: LiveScreenSnapshot,
  prepared?: PreparedLiveScreenAnalysis,
  options?: { includeExactFreeTextKey?: boolean },
): BottomWidgetClassification | null {
  if (!agentId) return null;

  const { logicalEntries, analysis } = prepared ?? prepareLiveScreenAnalysis(screen);
  if (logicalEntries.length === 0) return null;

  const { editableSpan, fencedIndices, menu: structuralMenu } = analysis;

  // Active first-run wizard / consent dialogs use a footer-gated live-viewport scan anchored at
  // baseY (never scrollback) while excluding fenced and multiline-editable text (and preventing a
  // single-line editable prompt from supplying wizard titles or navigation footers).
  const wizardEntries: WizardViewportEntry[] = [];
  for (let idx = 0; idx < logicalEntries.length; idx += 1) {
    if (fencedIndices.has(idx)) continue;
    if (editableSpan?.isMultiline && idx >= editableSpan.startIdx && idx <= editableSpan.endIdx) {
      continue;
    }
    wizardEntries.push({
      text: logicalEntries[idx]!.text,
      isSingleEditable:
        editableSpan !== null && !editableSpan.isMultiline && idx === editableSpan.startIdx,
    });
  }
  const setupWizard =
    classifySetupWizardWidget(wizardEntries) ?? classifyHooksReviewSetupWidget(wizardEntries);
  if (setupWizard) {
    return setupWizard;
  }

  const bottomStartIdx = Math.max(0, logicalEntries.length - 14);
  const bottomEntries = logicalEntries.slice(bottomStartIdx);
  const bottomLines = bottomEntries.map((entry) => entry.text);

  const workingSignal = classifyBottomWorkingSignal(bottomEntries, bottomStartIdx, analysis);
  if (workingSignal !== null) {
    if (workingSignal === "preparation") {
      const hasReplyBeforePrep = hasAnchoredReplyBeforePrepWorking(logicalEntries);
      return {
        status: "working",
        reason: "Running",
        fingerprint: null,
        isPreparationWork: true,
        ...(hasReplyBeforePrep ? { hasReplyBeforePrep: true } : {}),
      };
    }
    return {
      status: "working",
      reason: "Running",
      fingerprint: null,
    };
  }

  if (
    structuralMenu === null &&
    hasBottomIdleComposer(bottomEntries, agentId, bottomStartIdx, analysis)
  ) {
    const providerError = classifyProviderErrorAboveComposer(bottomLines);
    if (providerError) {
      return providerError;
    }
    const completionEvidence = extractAnchoredCompletionEvidence(screen, logicalEntries, agentId);
    return {
      status: "idle",
      reason: "Ready",
      fingerprint: null,
      ...(completionEvidence ? { completionEvidence } : {}),
    };
  }

  const approvalScanStart =
    structuralMenu !== null
      ? Math.min(bottomStartIdx, Math.max(0, structuralMenu.startIdx - 8))
      : bottomStartIdx;
  const approvalEntries: LogicalLineEntry[] = [];
  for (let globalIdx = approvalScanStart; globalIdx < logicalEntries.length; globalIdx += 1) {
    if (!isRowExcludedFromApproval(globalIdx, analysis)) {
      approvalEntries.push(logicalEntries[globalIdx]!);
    }
  }
  const blockedLines: string[] = [];
  for (let i = 0; i < bottomEntries.length; i += 1) {
    const globalIdx = bottomStartIdx + i;
    if (!isRowInEditableOrFence(globalIdx, analysis)) {
      blockedLines.push(bottomEntries[i]!.text);
    }
  }

  const menuStartRawIdx =
    structuralMenu !== null ? logicalEntries[structuralMenu.startIdx]!.startRawIdx : null;

  return (
    classifyBottomApprovalWidget(approvalEntries, menuStartRawIdx) ??
    classifyBottomInputWidget(
      logicalEntries,
      bottomEntries,
      bottomStartIdx,
      analysis,
      Boolean(options?.includeExactFreeTextKey),
    ) ??
    classifyBottomBlockedWidget(blockedLines)
  );
}
