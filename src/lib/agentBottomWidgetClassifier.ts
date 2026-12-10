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
  MAX_CHOICE_HEADING_LENGTH,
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
  isOuterEditablePromptHead,
  isQuotedApprovalPhrase,
  isQuotedOrToolOutputLine,
  isRowExcludedFromApproval,
  isRowInEditableOrFence,
  isStandaloneIdleComposerFooter,
  isStructuralFrameBoxRule,
  isTranscriptOrProseBoundary,
  leadingSpaceCount,
  observeMenuDisplayFrame,
  readMenuDisplayBody,
  readMenuDisplayControlSlot,
  unquotedHeadingText,
  shouldBreakWrappedExternalFooterRow,
  unwrapBoxedRow,
  type LiveViewportMenuAnalysis,
  type StructuralMenuRow,
  type SubmittedHeadingTest,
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

type LiveMenuDisplayEdges = ReadonlyMap<number, { column: number; text: string }>;
type LiveMenuDisplayGeometry = Pick<LiveScreenSnapshot, "rows" | "cols" | "baseY" | "bufferType">;
let liveMenuDisplayEdges: WeakMap<LiveScreenSnapshot, LiveMenuDisplayGeometry & { edges: LiveMenuDisplayEdges }> | undefined;

/** Register only fallback edges measured in this capture's existing masked cell walk. */
export function registerLiveMenuDisplayEdges(screen: LiveScreenSnapshot, edges: LiveMenuDisplayEdges): void {
  const { rows, cols, baseY, bufferType } = screen;
  (liveMenuDisplayEdges ??= new WeakMap()).set(screen, { rows, cols, baseY, bufferType, edges });
}

