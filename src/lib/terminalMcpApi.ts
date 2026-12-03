import { invoke, isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { AgentDisplayStatus } from "./agentStatus";
import type { CliAgentId } from "./terminalAgentMode";

export const TERMINAL_MCP_QUERY_EVENT = "terminal-mcp-query";

export type TerminalMcpOperation = "list_terminals" | "read_terminal";

export interface TerminalMcpQueryEvent {
  requestId: string;
  callerSessionId: string;
  operation: TerminalMcpOperation;
  handle: string | null;
  revision: number;
}

export interface TerminalMcpTerminalSummary {
  handle: string;
  title: string;
  agent: CliAgentId | null;
  status: AgentDisplayStatus;
  isSelf: boolean;
}

export interface TerminalMcpListResult {
  terminals: TerminalMcpTerminalSummary[];
}

export interface TerminalMcpReadResult extends TerminalMcpTerminalSummary {
  text: string;
  truncated: boolean;
}

export type TerminalMcpReplyResult =
  | TerminalMcpListResult
  | TerminalMcpReadResult
  | null;

export interface TerminalMcpReplyPayload {
  requestId: string;
  revision: number;
  result: TerminalMcpReplyResult;
}

export async function getTerminalMcpEpoch(): Promise<string | null> {
  if (!isTauri()) return null;
  const epoch = await invoke<string>("terminal_mcp_epoch");
  if (typeof epoch !== "string" || epoch.trim().length === 0) {
    throw new Error("Invalid terminal MCP epoch");
  }
  return epoch.trim();
}

/**
 * Subscribe to the targeted `terminal-mcp-query` event on the current webview window
 * (`EventTarget::webview_window("main")` on native Rust).
 */
export function listenTerminalMcpQuery(
  handler: (event: TerminalMcpQueryEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => {});
  }
  return getCurrentWebviewWindow().listen<TerminalMcpQueryEvent>(
    TERMINAL_MCP_QUERY_EVENT,
    (event) => {
      handler(event.payload);
    },
  );
}

export async function replyTerminalMcp(
  payload: TerminalMcpReplyPayload,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("terminal_mcp_reply", {
    requestId: payload.requestId,
    revision: payload.revision,
    result: payload.result,
  });
}

export async function setTerminalMcpEnabledBackend(
  epoch: string,
  enabled: boolean,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("terminal_mcp_set_enabled", { epoch, enabled });
}

export async function invalidateTerminalMcpBackend(
  epoch: string,
  revision: number,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("terminal_mcp_invalidate", { epoch, revision });
}

export interface CodexMcpLaunchInfo {
  program: string;
  supportsNoDaemon: boolean;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isAbsoluteStandardExecutablePath(value: string): boolean {
  if (!value || CONTROL_CHAR_RE.test(value)) return false;
  if (value.startsWith("\\\\?\\") || value.startsWith("\\\\.\\")) return false;
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/");
}

/**
 * Validate the native `terminal_mcp_codex_launch` payload (`null` or `{ program, supportsNoDaemon }`).
 * Rejects relative, extended-namespace, or control-character paths.
 */
export function parseCodexMcpLaunchInfo(raw: unknown): CodexMcpLaunchInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.program !== "string" || typeof candidate.supportsNoDaemon !== "boolean") {
    return null;
  }
  if (!isAbsoluteStandardExecutablePath(candidate.program)) {
    return null;
  }
  return {
    program: candidate.program,
    supportsNoDaemon: candidate.supportsNoDaemon,
  };
}

let inFlightCodexLaunchProbe: Promise<CodexMcpLaunchInfo | null> | null = null;

/**
 * Probe the trusted installed local Codex executable and whether it advertises `--no-daemon`.
 * Uses the native bounded `terminal_mcp_codex_launch` command and deduplicates concurrent calls.
 * Fails safe to `null` outside Tauri, on error, or on invalid payload shape.
 */
export function queryCodexMcpLaunch(): Promise<CodexMcpLaunchInfo | null> {
  if (!isTauri()) return Promise.resolve(null);
  if (inFlightCodexLaunchProbe) return inFlightCodexLaunchProbe;

  const probe = invoke<unknown>("terminal_mcp_codex_launch")
    .then((raw) => parseCodexMcpLaunchInfo(raw))
    .catch(() => null)
    .finally(() => {
      if (inFlightCodexLaunchProbe === probe) {
        inFlightCodexLaunchProbe = null;
      }
    });
  inFlightCodexLaunchProbe = probe;
  return probe;
}
