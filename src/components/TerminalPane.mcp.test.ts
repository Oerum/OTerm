import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import paneSource from "./TerminalPane.vue?raw";
import {
  sanitizeComposerText,
  submitAgentComposerText,
} from "../lib/agentComposerSubmit";
import { createGenerationInputQueue } from "../lib/terminalInputQueue";
import { isValidPtySize } from "../lib/terminalResize";

const setupContent = parse(paneSource).descriptor.scriptSetup?.content ?? "";
if (!setupContent) {
  throw new Error("Could not locate <script setup lang=\"ts\"> block in src/components/TerminalPane.vue");
}

function extractDeclarations(names: readonly string[]): string {
  const sf = ts.createSourceFile("TerminalPane.vue.ts", setupContent, ts.ScriptTarget.Latest, true);
  const found = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && names.includes(stmt.name.text)) {
      found.set(stmt.name.text, setupContent.slice(stmt.getStart(sf), stmt.end));
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && names.includes(decl.name.text)) {
          found.set(decl.name.text, setupContent.slice(stmt.getStart(sf), stmt.end));
        }
      }
    }
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length > 0) {
    throw new Error(`Missing declarations in TerminalPane.vue: ${missing.join(", ")}`);
  }
  const combined = names.map((n) => found.get(n)!).join("\n\n");
  return ts.transpileModule(combined, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

describe("TerminalPane MCP remediation guards", () => {
  it("cancels pending prompt kick on outbound writeSession (F7)", async () => {
    vi.useFakeTimers();
    try {
      const code = extractDeclarations([
        "writeSession",
        "cancelPromptKick",
        "schedulePromptKick",
      ]);
      const writes: Array<{ sessionId: string; data: string }> = [];
      const fn = new Function(
        "window",
        "sessionLifecycle",
        "bootstrapGeneration",
        "isSshSession",
        "sshTerminalWrite",
        "writeTerminal",
        "terminal",
        "hasReceivedTerminalOutput",
        "isTerminalBufferEmpty",
        "PROMPT_KICK_DELAY_MS",
        `let promptKickTimer;
${code}
return { writeSession, schedulePromptKick };`,
      );
      const api = fn(
        globalThis,
        { canSend: () => true },
        1,
        { value: false },
        async () => {},
        async (sessionId: string, data: string) => {
          writes.push({ sessionId, data });
        },
        {},
        false,
        () => true,
        400,
      ) as {
        writeSession: (sessionId: string, data: string) => Promise<void>;
        schedulePromptKick: (sessionId: string) => void;
      };

      api.schedulePromptKick("sess-1");
      await api.writeSession("sess-1", "echo ready\r");
      await vi.advanceTimersByTimeAsync(1000);

      expect(writes).toEqual([{ sessionId: "sess-1", data: "echo ready\r" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds restored MCP session with spawned initialCols/initialRows instead of post-fit terminal size (F3)", async () => {
    const code = extractDeclarations(["bootstrapSession"]);
    const boundCalls: Array<{
      sessionId: string;
      syncedSize: { cols: number; rows: number } | undefined;
    }> = [];
    let syncResizeCount = 0;
    const terminal = { cols: 60, rows: 30, writeln: () => {} };
    const fitAddon = {
      fit: () => {
        terminal.cols = 120;
        terminal.rows = 40;
      },
    };
    const localSessionId = { value: null as string | null };
    const fn = new Function(
      "props",
      "isValidPtySize",
      "terminal",
      "fitAddon",
      "nextTick",
      "bindSessionId",
      "attachSessionOutput",
      "emit",
      "schedulePromptKick",
      "syncPtyResize",
      "flushPendingBootstrapInput",
      "isBootstrapBlocked",
      "terminalEventListenersReady",
      "retryBootstrapAfterListenersReady",
      "ensureSshSession",
      "sessionLifecycle",
      "spawnTerminalWithTimeout",
      "killBootstrapSession",
      "notifySessionBootstrapping",
      "resolveSessionIdToKill",
      "killBackendSessionIfPresent",
      "pushAppToast",
      "PTY_LAYOUT_WAIT_MAX_FRAMES",
      "localSessionId",
      `let disposed = false;
let sessionEndedLocally = { value: false };
let backendSessionId = { value: null };
let bootstrappingSessionId = null;
let bootstrapAwaitingLayout = false;
let bootstrapComplete = { value: false };
let launchError = { value: null };
let isSshSession = { value: false };
let restoredSessionId = "sess-mcp";
let bootstrapGeneration = 1;
let sessionBootstrap = null;
const pendingBootstrapInput = [];
${code}
return { bootstrapSession };`,
    );

    const api = fn(
      {
        paneId: "pane-mcp",
        tabActive: true,
        initialCols: 60,
        initialRows: 30,
        initialCwd: "~",
        shellId: "pwsh",
      },
      isValidPtySize,
      terminal,
      fitAddon,
      async () => {},
      (sessionId: string, syncedSize?: { cols: number; rows: number }) => {
        localSessionId.value = sessionId;
        boundCalls.push({ sessionId, syncedSize });
      },
      async () => true,
      () => {},
      () => {},
      async () => {
        syncResizeCount += 1;
      },
      async () => {},
      () => false,
      () => true,
      () => {},
      async () => {},
      { canSend: () => true },
      async () => "unused",
      async () => {},
      () => {},
      () => null,
      async () => {},
      () => {},
      30,
      localSessionId,
    ) as { bootstrapSession: () => Promise<void> };

    await api.bootstrapSession();

    expect(boundCalls).toEqual([
      { sessionId: "sess-mcp", syncedSize: { cols: 60, rows: 30 } },
    ]);
    expect(syncResizeCount).toBe(1);
  });

  it("clears draft state and interrupts active agent on control keys, and re-verifies surface/canWrite/Codex echo before CR (F5 + F6)", async () => {
    const code = extractDeclarations([
      "MCP_CONTROL_KEY_BYTES",
      "writeMcpInput",
    ]);

    function makeHarness(opts: {
      agentId: "claude" | "codex" | "copilot" | null;
      onWrite?: (sid: string, data: string) => Promise<void> | void;
      surfaceFactory?: (ownPayload: string | null) => {
        hasBlockingModal: boolean;
        hasForeignLocalDraft: boolean;
        hasConfirmedEmptyField: boolean;
        hasConfirmedExactExpectedField: boolean;
        hasConfirmedExpectedOrEmptyField: boolean;
      };
      onCodexEcho?: (cb: () => { state: string }) => Promise<void>;
    }) {
      const writes: Array<{ sid: string; data: string }> = [];
      let clearDraftCalls = 0;
      let interruptCalls = 0;
      let inspectCalls = 0;
      let commitCalls = 0;
      let codexEchoCalls = 0;
      const terminalInputQueue = createGenerationInputQueue();
      const rememberDraftInput = Object.assign(
        (_raw: string, _clean: string, _flag: boolean) => {
          rememberDraftInput._mutationSeq += 1;
        },
        { _mutationSeq: 0 },
      );

      const fn = new Function(
        "sanitizeComposerText",
        "submitAgentComposerText",
        "terminalInputQueue",
        "waitForInputSlot",
        "isInputGenerationCurrent",
        "writeSession",
        "clearDraftState",
        "rememberDraftInput",
        "applyTurnTransition",
        "turnTracker",
        "scheduleLiveScreenInspect",
        "runProgrammaticCommand",
        "inspectLiveAgentWriteSurface",
        "stageAgyWrite",
        "isSlashAgentCommand",
        "waitForObservedCodexPayloadEcho",
        "commitActiveAgentTextSubmit",
        "agentComposerRef",
        "pendingBootstrapInput",
        "terminal",
        "activeAgentId",
        "localSessionId",
        "bootstrapComplete",
        "isSshSession",
        "disposed",
        "bootstrapGeneration",
        `${code}
return { writeMcpInput };`,
      );

      const api = fn(
        sanitizeComposerText,
        submitAgentComposerText,
        terminalInputQueue,
        async (slot: { ready: Promise<void> }) => {
          await slot.ready;
          return true;
        },
        () => true,
        async (sid: string, data: string) => {
          writes.push({ sid, data });
          await opts.onWrite?.(sid, data);
        },
        () => {
          clearDraftCalls += 1;
        },
        rememberDraftInput,
        () => {},
        {
          snapshot: () => ({ status: "idle" }),
          onInterrupt: () => {
            interruptCalls += 1;
            return {};
          },
          prepareAgyDraftInput: () => undefined,
          retireAgyDraftReceipt: () => {},
          cancelAgySubmission: () => {},
        },
        () => {
          inspectCalls += 1;
        },
        async () => true,
        (_agentId: string, _flag?: boolean, ownPayload: string | null = null) =>
          opts.surfaceFactory?.(ownPayload) ?? {
            hasBlockingModal: false,
            hasForeignLocalDraft: false,
            hasConfirmedEmptyField: true,
            hasConfirmedExactExpectedField: true,
            hasConfirmedExpectedOrEmptyField: true,
          },
        () => undefined,
        () => false,
        async (_term: unknown, cb: () => { state: string }) => {
          codexEchoCalls += 1;
          if (opts.onCodexEcho) {
            await opts.onCodexEcho(cb);
          } else {
            const res = cb();
            if (res.state === "abort") throw new Error("aborted");
          }
        },
        () => {
          commitCalls += 1;
        },
        { value: { isBusy: () => false } },
        [],
        { id: "xterm-1" },
        { value: opts.agentId },
        { value: "sess-1" },
        { value: true },
        { value: false },
        false,
        1,
      ) as {
        writeMcpInput: (
          expectedSessionId: string,
          input:
            | { text: string; submit: boolean }
            | { key: "ctrl+c" | "ctrl+d" | "ctrl+z" | "enter" | "escape" },
          canWrite?: () => boolean,
        ) => Promise<"ok" | "busy" | "aborted" | "failed">;
      };

      return {
        ...api,
        writes,
        getStats: () => ({
          clearDraftCalls,
          interruptCalls,
          inspectCalls,
          commitCalls,
          codexEchoCalls,
          mutationSeq: rememberDraftInput._mutationSeq,
        }),
      };
    }

    // 1. F5: submit: false followed by key: "ctrl+c" clears draft state, interrupts turnTracker, schedules screen inspect.
    const hKey = makeHarness({ agentId: "claude" });
    expect(await hKey.writeMcpInput("sess-1", { text: "draft", submit: false })).toBe("ok");
    expect(hKey.getStats().mutationSeq).toBe(1);
    expect(await hKey.writeMcpInput("sess-1", { key: "ctrl+c" })).toBe("ok");
    expect(hKey.writes).toEqual([
      { sid: "sess-1", data: "draft" },
      { sid: "sess-1", data: "\x03" },
    ]);
    expect(hKey.getStats()).toMatchObject({
      clearDraftCalls: 1,
      interruptCalls: 1,
      inspectCalls: 1,
    });

    // 2. F6 (modal appears between payload and CR on active agent -> aborts before CR as "busy").
    let modalAppeared = false;
    const hModal = makeHarness({
      agentId: "claude",
      onWrite: (_sid, data) => {
        if (!data.endsWith("\r")) {
          modalAppeared = true;
        }
      },
      surfaceFactory: () => ({
        hasBlockingModal: modalAppeared,
        hasForeignLocalDraft: false,
        hasConfirmedEmptyField: !modalAppeared,
        hasConfirmedExactExpectedField: !modalAppeared,
        hasConfirmedExpectedOrEmptyField: !modalAppeared,
      }),
    });
    expect(await hModal.writeMcpInput("sess-1", { text: "run tests", submit: true })).toBe("busy");
    expect(hModal.writes).toHaveLength(1);
    expect(hModal.writes[0]?.data).not.toBe("\r");
    expect(hModal.getStats().commitCalls).toBe(0);

    // 3. F6 (canWrite flips false between payload and CR -> aborts before CR as "aborted").
    let allowed = true;
    const hRevoked = makeHarness({
      agentId: "claude",
      onWrite: (_sid, data) => {
        if (!data.endsWith("\r")) {
          allowed = false;
        }
      },
    });
    expect(
      await hRevoked.writeMcpInput("sess-1", { text: "run tests", submit: true }, () => allowed),
    ).toBe("aborted");
    expect(hRevoked.writes).toHaveLength(1);
    expect(hRevoked.writes[0]?.data).not.toBe("\r");

    // 4. F6 (Codex waits for observed payload echo before sending CR).
    const hCodex = makeHarness({ agentId: "codex" });
    expect(await hCodex.writeMcpInput("sess-1", { text: "fix bug", submit: true })).toBe("ok");
    expect(hCodex.getStats().codexEchoCalls).toBe(1);
    expect(hCodex.getStats().commitCalls).toBe(1);
    expect(hCodex.writes).toHaveLength(2);
    expect(hCodex.writes[1]?.data).toBe("\r");
  });
});
