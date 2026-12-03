import { beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => {
  const invoke = vi.fn();
  const isTauri = vi.fn(() => true);
  const webviewListen = vi.fn(
    async (_event: string, _cb: (e: { payload: unknown }) => void) => () => {},
  );
  const getCurrentWebviewWindow = vi.fn(() => ({
    label: "main",
    listen: webviewListen,
  }));
  return { invoke, isTauri, webviewListen, getCurrentWebviewWindow };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
  isTauri: tauriMocks.isTauri,
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: tauriMocks.getCurrentWebviewWindow,
}));

import {
  getTerminalMcpEpoch,
  invalidateTerminalMcpBackend,
  listenTerminalMcpQuery,
  queryCodexMcpLaunch,
  replyTerminalMcp,
  setTerminalMcpEnabledBackend,
  TERMINAL_MCP_QUERY_EVENT,
  type CodexMcpLaunchInfo,
} from "./terminalMcpApi";

describe("terminalMcpApi native contract bindings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauriMocks.isTauri.mockReturnValue(true);
  });

  it("obtains native epoch and passes required epoch to set_enabled and invalidate, keeping reply shape intact", async () => {
    tauriMocks.invoke.mockResolvedValueOnce("epoch-uuid-123");
    const epoch = await getTerminalMcpEpoch();
    expect(epoch).toBe("epoch-uuid-123");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("terminal_mcp_epoch");

    await setTerminalMcpEnabledBackend("epoch-uuid-123", true);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("terminal_mcp_set_enabled", {
      epoch: "epoch-uuid-123",
      enabled: true,
    });

    await invalidateTerminalMcpBackend("epoch-uuid-123", 7);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("terminal_mcp_invalidate", {
      epoch: "epoch-uuid-123",
      revision: 7,
    });

    await replyTerminalMcp({ requestId: "req-1", revision: 7, result: null });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("terminal_mcp_reply", {
      requestId: "req-1",
      revision: 7,
      result: null,
    });
  });

  it("rejects empty native epoch and subscribes via getCurrentWebviewWindow().listen for targeted WebviewWindow events", async () => {
    tauriMocks.invoke.mockResolvedValueOnce("   ");
    await expect(getTerminalMcpEpoch()).rejects.toThrow("Invalid terminal MCP epoch");

    const received: unknown[] = [];
    tauriMocks.webviewListen.mockImplementationOnce(async (_event: string, cb: (e: { payload: unknown }) => void) => {
      cb({
        payload: {
          requestId: "r1",
          callerSessionId: "s1",
          operation: "list_terminals",
          handle: null,
          revision: 1,
        },
      });
      return () => {};
    });

    await listenTerminalMcpQuery((ev) => received.push(ev));
    expect(tauriMocks.getCurrentWebviewWindow).toHaveBeenCalledTimes(1);
    expect(tauriMocks.webviewListen).toHaveBeenCalledWith(
      TERMINAL_MCP_QUERY_EVENT,
      expect.any(Function),
    );
    expect(received).toHaveLength(1);
  });

  it("probes terminal_mcp_codex_launch with no args, validates payload shape, deduplicates in-flight calls, and fails safe to null", async () => {
    let resolveProbe!: (v: CodexMcpLaunchInfo | null) => void;
    tauriMocks.invoke.mockImplementationOnce(
      () => new Promise<CodexMcpLaunchInfo | null>((resolve) => { resolveProbe = resolve; }),
    );
    const p1 = queryCodexMcpLaunch();
    const p2 = queryCodexMcpLaunch();
    const expected: CodexMcpLaunchInfo = {
      program: "C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe",
      supportsNoDaemon: true,
    };
    resolveProbe(expected);
    expect(await Promise.all([p1, p2])).toEqual([expected, expected]);
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("terminal_mcp_codex_launch");

    // Extended namespace path or relative path fails safe to null
    tauriMocks.invoke.mockResolvedValueOnce({ program: "\\\\?\\C:\\codex.exe", supportsNoDaemon: true });
    expect(await queryCodexMcpLaunch()).toBeNull();
    tauriMocks.invoke.mockResolvedValueOnce({ program: "codex.exe", supportsNoDaemon: true });
    expect(await queryCodexMcpLaunch()).toBeNull();

    tauriMocks.invoke.mockRejectedValueOnce(new Error("timeout"));
    expect(await queryCodexMcpLaunch()).toBeNull();

    tauriMocks.invoke.mockClear();
    tauriMocks.isTauri.mockReturnValue(false);
    expect(await queryCodexMcpLaunch()).toBeNull();
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });
});
