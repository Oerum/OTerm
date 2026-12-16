import { describe, expect, it, vi } from "vitest";
import { computed, ref, watch } from "vue";

const mockedSettingsStore = vi.hoisted(() => {
  const map = new Map<string, string>();
  return {
    map,
    getSetting: vi.fn((key: string) => map.get(key) ?? null),
    setSetting: vi.fn(async (key: string, value: string) => {
      map.set(key, value);
    }),
  };
});

vi.mock("./settingsStore", () => ({
  getSetting: mockedSettingsStore.getSetting,
  setSetting: mockedSettingsStore.setSetting,
}));

import { useWorkspace } from "../composables/useWorkspace";
import type {
  ShellProfile,
  TerminalTabGroup,
  WorkspaceTab,
  WorkspaceTerminalTab,
} from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import type { TerminalMcpQueryEvent, TerminalMcpReplyPayload } from "./terminalMcpApi";
import {
  buildSafeMcpTerminalTitle,
  createTerminalMcpBridge,
  MCP_CONTROL_ERRORS,
  MCP_CONTROL_FAIL_CLOSED_DRAIN_MS,
  MCP_FAIL_CLOSED_DRAIN_MS,
  MCP_MAX_TERMINALS,
  type MountedPaneMcpAccess,
  type TerminalMcpBridgeDeps,
} from "./terminalMcpBridge";
import {
  isTerminalMcpEnabled,
  registerTerminalMcpSync,
  resetTerminalMcpSettingsForTests,
  setTerminalMcpEnabled,
} from "./terminalMcpSettings";

const SHELLS: ShellProfile[] = [
  { id: "pwsh", label: "PowerShell", program: "pwsh.exe", args: [] },
];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTerminalTab(opts: {
  id: string;
  title?: string;
  groupId?: string | null;
  groupScope?: "group" | "ungrouped" | "unresolved";
  panes: Array<{
    id: string;
    sessionId: string | null;
    activeAgentId?: "claude" | "codex" | "agy" | null;
    agentStatus?: "working" | "needs_input" | "needs_approval" | "blocked" | "idle" | "unknown";
    agentStatusSeen?: boolean;
    agentStatusConfirmedCompletion?: boolean;
    sshEndpointId?: string | null;
    cwd?: string;
    customTitle?: string | null;
    oscTitle?: string | null;
    activeProcessCmd?: string | null;
  }>;
}): WorkspaceTerminalTab {
  return {
    kind: "terminal",
    id: opts.id,
    title: opts.title ?? "Terminal",
    color: "none",
    split: opts.panes.length > 1 ? "horizontal" : "none",
    groupId: opts.groupId ?? null,
    groupScope: opts.groupScope,
    panes: opts.panes.map((p) => ({
      id: p.id,
      sessionId: p.sessionId,
      bootstrappingSessionId: null,
      shellId: "pwsh",
      cwd: p.cwd ?? "C:\\Users\\dev\\secret-workspace\\oterm",
      customTitle: p.customTitle ?? null,
      activeAgentId: p.activeAgentId ?? null,
      oscTitle: p.oscTitle ?? null,
      activeProcessCmd: p.activeProcessCmd ?? null,
      hasUnseenNotification: false,
      agentStatus: p.agentStatus ?? "unknown",
      agentStatusSeen: p.agentStatusSeen ?? true,
      agentStatusConfirmedCompletion: p.agentStatusConfirmedCompletion ?? false,
      sshEndpointId: p.sshEndpointId ?? null,
    })),
  };
}

function makeQuery(
  overrides: Partial<TerminalMcpQueryEvent> & Pick<TerminalMcpQueryEvent, "requestId" | "revision">,
): TerminalMcpQueryEvent {
  return {
    callerSessionId: "sess-a",
    operation: "list_terminals",
    handle: null,
    ...overrides,
  };
}

function createSingleTabBridge(
  overrides: Partial<TerminalMcpBridgeDeps> & {
    tab?: WorkspaceTerminalTab;
    tabs?: WorkspaceTab[];
    groups?: TerminalTabGroup[];
    mountedTabIds?: Set<string>;
    epoch?: string | null;
  } = {},
) {
  const defaultTab =
    overrides.tab ??
    makeTerminalTab({
      id: "tab-a",
      groupId: null,
      groupScope: "ungrouped",
      panes: [{ id: "pane-a", sessionId: "sess-a" }],
    });
  const tabs = overrides.tabs ?? [defaultTab];
  const groups = overrides.groups ?? [];
  const mountedTabIds = overrides.mountedTabIds ?? new Set(tabs.map((t) => t.id));
  const replies: TerminalMcpReplyPayload[] = [];
  let queryHandler: ((ev: TerminalMcpQueryEvent) => void) | null = null;
  const unlisten = vi.fn();

  const bridge = createTerminalMcpBridge({
    isEnabled: () => true,
    getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
    getMountedPane: (paneId) => {
      for (const t of tabs) {
        if (!isTerminalTab(t)) continue;
        const pane = t.panes.find((p) => p.id === paneId);
        if (pane?.sessionId) {
          return {
            getLiveSessionId: () => pane.sessionId,
            readViewportScreen: () => ({ text: `screen:${paneId}`, truncated: false }),
          };
        }
      }
      return null;
    },
    getEpoch: async () => ("epoch" in overrides ? overrides.epoch! : "epoch-1"),
    listenQuery: async (handler) => {
      queryHandler = handler;
      return unlisten;
    },
    invalidateBackend: async () => {},
    setEnabledBackend: async () => {},
    reply: async (payload) => {
      replies.push(payload);
    },
    ...overrides,
  });

  return {
    bridge,
    tabs,
    groups,
    replies,
    unlisten,
    emitQuery: (q: TerminalMcpQueryEvent) => queryHandler!(q),
  };
}

