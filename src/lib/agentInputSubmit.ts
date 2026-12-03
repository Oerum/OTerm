import type { AgentSemanticStatus } from "../types/terminal";
import { forEachTerminalInputToken, getTerminalSubmitBoundaries } from "./terminalInputDraft";

export type TerminalInputSubmitAction =
  | "prompt_submit"
  | "wait_response"
  | "interrupt"
  | "none";

/**
 * Classify xterm keyboard input into a real prompt submit, wait-widget response,
 * interrupt, or non-submit editing/navigation (multiline Enter, arrows, paste without CR).
 */
export function classifyTerminalInputSubmit(
  data: string,
  opts: {
    currentStatus: AgentSemanticStatus;
    hasDraftText: boolean;
    isMultilineOverride?: boolean;
    isFreeTextQuestion?: boolean;
  },
): TerminalInputSubmitAction {
  if (!data || opts.isMultilineOverride) return "none";
  if (data === "\x03") return "interrupt";
  if (data === "\x1b\r" || data === "\n") return "none";
  if (/^\x1b\[[0-9;?]*[A-Za-z~]$/.test(data)) return "none";

  const waitingModal =
    opts.currentStatus === "needs_approval" ||
    opts.currentStatus === "needs_input";

  if (data === "\x1b") {
    if (opts.currentStatus === "working" || waitingModal) {
      return "interrupt";
    }
    return "none";
  }

  const firstSubmit = getTerminalSubmitBoundaries(data)[0];
  if (waitingModal) {
    if (firstSubmit !== undefined) return "wait_response";
    if (opts.currentStatus === "needs_approval" && /^[yYnNaA1-9]$/.test(data)) {
      return "wait_response";
    }
    if (opts.currentStatus === "needs_input" && !opts.isFreeTextQuestion && !opts.hasDraftText && /^[1-9]$/.test(data)) {
      return "wait_response";
    }
    return "none";
  }

  if (firstSubmit === undefined) return "none";
  if (opts.hasDraftText) return "prompt_submit";
  let hasText = false;
  forEachTerminalInputToken(data.slice(0, firstSubmit), token => {
    if (token.kind === "text" && token.text.trim()) {
      hasText = true;
      return false;
    }
  });
  return hasText ? "prompt_submit" : "none";
}
