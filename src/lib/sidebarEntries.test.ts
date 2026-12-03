import { describe, expect, it } from "vitest";
import type { ShellProfile, WorkspaceTerminalTab, TerminalSidebarEntry } from "../types/terminal";
import {
  buildFeatureEntries,
  buildTerminalEntries,
  buildTerminalSidebarSections,
  groupTerminalSidebarSections,
  isRepoCluster,
  isWorktreeCluster,
  nestEntriesByPath,
  paneDisplayTitle,
  pathClusterKey,
  worktreeClusterKey,
} from "./sidebarEntries";

const shells: ShellProfile[] = [
  { id: "pwsh", label: "PowerShell", program: "pwsh.exe", args: [] },
];

function terminalTab(overrides: Partial<WorkspaceTerminalTab> = {}): WorkspaceTerminalTab {
  return {
    kind: "terminal",
    id: "tab-1",
    title: "Terminal",
    color: "none",
    split: "none",
    groupId: null,
    panes: [
      {
        id: "pane-1",
        sessionId: "session-1",
        bootstrappingSessionId: null,
        shellId: "pwsh",
        cwd: "~/projects/oterm",
        customTitle: null,
        activeAgentId: null,
        oscTitle: null,
        hasUnseenNotification: false,
        agentStatus: "unknown",
        agentStatusSeen: true,
        sshEndpointId: null,
      },
    ],
    ...overrides,
  };
}

describe("paneDisplayTitle", () => {
  it("uses cwd basename when agent is active (project stays primary title)", () => {
    const pane = terminalTab().panes[0];
    pane.activeAgentId = "claude";
    expect(paneDisplayTitle(pane, "PowerShell", null)).toBe("oterm");
  });

  it("prefers customTitle over cwd when agent is active", () => {
    const pane = terminalTab().panes[0];
    pane.activeAgentId = "claude";
    pane.customTitle = "My dev shell";
    expect(paneDisplayTitle(pane, "PowerShell", null)).toBe("My dev shell");
  });

  it("ignores OSC title for sidebar session title (radar/subtitle owns agent task text)", () => {
    const pane = terminalTab().panes[0];
    pane.activeAgentId = "claude";
    pane.oscTitle = "Fix auth bug";
    expect(paneDisplayTitle(pane, "PowerShell", null)).toBe("oterm");
  });

  it("prefers customTitle over OSC title", () => {
    const pane = terminalTab().panes[0];
    pane.customTitle = "Pinned shell";
    pane.oscTitle = "Agent task";
    expect(paneDisplayTitle(pane, "PowerShell", null)).toBe("Pinned shell");
  });
});