describe("createTerminalMcpBridge epoch, revision, and fail-closed lifecycle", () => {
  it("obtains epoch once at boot, invalidates then enables, and binds exact current revision", async () => {
    const order: string[] = [];
    let enabled = true;
    const getEpoch = vi.fn(async () => {
      order.push("epoch");
      return "epoch-1";
    });
    let queryHandler: ((ev: TerminalMcpQueryEvent) => void) | null = null;
    const { bridge, replies } = createSingleTabBridge({
      isEnabled: () => enabled,
      getEpoch,
      listenQuery: vi.fn(async (handler: (ev: TerminalMcpQueryEvent) => void) => {
        order.push("listen");
        queryHandler = handler;
        return () => {
          order.push("unlisten");
        };
      }),
      invalidateBackend: vi.fn(async (ep: string, rev: number) => {
        order.push(`invalidate:${ep}:${rev}`);
      }),
      setEnabledBackend: vi.fn(async (ep: string, next: boolean) => {
        order.push(`set_enabled:${ep}:${next}`);
      }),
    });

    await bridge.start();
    expect(getEpoch).toHaveBeenCalledTimes(1);
    expect(bridge.getActiveEpoch()).toBe("epoch-1");
    expect(bridge.getRevision()).toBe(1);
    expect(order).toEqual(["listen", "epoch", "invalidate:epoch-1:1", "set_enabled:epoch-1:true"]);

    queryHandler!(makeQuery({ requestId: "ok", revision: 1 }));
    expect(replies[0]?.result).toEqual({
      terminals: [{ handle: "sess-a", title: "oterm", agent: null, status: "idle", isSelf: true }],
    });

    // Both stale (< current) and future (> current) revisions fail closed without advancing revision
    queryHandler!(makeQuery({ requestId: "stale", revision: 0 }));
    queryHandler!(makeQuery({ requestId: "future", revision: 999 }));
    expect(replies[1]).toEqual({ requestId: "stale", revision: 0, result: null });
    expect(replies[2]).toEqual({ requestId: "future", revision: 999, result: null });
    expect(bridge.getRevision()).toBe(1);

    // Toggle off -> on reuses epoch once without calling getEpoch again
    enabled = false;
    await bridge.syncEnabled(false);
    enabled = true;
    await bridge.syncEnabled(true);
    expect(getEpoch).toHaveBeenCalledTimes(1);
    expect(bridge.getRevision()).toBe(3);
    expect(order.slice(-4)).toEqual([
      "set_enabled:epoch-1:false",
      "invalidate:epoch-1:2",
      "invalidate:epoch-1:3",
      "set_enabled:epoch-1:true",
    ]);
  });

  it("fails closed on backend error, surfaces error state without implicit retry, and recovers on explicit retry after drain with a fresh epoch and monotonic revision", async () => {
    vi.useFakeTimers();
    try {
      let rejectInvalidate = false;
      let epochCounter = 0;
      const getEpoch = vi.fn(async () => `epoch-${++epochCounter}`);
      const states: Array<[string, string | null]> = [];
      const { bridge, unlisten } = createSingleTabBridge({
        getEpoch,
        invalidateBackend: async () => {
          if (rejectInvalidate) throw new Error("stale epoch");
        },
        onOperationalStateChange: (state, err) => {
          states.push([state, err]);
        },
      });
      await bridge.start();
      expect(bridge.getOperationalState()).toBe("enabled");
      const revBeforeFail = bridge.getRevision();

      rejectInvalidate = true;
      bridge.invalidateTopology();
      await bridge.flushBackendQueue();

      expect(bridge.isFailedClosed()).toBe(true);
      expect(bridge.getOperationalState()).toBe("error");
      expect(bridge.getLastError()).toContain("stale epoch");
      expect(unlisten).toHaveBeenCalledTimes(1);

      // Implicit operations stay fail-closed without calling getEpoch
      bridge.invalidateTopology();
      await bridge.start();
      expect(getEpoch).toHaveBeenCalledTimes(1);
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "after", revision: bridge.getRevision() }))).toBeNull();

      // Explicit retry while backend still fails awaits fail-closed drain, tries fresh epoch, and stays disabled/error
      const failedRetry = bridge.syncEnabled(true);
      await vi.advanceTimersByTimeAsync(MCP_FAIL_CLOSED_DRAIN_MS - 1);
      expect(getEpoch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await failedRetry).toBe(false);
      expect(getEpoch).toHaveBeenCalledTimes(2);
      expect(bridge.isFailedClosed()).toBe(true);
      expect(bridge.getOperationalState()).toBe("error");
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "still-err", revision: bridge.getRevision() }))).toBeNull();

      // Explicit retry once backend recovers reacquires fresh epoch, keeps revision monotonic, and rejects old revision requests
      rejectInvalidate = false;
      expect(await bridge.syncEnabled(true)).toBe(true);
      expect(getEpoch).toHaveBeenCalledTimes(3);
      expect(bridge.getActiveEpoch()).toBe("epoch-3");
      expect(bridge.getOperationalState()).toBe("enabled");
      expect(bridge.getRevision()).toBeGreaterThan(revBeforeFail);
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "old-rev", revision: revBeforeFail }))).toBeNull();
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "new-rev", revision: bridge.getRevision() }))).toMatchObject({
        terminals: [expect.objectContaining({ handle: "sess-a", isSelf: true })],
      });
      expect(states.map(([s]) => s)).toContain("error");
      expect(states[states.length - 1]).toEqual(["enabled", null]);

      // Null epoch fails closed with visible error and no setEnabled call
      const setEnabledNull = vi.fn(async () => {});
      const { bridge: nullBridge } = createSingleTabBridge({
        epoch: null,
        setEnabledBackend: setEnabledNull,
      });
      await nullBridge.start();
      expect(await nullBridge.syncEnabled(true)).toBe(false);
      expect(nullBridge.isFailedClosed()).toBe(true);
      expect(nullBridge.getOperationalState()).toBe("error");
      expect(setEnabledNull).not.toHaveBeenCalled();

      // Rapid enable -> disable while listener setup is still pending never enables backend
      let enabled = true;
      const listenGate = deferred<() => void>();
      const setEnabledCalls: Array<[string, boolean]> = [];
      const { bridge: raceBridge } = createSingleTabBridge({
        isEnabled: () => enabled,
        epoch: "epoch-race",
        listenQuery: () => listenGate.promise,
        setEnabledBackend: async (ep, next) => {
          setEnabledCalls.push([ep, next]);
        },
      });
      const enableP = raceBridge.syncEnabled(true);
      enabled = false;
      const disableP = raceBridge.syncEnabled(false);
      listenGate.resolve(() => {});
      await Promise.all([enableP, disableP]);
      await raceBridge.flushBackendQueue();
      expect(setEnabledCalls).toEqual([["epoch-race", false]]);
      expect(raceBridge.getOperationalState()).toBe("disabled");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createTerminalMcpBridge policy, self-handle, overflow, and title audit", () => {
  function setupPolicyFixture() {
    const groups: TerminalTabGroup[] = [
      { id: "g1", name: "Group A", order: 0, color: "blue" },
      { id: "g2", name: "Group B", order: 1, color: "green" },
    ];
    const tabs: WorkspaceTab[] = [
      makeTerminalTab({
        id: "tab-g1-local",
        groupId: "g1",
        groupScope: "group",
        panes: [{
          id: "pane-g1-local",
          sessionId: "sess-g1-local",
          activeAgentId: "codex",
          agentStatus: "working",
          oscTitle: "SECRET PROMPT TITLE",
          activeProcessCmd: "codex --api-key=secret",
        }],
      }),
      makeTerminalTab({
        id: "tab-g1-ssh",
        title: "Prod Box",
        groupId: "g1",
        groupScope: "group",
        panes: [{ id: "pane-g1-ssh", sessionId: "sess-g1-ssh", sshEndpointId: "ssh-1" }],
      }),
      makeTerminalTab({
        id: "tab-g1-unmounted",
        groupId: "g1",
        groupScope: "group",
        panes: [{ id: "pane-g1-unmounted", sessionId: "sess-g1-unmounted" }],
      }),
      makeTerminalTab({
        id: "tab-g2-local",
        groupId: "g2",
        groupScope: "group",
        panes: [{ id: "pane-g2-local", sessionId: "sess-g2-local", activeAgentId: "claude", agentStatus: "needs_approval" }],
      }),
      makeTerminalTab({
        id: "tab-u-a",
        groupId: null,
        groupScope: "ungrouped",
        panes: [{ id: "pane-u-a", sessionId: "sess-u-a", activeAgentId: "agy", agentStatus: "idle", agentStatusSeen: false, agentStatusConfirmedCompletion: true }],
      }),
      makeTerminalTab({
        id: "tab-u-b",
        groupId: null,
        groupScope: "ungrouped",
        panes: [{ id: "pane-u-b", sessionId: "sess-u-b" }],
      }),
      makeTerminalTab({
        id: "tab-unresolved",
        groupId: null,
        groupScope: "unresolved",
        panes: [{ id: "pane-unresolved", sessionId: "sess-unresolved" }],
      }),
    ];
    const mountedTabIds = new Set(tabs.map((t) => t.id).filter((id) => id !== "tab-g1-unmounted"));
    const getMountedPane = vi.fn((paneId: string): MountedPaneMcpAccess | null => {
      if (paneId === "pane-g1-unmounted") return null;
      const sid = paneId.replace("pane-", "sess-");
      return {
        getLiveSessionId: () => sid,
        readViewportScreen: () => ({ text: `screen:${paneId}`, truncated: paneId === "pane-u-b" }),
      };
    });

    const env = createSingleTabBridge({ tabs, groups, mountedTabIds, getMountedPane, epoch: "epoch-policy" });
    return { ...env, getMountedPane };
  }

  it("enforces local-only caller, all four group-scope directions + unresolved, SSH targets, and indistinguishable null denials", async () => {
    const { bridge, getMountedPane } = setupPolicyFixture();
    await bridge.start();
    const rev = bridge.getRevision();

    // Grouped caller (g1): sees g1 (local + SSH) AND Ungrouped, never g2 / unresolved / unmounted
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "g1-list", callerSessionId: "sess-g1-local", revision: rev }))).toEqual({
      terminals: [
        { handle: "sess-g1-local", title: "oterm", agent: "codex", status: "working", isSelf: true },
        { handle: "sess-g1-ssh", title: "Prod Box", agent: null, status: "unknown", isSelf: false },
        { handle: "sess-u-a", title: "oterm", agent: "agy", status: "done", isSelf: false },
        { handle: "sess-u-b", title: "oterm", agent: null, status: "idle", isSelf: false },
      ],
    });
    expect(getMountedPane).not.toHaveBeenCalledWith("pane-g1-unmounted");

    expect(
      bridge.evaluateQuerySync(makeQuery({ requestId: "g1-ssh", callerSessionId: "sess-g1-local", operation: "read_terminal", handle: "sess-g1-ssh", revision: rev })),
    ).toMatchObject({ handle: "sess-g1-ssh", title: "Prod Box", text: "screen:pane-g1-ssh", isSelf: false });
    expect(
      bridge.evaluateQuerySync(makeQuery({ requestId: "g1-u", callerSessionId: "sess-g1-local", operation: "read_terminal", handle: "sess-u-b", revision: rev })),
    ).toMatchObject({ handle: "sess-u-b", text: "screen:pane-u-b", truncated: true, isSelf: false });
    for (const denied of ["sess-missing", "sess-g2-local", "sess-unresolved", "sess-g1-unmounted"]) {
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: `d-g1-${denied}`, callerSessionId: "sess-g1-local", operation: "read_terminal", handle: denied, revision: rev }))).toBeNull();
    }

    // Ungrouped caller: sees ONLY Ungrouped, denied for g1, g2, unresolved
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "u-list", callerSessionId: "sess-u-a", revision: rev }))).toEqual({
      terminals: [
        { handle: "sess-u-a", title: "oterm", agent: "agy", status: "done", isSelf: true },
        { handle: "sess-u-b", title: "oterm", agent: null, status: "idle", isSelf: false },
      ],
    });
    expect(
      bridge.evaluateQuerySync(makeQuery({ requestId: "u-read-u", callerSessionId: "sess-u-a", operation: "read_terminal", handle: "sess-u-b", revision: rev })),
    ).toMatchObject({ handle: "sess-u-b", text: "screen:pane-u-b", truncated: true });
    for (const denied of ["sess-g1-local", "sess-g1-ssh", "sess-g2-local", "sess-unresolved"]) {
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: `d-u-${denied}`, callerSessionId: "sess-u-a", operation: "read_terminal", handle: denied, revision: rev }))).toBeNull();
    }

    // SSH and unresolved callers denied for list and direct read (including self/ungrouped)
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "ssh-c", callerSessionId: "sess-g1-ssh", revision: rev }))).toBeNull();
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "unres-l", callerSessionId: "sess-unresolved", revision: rev }))).toBeNull();
    for (const target of [null, "sess-unresolved", "sess-u-a", "sess-g1-local"]) {
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: `unres-${String(target)}`, callerSessionId: "sess-unresolved", operation: "read_terminal", handle: target, revision: rev }))).toBeNull();
    }
  });

  it("resolves exact null or omitted handle on read_terminal to caller while keeping blank handles fail-closed", async () => {
    const { bridge, replies, emitQuery } = setupPolicyFixture();
    await bridge.start();
    const rev = bridge.getRevision();

    emitQuery(makeQuery({ requestId: "self-null", callerSessionId: "sess-g1-local", operation: "read_terminal", handle: null, revision: rev }));
    emitQuery({ requestId: "self-omitted", callerSessionId: "sess-g1-local", operation: "read_terminal", revision: rev } as unknown as TerminalMcpQueryEvent);
    for (const blank of ["", " ", "   \t\n"]) {
      emitQuery(makeQuery({ requestId: `blank-${blank.length}`, callerSessionId: "sess-g1-local", operation: "read_terminal", handle: blank, revision: rev }));
    }

    expect(replies[0]?.result).toMatchObject({ handle: "sess-g1-local", isSelf: true, text: "screen:pane-g1-local" });
    expect(replies[1]?.result).toMatchObject({ handle: "sess-g1-local", isSelf: true, text: "screen:pane-g1-local" });
    expect(replies.slice(2).map((r) => r.result)).toEqual([null, null, null]);
  });

  it("supports >= 128 summaries with confirmed self, returns explicit null on overflow (>512), and audits safe titles", async () => {
    expect(MCP_MAX_TERMINALS).toBe(512);
    const makeMany = (count: number) => {
      const tabs = Array.from({ length: count }, (_, i) =>
        makeTerminalTab({ id: `tab-${i}`, groupScope: "ungrouped", panes: [{ id: `pane-${i}`, sessionId: `sess-${i}` }] }),
      );
      return createSingleTabBridge({ tabs, epoch: "epoch-size" }).bridge;
    };

    const ok = makeMany(200);
    await ok.start();
    const okRes = ok.evaluateQuerySync(makeQuery({ requestId: "ok-200", callerSessionId: "sess-199", revision: ok.getRevision() }));
    expect(okRes && "terminals" in okRes && okRes.terminals.length === 200).toBe(true);
    expect(okRes && "terminals" in okRes && okRes.terminals.some((t) => t.handle === "sess-199" && t.isSelf)).toBe(true);

    const overflow = makeMany(MCP_MAX_TERMINALS + 1);
    await overflow.start();
    expect(overflow.evaluateQuerySync(makeQuery({ requestId: "ov", callerSessionId: `sess-${MCP_MAX_TERMINALS}`, revision: overflow.getRevision() }))).toBeNull();

    // Title audit: never substitute raw command, raw OSC title, or absolute cwd
    const cases: Array<[Parameters<typeof makeTerminalTab>[0], string]> = [
      [{ id: "t1", panes: [{ id: "p1", sessionId: "s1", cwd: "/", oscTitle: "SECRET", activeProcessCmd: "curl -H 'Auth'" }] }, "PowerShell"],
      [{ id: "t2", panes: [{ id: "p2", sessionId: "s2", cwd: "C:\\" }] }, "PowerShell"],
      [{ id: "t3", panes: [{ id: "p3", sessionId: "s3", cwd: "~" }] }, "PowerShell"],
      [{ id: "t4", title: "C:\\Users\\Filip\\secrets", panes: [{ id: "p4", sessionId: "s4", cwd: "/etc/secret" }] }, "PowerShell"],
      [{ id: "t5", panes: [{ id: "p5", sessionId: "s5", cwd: "C:\\Users\\dev\\billing" }] }, "billing"],
    ];
    for (const [opts, expected] of cases) {
      const tab = makeTerminalTab(opts);
      expect(buildSafeMcpTerminalTitle(tab, tab.panes[0]!, 0, SHELLS)).toBe(expected);
    }
  });

  it("invalidates in-flight queries on mid-read topology changes", async () => {
    let invalidateHook: (() => void) | null = null;
    const tabA = makeTerminalTab({ id: "tab-a", groupId: "g1", groupScope: "group", panes: [{ id: "pane-a", sessionId: "sess-a" }] });
    const tabB = makeTerminalTab({ id: "tab-b", groupId: "g1", groupScope: "group", panes: [{ id: "pane-b", sessionId: "sess-b" }] });
    const { bridge } = createSingleTabBridge({
      tabs: [tabA, tabB],
      groups: [{ id: "g1", name: "G1", order: 0, color: "none" }],
      getMountedPane: (paneId) => ({
        getLiveSessionId: () => (paneId === "pane-a" ? "sess-a" : "sess-b"),
        readViewportScreen: () => {
          invalidateHook?.();
          return { text: "captured", truncated: false };
        },
      }),
    });
    await bridge.start();
    const rev1 = bridge.getRevision();
    invalidateHook = () => bridge.invalidateTopology();
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "mid", operation: "read_terminal", handle: "sess-b", revision: rev1 }))).toBeNull();
  });
});