function readLiveMenuDisplayEdges(screen: LiveScreenSnapshot) {
  const measured = liveMenuDisplayEdges?.get(screen);
  if (!measured || measured.rows !== screen.rows || measured.cols !== screen.cols || measured.baseY !== screen.baseY ||
      measured.bufferType !== screen.bufferType || screen.lines.length !== measured.rows ||
      screen.wrappedLines?.length !== measured.rows) return undefined;
  return (row: StructuralMenuRow): number => {
    const raw = row.startRawIdx;
    const edge = measured.edges.get(raw);
    return edge && raw >= 0 && raw < measured.rows && edge.column >= 0 && edge.column < measured.cols &&
      !row.startsWrapped && raw === row.endRawIdx && screen.wrappedLines?.[raw] === false &&
      (raw === measured.rows - 1 || screen.wrappedLines[raw + 1] === false) &&
      row.text === edge.text && screen.lines[raw] === edge.text ? edge.column : -1;
  };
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
  /** Framed Agy cancel chrome displays Working without supplying model-work evidence. */
  isFooterOnlyWork?: boolean;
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
// Agy braille spinner lines include `⣷ Generating...`, `⣯ Running command...`, `⣷  Calling MCP tool...`,
// and `⢿  Running command... 5s`. Narrowly anchored to start-of-line braille glyph + status verb so prose never matches.
const AGY_BRAILLE_WORKING_RE =
  /^\s*[│┃]?\s*[\u282f\u287f\u28bf\u28df\u28ef\u28f7\u28fb\u28fd\u28fe]\s+(?:generating|working|thinking|planning|reasoning|running(?:\s+(?:\d+\s+)?(?:commands?|tools?|hooks?))?|executing|streaming|(?:searching|reading|writing|editing|updating|creating|deleting|listing|exploring|fetching|loading|connecting|preparing|checking|verifying|building|testing|invoking|resuming|retrying)(?:\s+(?:\d+\s+)?\S+(?:\s+\S+)?)?|analyzing|compacting|calling(?:\s+(?:\d+\s+)?(?:mcp\s+)?tools?)?|waiting(?:\s+for\s+[\w\s-]{1,32})?|synthesizing)(?:…|\.{3})?(?:\s*(?:\([^)\n]{1,60}\)|(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s))?\s*[│┃]?\s*$/i;
// Agy/Gemini active cancel footer anchored at col 0 directly beneath a bordered `>` composer
// (e.g. `esc to cancel          plan · Gemini 3.1 Pro · l`). Never matches picker/approval hints.
const AGY_BORDERED_CANCEL_FOOTER_RE =
  /^esc\s+to\s+cancel(?:\s{2,}\S.*|\s*[·•|—–]\s*\S.*|\s*)$/i;
const AGY_SUBMITTED_PROMPT_RE = /^[❯›>]\s+\S/;
const AGY_INDENTED_REPLY_LINE_RE = /^  \S/;
const AGY_EXPAND_HINT_SUFFIX_RE = /\s+\(ctrl\+o to expand\)$/i;
const AGY_COMMAND_BODY_RE = /^[●○]\s+(running|ran)\s+\((.+)\)$/i;
const AGY_TOOL_SUMMARY_RE =
  /^[●○]\s+(?:(exploring|calling|editing|creating|deleting|reading|searching|listing|fetching|updating|writing)|(explored|called|edited|created|deleted|read|searched|listed|fetched|updated|wrote))\s+\S/i;
// Agy 1.5.28 tool call rows (`● Read(path)`, `● Bash(cmd)`, `● server/tool({}) (ctrl+o to expand)`).
const AGY_TOOL_CALL_RE =
  /^[●○]\s+(?:(?:Read|Edit|MultiEdit|Write|Bash|Shell|Command|Grep|Glob|List|Search|Find|Fetch|WebFetch|WebSearch|Update|Delete|Create|Task|Agent|Subagent|Skill|Schedule|Todo|Ask|NotebookEdit|Run|Exec)\(.+\)|[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}\(.*\))$/;
const AGY_TIP_LINE_RE = /^└\s+Tip:\s+\S/i;
const AGY_THOUGHT_HEADER_RE = /^(?:[▾▸○●]\s+)?Thought\s+for\s+\d+(?:\.\d+)?\s*[smh]\b/i;
const AGY_REASONING_SPINNER_RE =
  /^[⠯⡿⢿⣟⣯⣷⣻⣽⣾] {2,}\S.{0,119}(?:…|\.{3})\s+(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s$/;
const AGY_CANCELLED_REPLY_RE =
  /^\s*(?:(?:request|generation|operation|turn|response)\s+cancell?ed|cancell?ed(?:\s+by\s+user)?|interrupted(?:\s+by\s+user)?|aborted)\b[.!]?\s*$/i;

function isAgyCommandRow(text: string): boolean {
  return AGY_COMMAND_BODY_RE.test(text.replace(AGY_EXPAND_HINT_SUFFIX_RE, ""));
}

function isAgyToolCallRow(text: string): boolean {
  return AGY_TOOL_CALL_RE.test(text.replace(AGY_EXPAND_HINT_SUFFIX_RE, ""));
}

function readAgyToolSummaryRow(text: string): { running: boolean } | null {
  const match = AGY_TOOL_SUMMARY_RE.exec(text);
  return match ? { running: Boolean(match[1]) } : null;
}

export function isSubstantiveAgyStatusRow(text: string): boolean {
  return !/^[\s│┃]|[│┃]\s*$/.test(text) && (AGY_BRAILLE_WORKING_RE.test(text) || AGY_REASONING_SPINNER_RE.test(text));
}

function isAgySpinnerRow(text: string): boolean {
  return AGY_BRAILLE_WORKING_RE.test(text) || AGY_REASONING_SPINNER_RE.test(unwrapBoxedRow(text).replace(/\s*[│┃]$/, ""));
}

function isAgyReplyChrome(text: string): boolean {
  const unwrapped = unwrapBoxedRow(text).replace(/\s*[│┃]$/, "");
  return isAgySpinnerRow(text) || isWorkingFooterChromeLine(text) ||
    isAgyCommandRow(unwrapped) || isAgyToolCallRow(unwrapped) ||
    AGY_TOOL_SUMMARY_RE.test(unwrapped) ||
    AGY_TIP_LINE_RE.test(unwrapped) || AGY_THOUGHT_HEADER_RE.test(unwrapped);
}
const WORKING_CHROME_SEGMENT_RE =
  /^(?:esc\s+to\s+(?:interrupt|stop)|ctrl\+c\s+to\s+(?:interrupt|cancel|stop)|tab\s+to\s+queue|press\s+esc\s+to\s+(?:interrupt|stop)|(?:(?:[⏵⏸▸▶][\ufe0e\ufe0f]?)+\s*)?(?:manual|plan|auto(?:-accept)?|normal|vim|insert|default|yolo|accept[- ]edits?|bypass\s+permissions?)(?:\s+mode)?(?:\s+(?:on|off))?(?:\s*\([^)\n]{1,32}\))?|(?:[←→↑↓]|shift\+tab|ctrl\+[a-z]|alt\+[a-z]|esc|tab|\?)\s+(?:for|to)\s+[a-z0-9][a-z0-9\s-]{1,28}|(?:[↑↓]\s*)?\d+(?:\.\d+)?k?\s*tokens?|\d+%\s*context\s+left|\d+\s*[smh](?:\s+\d+\s*[sm])?|thought\s+for\s+\d+\s*[smh](?:\s+\d+\s*[sm])?|working|thinking|planning|reasoning|running|executing|generating|streaming|searching|reading|editing|analyzing|compacting|calling\s+tool|waiting\s+for\s+tool)$/i;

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

type BottomWorkingSignal = "working" | "footer" | { prepRowIdx: number } | null;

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

function isAgyFrameRail(entry: LogicalLineEntry | undefined): boolean {
  return Boolean(entry && !entry.startsWrapped && isStructuralFrameBoxRule(entry.text));
}

function isAgyFrameHead(entry: LogicalLineEntry | undefined): boolean {
  return Boolean(entry && !entry.startsWrapped && isOuterEditablePromptHead(entry.text));
}

function hasAgyFrame(entries: readonly LogicalLineEntry[], input: number, lower: number): boolean {
  return isAgyFrameRail(entries[input - 1]) && isAgyFrameHead(entries[input]) && isAgyFrameRail(entries[lower]);
}

function isAgyCancelFooterEntry(entry: LogicalLineEntry | undefined): boolean {
  return Boolean(entry && !entry.startsWrapped && !isQuotedOrToolOutputLine(entry.text) &&
    !PROSE_COMMENTARY_RE.test(entry.text) && AGY_BORDERED_CANCEL_FOOTER_RE.test(entry.text) &&
    !APPROVAL_INLINE_CONTROL_RE.test(entry.text) && !PICKER_CONTROL_HINT_RE.test(entry.text));
}

function hasBorderedComposerCancelFooter(
  entries: readonly StructuralMenuRow[],
  footerIdx: number,
): boolean {
  if (footerIdx < 3 || !isAgyCancelFooterEntry(entries[footerIdx])) return false;
  // Require the cancel footer to sit directly beneath a bordered `─ / > / ─` composer frame.
  const bottomRuleIdx = footerIdx - 1;
  if (!isAgyFrameRail(entries[bottomRuleIdx])) return false;
  const searchFloor = Math.max(1, bottomRuleIdx - 3);
  for (let p = bottomRuleIdx - 1; p >= searchFloor; p -= 1) {
    if (isAgyFrameRail(entries[p])) return false;
    if (isAgyFrameHead(entries[p])) return hasAgyFrame(entries, p, bottomRuleIdx);
  }
  return false;
}

function classifyBottomWorkingSignal(
  entries: readonly LogicalLineEntry[],
  analysis: LiveViewportMenuAnalysis,
  agy?: { rows: AgyTurnRows; excluded: ReadonlySet<number> },
): BottomWorkingSignal {
  const framed = agy && agy.rows.frameTop !== null;
  const end = framed ? agy.rows.aboveEndIdx : entries.length;
  const start = Math.max(0, end - (framed ? 4 : 8), agy && analysis.menu ? analysis.menu.endIdx + 1 : 0);
  const window = entries.slice(start, end);
  const hasAgyCancelFooter = framed && !agy.rows.readyFooter && analysis.menu === null &&
    !analysis.hasAmbiguousClippedMenu && isAgyCancelFooterEntry(entries[entries.length - 1]);
  let whimsicalIdx = -1;
  let lastIdleShortcutsIdx = -1;
  let lastCompletedSummaryIdx = -1;
  let lastRegularWorkingIdx = -1;
  let lastHookPrepIdx = -1;
  let hasCombinedWorkingHook = false;

  for (let i = 0; i < window.length; i += 1) {
    const idx = start + i;
    if (agy ? agy.excluded.has(idx) : isRowInEditableOrFence(idx, analysis)) {
      continue;
    }
    const entry = window[i]!;
    const line = entry.text;
    if (isBoxRuleLine(line) || isQuotedOrToolOutputLine(line)) {
      continue;
    }
    if (agy && !entry.startsWrapped) {
      if (AGY_SUBMITTED_PROMPT_RE.test(line)) {
        lastRegularWorkingIdx = -1;
        lastHookPrepIdx = -1;
        lastCompletedSummaryIdx = -1;
        continue;
      }
      if (isSubstantiveAgyStatusRow(line)) {
        lastRegularWorkingIdx = i;
        continue;
      }
    }
    if (PROSE_COMMENTARY_RE.test(line)) continue;
    if (COMPLETED_SUMMARY_LINE_RE.test(line) || CODEX_WORKED_SUMMARY_RE.test(line)) {
      lastCompletedSummaryIdx = i;
      continue;
    }

    if (agy) {
      if (!entry.startsWrapped && !/^[\s│┃]|[│┃]\s*$/.test(line) && HOOK_PROGRESS_CHROME_LINE_RE.test(line)) lastHookPrepIdx = i;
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
      return { prepRowIdx: start + lastHookPrepIdx };
    }
    if (lastRegularWorkingIdx > lastHookPrepIdx) {
      return "working";
    }
  }
  if (hasCombinedWorkingHook && lastCompletedSummaryIdx < lastHookPrepIdx) {
    return { prepRowIdx: start + lastHookPrepIdx };
  }
  if (lastHookPrepIdx !== -1 && lastCompletedSummaryIdx < lastHookPrepIdx) {
    return { prepRowIdx: start + lastHookPrepIdx };
  }

  // Claude 2.x whimsical active spinner line (e.g. `· Caramelizing…`) above a framed composer
  // counts as working unless contradicted by a newer idle `? for shortcuts` footer below it.
  if (whimsicalIdx !== -1 && lastIdleShortcutsIdx < whimsicalIdx) return "working";
  return hasAgyCancelFooter ? "footer" : null;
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
  const isAgy = agentId === "agy" || agentId === "gemini";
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
      if ((!isAgy || isAgyFrameRail(entry)) && !isRowInEditableOrFence(globalIdx, analysis)) {
        hasBoxFrame = true;
      }
      continue;
    }
    if (isAgy ? isAgyFrameHead(entry) : !entry.startsWrapped && PROMPT_LINE_RE.test(entry.text)) promptIdx = i;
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
        (isAgy ? isAgyFrameHead(entry) : COMPOSER_PROMPT_PREFIX_RE.test(entry.text)),
    )
  );
}

