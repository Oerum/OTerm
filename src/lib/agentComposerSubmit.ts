import type { CliAgentId } from "./terminalAgentMode";

export type SubmitStrategy =
  | "inline"
  | "delayedEnter"
  | "bracketedPaste"
  | "bracketedPasteDelayedEnter";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

const BRACKETED_PASTE_SEQUENCE_RE = /(?:\x1b\[|\x9b)20[01]~/g;
const COMPOSER_NEWLINE_RE = /\r\n?|\u2028|\u2029/g;
const UNSAFE_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;

export type WriteTerminal = (sessionId: string, data: string) => Promise<void>;

export function sanitizeComposerText(text: string): string {
  return text
    .replace(BRACKETED_PASTE_SEQUENCE_RE, "")
    .replace(COMPOSER_NEWLINE_RE, "\n")
    .replace(UNSAFE_CONTROL_CHARS_RE, "");
}

function usesBracketedPasteForInsert(text: string): boolean {
  return /[\s\n\t]/.test(text);
}
const DELAYED_ENTER_MS = 50;
const BRACKETED_PASTE_ENTER_DELAY_MS = 300;

export function submitStrategyForAgent(agentId: CliAgentId): SubmitStrategy {
  switch (agentId) {
    case "codex":
    case "claude":
    case "gemini":
    case "opencode":
    case "auggie":
    case "cursor":
    case "agy":
      return "bracketedPaste";
    case "copilot":
      return "bracketedPasteDelayedEnter";
    default:
      return "inline";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function submitWithStrategy(
  sessionId: string,
  text: string,
  strategy: SubmitStrategy,
  write: (sessionId: string, data: string) => Promise<void>,
): Promise<void> {
  switch (strategy) {
    case "inline":
      await write(sessionId, `${text}\r`);
      return;
    case "delayedEnter":
      await write(sessionId, text);
      await delay(DELAYED_ENTER_MS);
      await write(sessionId, "\r");
      return;
    case "bracketedPaste":
      await write(sessionId, `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`);
      await write(sessionId, "\r");
      return;
    case "bracketedPasteDelayedEnter":
      await write(sessionId, `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`);
      await delay(BRACKETED_PASTE_ENTER_DELAY_MS);
      await write(sessionId, "\r");
      return;
  }
}

export async function submitTerminalComposerText(
  sessionId: string,
  text: string,
  write: (sessionId: string, data: string) => Promise<void>,
): Promise<void> {
  const trimmed = sanitizeComposerText(text).trim();
  if (!trimmed) return;

  const strategy: SubmitStrategy = trimmed.includes("\n") ? "bracketedPaste" : "inline";
  await submitWithStrategy(sessionId, trimmed, strategy, write);
}

export async function submitAgentComposerText(
  sessionId: string,
  agentId: CliAgentId,
  text: string,
  write: WriteTerminal,
): Promise<void> {
  const trimmed = sanitizeComposerText(text).trim();
  if (!trimmed) return;

  let strategy = submitStrategyForAgent(agentId);
  if (trimmed.includes("\n")) {
    if (strategy === "inline") strategy = "bracketedPaste";
    else if (strategy === "delayedEnter") strategy = "bracketedPasteDelayedEnter";
  }
  await submitWithStrategy(sessionId, trimmed, strategy, write);
}

export async function insertAgentPromptText(
  sessionId: string,
  _agentId: CliAgentId,
  text: string,
  write: WriteTerminal,
): Promise<void> {
  const trimmed = sanitizeComposerText(text).trim();
  if (!trimmed) return;

  if (usesBracketedPasteForInsert(trimmed)) {
    await write(sessionId, `${BRACKETED_PASTE_START}${trimmed}${BRACKETED_PASTE_END}`);
    return;
  }

  await write(sessionId, trimmed);
}

export async function triggerAgentNativeClipboardPaste(
  sessionId: string,
  write: WriteTerminal,
): Promise<void> {
  await write(sessionId, `${BRACKETED_PASTE_START}${BRACKETED_PASTE_END}`);
}

export function agentSupportsNativeClipboardImagePaste(agentId: CliAgentId): boolean {
  return agentId === "gemini";
}
