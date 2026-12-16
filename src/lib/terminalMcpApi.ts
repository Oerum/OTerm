import { invoke, isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { AgentDisplayStatus } from "./agentStatus";
import type { CliAgentId } from "./terminalAgentMode";

export const TERMINAL_MCP_QUERY_EVENT = "terminal-mcp-query";

export type TerminalMcpOperation =
  | "list_terminals"
  | "read_terminal"
  | "create_terminal"
  | "move_terminal"
  | "write_terminal";

export type TerminalMcpSplitDirection = "horizontal" | "vertical";
export type TerminalMcpMoveDirection = "up" | "down" | "top" | "bottom";
export type TerminalMcpControlKey = "ctrl+c" | "ctrl+d" | "ctrl+z" | "enter" | "escape";

export interface TerminalMcpCreateParams {
  cwd: string | null;
  shell: string | null;
  title: string | null;
  command: string | null;
  focus: boolean;
  split: TerminalMcpSplitDirection | null;
}

export interface TerminalMcpMoveParams {
  position: number | null;
  direction: TerminalMcpMoveDirection | null;
  before: string | null;
  after: string | null;
  split: TerminalMcpSplitDirection | null;
  swapPanes: boolean;
}

export interface TerminalMcpWriteParams {
  text: string | null;
  submit: boolean | null;
  key: TerminalMcpControlKey | null;
}

export interface TerminalMcpQueryEvent {
  requestId: string;
  callerSessionId: string;
  operation: TerminalMcpOperation;
  handle: string | null;
  create?: TerminalMcpCreateParams | null;
  move?: TerminalMcpMoveParams | null;
  write?: TerminalMcpWriteParams | null;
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

export interface TerminalMcpControlErrorResult {
  error: string;
}

export interface TerminalMcpCreateSuccessResult extends TerminalMcpTerminalSummary {
  shell: string;
}

export type TerminalMcpCreateResult =
  | TerminalMcpCreateSuccessResult
  | TerminalMcpControlErrorResult;

export interface TerminalMcpMoveSuccessResult extends TerminalMcpTerminalSummary {
  position: number;
  split: "none" | TerminalMcpSplitDirection;
}

export type TerminalMcpMoveResult =
  | TerminalMcpMoveSuccessResult
  | TerminalMcpControlErrorResult;

export type TerminalMcpWriteResult =
  | TerminalMcpTerminalSummary
  | TerminalMcpControlErrorResult;

export type TerminalMcpReplyResult =
  | TerminalMcpListResult
  | TerminalMcpReadResult
  | TerminalMcpCreateResult
  | TerminalMcpMoveResult
  | TerminalMcpWriteResult
  | null;

export interface TerminalMcpReplyPayload {
  requestId: string;
  revision: number;
  result: TerminalMcpReplyResult;
}

export interface TerminalMcpSpawnRequest {
  epoch: string;
  requestId: string;
  revision: number;
  shellId: string;
  cols: number;
  rows: number;
  cwd: string | null;
  callerCwd: string | null;
}

export interface TerminalMcpSpawnResult {
  sessionId: string;
  cwd: string;
  shellId: string;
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

export async function setTerminalMcpAllowControlBackend(
  epoch: string,
  allowControl: boolean,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("terminal_mcp_set_allow_control", { epoch, allowControl });
}

export async function spawnTerminalMcpBackend(
  request: TerminalMcpSpawnRequest,
): Promise<TerminalMcpSpawnResult> {
  return invoke<TerminalMcpSpawnResult>("terminal_mcp_spawn", { request });
}

export async function invalidateTerminalMcpBackend(
  epoch: string,
  revision: number,
  barrier = false,
): Promise<void> {
  if (!isTauri()) return;
  await invoke(
    "terminal_mcp_invalidate",
    barrier ? { epoch, revision, barrier: true } : { epoch, revision },
  );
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