const FREE_TEXT_DISALLOWED_NAV_RE =
  /(?:(?:↑\/↓|▲\/▼)(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|(?:[↑↓▲▼]|up\/down)\s*(?:to\s+)?(?:navigate|move|select|choose)(?!\s+history\b)|\b(?:up\/down(?!\s*(?:(?:for|to\s+browse|to\s+cycle|to\s+recall|to\s+navigate)\s+)?history\b)|space\s+to\s+toggle)\b)/i;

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
function classifyProviderErrorAboveComposer(bottomLines: string[]): BottomWidgetClassification | null {
  const composerSearchStart = Math.max(0, bottomLines.length - 6);
  let promptIdx = -1;
  for (let i = bottomLines.length - 1; i >= composerSearchStart; i -= 1) {
    const line = bottomLines[i]!;
    if (!isQuotedOrToolOutputLine(line) && COMPOSER_PROMPT_PREFIX_RE.test(line)) {
      promptIdx = i;
      break;
    }
  }
  let aboveEnd = promptIdx;
  while (aboveEnd > 0 && isBoxRuleLine(bottomLines[aboveEnd - 1]!)) {
    aboveEnd -= 1;
  }
  return classifyProviderErrorBefore(aboveEnd, index => bottomLines[index]);
}

function classifyProviderErrorBefore(aboveEnd: number, readLine: (index: number) => string | undefined): BottomWidgetClassification | null {
  const inspectFloor = Math.max(0, aboveEnd - 3);
  for (let i = aboveEnd - 1; i >= inspectFloor; i -= 1) {
    const line = readLine(i);
    if (line === undefined) return null;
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
      const errorLines: string[] = [];
      for (let index = i; index < aboveEnd; index += 1) {
        const part = readLine(index);
        if (part !== undefined && !isBoxRuleLine(part)) errorLines.push(part);
      }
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
  const normalized = lines
    .map((line) => line.replace(/[│┃─━═╭╮╰╯┌┐└┘├┤]/g, " ").replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .slice(0, 640);
  return hashEvidenceText(normalized);
}

function hashEvidenceText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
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

function findPhysicalComposerRules(
  lines: readonly string[], wrappedLines: readonly boolean[] | undefined, cols: number,
  clippedDraftCaret?: number,
): { upper: number | null; lower: number } | null {
  let footer = lines.length - 1;
  while (footer >= 0 && !lines[footer]!.trim()) footer -= 1;
  if (footer < 3 || !isVerifiedComposerFooter(lines[footer]!)) return null;
  const lower = footer - 1;
  if (!isFreshWrappedFrameRule(lines[lower]!, cols)) return null;
  for (let input = lower - 1; input > 0; input -= 1) {
    const text = lines[input]!;
    if (!wrappedLines?.[input] && isOuterEditablePromptHead(text) && isFreshWrappedFrameRule(lines[input - 1]!, cols)) {
      return { upper: input - 1, lower };
    }
    if (!wrappedLines?.[input] && (isStructuralFrameBoxRule(text) || (text.trim() && leadingSpaceCount(text) < 2))) return null;
  }
  // A clipped owned draft can still end at a full-width lower ConPTY rail. This only
  // normalizes the lower rail; recovering Ready still requires the retained upper marker.
  return clippedDraftCaret !== undefined && clippedDraftCaret >= 0 && clippedDraftCaret < lower &&
    wrappedLines?.[lower] && lines[lower]!.length >= cols ? { upper: null, lower } : null;
}

function collectLogicalNonEmptyEntries(
  lines: string[],
  wrappedLines?: boolean[],
  rawIdxOffset = 0,
  cols = 0,
  clippedDraftCaret?: number,
): LogicalLineEntry[] {
  const rawLogical: LogicalLineEntry[] = [];
  const rules = findPhysicalComposerRules(lines, wrappedLines, cols, clippedDraftCaret);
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
      (i === rules?.lower || (i === rules?.upper && !isBoxRuleLine(prev.text) && !HORIZONTAL_RULE_TRAILING_RE.test(prev.text)));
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
function hasAnchoredReplyBeforePrepWorking(
  entries: readonly LogicalLineEntry[],
  agy?: { prepRowIdx: number; excluded: ReadonlySet<number> },
): boolean {
  const searchFloor = Math.max(0, entries.length - 10);
  let prepRowIdx = agy?.prepRowIdx ?? -1;
  if (!agy) {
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
  }
  if (prepRowIdx <= 0) return false;

  const scanFloor = Math.max(0, prepRowIdx - MAX_LIVE_VIEWPORT_EVIDENCE_SCAN);
  for (let i = prepRowIdx - 1; i >= scanFloor; i -= 1) {
    const entry = entries[i]!;
    if (agy?.excluded.has(i) || isBoxRuleLine(entry.text)) continue;
    if (!entry.startsWrapped && (agy ? AGY_SUBMITTED_PROMPT_RE : PROMPT_LINE_RE).test(entry.text)) {
      return false;
    }
    if (isQuotedOrToolOutputLine(entry.text)) continue;
    if (!entry.startsWrapped && isAssistantReplyBulletLine(entry.text)) {
      return true;
    }
  }
  return false;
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
    isAgyReplyChrome(text) ||
    AGY_CANCELLED_REPLY_RE.test(text)
  ) {
    return false;
  }
  return true;
}

export interface AgyTurnRow {
  hash: string;
  absRow: number;
  endRow: number;
}

export interface AgyTurnRows {
  entries: readonly LogicalLineEntry[];
  aboveEndIdx: number;
  frameTop: number | null;
  readyFooter: boolean;
  readyTop: number | null;
  readyInput: AgyTurnRow | null;
}

export type AgyFence = { char: string; length: number } | null;

export interface AgyTurnBoundary {
  promptHash: string;
  promptAbsRow: number;
  promptEndAbsRow: number;
  toolEndAbsRow: number | null;
  hasRunningTool: boolean;
  canComplete: boolean;
  excludedRows: ReadonlySet<number>;
}

export function hashAgyAnchor(text: string): string {
  return hashEvidenceText(text.trimEnd());
}

export function readAgyBoundaryKind(text: string): "prompt" | "cancel" | null {
  if (AGY_SUBMITTED_PROMPT_RE.test(text)) return "prompt";
  return AGY_CANCELLED_REPLY_RE.test(text) ? "cancel" : null;
}

export function readAgyPrompt(text: string, absRow: number, endRow: number) {
  return { hash: hashAgyAnchor(text), promptHash: hashBoundedInMemoryEvidence([text]), absRow, endRow };
}

export function readAgyRowEligibility(fence: AgyFence, text: string): { fence: AgyFence; eligible: boolean } {
  const marker = /^\s*(?:[│┃]\s*)?(`{3,}|~{3,})(.*)$/.exec(text);
  if (marker) {
    const delimiter = marker[1]!;
    const remainder = marker[2]!;
    if (fence) {
      if (delimiter[0] === fence.char && delimiter.length >= fence.length && /^\s*[│┃]?\s*$/.test(remainder)) {
        return { fence: null, eligible: false };
      }
    } else if (!remainder.includes(delimiter[0]!)) {
      return { fence: { char: delimiter[0]!, length: delimiter.length }, eligible: false };
    }
  }
  return { fence, eligible: fence === null && !isQuotedOrToolOutputLine(text) };
}

export interface AgyToolFingerprint {
  hash: string;
  prefixLen: number | null;
  prefixHash: string | null;
}

export interface AgyToolRowInfo extends AgyToolFingerprint {
  running: boolean;
  /** Verify whether a previously captured (possibly ellipsis-truncated) tool preview matches this row. */
  matchesPrior(prior: AgyToolFingerprint): boolean;
}

const MIN_TRUNCATED_TOOL_PREFIX_LEN = 8;

export function readAgyToolRow(text: string): AgyToolRowInfo | null {
  const command = AGY_COMMAND_BODY_RE.exec(text.replace(AGY_EXPAND_HINT_SUFFIX_RE, ""));
  if (!command) return null;
  const body = command[2]!;
  const hash = hashEvidenceText(body);
  let prefixLen: number | null = null;
  let prefixHash: string | null = null;
  if (body.endsWith("...") && body.length - 3 >= MIN_TRUNCATED_TOOL_PREFIX_LEN) {
    prefixLen = body.length - 3;
    prefixHash = hashEvidenceText(body.slice(0, prefixLen));
  } else if (body.endsWith("…") && body.length - 1 >= MIN_TRUNCATED_TOOL_PREFIX_LEN) {
    prefixLen = body.length - 1;
    prefixHash = hashEvidenceText(body.slice(0, prefixLen));
  }
  return {
    hash,
    prefixLen,
    prefixHash,
    running: command[1]!.toLowerCase() === "running",
    matchesPrior(prior) {
      if (prior.hash === hash) return true;
      return Boolean(
        prior.prefixLen !== null &&
        prior.prefixHash !== null &&
        body.length >= prior.prefixLen &&
        hashEvidenceText(body.slice(0, prior.prefixLen)) === prior.prefixHash,
      );
    },
  };
}

export function observeAgyTurnRows(prepared: PreparedLiveScreenAnalysis): AgyTurnRows {
  const { logicalEntries: entries, analysis } = prepared;
  const footer = entries[entries.length - 1];
  const lower = entries.length - 2;
  const span = analysis.editableSpan;
  const input = span?.endIdx === lower - 1 ? span.startIdx : lower - 1;
  const upper = entries[input - 1];
  const prompt = entries[input];
  const ready = footer && !footer.startsWrapped && isStandaloneIdleComposerFooter(footer.text);
  const framed = Boolean((ready || isAgyCancelFooterEntry(footer)) &&
    hasAgyFrame(entries, input, lower));
  const frameTop = framed ? upper!.startRawIdx : null;
  const readyTop = ready && analysis.menu === null ? frameTop : null;
  const baseY = prepared.screen.baseY ?? 0;
  const unframedEnd = span?.startIdx ?? entries.length;
  const aboveEndIdx = framed
    ? input - 1
    : analysis.menu !== null
      ? Math.min(unframedEnd, analysis.menu.startIdx)
      : unframedEnd;
  return {
    entries,
    aboveEndIdx,
    frameTop,
    readyFooter: Boolean(ready),
    readyTop,
    readyInput: readyTop !== null && prompt && (AGY_SUBMITTED_PROMPT_RE.test(prompt.text) ||
      (analysis.matchedAcknowledgedDraft && span?.isMultiline && /^[❯›>]$/.test(prompt.text)))
      ? readAgyPrompt(prompt.text, baseY + prompt.startRawIdx, baseY + prompt.endRawIdx)
      : null,
  };
}

function getAgyExcludedRows(
  entries: readonly LogicalLineEntry[],
  analysis: LiveViewportMenuAnalysis,
  baseY: number,
  aboveEndIdx: number,
  boundary?: AgyTurnBoundary | null,
  transcriptStart?: number,
) {
  const excluded = new Set<number>();
  const span = analysis.editableSpan;
  let fence: AgyFence = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (span && i >= span.startIdx && i <= span.endIdx) {
      excluded.add(i);
    } else if (i < aboveEndIdx) {
      const absRow = baseY + entry.startRawIdx;
      if (absRow < (boundary?.promptAbsRow ?? transcriptStart ?? 0)) {
        excluded.add(i);
      } else if (boundary) {
        if (absRow <= boundary.promptEndAbsRow || boundary.excludedRows.has(absRow)) excluded.add(i);
      } else {
        if (entry.startsWrapped) {
          excluded.add(i);
          continue;
        }
        const row = readAgyRowEligibility(fence, entry.text);
        fence = row.fence;
        if (!row.eligible) excluded.add(i);
      }
    }
  }
  return { excluded, openFence: fence !== null };
}

function extractAnchoredCompletionEvidenceAbove(
  screen: LiveScreenSnapshot,
  entries: readonly LogicalLineEntry[],
  aboveEndIdx: number,
  opts?: {
    agentId?: CliAgentId | null;
    hasFramedAgyComposer?: boolean;
    agyTurn?: AgyTurnBoundary | null;
    agyMask?: ReturnType<typeof getAgyExcludedRows>;
  },
): AnchoredCompletionEvidence | null {
  if (aboveEndIdx <= 0) return null;

  const isAgyProvider = opts?.agentId === "agy" || opts?.agentId === "gemini";
  const baseY = Number.isFinite(screen.baseY) ? Math.max(0, Math.floor(screen.baseY!)) : 0;
  const boundary = isAgyProvider && opts?.hasFramedAgyComposer ? opts.agyTurn : null;
  if (boundary ? boundary.hasRunningTool || !boundary.canComplete : opts?.agyMask?.openFence) return null;
  const excluded = (i: number) => opts?.agyMask?.excluded.has(i) ?? false;
  const scanFloor = Math.max(0, aboveEndIdx - MAX_LIVE_VIEWPORT_EVIDENCE_SCAN);
  const replyAfter = boundary ? boundary.toolEndAbsRow ?? boundary.promptEndAbsRow : -1;
  let leadingMarkerEntryIdx = -1;
  let boundingPromptEntry: LogicalLineEntry | null = null;
  let boundingPromptIdx = -1;
  let lastAgyCommandIdx = -1;
  let hasRunningAgyTool = false;

  const boundaryFloor = isAgyProvider ? 0 : scanFloor;
  for (let i = aboveEndIdx - 1; i >= boundaryFloor; i -= 1) {
    const entry = entries[i]!;
    if (boundary && baseY + entry.startRawIdx <= boundary.promptEndAbsRow) break;
    if (excluded(i) || isBoxRuleLine(entry.text)) continue;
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
    let isAgyNonReplyChrome = false;
    if (isAgyProvider && !entry.startsWrapped) {
      if (readAgyBoundaryKind(entry.text) === "cancel") return null;
      const command = readAgyToolRow(entry.text);
      if (command) {
        isAgyNonReplyChrome = true;
        if (lastAgyCommandIdx === -1) lastAgyCommandIdx = i;
        hasRunningAgyTool ||= command.running;
      } else {
        const toolSummary = readAgyToolSummaryRow(entry.text);
        if (toolSummary) {
          isAgyNonReplyChrome = true;
          if (lastAgyCommandIdx === -1) lastAgyCommandIdx = i;
          hasRunningAgyTool ||= toolSummary.running;
        } else if (isAgyToolCallRow(entry.text)) {
          isAgyNonReplyChrome = true;
          if (lastAgyCommandIdx === -1) lastAgyCommandIdx = i;
        } else if (AGY_THOUGHT_HEADER_RE.test(entry.text) || AGY_TIP_LINE_RE.test(entry.text)) {
          isAgyNonReplyChrome = true;
        }
      }
    }
    if (
      !isAgyNonReplyChrome &&
      i >= scanFloor && baseY + entry.startRawIdx > replyAfter && lastAgyCommandIdx === -1 &&
      !entry.startsWrapped &&
      (COMPLETED_SUMMARY_LINE_RE.test(entry.text) ||
        CODEX_WORKED_SUMMARY_RE.test(entry.text) ||
        isAssistantReplyBulletLine(entry.text))
    ) {
      leadingMarkerEntryIdx = i;
    }
  }

  if (hasRunningAgyTool ||
      (boundingPromptIdx === -1 && !boundary && (lastAgyCommandIdx !== -1 ||
        (isAgyProvider && (opts?.hasFramedAgyComposer || baseY > 0))))) {
    return null;
  }

  let useAgyIndentedReply = false;
  if (
    isAgyProvider &&
    opts?.hasFramedAgyComposer &&
    (boundingPromptIdx !== -1 || boundary)
  ) {
    // Agy replies can start with two indented spaces. Only use text after the current submitted
    // prompt and its last tool row, within the live bordered ready composer.
    let lastNonRuleText: string | null = null;
    for (let i = Math.max(boundingPromptIdx, lastAgyCommandIdx) + 1; i < aboveEndIdx; i += 1) {
      const entry = entries[i]!;
      if (excluded(i) || isBoxRuleLine(entry.text)) continue;
      lastNonRuleText = entry.text;
      if (i >= scanFloor && baseY + entry.startRawIdx > replyAfter && leadingMarkerEntryIdx === -1 &&
        !entry.startsWrapped && isValidAgyIndentedReplyLine(entry.text)) {
        leadingMarkerEntryIdx = i;
        useAgyIndentedReply = true;
      }
    }
    if (lastNonRuleText !== null && AGY_CANCELLED_REPLY_RE.test(lastNonRuleText)) {
      return null;
    }
  }

  if (leadingMarkerEntryIdx === -1) return null;

  const replyLines: string[] = [];
  let lastReplyEntryIdx = leadingMarkerEntryIdx;
  for (let i = leadingMarkerEntryIdx; i < aboveEndIdx; i += 1) {
    const text = entries[i]!.text;
    if (excluded(i) || isBoxRuleLine(text) || isQuotedOrToolOutputLine(text)) continue;
    if (isAgyProvider && isAgyReplyChrome(text)) continue;
    if (
      useAgyIndentedReply &&
      (isStandaloneIdleComposerFooter(text) ||
        WORKING_INTERRUPT_RE.test(text) ||
        AGY_BORDERED_CANCEL_FOOTER_RE.test(text.trim()) ||
        AGY_CANCELLED_REPLY_RE.test(text))
    ) {
      continue;
    }
    replyLines.push(text);
    lastReplyEntryIdx = i;
  }
  if (replyLines.length === 0) return null;

  const cols = Number.isFinite(screen.cols) ? Math.max(0, Math.floor(screen.cols)) : 0;
  const rows = Number.isFinite(screen.rows) ? Math.max(0, Math.floor(screen.rows)) : 0;
  const leadingEntry = entries[leadingMarkerEntryIdx]!;
  const lastReplyEntry = entries[lastReplyEntryIdx]!;

  return {
    replyHash: hashBoundedInMemoryEvidence(replyLines),
    promptHash: boundingPromptEntry
      ? hashBoundedInMemoryEvidence([boundingPromptEntry.text])
      : boundary?.promptHash ?? null,
    tailLineHash: hashBoundedInMemoryEvidence([lastReplyEntry.text]),
    baseY,
    replyAbsRow: baseY + leadingEntry.startRawIdx,
    replyEndLogicalStartAbsRow: baseY + lastReplyEntry.startRawIdx,
    replyEndAbsRow: baseY + lastReplyEntry.endRawIdx,
    promptAbsRow: boundingPromptEntry ? baseY + boundingPromptEntry.startRawIdx : boundary?.promptAbsRow ?? null,
    bufferType: screen.bufferType,
    cols,
    rows,
  };
}

/**
 * Derive bounded non-reversible positional & content evidence of a provider-shaped assistant reply
 * or completed-turn summary (`• reply`, `● reply`, `Worked for Ns`, `✻ Crunched for Ns`, or Agy
 * two-column-indented reply after its submitted prompt and latest tool above a bordered composer) anchored directly
 * above the live ready composer across the captured live viewport. Stops immediately at any user
 * prompt echo line so prior turns never leak into the current turn, and rejects quoted/unrelated output.
 */
function extractAnchoredCompletionEvidence(
  screen: LiveScreenSnapshot,
  entries: readonly LogicalLineEntry[],
  agentId: CliAgentId | null,
  agyRows?: AgyTurnRows,
  agyMask?: ReturnType<typeof getAgyExcludedRows>,
  agyTurn?: AgyTurnBoundary | null,
): AnchoredCompletionEvidence | null {
  if (agyRows) {
    if (agyRows.readyTop === null) return null;
    return extractAnchoredCompletionEvidenceAbove(screen, entries, agyRows.aboveEndIdx, {
      agentId, agyTurn, agyMask, hasFramedAgyComposer: true,
    });
  }
  const { aboveEndIdx } = findAboveFooterEndIndex(entries, false);
  if (aboveEndIdx <= 0) return null;
  return extractAnchoredCompletionEvidenceAbove(screen, entries, aboveEndIdx, {
    agentId,
    agyTurn,
    agyMask,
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
  const prepared = agentId === "agy" || agentId === "gemini" ? prepareLiveScreenAnalysis(screen) : null;
  const entries = prepared?.logicalEntries ?? collectLogicalNonEmptyEntries(screen.lines, screen.wrappedLines, 0, screen.cols);
  if (entries.length === 0) {
    return { evidence: null, lastContentEntry: null };
  }

  const agyRows = prepared && observeAgyTurnRows(prepared);
  const aboveEndIdx = agyRows ? agyRows.frameTop === null ? -1 : agyRows.aboveEndIdx
    : findAboveFooterEndIndex(entries, true).aboveEndIdx;
  if (aboveEndIdx <= 0) {
    return { evidence: null, lastContentEntry: null };
  }

  const agyMask = prepared ? getAgyExcludedRows(entries, prepared.analysis, screen.baseY ?? 0, aboveEndIdx) : undefined;
  const evidence = extractAnchoredCompletionEvidenceAbove(screen, entries, aboveEndIdx, {
    agentId: agentId ?? null,
    agyMask,
    hasFramedAgyComposer: agyRows !== null,
  });
  const baseY =
    typeof screen.baseY === "number" && Number.isFinite(screen.baseY)
      ? Math.max(0, Math.floor(screen.baseY))
      : 0;

  let lastContentEntry: PreFooterContentLineAnchor | null = null;
  for (let i = aboveEndIdx - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (isBoxRuleLine(entry.text) || isQuotedOrToolOutputLine(entry.text) || agyMask?.excluded.has(i) ||
        (agyRows && (isAgySpinnerRow(entry.text) || isWorkingFooterChromeLine(entry.text)))) continue;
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

export interface AgyMenuDisplayRange {
  startRaw: number;
  endRaw: number;
  digest: string;
  matchesPrevious?: boolean;
  /** Proven passive hollow indentation plus one, indexed by captured row. Zero means unknown. */
  hollowIndentByRaw: Readonly<Uint16Array> | null;
  selectedSlot: {
    raw: number;
    kind: NonNullable<LiveViewportMenuAnalysis["displayRoles"]>["kind"];
    firstRaw: number;
    lastRaw: number;
    indent: number;
    width: number;
  } | null;
}

function qualifyAgyDisplayWord(word: string): "plain" | "weak" | "bare" | null {
  if (/^\p{Nd}+$/u.test(word)) return "plain";

  let bases = 0, upper = 0, lower = 0;
  let offset = 0, apostrophe = -1, stemBases = 0;
  let firstUpper = false, canAttachMark = false;
  let lastBase = "", stemEnd = "";
  for (const char of word) {
    if (char === "'" || char === "’") {
      if (apostrophe !== -1 || !canAttachMark) return null;
      apostrophe = offset;
      stemBases = bases;
      stemEnd = lastBase.toLowerCase();
      canAttachMark = false;
    } else if (/\p{M}/u.test(char)) {
      if (!canAttachMark) return null;
    } else {
      if (!/\p{L}/u.test(char) || /\p{Lt}/u.test(char)) return null;
      if (/\p{Uppercase}/u.test(char)) {
        if (bases === 0) firstUpper = true;
        upper += 1;
      } else if (/\p{Lowercase}/u.test(char)) {
        lower += 1;
      }
      bases += 1;
      lastBase = char;
      canAttachMark = true;
    }
    offset += char.length;
  }

  const uniform = upper === bases || lower === bases || upper + lower === 0;
  const initialCapital = firstUpper && upper === 1 && lower === bases - 1;
  const pluralAcronym = upper >= 2 && upper === bases - 1 && lower === 1 && lastBase === "s";
  if (!uniform && !initialCapital && !pluralAcronym) return null;
  if (apostrophe === -1) return "plain";

  if (/^(?:i['’](?:m|d|ll|ve)|(?:you|we|they)['’](?:re|d|ll|ve)|(?:he|she|it)['’](?:s|d|ll))$/i.test(word)) return "plain";
  if (stemBases < 3) return null;
  const suffix = word.slice(apostrophe + 1).toLowerCase();
  if (!suffix) return stemEnd === "s" ? "bare" : null;
  if (suffix === "t" && stemEnd === "n") return "plain";
  return /^(?:s|d|ll|re|ve|m)$/.test(suffix) ? "weak" : null;
}

function qualifyAgyDisplayProse(text: string, weak: boolean): boolean | null {
  const token = /([\p{L}\p{M}\p{Nd}'’]+)|[\p{Zs}\t]+|[.,:;!?·•—–-](?=[\p{Zs}\t]|$)/uy;
  while (token.lastIndex < text.length) {
    const part = token.exec(text);
    if (!part) return null;
    if (!part[1]) continue;
    const word = qualifyAgyDisplayWord(part[1]);
    if (word === null || (word === "bare" && weak)) return null;
    weak ||= word !== "plain";
  }
  return weak;
}

function foldAgyDisplayProse(text: string): string {
  return text.replace(/[\p{Zs}\t]+/gu, " ").toLowerCase();
}

function normalizeAgyDisplayBody(body: string): string {
  if (!/['’"`]/.test(body)) return qualifyAgyDisplayProse(body, false) === null ? body : foldAgyDisplayProse(body);
  if (body.length > MAX_CHOICE_HEADING_LENGTH) return body;

  const { shadow, literalEnds } = unquotedHeadingText(body);
  let folded = "";
  let from = 0;
  let weak = false;
  for (const [start, end] of literalEnds ?? []) {
    const gap = shadow.slice(from, start);
    const nextWeak = qualifyAgyDisplayProse(gap, weak);
    if (nextWeak === null || (start > 0 && !/[\p{Zs}\t]/u.test(body[start - 1]!)) ||
        /^[\p{L}\p{M}\p{Nd}]/u.test(shadow.slice(end))) return body;
    weak = nextWeak;
    folded += foldAgyDisplayProse(gap) + body.slice(start, end);
    from = end;
  }
  const suffix = shadow.slice(from);
  return qualifyAgyDisplayProse(suffix, weak) === null ? body : folded + foldAgyDisplayProse(suffix);
}

function appendAgyMenuDigest(digest: string, row: StructuralMenuRow, content: string): string {
  return hashAgyAnchor(digest + ":" + row.startRawIdx + ":" + row.endRawIdx + ":" + content.length + ":" + content);
}

/** Re-read only the covered display of an independently recognized menu. */
export function readAgyMenuDisplay(
  prepared: PreparedLiveScreenAnalysis,
  previous?: AgyMenuDisplayRange,
): AgyMenuDisplayRange | null {
  const { analysis, logicalEntries: entries, screen } = prepared;
  const menu = analysis.menu;
  if (!menu || analysis.hasAmbiguousClippedMenu || (!previous && !menu.hasHeader)) return null;
  const first = entries[menu.startIdx];
  const last = entries[menu.endIdx];
  if (!first || !last) return null;
  const startRaw = previous?.startRaw ?? first.startRawIdx;
  const endRaw = last.endRawIdx;
  if (first.startRawIdx < startRaw || endRaw >= screen.lines.length ||
      (previous && endRaw !== previous.endRaw)) return null;

  let startIdx = menu.startIdx;
  while (startIdx > 0 && entries[startIdx]!.startRawIdx > startRaw) startIdx -= 1;
  if (entries[startIdx]!.startRawIdx !== startRaw) return null;
  const frame = observeMenuDisplayFrame(entries, startIdx, analysis, readLiveMenuDisplayEdges(screen), screen);
  const roles = analysis.displayRoles;
  const endIdx = menu.endIdx;
  function readSlot(idx: number) {
    if (!roles || idx < startIdx || idx > endIdx) return null;
    const row = entries[idx];
    if (!row || row.startRawIdx < startRaw || row.endRawIdx > endRaw ||
        screen.wrappedLines?.[row.startRawIdx] !== false ||
        (row.startRawIdx + 1 < screen.lines.length && screen.wrappedLines[row.startRawIdx + 1] !== false) ||
        screen.lines[row.startRawIdx]?.trimEnd() !== row.text ||
        isRowInEditableOrFence(idx, analysis) || isBoxRuleLine(row.text)) return null;
    return readMenuDisplayControlSlot(row, idx, roles, frame);
  }
  const selectedIdx = roles?.selected ?? -1;
  const active = readSlot(selectedIdx);
  const selectedSlot = roles && active && active.selector >= 0 ? {
    raw: entries[selectedIdx]!.startRawIdx, kind: roles.kind,
    firstRaw: entries[roles.first]!.startRawIdx, lastRaw: entries[roles.last]!.endRawIdx,
    indent: active.selector - active.start, width: active.marker - active.selector,
  } : null;
  const old = previous?.selectedSlot;
  // Match the physical viewport caps in terminalScreenCapture.ts.
  const rowLimit = Math.min(screen.lines.length, 500);
  const columnLimit = Math.min(screen.cols, 1000);
  const priorHollowIndent = selectedSlot && previous?.hollowIndentByRaw?.[selectedSlot.raw];
  let projection: { oldIdx: number; oldFrom: number; oldWidth: number; newFrom: number; newWidth: number } | null = null;
  if (roles && selectedSlot && active && old && old.raw !== selectedSlot.raw && old.kind === selectedSlot.kind &&
      old.firstRaw === selectedSlot.firstRaw && old.lastRaw === selectedSlot.lastRaw &&
      selectedSlot.raw < rowLimit && old.raw < rowLimit &&
      (!priorHollowIndent || priorHollowIndent === selectedSlot.indent + 1) &&
      Number.isInteger(old.indent) && old.indent >= 0 && Number.isInteger(old.width) && old.width > 0) {
    const oldIdx = entries.findIndex((row, idx) =>
      idx >= roles.first && idx <= roles.last && row.startRawIdx === old.raw && row.endRawIdx === old.raw);
    const passive = readSlot(oldIdx);
    if (passive) {
      const oldFrom = passive.start + old.indent;
      // The former selection supplies the inactive width. Its current literal prefix must survive.
      const width = passive.selector < 0 ? passive.marker - oldFrom
        : passive.selector === oldFrom ? passive.marker - passive.selector : -1;
      if (width >= 0 && oldFrom + old.width <= columnLimit && active.selector + width <= columnLimit) {
        projection = { oldIdx, oldFrom, oldWidth: old.width, newFrom: active.selector, newWidth: width };
      }
    }
  }

  let nextRaw = startRaw;
  let digest = "";
  let projectedDigest = "";
  let prefixRows = 0;
  let hollowIndentByRaw: Uint16Array | null = null;
  for (let idx = startIdx; idx <= menu.endIdx; idx += 1) {
    const row = entries[idx]!;
    if (row.startsWrapped || row.startRawIdx < nextRaw ||
        isRowInEditableOrFence(idx, analysis)) return null;
    for (let raw = nextRaw; raw < row.startRawIdx; raw += 1) {
      if (screen.wrappedLines?.[raw] !== false || screen.lines[raw]?.trim() !== "") return null;
    }
    nextRaw = row.endRawIdx + 1;
    if (isBoxRuleLine(row.text)) continue;
    const body = readMenuDisplayBody(row, idx, analysis.displayRoles, frame);
    if (!body) continue;
    if (idx < menu.startIdx && (++prefixRows > 2 || isTranscriptOrProseBoundary(row.text) ||
        PROMPT_LINE_RE.test(row.text) || ACTIVE_SELECTOR_GLYPH_RE.test(row.text))) return null;

    const raw = row.startRawIdx;
    if (selectedSlot && idx !== selectedIdx && raw >= 0 && raw < rowLimit && row.text.includes("○")) {
      const slot = readSlot(idx);
      if (slot && row.text[slot.selector] === "○" && slot.marker <= columnLimit) {
        (hollowIndentByRaw ??= new Uint16Array(rowLimit))[raw] = slot.selector - slot.start + 1;
      }
    }
    const content = normalizeAgyDisplayBody(body);
    digest = appendAgyMenuDigest(digest, row, content);
    if (projection) {
      const slot = idx === projection.oldIdx ? { from: projection.oldFrom, width: projection.oldWidth }
        : idx === selectedIdx ? { from: projection.newFrom, width: projection.newWidth } : null;
      const projected = slot ? normalizeAgyDisplayBody(readMenuDisplayBody(row, idx, roles, frame, slot)) : content;
      projectedDigest = appendAgyMenuDigest(projectedDigest, row, projected);
    }
  }
  if (!digest) return null;
  const matchesPrevious = previous ? digest === previous.digest || (projection !== null && projectedDigest === previous.digest) : undefined;
  return { startRaw, endRaw, digest, matchesPrevious, selectedSlot, hollowIndentByRaw };
}

/**
 * Normalize one fresh live-viewport snapshot and compute its editable-row, code-fence, and
 * structural-menu analysis ONCE so both status classification and opaque composer/Send inspection
 * share identical rendered lines, caret coordinates, and menu evidence.
 */
export function prepareLiveScreenAnalysis(
  screen: LiveScreenSnapshot,
  options?: {
    acknowledgedDraftLines?: readonly string[] | null;
    agyDraft?: boolean;
    submittedHeading?: (baseEntries: readonly StructuralMenuRow[]) => SubmittedHeadingTest | undefined;
  },
): PreparedLiveScreenAnalysis {
  const isTopClipped = typeof screen.baseY === "number" && screen.baseY > 0;
  const baseEntries = collectLogicalNonEmptyEntries(
    screen.lines,
    screen.wrappedLines,
    0,
    screen.cols,
    isTopClipped && options?.agyDraft && options.acknowledgedDraftLines?.length ? screen.cursorY : undefined,
  );
  const analyzeOpts = {
    cursorRawY: screen.cursorY,
    cursorX: screen.cursorX,
    topRawIdx: 0,
    isTopClipped,
    isWorkingLine: isWorkingFooterChromeLine,
    isBorderedCancelFooter: hasBorderedComposerCancelFooter,
    isExactCancelFooter: isAgyCancelFooterEntry,
    acknowledgedDraftLines: options?.acknowledgedDraftLines ?? null,
    rawRowCount: screen.lines.length,
    isSubmittedHeading: options?.submittedHeading?.(baseEntries),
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
  options?: {
    includeExactFreeTextKey?: boolean;
    agyTurn?: AgyTurnBoundary | null;
    agyRows?: AgyTurnRows | null;
    agyTranscriptStart?: number;
  },
): BottomWidgetClassification | null {
  if (!agentId) return null;

  const live = prepared ?? prepareLiveScreenAnalysis(screen);
  const { logicalEntries, analysis } = live;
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

  const agyRows = agentId === "agy" || agentId === "gemini" ? options?.agyRows ?? observeAgyTurnRows(live) : undefined;
  const agyMask = agyRows && getAgyExcludedRows(
    logicalEntries, analysis, screen.baseY ?? 0, agyRows.aboveEndIdx, options?.agyTurn, options?.agyTranscriptStart,
  );
  const workingSignal = classifyBottomWorkingSignal(logicalEntries, analysis, agyRows && agyMask
    ? { rows: agyRows, excluded: agyMask.excluded } : undefined);
  if (workingSignal !== null) {
    if (typeof workingSignal === "object") {
      const hasReplyBeforePrep = hasAnchoredReplyBeforePrepWorking(logicalEntries, agyMask
        ? { prepRowIdx: workingSignal.prepRowIdx, excluded: agyMask.excluded } : undefined);
      return {
        status: "working",
        reason: "Running",
        fingerprint: null,
        isPreparationWork: true,
        ...(hasReplyBeforePrep ? { hasReplyBeforePrep: true } : {}),
      };
    }
    const hasOwnedRunningTool = options?.agyTurn?.hasRunningTool && options.agyTurn.canComplete;
    return {
      status: "working",
      reason: "Running",
      fingerprint: null,
      ...(workingSignal === "footer" && !hasOwnedRunningTool ? { isFooterOnlyWork: true } : {}),
    };
  }

  if (
    structuralMenu === null &&
    (agyRows?.readyTop != null || hasBottomIdleComposer(bottomEntries, agentId, bottomStartIdx, analysis))
  ) {
    const providerError = !agyRows ? classifyProviderErrorAboveComposer(bottomLines)
      : agyRows.readyTop !== null ? classifyProviderErrorBefore(
        agyRows.aboveEndIdx, index => agyMask?.excluded.has(index) ? undefined : logicalEntries[index]?.text,
      ) : null;
    if (providerError) {
      return providerError;
    }
    const completionEvidence = extractAnchoredCompletionEvidence(screen, logicalEntries, agentId, agyRows, agyMask, options?.agyTurn);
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