describe("buildTerminalEntries", () => {
  it("shows project cwd when agent is active and tab is not renamed", () => {
    const tab = terminalTab();
    tab.panes[0].activeAgentId = "opencode";
    const entries = buildTerminalEntries([tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(entries[0]?.title).toBe("oterm");
    expect(entries[0]?.activeAgentId).toBe("opencode");
  });

  it("keeps manual tab rename when agent is active", () => {
    const tab = terminalTab({ title: "Backend work" });
    tab.panes[0].activeAgentId = "claude";
    const entries = buildTerminalEntries([tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(entries[0]?.title).toBe("Backend work");
  });

  it("treats legacy agent-brand tab title as default and shows project cwd", () => {
    const tab = terminalTab({ title: "Agy" });
    tab.panes[0].activeAgentId = "agy";
    const entries = buildTerminalEntries([tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(entries[0]?.title).toBe("oterm");
  });

  it("keeps manual rename even when OSC title is set and agent is active", () => {
    const tab = terminalTab({ title: "My tab" });
    tab.panes[0].activeAgentId = "claude";
    tab.panes[0].oscTitle = "Agent working";
    const entries = buildTerminalEntries([tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(entries[0]?.title).toBe("My tab");
  });

  it("reverts to cwd label when agent is cleared", () => {
    const tab = terminalTab();
    tab.panes[0].activeAgentId = null;
    const entries = buildTerminalEntries([tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(entries[0]?.title).toBe("oterm");
  });

  it("propagates hasUnseenNotification from pane to entry", () => {
    const tab = terminalTab();
    tab.panes[0].hasUnseenNotification = true;
    const entries = buildTerminalEntries([tab], shells, "other-tab", "other-pane", new Map());
    expect(entries[0]?.hasUnseenNotification).toBe(true);
    expect(entries[0]?.isActive).toBe(false);
  });

  it("sets terminalTabIndex and isFirstPaneOfTab for drag reorder", () => {
    const tabA = terminalTab({ id: "tab-a", title: "A" });
    const tabB = terminalTab({
      id: "tab-b",
      title: "B",
      split: "horizontal",
      panes: [
        terminalTab().panes[0],
        {
          id: "pane-2",
          sessionId: "session-2",
          bootstrappingSessionId: null,
          shellId: "pwsh",
          cwd: "~/projects/other",
          customTitle: null,
          activeAgentId: null,
          oscTitle: null,
          hasUnseenNotification: false,
          agentStatus: "unknown",
          agentStatusSeen: true,
          sshEndpointId: null,
        },
      ],
    });
    tabB.panes[0].id = "pane-b1";

    const entries = buildTerminalEntries([tabA, tabB], shells, tabA.id, tabA.panes[0].id, new Map());

    expect(entries).toHaveLength(3);
    expect(entries[0]?.terminalTabIndex).toBe(0);
    expect(entries[0]?.isFirstPaneOfTab).toBe(true);
    expect(entries[0]?.canMoveUp).toBe(false);
    expect(entries[0]?.canMoveDown).toBe(true);

    expect(entries[1]?.terminalTabIndex).toBe(1);
    expect(entries[1]?.isFirstPaneOfTab).toBe(true);
    expect(entries[2]?.terminalTabIndex).toBe(1);
    expect(entries[2]?.isFirstPaneOfTab).toBe(false);
    expect(entries[2]?.canMoveDown).toBe(false);
  });

  it("ignores feature tabs when computing terminalTabIndex", () => {
    const tab = terminalTab({ id: "tab-a" });
    const entries = buildTerminalEntries(
      [tab, { kind: "settings", id: "settings-1", title: "Settings" }],
      shells,
      tab.id,
      tab.panes[0].id,
      new Map(),
    );
    expect(entries[0]?.terminalTabIndex).toBe(0);
    expect(entries[0]?.canMoveUp).toBe(false);
    expect(entries[0]?.canMoveDown).toBe(false);
  });
});

describe("buildFeatureEntries", () => {
  // Hard-cut: tools are summonable windows, never sidebar session peers.
  it("never lists feature tabs as session peers", () => {
    const entries = buildFeatureEntries(
      [
        terminalTab({ id: "tab-a" }),
        { kind: "settings", id: "settings-1", title: "Settings" },
        { kind: "docker", id: "docker-1", title: "Docker" },
        {
          kind: "pullRequests",
          id: "pr-1",
          title: "Pull Requests",
          repoRoot: "C:\\repo",
        },
      ],
      "settings-1",
    );
    expect(entries).toEqual([]);
  });
});

describe("buildTerminalSidebarSections", () => {
  it("renders grouped sections with collapse and ungrouped header", () => {
    const tabA = terminalTab({ id: "tab-a", title: "A", groupId: "g1" });
    const tabB = terminalTab({ id: "tab-b", title: "B", groupId: null });
    const sections = buildTerminalSidebarSections(
      [{ id: "g1", name: "Work", order: 0, color: "none" }],
      ["g1"],
      [tabA, tabB],
      shells,
      tabA.id,
      tabA.panes[0].id,
      new Map(),
    );

    expect(sections.map((section) => section.kind)).toEqual([
      "group-header",
      "ungrouped-header",
      "entry",
    ]);
    expect(sections[0]).toMatchObject({ kind: "group-header", collapsed: true, tabCount: 1 });
    expect(sections[2]).toMatchObject({ kind: "entry", entry: { tabId: "tab-b" } });
  });

  it("shows flat entries when no groups exist", () => {
    const tab = terminalTab({ id: "tab-a" });
    const sections = buildTerminalSidebarSections([], [], [tab], shells, tab.id, tab.panes[0].id, new Map());
    expect(sections).toEqual([{ kind: "entry", entry: expect.objectContaining({ tabId: "tab-a" }) }]);
  });

  // ponytail: v1 radar is visual-only — do not auto-reorder by attention (avoids jumpiness).
  it("keeps user tab order when attention differs across entries", () => {
    const quiet = terminalTab({ id: "tab-quiet", title: "Quiet" });
    const blocked = terminalTab({ id: "tab-blocked", title: "Blocked" });
    blocked.panes[0].activeAgentId = "claude";
    blocked.panes[0].agentStatus = "blocked";
    blocked.panes[0].hasUnseenNotification = true;

    const sections = buildTerminalSidebarSections(
      [],
      [],
      [quiet, blocked],
      shells,
      quiet.id,
      quiet.panes[0].id,
      new Map(),
    );
    const entryIds = sections
      .filter((s) => s.kind === "entry")
      .map((s) => (s.kind === "entry" ? s.entry.tabId : ""));
    expect(entryIds).toEqual(["tab-quiet", "tab-blocked"]);
  });

  it("attaches collapsed-group attention summary from contained panes and propagates unresolved scope", () => {
    const groupedTab = terminalTab({ id: "tab-g", title: "Grouped", groupId: "g1", groupScope: "group" });
    groupedTab.panes[0].activeAgentId = "claude";
    groupedTab.panes[0].agentStatus = "needs_approval";
    groupedTab.panes[0].agentStatusSeen = false;
    groupedTab.panes[0].agentStatusReason = "Command approval required";

    const unresolvedTab = terminalTab({ id: "tab-u", title: "Unresolved", groupId: null, groupScope: "unresolved" });

    const sections = buildTerminalSidebarSections(
      [{ id: "g1", name: "Work", order: 0, color: "blue" }],
      ["g1"],
      [groupedTab, unresolvedTab],
      shells,
      unresolvedTab.id,
      unresolvedTab.panes[0].id,
      new Map(),
    );

    const header = sections[0];
    expect(header).toMatchObject({
      kind: "group-header",
      groupId: "g1",
      collapsed: true,
      color: "blue",
      attention: {
        level: "needs_approval",
        urgentCount: 1,
        label: "1 needs approval",
      },
    });

    const categories = groupTerminalSidebarSections(sections);
    expect(categories[0]).toMatchObject({
      kind: "group",
      attention: { level: "needs_approval", urgentCount: 1, needsApprovalCount: 1 },
    });
    expect(categories[1]).toMatchObject({
      kind: "isolated",
      showHeader: true,
      tabCount: 1,
      entries: [expect.objectContaining({ tabId: "tab-u", groupId: null, groupScope: "unresolved" })],
    });
  });

  it("renders a dedicated Isolated section even with zero groups and separates it from Ungrouped (R1-14)", () => {
    const publicTab = terminalTab({ id: "tab-public", title: "Public", groupId: null, groupScope: "ungrouped" });
    const isolatedA = terminalTab({ id: "tab-iso-a", title: "Iso A", groupId: null, groupScope: "unresolved" });
    const isolatedDangling = terminalTab({ id: "tab-iso-b", title: "Iso B", groupId: "deleted-group" });

    const sections = buildTerminalSidebarSections(
      [],
      [],
      [publicTab, isolatedA, isolatedDangling],
      shells,
      publicTab.id,
      publicTab.panes[0].id,
      new Map(),
    );

    expect(sections.map((s) => s.kind)).toEqual([
      "ungrouped-header",
      "entry",
      "isolated-header",
      "entry",
      "entry",
    ]);
    const categories = groupTerminalSidebarSections(sections);
    expect(categories).toEqual([
      {
        kind: "ungrouped",
        showHeader: true,
        tabCount: 1,
        entries: [expect.objectContaining({ tabId: "tab-public", groupScope: "ungrouped" })],
      },
      {
        kind: "isolated",
        showHeader: true,
        tabCount: 2,
        entries: [
          expect.objectContaining({ tabId: "tab-iso-a", groupId: null, groupScope: "unresolved" }),
          expect.objectContaining({ tabId: "tab-iso-b", groupId: null, groupScope: "unresolved" }),
        ],
      },
    ]);
  });

  it("preserves distinct split-pane identities, order, and agent statuses across Grouped, Ungrouped, and Isolated sections (R2-06)", () => {
    function splitTab(
      id: string,
      groupId: string | null,
      groupScope: WorkspaceTerminalTab["groupScope"],
    ): WorkspaceTerminalTab {
      const base = terminalTab({ id, title: id, groupId, groupScope, split: "horizontal" });
      base.panes = [
        {
          ...base.panes[0]!,
          id: `${id}-pane-1`,
          sessionId: `${id}-sess-1`,
          activeAgentId: "codex",
          agentStatus: "needs_approval",
          agentStatusSeen: false,
        },
        {
          ...base.panes[0]!,
          id: `${id}-pane-2`,
          sessionId: `${id}-sess-2`,
          activeAgentId: "claude",
          agentStatus: "working",
          agentStatusSeen: true,
        },
      ];
      return base;
    }

    const grouped = splitTab("tab-g", "g1", "group");
    const ungrouped = splitTab("tab-u", null, "ungrouped");
    const isolated = splitTab("tab-i", null, "unresolved");

    const sections = buildTerminalSidebarSections(
      [{ id: "g1", name: "Work", order: 0, color: "blue" }],
      [],
      [grouped, ungrouped, isolated],
      shells,
      grouped.id,
      grouped.panes[0]!.id,
      new Map(),
    );

    const categories = groupTerminalSidebarSections(sections);
    expect(categories.map((c) => c.kind)).toEqual(["group", "ungrouped", "isolated"]);
    for (const [idx, prefix] of [
      [0, "tab-g"],
      [1, "tab-u"],
      [2, "tab-i"],
    ] as const) {
      const entries = categories[idx]!.entries;
      expect(entries.map((e) => [e.paneId, e.splitIndex, e.agentStatus])).toEqual([
        [`${prefix}-pane-1`, 1, "needs_approval"],
        [`${prefix}-pane-2`, 2, "working"],
      ]);
      expect(new Set(entries.map((e) => e.entryId)).size).toBe(2);
    }
  });

  it("scales linearly without per-group whole-group rescans while keeping duplicate/malformed IDs fail-closed (R2-07)", () => {
    const groupCount = 100;
    const rawGroups = Array.from({ length: groupCount }, (_, i) => ({
      id: `g-${i}`,
      name: `Group ${i}`,
      order: i,
      color: "none" as const,
    }));
    // Add a duplicate ID pair to verify fail-closed isolation still holds in single-pass mode.
    rawGroups.push(
      { id: "dup-id", name: "Dup A", order: groupCount, color: "none" },
      { id: "dup-id", name: "Dup B", order: groupCount + 1, color: "none" },
    );

    let elementReads = 0;
    const trackedGroups = new Proxy(rawGroups, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const tabs: WorkspaceTerminalTab[] = [
      ...Array.from({ length: groupCount }, (_, i) =>
        terminalTab({ id: `t-${i}`, title: `T${i}`, groupId: `g-${i}`, groupScope: "group" }),
      ),
      terminalTab({ id: "t-dup", title: "DupTab", groupId: "dup-id", groupScope: "group" }),
    ];

    const sections = buildTerminalSidebarSections(
      trackedGroups,
      [],
      tabs,
      shells,
      "t-0",
      "pane-1",
      new Map(),
    );

    // O(G) reads (collectUnambiguousGroupIds + validGroups filter), never O(G^2).
    expect(elementReads).toBeLessThanOrEqual(rawGroups.length * 3);

    const categories = groupTerminalSidebarSections(sections);
    const isolated = categories.find((c) => c.kind === "isolated");
    expect(isolated?.entries.map((e) => e.tabId)).toEqual(["t-dup"]);
    expect(categories.filter((c) => c.kind === "group")).toHaveLength(groupCount);
  });
});

describe("groupTerminalSidebarSections", () => {
  it("groups headers with their entries and ungrouped sections", () => {
    const tabA = terminalTab({ id: "tab-a", title: "A", groupId: "g1" });
    const tabB = terminalTab({ id: "tab-b", title: "B", groupId: null });
    const sections = buildTerminalSidebarSections(
      [{ id: "g1", name: "Work", order: 0, color: "none" }],
      [],
      [tabA, tabB],
      shells,
      tabA.id,
      tabA.panes[0].id,
      new Map(),
    );

    const categories = groupTerminalSidebarSections(sections);

    expect(categories).toHaveLength(2);
    expect(categories[0]).toMatchObject({
      kind: "group",
      groupId: "g1",
      name: "Work",
      collapsed: false,
      entries: [expect.objectContaining({ tabId: "tab-a" })],
    });
    expect(categories[1]).toMatchObject({
      kind: "ungrouped",
      showHeader: true,
      tabCount: 1,
      entries: [expect.objectContaining({ tabId: "tab-b" })],
    });
  });

  it("keeps collapsed groups as header-only categories", () => {
    const tabA = terminalTab({ id: "tab-a", groupId: "g1" });
    const sections = buildTerminalSidebarSections(
      [{ id: "g1", name: "Work", order: 0, color: "none" }],
      ["g1"],
      [tabA],
      shells,
      tabA.id,
      tabA.panes[0].id,
      new Map(),
    );

    const categories = groupTerminalSidebarSections(sections);

    expect(categories).toEqual([
      {
        kind: "group",
        groupId: "g1",
        name: "Work",
        tabCount: 1,
        collapsed: true,
        color: "none",
        entries: [],
      },
    ]);
  });

  it("wraps flat entries in a single ungrouped category without header", () => {
    const tab = terminalTab({ id: "tab-a" });
    const sections = buildTerminalSidebarSections([], [], [tab], shells, tab.id, tab.panes[0].id, new Map());
    const categories = groupTerminalSidebarSections(sections);

    expect(categories).toEqual([
      {
        kind: "ungrouped",
        showHeader: false,
        entries: [expect.objectContaining({ tabId: "tab-a" })],
      },
    ]);
  });
});

function sidebarEntry(overrides: Partial<TerminalSidebarEntry> = {}): TerminalSidebarEntry {
  return {
    entryId: "tab-1:pane-1",
    tabId: "tab-1",
    paneId: "pane-1",
    title: "oterm",
    subtitle: "PowerShell · C:\\Users\\Filip\\desktop\\oterm",
    splitIndex: null,
    shellId: "pwsh",
    shellLabel: "PowerShell",
    cwd: "C:\\Users\\Filip\\desktop\\oterm",
    sessionId: null,
    activeAgentId: null,
    tabTitle: "Terminal",
    renameDefault: "oterm",
    tabColor: "none",
    gitBranch: "main",
    gitIsRepo: true,
    gitRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    gitMainRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    gitIsWorktree: false,
    gitChangedFiles: 0,
    gitAdditions: 0,
    gitDeletions: 0,
    isActive: true,
    hasUnseenNotification: false,
    agentStatus: "idle",
    agentStatusSeen: true,
    canMoveUp: false,
    canMoveDown: false,
    entriesBelowCount: 0,
    canCloseOthers: false,
    terminalTabIndex: 0,
    isFirstPaneOfTab: true,
    groupId: null,
    ...overrides,
  };
}

describe("sidebarEntries helpers", () => {
  it("computes pathClusterKey using mainRepoRoot, repoRoot, then cwd", () => {
    expect(pathClusterKey(sidebarEntry())).toBe("c:/users/filip/desktop/oterm");
    expect(
      pathClusterKey(
        sidebarEntry({
          gitMainRepoRoot: "C:\\BoundCore-PS",
          gitRepoRoot: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
          cwd: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
        }),
      ),
    ).toBe("c:/boundcore-ps");
  });

  it("computes worktreeClusterKey using repoRoot, then cwd", () => {
    expect(
      worktreeClusterKey(
        sidebarEntry({
          gitMainRepoRoot: "C:\\BoundCore-PS",
          gitRepoRoot: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
          cwd: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
        }),
      ),
    ).toBe("c:/boundcore-ps/.worktrees/dps-simc");
  });

  it("returns null for empty or ~ paths", () => {
    expect(
      pathClusterKey(sidebarEntry({ cwd: "~", gitRepoRoot: null, gitMainRepoRoot: null })),
    ).toBeNull();
    expect(
      pathClusterKey(sidebarEntry({ cwd: "", gitRepoRoot: null, gitMainRepoRoot: null })),
    ).toBeNull();
  });
});

describe("nestEntriesByPath", () => {
  it("clusters 2+ entries with the same repo root into a TerminalRepoCluster; leaves singles flat", () => {
    const a = sidebarEntry({
      entryId: "a:p",
      tabId: "a",
      paneId: "p",
      gitRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
      gitMainRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    });
    const b = sidebarEntry({
      entryId: "b:p",
      tabId: "b",
      paneId: "p",
      gitRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
      gitMainRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    });
    const alone = sidebarEntry({
      entryId: "c:p",
      tabId: "c",
      paneId: "p",
      cwd: "C:\\other\\repo",
      gitRepoRoot: "C:\\other\\repo",
      gitMainRepoRoot: "C:\\other\\repo",
      title: "repo",
    });

    const items = nestEntriesByPath([a, alone, b]);
    expect(items).toHaveLength(2);
    expect(isRepoCluster(items[0]!)).toBe(true);
    if (isRepoCluster(items[0]!)) {
      expect(items[0].label).toBe("oterm");
      expect(items[0].totalCount).toBe(2);
      expect((items[0].items as TerminalSidebarEntry[]).map((e) => e.tabId)).toEqual(["a", "b"]);
    }
    expect(isRepoCluster(items[1]!)).toBe(false);
    expect((items[1] as TerminalSidebarEntry).tabId).toBe("c");
  });

  it("creates global repo header with nested worktree cluster when worktree has 2+ entries", () => {
    const wtA = sidebarEntry({
      entryId: "wt1:p",
      tabId: "wt1",
      paneId: "p",
      gitMainRepoRoot: "C:\\BoundCore-PS",
      gitRepoRoot: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
      cwd: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
    });
    const wtB = sidebarEntry({
      entryId: "wt2:p",
      tabId: "wt2",
      paneId: "p",
      gitMainRepoRoot: "C:\\BoundCore-PS",
      gitRepoRoot: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
      cwd: "C:\\BoundCore-PS\\.worktrees\\dps-simc",
    });
    const mainSolo = sidebarEntry({
      entryId: "main:p",
      tabId: "main",
      paneId: "p",
      gitMainRepoRoot: "C:\\BoundCore-PS",
      gitRepoRoot: "C:\\BoundCore-PS",
      cwd: "C:\\BoundCore-PS",
    });

    const items = nestEntriesByPath([wtA, wtB, mainSolo]);
    expect(items).toHaveLength(1);
    expect(isRepoCluster(items[0]!)).toBe(true);
    if (isRepoCluster(items[0]!)) {
      expect(items[0].label).toBe("BoundCore-PS");
      expect(items[0].totalCount).toBe(3);
      expect(items[0].items).toHaveLength(2);

      const subCluster = items[0].items[0]!;
      expect(isWorktreeCluster(subCluster)).toBe(true);
      if (isWorktreeCluster(subCluster)) {
        expect(subCluster.label).toBe("dps-simc");
        expect(subCluster.entries.map((e) => e.tabId)).toEqual(["wt1", "wt2"]);
      }

      const soloLeaf = items[0].items[1]!;
      expect(isWorktreeCluster(soloLeaf)).toBe(false);
      expect((soloLeaf as TerminalSidebarEntry).tabId).toBe("main");
    }
  });

  it.each([0, 2])("keeps a single-entry worktree grouped with %i sibling terminals", (siblingCount) => {
    const mainRepoRoot = "C:\\CleanQuoteCore";
    const worktreePath = `${mainRepoRoot}\\.worktree\\cq-1558`;
    const solo = sidebarEntry({
      gitMainRepoRoot: mainRepoRoot,
      gitRepoRoot: worktreePath,
      cwd: worktreePath,
      gitIsWorktree: true,
    });
    const siblingPath = `${mainRepoRoot}\\.worktree\\cq-1551`;
    const siblings = Array.from({ length: siblingCount }, (_, index) => ({
      ...solo,
      entryId: `sibling-${index}:pane`,
      tabId: `sibling-${index}`,
      gitRepoRoot: siblingPath,
      cwd: siblingPath,
    }));

    expect(nestEntriesByPath([...siblings, solo])).toMatchObject([{
      kind: "repo",
      label: "CleanQuoteCore",
      totalCount: siblingCount + 1,
      items: expect.arrayContaining([{
        kind: "worktree",
        worktreeKey: "c:/cleanquotecore/.worktree/cq-1558",
        label: "cq-1558",
        path: worktreePath,
        entries: [solo],
      }]),
    }]);
  });

  it("clusters by cwd when git repo info is missing", () => {
    const a = sidebarEntry({
      entryId: "a:p",
      tabId: "a",
      paneId: "p",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
    });
    const b = sidebarEntry({
      entryId: "b:p",
      tabId: "b",
      paneId: "p",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
    });
    const items = nestEntriesByPath([a, b]);
    expect(items).toHaveLength(1);
    expect(isRepoCluster(items[0]!)).toBe(true);
    if (isRepoCluster(items[0]!)) {
      expect(items[0].repoKey).toBe("c:/users/filip/desktop/oterm");
      expect(items[0].totalCount).toBe(2);
    }
  });

  it("does not cluster different repo roots", () => {
    const a = sidebarEntry({
      entryId: "a:p",
      tabId: "a",
      gitRepoRoot: "C:\\repo-a",
      gitMainRepoRoot: "C:\\repo-a",
      cwd: "C:\\repo-a",
    });
    const b = sidebarEntry({
      entryId: "b:p",
      tabId: "b",
      gitRepoRoot: "C:\\repo-b",
      gitMainRepoRoot: "C:\\repo-b",
      cwd: "C:\\repo-b",
    });
    const items = nestEntriesByPath([a, b]);
    expect(items.every((item) => !isRepoCluster(item))).toBe(true);
  });

  it("nests repo clusters inside a named group category's entries", () => {
    const a = sidebarEntry({
      entryId: "a:p",
      tabId: "a",
      groupId: "g1",
      gitRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
      gitMainRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    });
    const b = sidebarEntry({
      entryId: "b:p",
      tabId: "b",
      groupId: "g1",
      gitRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
      gitMainRepoRoot: "C:\\Users\\Filip\\desktop\\oterm",
    });
    const categories = groupTerminalSidebarSections([
      {
        kind: "group-header",
        groupId: "g1",
        name: "Work",
        tabCount: 2,
        collapsed: false,
        color: "none",
      },
      { kind: "entry", entry: a },
      { kind: "entry", entry: b },
    ]);
    const items = nestEntriesByPath(categories[0]!.entries);
    expect(items).toHaveLength(1);
    expect(isRepoCluster(items[0]!)).toBe(true);
  });

  it("preserves order: cluster at first member, unrelated entries interleaved", () => {
    const other = sidebarEntry({
      entryId: "x:p",
      tabId: "x",
      cwd: "C:\\solo",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
      title: "solo",
    });
    const a = sidebarEntry({
      entryId: "a:p",
      tabId: "a",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
    });
    const mid = sidebarEntry({
      entryId: "y:p",
      tabId: "y",
      cwd: "C:\\mid",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
      title: "mid",
    });
    const b = sidebarEntry({
      entryId: "b:p",
      tabId: "b",
      gitRepoRoot: null,
      gitMainRepoRoot: null,
    });

    const items = nestEntriesByPath([other, a, mid, b]);
    expect(
      items.map((item) =>
        isRepoCluster(item) ? `repo:${item.label}` : (item as TerminalSidebarEntry).tabId,
      ),
    ).toEqual(["x", "repo:oterm", "y"]);
  });
});