describe("createTerminalMcpBridge pre-mutation privacy barrier, fail-closed drain, and shared actions", () => {
  it("holds mutation until native invalidation completes, blocking in-flight old and intermediate queries", async () => {
    const groups: TerminalTabGroup[] = [
      { id: "g1", name: "G1", order: 0, color: "blue" },
      { id: "g2", name: "G2", order: 1, color: "green" },
    ];
    const tabA = makeTerminalTab({ id: "tab-a", groupId: "g1", groupScope: "group", panes: [{ id: "pane-a", sessionId: "sess-a" }] });
    const tabB = makeTerminalTab({ id: "tab-b", groupId: "g1", groupScope: "group", panes: [{ id: "pane-b", sessionId: "sess-b" }] });

    let hold = false;
    const entered = deferred();
    const release = deferred();
    const invalidations: number[] = [];

    const { bridge, replies, emitQuery } = createSingleTabBridge({
      tabs: [tabA, tabB],
      groups,
      epoch: "epoch-barrier",
      invalidateBackend: async (_ep, rev) => {
        invalidations.push(rev);
        if (hold) {
          hold = false;
          entered.resolve();
          await release.promise;
        }
      },
    });

    await bridge.start();
    emitQuery(makeQuery({ requestId: "before", operation: "read_terminal", handle: "sess-b", revision: 1 }));
    expect(replies[0]?.result).toMatchObject({ handle: "sess-b" });

    hold = true;
    let committed = false;
    const movePromise = bridge.runWithMutationBarrier(() => {
      tabB.groupId = "g2";
      tabB.groupScope = "group";
      committed = true;
    });

    expect(bridge.getRevision()).toBe(2);
    expect(committed).toBe(false);
    await entered.promise;
    expect(tabB.groupId).toBe("g1");

    // In-flight old rev (1) AND intermediate rev (2) both denied while native invalidate is held
    emitQuery(makeQuery({ requestId: "old-rev", operation: "read_terminal", handle: "sess-b", revision: 1 }));
    emitQuery(makeQuery({ requestId: "mid-rev", operation: "read_terminal", handle: "sess-b", revision: 2 }));
    expect(replies[1]?.result).toBeNull();
    expect(replies[2]?.result).toBeNull();

    release.resolve();
    await movePromise;
    expect(committed).toBe(true);
    expect(tabB.groupId).toBe("g2");
    expect(invalidations).toEqual([1, 2]);

    emitQuery(makeQuery({ requestId: "after-denied", operation: "read_terminal", handle: "sess-b", revision: 2 }));
    emitQuery(makeQuery({ requestId: "after-self", callerSessionId: "sess-b", operation: "read_terminal", handle: null, revision: 2 }));
    expect(replies[3]?.result).toBeNull();
    expect(replies[4]?.result).toMatchObject({ handle: "sess-b", isSelf: true });
  });

  it("awaits shared fail-closed drain deadline across caller 1, caller 2, and opt-out after losing an operational gate, with zero wait on offline/pre-auth errors", async () => {
    vi.useFakeTimers();
    try {
      let failInvalidate = false;
      const tab = makeTerminalTab({ id: "tab-a", groupScope: "ungrouped", panes: [{ id: "pane-a", sessionId: "sess-a" }] });
      const { bridge, unlisten } = createSingleTabBridge({
        tab,
        groups: [{ id: "g1", name: "G1", order: 0, color: "none" }],
        invalidateBackend: async () => {
          if (failInvalidate) throw new Error("ipc lost");
        },
      });
      await bridge.start();
      failInvalidate = true;

      let committed1 = false;
      let committed2 = false;
      let optOutDone = false;

      const p1 = bridge.runWithMutationBarrier(() => {
        tab.groupId = "g1";
        tab.groupScope = "group";
        committed1 = true;
      });
      // Let p1 enter backendQueue and trigger failClosed()
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.isFailedClosed()).toBe(true);
      expect(unlisten).toHaveBeenCalledTimes(1);

      // Second mutation and opt-out arriving after failedClosed MUST ALSO await the same drain deadline
      const p2 = bridge.runWithMutationBarrier(() => {
        committed2 = true;
      });
      const pOptOut = bridge.syncEnabled(false).then(() => {
        optOutDone = true;
      });

      await vi.advanceTimersByTimeAsync(MCP_FAIL_CLOSED_DRAIN_MS - 1);
      expect(committed1).toBe(false);
      expect(committed2).toBe(false);
      expect(optOutDone).toBe(false);
      expect(tab.groupId).toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([p1, p2, pOptOut]);
      expect(committed1).toBe(true);
      expect(committed2).toBe(true);
      expect(optOutDone).toBe(true);
      expect(tab.groupId).toBe("g1");

      // After drain expires, subsequent mutations commit immediately while implicit reads stay fail-closed
      let committed3 = false;
      await bridge.runWithMutationBarrier(() => {
        committed3 = true;
      });
      expect(committed3).toBe(true);
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "still-closed", revision: bridge.getRevision() }))).toBeNull();
      // Explicit retry while backend still fails stays disabled/error
      expect(await bridge.syncEnabled(true)).toBe(false);
      expect(bridge.getOperationalState()).toBe("error");
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "still-closed-2", revision: bridge.getRevision() }))).toBeNull();

      // Offline / pre-authorization failure (getEpoch null or boot invalidate error) incurs ZERO drain delay
      const { bridge: offlineBridge } = createSingleTabBridge({ epoch: null });
      await offlineBridge.start();
      let offlineCommitted = false;
      await offlineBridge.runWithMutationBarrier(() => {
        offlineCommitted = true;
      });
      expect(offlineCommitted).toBe(true);

      const { bridge: preAuthFail } = createSingleTabBridge({
        invalidateBackend: async () => {
          throw new Error("boot fail before enable");
        },
      });
      await preAuthFail.start();
      let preAuthCommitted = false;
      await preAuthFail.runWithMutationBarrier(() => {
        preAuthCommitted = true;
      });
      expect(preAuthCommitted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents queued control enable from reopening an obsolete gate and runs zero native calls when disabled", async () => {
    let enabled = false;
    const entered = deferred();
    const release = deferred();
    const setEnabledCalls: Array<[string, boolean]> = [];
    const invalidateSpy = vi.fn(async (_ep: string, rev: number) => {
      if (rev === 2) {
        entered.resolve();
        await release.promise;
      }
    });

    const { bridge } = createSingleTabBridge({
      isEnabled: () => enabled,
      epoch: "epoch-ctrl",
      invalidateBackend: invalidateSpy,
      setEnabledBackend: async (ep, next) => {
        setEnabledCalls.push([ep, next]);
      },
    });
    await bridge.start();
    invalidateSpy.mockClear();

    // Disabled fast path: immediate commit, zero native calls
    let ranDisabled = false;
    await bridge.runWithMutationBarrier(() => {
      ranDisabled = true;
    });
    expect(ranDisabled).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Queued enable superseded by disable never calls setEnabledBackend(true)
    enabled = true;
    const enableP = bridge.syncEnabled(true);
    await entered.promise;
    enabled = false;
    const disableP = bridge.syncEnabled(false);
    release.resolve();
    await Promise.all([enableP, disableP]);

    expect(setEnabledCalls).toEqual([
      ["epoch-ctrl", false],
      ["epoch-ctrl", false],
    ]);
    expect(bridge.evaluateQuerySync(makeQuery({ requestId: "closed", revision: bridge.getRevision() }))).toBeNull();
  });

  it("coordinates shared workspace mutations (move, new-group-move, drag/drop, delete, restart, close, restore, opt-out) with the barrier", async () => {
    resetTerminalMcpSettingsForTests();
    const workspace = useWorkspace(() => "pwsh");
    const mountedTabIds = ref(new Set<string>());
    const liveSessions = new Map<string, string>();

    const g1 = workspace.createGroup("Work");
    const tabA = workspace.createTab("pwsh", "C:\\repo-a", g1.id, "group");
    const tabB = workspace.createTab("pwsh", "C:\\repo-b", g1.id, "group");
    const [paneA, paneB] = [tabA.panes[0]!, tabB.panes[0]!];
    workspace.setPaneSession(paneA.id, "sess-a");
    workspace.setPaneSession(paneB.id, "sess-b");
    liveSessions.set(paneA.id, "sess-a");
    liveSessions.set(paneB.id, "sess-b");
    mountedTabIds.value = new Set([tabA.id, tabB.id]);

    const events: string[] = [];
    let holdDisable = false;
    const disableEntered = deferred();
    const releaseDisable = deferred();

    const bridge = createTerminalMcpBridge({
      isEnabled: () => isTerminalMcpEnabled(),
      getWorkspace: () => ({
        tabs: workspace.tabs.value,
        groups: workspace.terminalGroups.value,
        shells: SHELLS,
        mountedTabIds: mountedTabIds.value,
      }),
      getMountedPane: (paneId) => {
        const sid = liveSessions.get(paneId);
        return sid
          ? {
              getLiveSessionId: () => liveSessions.get(paneId) ?? null,
              readViewportScreen: () => ({ text: `screen:${sid}`, truncated: false }),
            }
          : null;
      },
      getEpoch: async () => "epoch-app",
      listenQuery: async () => () => {},
      invalidateBackend: async (_ep, rev) => {
        events.push(`invalidate:${rev}`);
      },
      setEnabledBackend: async (_ep, next) => {
        events.push(`set_enabled:${next}`);
        if (!next && holdDisable) {
          holdDisable = false;
          disableEntered.resolve();
          await releaseDisable.promise;
        }
      },
      reply: async () => {},
    });

    const topologySig = computed(() =>
      `${workspace.terminalGroups.value.map((g) => g.id).join(",")}###${workspace.tabs.value
        .filter(isTerminalTab)
        .map((t) => `${t.id}|${t.groupId ?? ""}|${t.groupScope ?? ""}|${mountedTabIds.value.has(t.id) ? 1 : 0}|${t.panes.map((p) => p.sessionId ?? "").join(";")}`)
        .join("||")}`,
    );
    const stopWatch = watch(topologySig, () => bridge.invalidateTopology(), { flush: "sync" });
    registerTerminalMcpSync((enabled) => bridge.syncEnabled(enabled));

    try {
      await bridge.start();
      await setTerminalMcpEnabled(true);

      const assertOrdered = async (label: string, fn: () => void) => {
        events.length = 0;
        await bridge.runWithMutationBarrier(() => {
          events.push(`commit:${label}`);
          fn();
        });
        expect(events).toEqual([`invalidate:${bridge.getRevision()}`, `commit:${label}`]);
      };

      await assertOrdered("new-group-move", () => {
        const gNew = workspace.createGroup("Isolated");
        workspace.moveTabToGroup(tabB.id, gNew.id);
      });
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "isolated", operation: "read_terminal", handle: "sess-b", revision: bridge.getRevision() }))).toBeNull();

      await assertOrdered("drag-ungrouped", () => workspace.moveTabToGroup(tabB.id, null, 0));
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "ungrouped", operation: "read_terminal", handle: "sess-b", revision: bridge.getRevision() }))).toMatchObject({ handle: "sess-b" });

      await assertOrdered("delete-group", () => workspace.deleteGroup(g1.id));
      expect(tabA.groupId).toBeNull();

      await assertOrdered("restart-session", () => {
        liveSessions.delete(paneB.id);
        workspace.clearPaneSession(paneB.id);
        workspace.setPaneSession(paneB.id, "sess-b-2");
        liveSessions.set(paneB.id, "sess-b-2");
      });
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "old-s", operation: "read_terminal", handle: "sess-b", revision: bridge.getRevision() }))).toBeNull();
      expect(bridge.evaluateQuerySync(makeQuery({ requestId: "new-s", operation: "read_terminal", handle: "sess-b-2", revision: bridge.getRevision() }))).toMatchObject({ handle: "sess-b-2" });

      await assertOrdered("close-tab", () => {
        liveSessions.delete(paneB.id);
        workspace.closeTab(tabB.id);
        const nextMounted = new Set(mountedTabIds.value);
        nextMounted.delete(tabB.id);
        mountedTabIds.value = nextMounted;
      });

      const snapshot = workspace.serializeTerminalWorkspace()!;
      await assertOrdered("restore", () => {
        const restored = workspace.hydrateTerminalWorkspace(snapshot, (id) => id);
        workspace.tabs.value = restored.tabs;
      });

      // Opt-out awaits native disable + invalidate before UI enabled flips false
      events.length = 0;
      holdDisable = true;
      const optOut = setTerminalMcpEnabled(false);
      await disableEntered.promise;
      expect(isTerminalMcpEnabled()).toBe(true);
      releaseDisable.resolve();
      await optOut;
      expect(isTerminalMcpEnabled()).toBe(false);
      expect(events).toEqual(["set_enabled:false", `invalidate:${bridge.getRevision()}`]);

      // Post-opt-out mutations incur zero native calls
      events.length = 0;
      await bridge.runWithMutationBarrier(() => workspace.createGroup("After Disable"));
      expect(events).toEqual([]);
    } finally {
      stopWatch();
      registerTerminalMcpSync(null);
      bridge.dispose();
      resetTerminalMcpSettingsForTests();
    }
  });
});

