import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import appSource from "./App.vue?raw";
import { buildTerminalCdCommand } from "./lib/terminalCdCommand";

const parsedApp = parse(appSource);
const APP_SCRIPT = parsedApp.descriptor.scriptSetup?.content ?? "";
if (!APP_SCRIPT) {
  throw new Error("Could not locate <script setup lang=\"ts\"> block in src/App.vue");
}

const EXTRACTED_FUNCTIONS = [
  "shellLineEnding",
  "insertHistoryEntry",
  "openPathInTerminal",
  "onSwitchBranch",
  "cdFromExplorer",
  "onSessionCreated",
  "onSessionEnded",
] as const;

function compileAppHandlers(): string {
  const sourceFile = ts.createSourceFile("App.vue.ts", APP_SCRIPT, ts.ScriptTarget.ESNext, true);
  const decls = new Map<string, string>();
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      decls.set(stmt.name.text, APP_SCRIPT.slice(stmt.getStart(sourceFile), stmt.end));
    }
  }
  const missing = EXTRACTED_FUNCTIONS.filter((name) => !decls.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing functions in App.vue: ${missing.join(", ")}`);
  }
  const combined = EXTRACTED_FUNCTIONS.map((name) => decls.get(name)!).join("\n\n");
  return ts.transpileModule(combined, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

const COMPILED_APP_HANDLERS = compileAppHandlers();

interface FakePane {
  id: string;
  sessionId: string | null;
  shellId: string;
  cwd: string;
  activeAgentId: string | null;
  sshEndpointId: string | null;
}

interface FakePaneRef {
  runProgrammaticCommand?: (cmd: string, source?: "launcher" | "history") => Promise<boolean>;
  noteProgrammaticSubmit?: (cmd: string) => void;
  insertText?: (text: string) => Promise<void> | void;
  isAgentComposerOpen?: () => boolean;
  getRoleIncarnation?: () => number;
}

function createAppRoutingHarness(opts: {
  pane: FakePane;
  paneRef?: FakePaneRef;
  pendingCommand?: string;
  agentLaunchPending?: boolean;
  agentLaunchPendingPaneId?: string | null;
  tabs?: Array<{ id: string; kind: "terminal"; panes: Array<{ id: string }> }>;
  runBarrier?: <T>(fn: () => T | Promise<T>) => Promise<T>;
}) {
  const localWrites: Array<{ sessionId: string; data: string }> = [];
  const sshWrites: Array<{ sessionId: string; data: string }> = [];
  const historyRecorded: string[] = [];
  const programmaticNotes: string[] = [];
  const toasts: Array<{ message: string; variant: string }> = [];
  const closedTabs: string[] = [];
  const removedPanes: Array<{ tabId: string; paneId: string }> = [];
  const terminalPaneRefs = new Map<string, FakePaneRef>();
  if (opts.paneRef) {
    terminalPaneRefs.set(opts.pane.id, opts.paneRef);
  }
  const pendingTerminalCommands = new Map<string, string>();
  if (opts.pendingCommand) {
    pendingTerminalCommands.set(opts.pane.id, opts.pendingCommand);
  }
  const tabs = {
    value: opts.tabs ?? [{ id: "tab-1", kind: "terminal" as const, panes: [{ id: opts.pane.id }] }],
  };
  const closingTabIds = new Set<string>();
  const pendingMcpPaneReady = new Map<string, (ok: boolean) => void>();
  const paneInitialSizes = new Map<string, { cols: number; rows: number }>();
  const gitBranchSwitchBusy = { value: false };
  const sourceControlStatus = { value: { repoRoot: "/repo", branch: "main" } };
  const agentLaunchPending = { value: Boolean(opts.agentLaunchPending) };
  const agentLaunchPendingPaneId = { value: opts.agentLaunchPendingPaneId ?? null };
  const agentLaunchError = { value: null as string | null };

  const activePane = { value: opts.pane };
  let switchGate: (() => Promise<void>) | null = null;
  let workspacePaneExists = true;
  const bindings: Record<string, unknown> = {
    activePane,
    tabs,
    closingTabIds,
    pendingMcpPaneReady,
    paneInitialSizes,
    isTerminalTab: (t: { kind?: string }) => t.kind === "terminal",
    notificationGuard: { clearPane: () => {} },
    clearPaneSession: () => {},
    mcpBridge: {
      runWithMutationBarrier: async <T,>(fn: () => T | Promise<T>) =>
        opts.runBarrier ? opts.runBarrier(fn) : fn(),
    },
    removePane: (tabId: string, paneId: string) => {
      const tab = tabs.value.find((t) => t.id === tabId);
      if (!tab || tab.panes.length <= 1) return false;
      const idx = tab.panes.findIndex((p) => p.id === paneId);
      if (idx < 0) return false;
      tab.panes.splice(idx, 1);
      removedPanes.push({ tabId, paneId });
      return true;
    },
    closeTab: async (tabId: string) => {
      closedTabs.push(tabId);
      const idx = tabs.value.findIndex((t) => t.id === tabId);
      if (idx >= 0) tabs.value.splice(idx, 1);
    },
    terminalPaneRefs,
    pendingTerminalCommands,
    gitBranchSwitchBusy,
    sourceControlStatus,
    agentLaunchPending,
    agentLaunchPendingPaneId,
    agentLaunchError,
    buildTerminalCdCommand,
    writeTerminal: async (sessionId: string, data: string) => {
      localWrites.push({ sessionId, data });
    },
    sshTerminalWrite: async (sessionId: string, data: string) => {
      sshWrites.push({ sessionId, data });
    },
    onCommandSubmitted: (cmd: string) => {
      historyRecorded.push(cmd);
    },
    findWorkspacePane: (paneId: string) =>
      workspacePaneExists && paneId === opts.pane.id ? opts.pane : null,
    clearPaneBootstrappingSession: () => {},
    setPaneSession: (_paneId: string, sessionId: string) => {
      opts.pane.sessionId = sessionId;
    },
    settleMcpPaneReady: (paneId: string, ok: boolean) => {
      const resolve = pendingMcpPaneReady.get(paneId);
      if (!resolve) return;
      pendingMcpPaneReady.delete(paneId);
      resolve(ok);
    },
    clearPendingSshTerminalLaunch: () => {},
    pushAppToast: (message: string, variant: string) => {
      toasts.push({ message, variant });
    },
    runGitAction: async (fn: () => Promise<void>) => {
      await fn();
    },
    switchGitBranch: async (args: { cdToPath: (p: string) => Promise<void> }) => {
      if (switchGate) await switchGate();
      await args.cdToPath("/public/worktree");
    },
    refreshGitViews: async () => {},
    notifyGitError: () => {},
  };

  if (opts.paneRef && !opts.paneRef.noteProgrammaticSubmit) {
    opts.paneRef.noteProgrammaticSubmit = (cmd: string) => programmaticNotes.push(cmd);
  }

  const keys = Object.keys(bindings);
  const values = keys.map((k) => bindings[k]);
  const factory = new Function(
    ...keys,
    `${COMPILED_APP_HANDLERS}
return {
  shellLineEnding,
  insertHistoryEntry,
  openPathInTerminal,
  onSwitchBranch,
  cdFromExplorer,
  onSessionCreated,
  onSessionEnded,
};`,
  );

  const api = factory(...values) as {
    shellLineEnding: () => string;
    insertHistoryEntry: (entry: string) => Promise<void>;
    openPathInTerminal: (path: string) => Promise<void>;
    onSwitchBranch: (branch: string, isRemote: boolean, repoRootOverride?: string) => Promise<void>;
    cdFromExplorer: (path: string, isDir: boolean) => void;
    onSessionCreated: (paneId: string, sessionId: string) => Promise<void>;
    onSessionEnded: (paneId: string) => void;
  };

  return {
    ...api,
    activePane,
    tabs,
    closedTabs,
    removedPanes,
    setSwitchGate: (fn: (() => Promise<void>) | null) => {
      switchGate = fn;
    },
    setWorkspacePaneExists: (exists: boolean) => {
      workspacePaneExists = exists;
    },
    agentLaunchPending,
    agentLaunchPendingPaneId,
    agentLaunchError,
    pendingTerminalCommands,
    toasts,
    localWrites,
    sshWrites,
    historyRecorded,
    programmaticNotes,
  };
}

describe("App.vue sibling GUI auto-Enter transport guards (P10 §4)", () => {
  it("routes active-agent history reruns through pane guard, refuses missing-ref bypass, and preserves local/SSH shell transports", async () => {
    // 1. Active agent with mounted pane guard returning false -> 0 PTY writes and 0 history records.
    const blockedCalls: string[] = [];
    const hBlocked = createAppRoutingHarness({
      pane: {
        id: "p1",
        sessionId: "s1",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
      paneRef: {
        runProgrammaticCommand: async (cmd) => {
          blockedCalls.push(cmd);
          return false;
        },
      },
    });
    await hBlocked.insertHistoryEntry("public history task");
    expect(blockedCalls).toEqual(["public history task"]);
    expect(hBlocked.localWrites).toEqual([]);
    expect(hBlocked.historyRecorded).toEqual([]);

    // 2. Active local agent with missing paneRef -> MUST NOT fall back to direct writeTerminal.
    const hMissingRef = createAppRoutingHarness({
      pane: {
        id: "p2",
        sessionId: "s2",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
    });
    await hMissingRef.insertHistoryEntry("should not bypass guard");
    expect(hMissingRef.localWrites).toEqual([]);
    expect(hMissingRef.historyRecorded).toEqual([]);

    // 3. Normal local shell with mounted pane guard succeeding -> single history record.
    const hShell = createAppRoutingHarness({
      pane: {
        id: "p3",
        sessionId: "s3",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: null,
        sshEndpointId: null,
      },
      paneRef: {
        runProgrammaticCommand: async () => true,
      },
    });
    await hShell.insertHistoryEntry("git status");
    expect(hShell.historyRecorded).toEqual(["git status"]);

    // 4. SSH shell without paneRef preserves sshTerminalWrite + single history record.
    const hSsh = createAppRoutingHarness({
      pane: {
        id: "p4",
        sessionId: "s4",
        shellId: "bash",
        cwd: "/remote",
        activeAgentId: null,
        sshEndpointId: "ssh-1",
      },
    });
    await hSsh.insertHistoryEntry("ls -la");
    expect(hSsh.sshWrites).toEqual([{ sessionId: "s4", data: "ls -la\r" }]);
    expect(hSsh.historyRecorded).toEqual(["ls -la"]);
  });

  it("blocks automatic worktree cd+CR and unmounted Explorer cd on active agent or open composer while preserving mounted Explorer insertText and shell cd", async () => {
    // 1. Worktree switch callback while active agent is running -> 0 PTY bytes (never sends cd+CR).
    const hBranchAgent = createAppRoutingHarness({
      pane: {
        id: "p-branch",
        sessionId: "s-branch",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
    });
    await hBranchAgent.onSwitchBranch("feature/worktree", false, "/repo");
    expect(hBranchAgent.localWrites).toEqual([]);
    expect(hBranchAgent.sshWrites).toEqual([]);

    // 2. Worktree switch while AgentComposer is open -> 0 PTY bytes.
    const hBranchComposer = createAppRoutingHarness({
      pane: {
        id: "p-comp",
        sessionId: "s-comp",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: null,
        sshEndpointId: null,
      },
      paneRef: {
        isAgentComposerOpen: () => true,
      },
    });
    await hBranchComposer.onSwitchBranch("feature/worktree", false, "/repo");
    expect(hBranchComposer.localWrites).toEqual([]);

    // 3. Mounted active agent Explorer click calls insertText without Enter.
    const inserted: string[] = [];
    const hExplorerMounted = createAppRoutingHarness({
      pane: {
        id: "p-exp-1",
        sessionId: "s-exp-1",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
      paneRef: {
        isAgentComposerOpen: () => false,
        insertText: (text: string) => {
          inserted.push(text);
        },
      },
    });
    hExplorerMounted.cdFromExplorer("/public/worktree", true);
    expect(inserted).toEqual(["/public/worktree"]);
    expect(hExplorerMounted.localWrites).toEqual([]);

    // 4. Unmounted active agent Explorer click must NOT leak cd+CR.
    const hExplorerUnmounted = createAppRoutingHarness({
      pane: {
        id: "p-exp-2",
        sessionId: "s-exp-2",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
    });
    hExplorerUnmounted.cdFromExplorer("/public/worktree", true);
    expect(hExplorerUnmounted.localWrites).toEqual([]);

    // 5. Normal shell preserves cd+CR for both Explorer and worktree switch.
    const hShellCd = createAppRoutingHarness({
      pane: {
        id: "p-shell-cd",
        sessionId: "s-shell-cd",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: null,
        sshEndpointId: null,
      },
    });
    await hShellCd.openPathInTerminal("/public/worktree");
    expect(hShellCd.localWrites).toEqual([
      { sessionId: "s-shell-cd", data: "cd '/public/worktree'\r" },
    ]);
  });

  it("refuses direct writeTerminal fallback in onSessionCreated when an active agent is set while preserving fresh shell launches", async () => {
    const hFreshShell = createAppRoutingHarness({
      pane: {
        id: "p-launch-shell",
        sessionId: null,
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: null,
        sshEndpointId: null,
      },
      pendingCommand: "codex\r",
    });
    await hFreshShell.onSessionCreated("p-launch-shell", "s-launch-1");
    expect(hFreshShell.localWrites).toEqual([{ sessionId: "s-launch-1", data: "codex\r" }]);

    const hActiveAgent = createAppRoutingHarness({
      pane: {
        id: "p-launch-agent",
        sessionId: null,
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: "codex",
        sshEndpointId: null,
      },
      pendingCommand: "codex\r",
    });
    await hActiveAgent.onSessionCreated("p-launch-agent", "s-launch-2");
    expect(hActiveAgent.localWrites).toEqual([]);
  });

  it("pins originating pane/session/shell/endpoint scalars across async onSwitchBranch awaits and holds cd on any target change while preserving unchanged local shell navigation (P10 preflight)", async () => {
    const scenarios = [
      {
        name: "unchanged-shell",
        mutate: (_pane: { value: FakePane }) => {},
        expectLocal: [{ sessionId: "s-origin", data: "cd '/public/worktree'\r" }],
      },
      {
        name: "switch-local-pwsh",
        mutate: (pane: { value: FakePane }) => {
          pane.value = {
            id: "pane-other",
            sessionId: "s-other",
            shellId: "pwsh",
            cwd: "/unrelated",
            activeAgentId: null,
            sshEndpointId: null,
          };
        },
        expectLocal: [],
      },
      {
        name: "switch-ssh",
        mutate: (pane: { value: FakePane }) => {
          pane.value = {
            id: "pane-ssh",
            sessionId: "s-ssh",
            shellId: "bash",
            cwd: "/remote",
            activeAgentId: null,
            sshEndpointId: "ssh-remote",
          };
        },
        expectLocal: [],
      },
      {
        name: "replaced-session-same-pane",
        mutate: (pane: { value: FakePane }) => {
          pane.value = { ...pane.value, sessionId: "s-replaced" };
        },
        expectLocal: [],
      },
      {
        name: "retired-session-same-pane",
        mutate: (pane: { value: FakePane }) => {
          pane.value = { ...pane.value, sessionId: null };
        },
        expectLocal: [],
      },
      {
        name: "started-agent-same-pane",
        mutate: (pane: { value: FakePane }) => {
          pane.value = { ...pane.value, activeAgentId: "codex" };
        },
        expectLocal: [],
      },
    ];

    for (const sc of scenarios) {
      const h = createAppRoutingHarness({
        pane: {
          id: "pane-origin",
          sessionId: "s-origin",
          shellId: "bash",
          cwd: "/repo",
          activeAgentId: null,
          sshEndpointId: null,
        },
      });
      let release!: () => void;
      let arrived!: () => void;
      const arrival = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.setSwitchGate(async () => {
        arrived();
        await gate;
      });

      const pending = h.onSwitchBranch("feature/worktree", false, "/repo");
      await arrival;
      sc.mutate(h.activePane);
      release();
      await pending;

      expect(h.localWrites, sc.name).toEqual(sc.expectLocal);
      expect(h.sshWrites, sc.name).toEqual([]);
    }

    // Observable shell -> agent -> shell role restart (same sessionId, activeAgentId back to null)
    // during async switchGitBranch cancels deferred cd+CR via pane roleIncarnation, while an
    // unchanged incarnation still delivers cd+CR.
    for (const restarted of [false, true]) {
      let incarnation = 4;
      const hRole = createAppRoutingHarness({
        pane: {
          id: "pane-origin",
          sessionId: "s-origin",
          shellId: "bash",
          cwd: "/repo",
          activeAgentId: null,
          sshEndpointId: null,
        },
        paneRef: {
          isAgentComposerOpen: () => false,
          getRoleIncarnation: () => incarnation,
        },
      });
      hRole.setSwitchGate(async () => {
        if (restarted) {
          incarnation = 6; // shell (4) -> agent (5) -> shell (6)
        }
      });
      await hRole.onSwitchBranch("feature/worktree", false, "/repo");
      expect(hRole.localWrites, restarted ? "role-restarted" : "role-unchanged").toEqual(
        restarted ? [] : [{ sessionId: "s-origin", data: "cd '/public/worktree'\r" }],
      );
    }
  });

  it("requires positive launch delivery acknowledgment in onSessionCreated across success, pre-delivery false, uncertain throw, and retired targets without replaying (P12 K)", async () => {
    const basePane = (): FakePane => ({
      id: "p-launch",
      sessionId: null,
      shellId: "pwsh",
      cwd: "/repo",
      activeAgentId: null,
      sshEndpointId: null,
    });

    // 1. Mounted launch succeeding -> clears busy with zero error/toast and no retained command.
    let attempts = 0;
    const hSuccess = createAppRoutingHarness({
      pane: basePane(),
      pendingCommand: "codex\r",
      agentLaunchPending: true,
      agentLaunchPendingPaneId: "p-launch",
      paneRef: {
        runProgrammaticCommand: async () => {
          attempts += 1;
          return true;
        },
      },
    });
    await hSuccess.onSessionCreated("p-launch", "s-ok");
    expect(attempts).toBe(1);
    expect(hSuccess.agentLaunchPending.value).toBe(false);
    expect(hSuccess.agentLaunchError.value).toBeNull();
    expect(hSuccess.toasts).toEqual([]);
    expect(hSuccess.pendingTerminalCommands.has("p-launch")).toBe(false);

    // 2. Mounted launch returning false on a live pane (e.g. pre-bind bootstrap input flush failure)
    //    surfaces launch error and single error toast, never retrying/replaying.
    let falseAttempts = 0;
    const hFalse = createAppRoutingHarness({
      pane: basePane(),
      pendingCommand: "codex\r",
      agentLaunchPending: true,
      agentLaunchPendingPaneId: "p-launch",
      paneRef: {
        runProgrammaticCommand: async () => {
          falseAttempts += 1;
          return false;
        },
      },
    });
    await hFalse.onSessionCreated("p-launch", "s-fail-prebind");
    expect(falseAttempts).toBe(1);
    expect(hFalse.agentLaunchPending.value).toBe(false);
    expect(hFalse.agentLaunchPendingPaneId.value).toBeNull();
    expect(hFalse.agentLaunchError.value).toMatch(/Failed to send launch command/i);
    expect(hFalse.toasts).toHaveLength(1);
    expect(hFalse.toasts[0]?.variant).toBe("error");
    expect(hFalse.pendingTerminalCommands.has("p-launch")).toBe(false);

    // 3. Uncertain delivery throw exposes exact warning once and never replays.
    const hThrow = createAppRoutingHarness({
      pane: basePane(),
      pendingCommand: "codex\r",
      agentLaunchPending: true,
      agentLaunchPendingPaneId: "p-launch",
      paneRef: {
        runProgrammaticCommand: async () => {
          throw new Error("Launch command may already have been sent. Inspect the terminal before retrying.");
        },
      },
    });
    await hThrow.onSessionCreated("p-launch", "s-uncertain");
    expect(hThrow.agentLaunchPending.value).toBe(false);
    expect(hThrow.agentLaunchError.value).toMatch(/may already have been sent/i);
    expect(hThrow.toasts).toHaveLength(1);
    expect(hThrow.pendingTerminalCommands.has("p-launch")).toBe(false);

    // 4. Stale/retired pane (session replaced or pane closed while awaiting slot) stays quiet.
    const retiredPane = basePane();
    const hRetired = createAppRoutingHarness({
      pane: retiredPane,
      pendingCommand: "codex\r",
      agentLaunchPending: true,
      agentLaunchPendingPaneId: "p-launch",
      paneRef: {
        runProgrammaticCommand: async () => {
          retiredPane.sessionId = "s-newer";
          return false;
        },
      },
    });
    await hRetired.onSessionCreated("p-launch", "s-stale");
    expect(hRetired.agentLaunchPending.value).toBe(false);
    expect(hRetired.agentLaunchError.value).toBeNull();
    expect(hRetired.toasts).toEqual([]);

    const hClosed = createAppRoutingHarness({
      pane: basePane(),
      pendingCommand: "codex\r",
      agentLaunchPending: true,
      agentLaunchPendingPaneId: "p-launch",
      paneRef: {
        runProgrammaticCommand: async () => {
          hClosed.setWorkspacePaneExists(false);
          return false;
        },
      },
    });
    await hClosed.onSessionCreated("p-launch", "s-closed");
    expect(hClosed.agentLaunchPending.value).toBe(false);
    expect(hClosed.agentLaunchError.value).toBeNull();
    expect(hClosed.toasts).toEqual([]);
  });

  it("closes a split tab cleanly when both panes exit concurrently while awaiting mutation barriers", async () => {
    const barrierResolvers: Array<() => void> = [];
    const h = createAppRoutingHarness({
      pane: {
        id: "p1",
        sessionId: "s1",
        shellId: "bash",
        cwd: "/repo",
        activeAgentId: null,
        sshEndpointId: null,
      },
      tabs: [{ id: "tab-split", kind: "terminal", panes: [{ id: "p1" }, { id: "p2" }] }],
      runBarrier: async (fn) => {
        await new Promise<void>((resolve) => {
          barrierResolvers.push(resolve);
        });
        return await fn();
      },
    });

    // Both panes exit while tab still has 2 panes.
    h.onSessionEnded("p1");
    h.onSessionEnded("p2");
    expect(barrierResolvers).toHaveLength(2);

    // First barrier removes p1; second barrier re-checks liveTab.panes.length === 1 and closes tab.
    barrierResolvers[0]!();
    await vi.waitFor(() =>
      expect(h.removedPanes).toEqual([{ tabId: "tab-split", paneId: "p1" }]),
    );
    expect(h.closedTabs).toEqual([]);

    barrierResolvers[1]!();
    await vi.waitFor(() => expect(h.closedTabs).toEqual(["tab-split"]));
    expect(h.tabs.value).toEqual([]);
  });
});