describe("createTerminalMcpBridge control tools (create_terminal, move_terminal, write_terminal)", () => {
  it("enforces allowControl gating, group scope, self/SSH write guards, split checks, and queue flush before reply", async () => {
    const groups: TerminalTabGroup[] = [
      { id: "g1", name: "Alpha", order: 0, color: "none" },
      { id: "g2", name: "Beta", order: 1, color: "none" },
    ];
    const tabG1 = makeTerminalTab({
      id: "t-g1",
      groupId: "g1",
      groupScope: "group",
      panes: [{ id: "p-g1", sessionId: "sess-g1" }],
    });
    const tabG1Ssh = makeTerminalTab({
      id: "t-g1-ssh",
      groupId: "g1",
      groupScope: "group",
      panes: [{ id: "p-g1-ssh", sessionId: "sess-g1-ssh", sshEndpointId: "ep-1" }],
    });
    const tabG2 = makeTerminalTab({
      id: "t-g2",
      groupId: "g2",
      groupScope: "group",
      panes: [{ id: "p-g2", sessionId: "sess-g2" }],
    });
    const tabUngrouped = makeTerminalTab({
      id: "t-u",
      groupId: null,
      groupScope: "ungrouped",
      panes: [{ id: "p-u", sessionId: "sess-u" }],
    });
    const tabs: WorkspaceTab[] = [tabG1, tabG1Ssh, tabG2, tabUngrouped];
    const mountedTabIds = new Set(["t-g1", "t-g1-ssh", "t-g2", "t-u"]);

    let enabled = true;
    let allowControl = true;
    const controlEvents: string[] = [];
    const replies: TerminalMcpReplyPayload[] = [];
    const writes: Array<{ sessionId: string; input: unknown }> = [];
    let emitQuery!: (q: TerminalMcpQueryEvent) => void;

    const createTerminal = vi.fn(async (ctx) => {
      expect(ctx.callerScope).toEqual({ kind: "group", groupId: "g1" });
      expect(ctx.canCommit()).toBe(true);
      bridge.invalidateTopology();
      return {
        handle: "sess-new",
        title: ctx.create.title ?? "Terminal",
        agent: null,
        status: "idle" as const,
        isSelf: false,
        shell: ctx.create.shell ?? "pwsh",
      };
    });

    const moveTerminal = vi.fn((ctx) => ({
      handle: ctx.targetSessionId,
      title: "Moved",
      agent: null,
      status: "idle" as const,
      isSelf: ctx.targetSessionId === ctx.callerSessionId,
      position: ctx.move.position ?? 0,
      split: ctx.targetTab.split,
    }));

    const bridge = createTerminalMcpBridge({
      isEnabled: () => enabled,
      isControlAllowed: () => allowControl,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: (paneId) => {
        const pane = tabs
          .filter(isTerminalTab)
          .flatMap((t) => t.panes)
          .find((p) => p.id === paneId);
        if (!pane?.sessionId) return null;
        return {
          getLiveSessionId: () => pane.sessionId,
          readViewportScreen: () => ({ text: "ok", truncated: false }),
          getSize: () => ({ cols: 120, rows: 30 }),
          writeInput: async (sessionId, input) => {
            writes.push({ sessionId, input });
            return "ok";
          },
        };
      },
      createTerminal,
      moveTerminal,
      getEpoch: async () => "epoch-ctrl",
      listenQuery: async (handler) => {
        emitQuery = handler;
        return () => {};
      },
      setEnabledBackend: async (_ep, value) => {
        controlEvents.push(`enabled:${value}`);
      },
      setAllowControlBackend: async (_ep, value) => {
        controlEvents.push(`control:${value}`);
      },
      invalidateBackend: async (_ep, rev) => {
        controlEvents.push(`invalidate:${rev}`);
      },
      reply: async (payload) => {
        controlEvents.push(`reply:${payload.requestId}`);
        replies.push(payload);
      },
    });

    await bridge.start();
    expect(controlEvents).toEqual(["invalidate:1", "control:true", "enabled:true"]);

    // 1. create_terminal flushes queued topology invalidation BEFORE sending reply.
    controlEvents.length = 0;
    emitQuery({
      requestId: "req-create",
      callerSessionId: "sess-g1",
      operation: "create_terminal",
      handle: null,
      create: { cwd: null, shell: "pwsh", title: "Dev", command: null, focus: false, split: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(controlEvents).toEqual(["invalidate:2", "reply:req-create"]);
    expect(replies[0]?.result).toMatchObject({ handle: "sess-new", shell: "pwsh", isSelf: false });

    // 2. create_terminal rejects unknown shell profile.
    emitQuery({
      requestId: "req-bad-shell",
      callerSessionId: "sess-g1",
      operation: "create_terminal",
      handle: null,
      create: { cwd: null, shell: "zsh", title: null, command: null, focus: false, split: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]?.result).toEqual({ error: MCP_CONTROL_ERRORS.UNKNOWN_SHELL });

    // 3. move_terminal rejects cross-group anchor and non-split tab flip, succeeds on valid reorder.
    emitQuery({
      requestId: "req-move-diff-group",
      callerSessionId: "sess-g1",
      operation: "move_terminal",
      handle: "sess-g1",
      move: { position: null, direction: null, before: "sess-u", after: null, split: null, swapPanes: false },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(replies[2]?.result).toEqual({ error: MCP_CONTROL_ERRORS.DIFFERENT_GROUP });

    emitQuery({
      requestId: "req-move-not-split",
      callerSessionId: "sess-g1",
      operation: "move_terminal",
      handle: "sess-g1",
      move: { position: null, direction: null, before: null, after: null, split: "vertical", swapPanes: false },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(4));
    expect(replies[3]?.result).toEqual({ error: MCP_CONTROL_ERRORS.NOT_SPLIT_TAB });

    emitQuery({
      requestId: "req-move-ok",
      callerSessionId: "sess-g1",
      operation: "move_terminal",
      handle: "sess-g1",
      move: { position: 0, direction: null, before: null, after: null, split: null, swapPanes: false },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(5));
    expect(replies[4]?.result).toMatchObject({ handle: "sess-g1", position: 0, isSelf: true });

    // 4. write_terminal enforces scope first (out-of-scope -> null), then rejects self & SSH, allows in-scope local.
    emitQuery({
      requestId: "req-write-g2",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-g2",
      write: { text: "echo nope", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(6));
    expect(replies[5]?.result).toBeNull();

    emitQuery({
      requestId: "req-write-self",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-g1",
      write: { text: "echo self", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(7));
    expect(replies[6]?.result).toEqual({ error: MCP_CONTROL_ERRORS.WRITE_SELF });

    emitQuery({
      requestId: "req-write-ssh",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-g1-ssh",
      write: { text: "ls", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(8));
    expect(replies[7]?.result).toEqual({ error: MCP_CONTROL_ERRORS.WRITE_SSH });

    emitQuery({
      requestId: "req-write-ok",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-u",
      write: { text: null, submit: null, key: "ctrl+c" },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(9));
    expect(writes).toEqual([{ sessionId: "sess-u", input: { key: "ctrl+c" } }]);
    expect(replies[8]?.result).toMatchObject({ handle: "sess-u", isSelf: false });

    // 5. Turning allowControl off fails control tools closed while keeping reads operational.
    allowControl = false;
    await bridge.syncAllowControl(false);
    emitQuery({
      requestId: "req-write-disabled",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-u",
      write: { text: "echo blocked", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(replies).toHaveLength(10));
    expect(replies[9]?.result).toBeNull();
    expect(
      bridge.evaluateQuerySync(
        makeQuery({
          requestId: "read-still-works",
          callerSessionId: "sess-g1",
          operation: "list_terminals",
          revision: bridge.getRevision(),
        }),
      ),
    ).not.toBeNull();

    bridge.dispose();
  });

  it("passes barrier=true on runWithMutationBarrier, uses the 10.25s control drain window, and syncAllowControl(false) awaits init and drain", async () => {
    vi.useFakeTimers();
    try {
      const tabG1 = makeTerminalTab({
        id: "t-g1",
        groupId: "g1",
        groupScope: "group",
        panes: [{ id: "p-g1", sessionId: "sess-g1" }],
      });
      const groups: TerminalTabGroup[] = [{ id: "g1", name: "Alpha", color: "blue", order: 0 }];
      const mountedTabIds = new Set(["t-g1"]);

      const invalidations: Array<{ rev: number; barrier: boolean | undefined }> = [];
      let failAllowControlDisable = false;
      let allowControl = true;

      const bridge = createTerminalMcpBridge({
        isEnabled: () => true,
        isControlAllowed: () => allowControl,
        getWorkspace: () => ({ tabs: [tabG1], groups, shells: SHELLS, mountedTabIds }),
        getMountedPane: () => ({
          getLiveSessionId: () => "sess-g1",
          readViewportScreen: () => ({ text: "ok", truncated: false }),
        }),
        getEpoch: async () => "epoch-drain",
        listenQuery: async () => () => {},
        setEnabledBackend: async () => {},
        setAllowControlBackend: async (_ep, value) => {
          if (!value && failAllowControlDisable) {
            throw new Error("control revoke failed");
          }
        },
        invalidateBackend: async (_ep, rev, barrier) => {
          invalidations.push({ rev, barrier });
        },
        reply: async () => {},
      });

      await bridge.start();
      invalidations.length = 0;

      // runWithMutationBarrier must send barrier=true so native aborts Create/Control tickets too.
      await bridge.runWithMutationBarrier(() => {});
      expect(invalidations).toEqual([{ rev: bridge.getRevision(), barrier: true }]);

      // Losing native on syncAllowControl(false) while control was active must drain past CREATE_DEADLINE (10s).
      failAllowControlDisable = true;
      allowControl = false;
      let disableResolved = false;
      const disablePromise = bridge.syncAllowControl(false).then(() => {
        disableResolved = true;
      });

      await vi.advanceTimersByTimeAsync(MCP_FAIL_CLOSED_DRAIN_MS);
      expect(disableResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(
        MCP_CONTROL_FAIL_CLOSED_DRAIN_MS - MCP_FAIL_CLOSED_DRAIN_MS - 1,
      );
      expect(disableResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await disablePromise;
      expect(disableResolved).toBe(true);
      bridge.dispose();

      // Calling syncAllowControl(false) while initPromise is still pending awaits init and revokes on native.
      const epochGate = deferred<string>();
      const allowCalls: boolean[] = [];
      let allowControl2 = true;
      const bridge2 = createTerminalMcpBridge({
        isEnabled: () => true,
        isControlAllowed: () => allowControl2,
        getWorkspace: () => ({ tabs: [tabG1], groups, shells: SHELLS, mountedTabIds }),
        getMountedPane: () => null,
        getEpoch: () => epochGate.promise,
        listenQuery: async () => () => {},
        setEnabledBackend: async () => {},
        setAllowControlBackend: async (_ep, value) => {
          allowCalls.push(value);
        },
        invalidateBackend: async () => {},
        reply: async () => {},
      });

      const startP = bridge2.start();
      await Promise.resolve();
      allowControl2 = false;
      const revokeP = bridge2.syncAllowControl(false);
      epochGate.resolve("epoch-late");
      await Promise.all([startP, revokeP]);
      expect(allowCalls[allowCalls.length - 1]).toBe(false);
      bridge2.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts write_terminal mid-flight if target leaves scope, a mutation barrier runs, or control is revoked", async () => {
    const groups: TerminalTabGroup[] = [
      { id: "g1", name: "Alpha", color: "blue", order: 0 },
      { id: "g2", name: "Beta", color: "green", order: 1 },
    ];
    const tabG1 = makeTerminalTab({
      id: "t-g1",
      groupId: "g1",
      groupScope: "group",
      panes: [{ id: "p-g1", sessionId: "sess-g1" }],
    });
    const tabU = makeTerminalTab({
      id: "t-u",
      groupId: null,
      groupScope: "ungrouped",
      panes: [{ id: "p-u", sessionId: "sess-u" }],
    });
    const tabs: WorkspaceTab[] = [tabG1, tabU];
    const mountedTabIds = new Set(["t-g1", "t-u"]);

    let allowControl = true;
    const replies: TerminalMcpReplyPayload[] = [];
    let emitQuery!: (q: TerminalMcpQueryEvent) => void;
    let pendingWriteGate: ReturnType<typeof deferred<void>> | null = null;
    let lastCanWrite: (() => boolean) | undefined;
    let ignoreCanWrite = false;

    const bridge = createTerminalMcpBridge({
      isEnabled: () => true,
      isControlAllowed: () => allowControl,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: (paneId) => {
        const pane = tabs
          .filter(isTerminalTab)
          .flatMap((t) => t.panes)
          .find((p) => p.id === paneId);
        if (!pane?.sessionId) return null;
        return {
          getLiveSessionId: () => pane.sessionId,
          readViewportScreen: () => ({ text: "ok", truncated: false }),
          writeInput: async (_sid, _input, canWrite) => {
            lastCanWrite = canWrite;
            if (pendingWriteGate) {
              await pendingWriteGate.promise;
            }
            if (!ignoreCanWrite && canWrite && !canWrite()) {
              return "aborted";
            }
            return "ok";
          },
        };
      },
      getEpoch: async () => "epoch-write-race",
      listenQuery: async (handler) => {
        emitQuery = handler;
        return () => {};
      },
      setEnabledBackend: async () => {},
      setAllowControlBackend: async () => {},
      invalidateBackend: async () => {},
      reply: async (payload) => {
        replies.push(payload);
      },
    });

    await bridge.start();

    // A. Target moved to another group mid-write -> canWrite() flips false, reply is null.
    pendingWriteGate = deferred<void>();
    emitQuery({
      requestId: "req-write-moved",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-u",
      write: { text: "echo hi", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(lastCanWrite).toBeDefined());
    expect(lastCanWrite!()).toBe(true);
    tabU.groupId = "g2";
    tabU.groupScope = "group";
    expect(lastCanWrite!()).toBe(false);
    pendingWriteGate.resolve();
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]?.result).toBeNull();

    // Restore target back to ungrouped for next scenario.
    tabU.groupId = null;
    tabU.groupScope = "ungrouped";
    lastCanWrite = undefined;

    // B. A mutation barrier runs AND finishes mid-write -> barrierSeq changed so canWrite() stays false.
    pendingWriteGate = deferred<void>();
    emitQuery({
      requestId: "req-write-barrier",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-u",
      write: { text: "echo after-barrier", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(lastCanWrite).toBeDefined());
    await bridge.runWithMutationBarrier(() => {});
    expect(lastCanWrite!()).toBe(false);
    pendingWriteGate.resolve();
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]?.result).toBeNull();

    // C. Even if a writeInput implementation ignores canWrite and resolves "ok" after target leaves scope,
    //    handleWriteQuery still re-verifies scope and replies null.
    ignoreCanWrite = true;
    lastCanWrite = undefined;
    pendingWriteGate = deferred<void>();
    emitQuery({
      requestId: "req-write-postcheck",
      callerSessionId: "sess-g1",
      operation: "write_terminal",
      handle: "sess-u",
      write: { text: "echo leak", submit: true, key: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(lastCanWrite).toBeDefined());
    allowControl = false;
    await bridge.syncAllowControl(false);
    pendingWriteGate.resolve();
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(replies[2]?.result).toBeNull();

    bridge.dispose();
  });

  it("rolls back create_terminal when canFinalize fails after a barrier or when native reply rejects", async () => {
    const groups: TerminalTabGroup[] = [{ id: "g1", name: "Alpha", color: "blue", order: 0 }];
    const tabG1 = makeTerminalTab({
      id: "t-g1",
      groupId: "g1",
      groupScope: "group",
      panes: [{ id: "p-g1", sessionId: "sess-g1" }],
    });
    const tabs: WorkspaceTab[] = [tabG1];
    const mountedTabIds = new Set(["t-g1"]);

    const replies: TerminalMcpReplyPayload[] = [];
    let emitQuery!: (q: TerminalMcpQueryEvent) => void;
    let rejectNextReply = false;
    let createGate: ReturnType<typeof deferred<void>> | null = null;
    let rollbackCalls = 0;
    let observedCanFinalizeAfterGate: boolean | null = null;

    const bridge = createTerminalMcpBridge({
      isEnabled: () => true,
      isControlAllowed: () => true,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: (paneId) => {
        const pane = tabs
          .filter(isTerminalTab)
          .flatMap((t) => t.panes)
          .find((p) => p.id === paneId);
        if (!pane?.sessionId) return null;
        return {
          getLiveSessionId: () => pane.sessionId,
          readViewportScreen: () => ({ text: "ok", truncated: false }),
        };
      },
      createTerminal: async (ctx) => {
        const createdTab = makeTerminalTab({
          id: "t-new",
          groupId: "g1",
          groupScope: "group",
          panes: [{ id: "p-new", sessionId: "sess-new" }],
        });
        tabs.push(createdTab);
        mountedTabIds.add("t-new");
        let rolledBack = false;
        const rollback = async () => {
          if (rolledBack) return;
          rolledBack = true;
          rollbackCalls += 1;
          const idx = tabs.findIndex((t) => t.id === "t-new");
          if (idx >= 0) tabs.splice(idx, 1);
          mountedTabIds.delete("t-new");
        };
        ctx.registerRollback(rollback);
        if (createGate) {
          await createGate.promise;
        }
        observedCanFinalizeAfterGate = ctx.canFinalize("t-new", "sess-new");
        if (!observedCanFinalizeAfterGate) {
          await rollback();
          return null;
        }
        return {
          handle: "sess-new",
          title: "New",
          agent: null,
          status: "idle",
          isSelf: false,
          shell: "pwsh",
        };
      },
      getEpoch: async () => "epoch-create-rollback",
      listenQuery: async (handler) => {
        emitQuery = handler;
        return () => {};
      },
      setEnabledBackend: async () => {},
      setAllowControlBackend: async () => {},
      invalidateBackend: async () => {},
      reply: async (payload) => {
        if (rejectNextReply) {
          rejectNextReply = false;
          throw new Error("Terminal unavailable");
        }
        replies.push(payload);
      },
    });

    await bridge.start();

    // A. Barrier runs while createTerminal awaits pane mount -> canFinalize flips false and rolls back.
    createGate = deferred<void>();
    emitQuery({
      requestId: "req-create-barrier",
      callerSessionId: "sess-g1",
      operation: "create_terminal",
      handle: null,
      create: { cwd: null, shell: "pwsh", title: "New", command: "echo hi", focus: false, split: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(tabs).toHaveLength(2));
    await bridge.runWithMutationBarrier(() => {});
    createGate.resolve();
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(observedCanFinalizeAfterGate).toBe(false);
    expect(rollbackCalls).toBe(1);
    expect(tabs).toHaveLength(1);
    expect(replies[0]?.result).toBeNull();

    // B. createTerminal succeeds, then native reply rejects (e.g. deadline expired) -> bridge invokes rollback.
    createGate = null;
    rejectNextReply = true;
    emitQuery({
      requestId: "req-create-reply-reject",
      callerSessionId: "sess-g1",
      operation: "create_terminal",
      handle: null,
      create: { cwd: null, shell: "pwsh", title: "New", command: null, focus: false, split: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(rollbackCalls).toBe(2));
    expect(observedCanFinalizeAfterGate).toBe(true);
    expect(tabs).toHaveLength(1);

    bridge.dispose();
  });

  it("drains newly chained barrier/revocation ops before reply, skips stale syncAllowControl(false) during init, and disables native on dispose during in-flight enable", async () => {
    const groups: TerminalTabGroup[] = [{ id: "g1", name: "Alpha", color: "blue", order: 0 }];
    const tabG1 = makeTerminalTab({
      id: "t-g1",
      groupId: "g1",
      groupScope: "group",
      panes: [{ id: "p-g1", sessionId: "sess-g1" }],
    });
    const tabs: WorkspaceTab[] = [tabG1];
    const mountedTabIds = new Set(["t-g1"]);

    // 1. Barrier chained while create_terminal's topology invalidation is in flight must drain
    //    before reply, fail closed (null), and invoke rollback.
    const events: string[] = [];
    const replies: TerminalMcpReplyPayload[] = [];
    let emitQuery!: (q: TerminalMcpQueryEvent) => void;
    let topoGate: ReturnType<typeof deferred<void>> | null = null;
    let rollbackCalls = 0;

    const bridge = createTerminalMcpBridge({
      isEnabled: () => true,
      isControlAllowed: () => true,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: (paneId) => {
        const pane = tabs
          .filter(isTerminalTab)
          .flatMap((t) => t.panes)
          .find((p) => p.id === paneId);
        if (!pane?.sessionId) return null;
        return {
          getLiveSessionId: () => pane.sessionId,
          readViewportScreen: () => ({ text: "ok", truncated: false }),
        };
      },
      createTerminal: async (ctx) => {
        ctx.registerRollback(async () => {
          rollbackCalls += 1;
        });
        bridge.invalidateTopology();
        return {
          handle: "sess-new",
          title: "New",
          agent: null,
          status: "idle",
          isSelf: false,
          shell: "pwsh",
        };
      },
      getEpoch: async () => "epoch-queue-race",
      listenQuery: async (handler) => {
        emitQuery = handler;
        return () => {};
      },
      setEnabledBackend: async () => {},
      setAllowControlBackend: async () => {},
      invalidateBackend: async (_ep, _rev, barrier) => {
        if (!barrier && topoGate) {
          events.push("topo:start");
          await topoGate.promise;
          events.push("topo:end");
          return;
        }
        if (barrier) {
          events.push("barrier");
        }
      },
      reply: async (payload) => {
        events.push(`reply:${payload.result === null ? "null" : "ok"}`);
        replies.push(payload);
      },
    });

    await bridge.start();
    topoGate = deferred<void>();
    emitQuery({
      requestId: "req-create-qrace",
      callerSessionId: "sess-g1",
      operation: "create_terminal",
      handle: null,
      create: { cwd: null, shell: "pwsh", title: "New", command: null, focus: false, split: null },
      revision: bridge.getRevision(),
    });
    await vi.waitFor(() => expect(events).toEqual(["topo:start"]));

    // Chain a mutation barrier while Q1 (topo invalidation) is still pending.
    const barrierP = bridge.runWithMutationBarrier(() => {});
    topoGate.resolve();
    await barrierP;
    await vi.waitFor(() => expect(replies).toHaveLength(1));

    expect(events).toEqual(["topo:start", "topo:end", "barrier", "reply:null"]);
    expect(replies[0]?.result).toBeNull();
    expect(rollbackCalls).toBe(1);
    bridge.dispose();

    // 2. Stale syncAllowControl(false) awaiting initPromise must not overwrite a newer syncAllowControl(true).
    const epochGate = deferred<string>();
    const allowCalls: boolean[] = [];
    let allowSetting = true;
    const bridge2 = createTerminalMcpBridge({
      isEnabled: () => true,
      isControlAllowed: () => allowSetting,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: () => null,
      getEpoch: () => epochGate.promise,
      listenQuery: async () => () => {},
      setEnabledBackend: async () => {},
      setAllowControlBackend: async (_ep, value) => {
        allowCalls.push(value);
      },
      invalidateBackend: async () => {},
      reply: async () => {},
    });

    const startP2 = bridge2.start();
    await Promise.resolve();
    allowSetting = false;
    const staleOffP = bridge2.syncAllowControl(false);
    allowSetting = true;
    const freshOnP = bridge2.syncAllowControl(true);
    epochGate.resolve("epoch-toggle-race");
    const [, offApplied, onApplied] = await Promise.all([startP2, staleOffP, freshOnP]);
    expect(offApplied).toBe(false);
    expect(onApplied).toBe(true);
    expect(allowCalls.length).toBeGreaterThan(0);
    expect(allowCalls.every((v) => v === true)).toBe(true);
    bridge2.dispose();

    // 3. dispose() while setEnabledBackend(ep, true) is still in flight still disables native cleanly.
    const enableGate = deferred<void>();
    const enableLog: boolean[] = [];
    const bridge3 = createTerminalMcpBridge({
      isEnabled: () => true,
      isControlAllowed: () => true,
      getWorkspace: () => ({ tabs, groups, shells: SHELLS, mountedTabIds }),
      getMountedPane: () => null,
      getEpoch: async () => "epoch-dispose-race",
      listenQuery: async () => () => {},
      setEnabledBackend: async (_ep, value) => {
        enableLog.push(value);
        if (value) {
          await enableGate.promise;
        }
      },
      setAllowControlBackend: async () => {},
      invalidateBackend: async () => {},
      reply: async () => {},
    });

    const startP3 = bridge3.start();
    await vi.waitFor(() => expect(enableLog).toEqual([true]));
    bridge3.dispose();
    enableGate.resolve();
    await startP3;
    await bridge3.flushBackendQueue();
    expect(enableLog).toEqual([true, false]);
  });
});
