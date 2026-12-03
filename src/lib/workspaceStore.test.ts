import { describe, expect, it } from "vitest";
import { useWorkspace } from "../composables/useWorkspace";
import type { PersistedTerminalWorkspaceV1, PersistedTerminalWorkspaceV2 } from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import { parsePersistedTerminalWorkspace } from "./workspaceStore";

describe("parsePersistedTerminalWorkspace", () => {
  it("returns null for invalid json shape", () => {
    expect(parsePersistedTerminalWorkspace(null)).toBeNull();
    expect(parsePersistedTerminalWorkspace({ version: 2, tabs: [] })).toBeNull();
    expect(parsePersistedTerminalWorkspace({ version: 1, tabs: [] })).toBeNull();
  });

  it("upgrades v1 snapshots to v2", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 1,
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Build",
          color: "green",
          split: "none",
          panes: [{ shellId: "powershell", cwd: "C:\\repo", customTitle: null, sshEndpointId: null }],
        },
      ],
    });
    expect(parsed).toEqual({
      version: 2,
      groups: [],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Build",
          color: "green",
          split: "none",
          groupId: null,
          panes: [{ shellId: "powershell", cwd: "C:\\repo", customTitle: null, sshEndpointId: null }],
        },
      ],
    });
  });

  it("parses a valid v2 snapshot with groups", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [{ id: "g1", name: "Work", order: 0 }],
      collapsedGroupIds: ["g1"],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Build",
          color: "green",
          split: "none",
          groupId: "g1",
          panes: [{ shellId: "powershell", cwd: "C:\\repo", customTitle: null, sshEndpointId: null }],
        },
      ],
    });
    expect(parsed?.version).toBe(2);
    expect(parsed?.groups).toEqual([{ id: "g1", name: "Work", order: 0, color: "none" }]);
    expect(parsed?.collapsedGroupIds).toEqual(["g1"]);
    expect(parsed?.tabs[0]?.groupId).toBe("g1");
  });

  it("clamps active indices to valid ranges", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [],
      collapsedGroupIds: [],
      activeTabIndex: 9,
      activePaneIndex: 4,
      tabs: [
        {
          title: "A",
          color: "none",
          split: "horizontal",
          groupId: null,
          panes: [
            { shellId: "cmd", cwd: "~", customTitle: null },
            { shellId: "powershell", cwd: "C:\\a", customTitle: "left" },
          ],
        },
        {
          title: "B",
          color: "blue",
          split: "none",
          groupId: null,
          panes: [{ shellId: "cmd", cwd: "C:\\b", customTitle: null }],
        },
      ],
    });
    expect(parsed?.activeTabIndex).toBe(1);
    expect(parsed?.activePaneIndex).toBe(0);
  });

  it("drops invalid tabs and panes", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        { title: "Bad", color: "neon", split: "none", groupId: null, panes: [] },
        {
          title: "Good",
          color: "yellow",
          split: "none",
          groupId: null,
          panes: [{ shellId: "", cwd: "C:\\ok", customTitle: null }],
        },
        {
          title: "Also good",
          color: "purple",
          split: "none",
          groupId: null,
          panes: [{ shellId: "cmd", cwd: "C:\\ok", customTitle: null }],
        },
      ],
    });
    expect(parsed?.tabs).toHaveLength(1);
    expect(parsed?.tabs[0].title).toBe("Also good");
  });

  it("quarantines dangling group references as unresolved instead of normalizing to public ungrouped", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [{ id: "g1", name: "Work", order: 0 }],
      collapsedGroupIds: ["missing", "g1"],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "A",
          color: "none",
          split: "none",
          groupId: "missing",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
      ],
    });
    expect(parsed?.tabs[0]?.groupId).toBeNull();
    expect(parsed?.tabs[0]?.groupScope).toBe("unresolved");
    expect(parsed?.collapsedGroupIds).toEqual(["g1"]);
  });

  it("quarantines malformed groupId, unknown groupScope, and duplicate persisted group IDs as unresolved", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [
        { id: "dup", name: "Alpha", order: 0 },
        { id: "dup", name: "Beta", order: 1 },
        { id: "valid", name: "Gamma", order: 2 },
      ],
      collapsedGroupIds: ["dup", "valid"],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Collided",
          color: "none",
          split: "none",
          groupId: "dup",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "MalformedEmpty",
          color: "none",
          split: "none",
          groupId: "   ",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "MalformedNumber",
          color: "none",
          split: "none",
          groupId: 123,
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "UnknownScope",
          color: "none",
          split: "none",
          groupId: null,
          groupScope: "mystery",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "ContradictoryScope",
          color: "none",
          split: "none",
          groupId: "valid",
          groupScope: "ungrouped",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "ValidGrouped",
          color: "none",
          split: "none",
          groupId: "valid",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "ValidUngrouped",
          color: "none",
          split: "none",
          groupId: null,
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
      ],
    });

    expect(parsed).not.toBeNull();
    // Duplicate group IDs are re-keyed to unique non-colliding IDs
    const groupIds = parsed!.groups.map((g) => g.id);
    expect(new Set(groupIds).size).toBe(3);
    expect(groupIds).not.toContain("dup");
    expect(parsed!.collapsedGroupIds).toEqual(["valid"]);

    // All ambiguous / malformed / contradictory tabs fail closed as unresolved
    expect(parsed!.tabs[0]).toMatchObject({ title: "Collided", groupId: null, groupScope: "unresolved" });
    expect(parsed!.tabs[1]).toMatchObject({ title: "MalformedEmpty", groupId: null, groupScope: "unresolved" });
    expect(parsed!.tabs[2]).toMatchObject({ title: "MalformedNumber", groupId: null, groupScope: "unresolved" });
    expect(parsed!.tabs[3]).toMatchObject({ title: "UnknownScope", groupId: null, groupScope: "unresolved" });
    expect(parsed!.tabs[4]).toMatchObject({ title: "ContradictoryScope", groupId: null, groupScope: "unresolved" });

    // Valid older grouped and ungrouped tabs still work normally
    expect(parsed!.tabs[5]).toMatchObject({ title: "ValidGrouped", groupId: "valid" });
    expect(parsed!.tabs[5]?.groupScope).toBeUndefined();
    expect(parsed!.tabs[6]).toMatchObject({ title: "ValidUngrouped", groupId: null });
    expect(parsed!.tabs[6]?.groupScope).toBeUndefined();
  });

  it("preserves vertical splits in parsePersistedTerminalWorkspace", () => {
    const parsed = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [{ id: "g1", name: "Work", order: 0 }],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 1,
      tabs: [
        {
          title: "Vertical",
          color: "blue",
          split: "vertical",
          groupId: "g1",
          panes: [
            { shellId: "cmd", cwd: "C:\\a", customTitle: null },
            { shellId: "cmd", cwd: "C:\\b", customTitle: null },
          ],
        },
      ],
    });
    expect(parsed?.tabs[0]?.split).toBe("vertical");
    expect(parsed?.tabs[0]?.groupId).toBe("g1");
    expect(parsed?.tabs[0]?.panes).toHaveLength(2);
    expect(parsed?.activePaneIndex).toBe(1);
  });
});

describe("terminal workspace serialize/hydrate", () => {
  function setupWorkspace() {
    return useWorkspace(() => "powershell");
  }

  it("round-trips a single terminal tab", () => {
    const ws = setupWorkspace();
    ws.createTab("cmd", "C:\\repo");
    ws.setTabTitle(ws.tabs.value[0].id, "Build");
    ws.setTabColor(ws.tabs.value[0].id, "green");

    const snapshot = ws.serializeTerminalWorkspace();
    expect(snapshot).toEqual({
      version: 2,
      groups: [],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Build",
          color: "green",
          split: "none",
          groupId: null,
          panes: [{ shellId: "cmd", cwd: "C:\\repo", customTitle: null, sshEndpointId: null }],
        },
      ],
    });

    const restored = ws.hydrateTerminalWorkspace(snapshot!, (id) => id);
    expect(restored.tabs).toHaveLength(1);
    const restoredTab = restored.tabs[0];
    expect(isTerminalTab(restoredTab)).toBe(true);
    if (!isTerminalTab(restoredTab)) return;
    expect(restoredTab.title).toBe("Build");
    expect(restoredTab.panes[0].shellId).toBe("cmd");
    expect(restoredTab.panes[0].cwd).toBe("C:\\repo");
    expect(restored.activeTabId).toBe(restoredTab.id);
    expect(restored.activePaneId).toBe(restoredTab.panes[0].id);
  });

  it("preserves tab order and split panes with active selection", () => {
    const ws = setupWorkspace();
    ws.createTab("cmd", "C:\\one");
    ws.createTab("powershell", "C:\\two");
    ws.selectTab(ws.tabs.value[1].id);
    ws.splitActiveTabHorizontal("powershell");

    const tab = ws.tabs.value[1];
    if (!isTerminalTab(tab)) throw new Error("expected terminal tab");
    const secondPaneId = tab.panes[1]?.id;
    if (!secondPaneId) throw new Error("expected split pane");
    ws.selectPane(secondPaneId);

    const snapshot = ws.serializeTerminalWorkspace();
    expect(snapshot?.tabs).toHaveLength(2);
    expect(snapshot?.activeTabIndex).toBe(1);
    expect(snapshot?.activePaneIndex).toBe(1);
    expect(snapshot?.tabs[1].split).toBe("horizontal");
    expect(snapshot?.tabs[1].panes).toHaveLength(2);

    const restored = ws.hydrateTerminalWorkspace(snapshot as PersistedTerminalWorkspaceV2, (id) => id);
    const restoredTab = restored.tabs[1];
    if (!isTerminalTab(restoredTab)) throw new Error("expected terminal tab");
    expect(restoredTab.split).toBe("horizontal");
    expect(restoredTab.panes).toHaveLength(2);
    expect(restored.activePaneId).toBe(restoredTab.panes[1].id);
  });

  it("preserves groups, collapsed state, and tab group assignments", () => {
    const ws = setupWorkspace();
    const t1 = ws.createTab("cmd", "C:\\one");
    ws.createTab("cmd", "C:\\two");
    const group = ws.createGroup("Work");
    ws.setTabGroup(t1.id, group.id);
    ws.toggleGroupCollapsed(group.id);

    const snapshot = ws.serializeTerminalWorkspace();
    expect(snapshot?.groups).toEqual([{ id: group.id, name: "Work", order: group.order, color: "none" }]);
    expect(snapshot?.collapsedGroupIds).toEqual([group.id]);
    expect(snapshot?.tabs.find((tab) => tab.groupId === group.id)?.title).toBeTruthy();
    expect(snapshot?.tabs.some((tab) => tab.groupId === null)).toBe(true);

    const restored = ws.hydrateTerminalWorkspace(snapshot!, (id) => id);
    expect(restored.terminalGroups).toHaveLength(1);
    expect(restored.collapsedGroupIds).toEqual([group.id]);
    const grouped = restored.tabs.filter(isTerminalTab).filter((tab) => tab.groupId === group.id);
    expect(grouped).toHaveLength(1);
  });

  it("preserves last active terminal when a non-terminal tab is focused", () => {
    const ws = setupWorkspace();
    ws.createTab("cmd", "C:\\one");
    ws.createTab("powershell", "C:\\two");
    ws.selectTab(ws.tabs.value[1].id);
    ws.openSettingsTab();

    const snapshot = ws.serializeTerminalWorkspace();
    expect(snapshot?.activeTabIndex).toBe(1);
    expect(snapshot?.activePaneIndex).toBe(0);
  });

  it("returns null snapshot when no terminal tabs remain", () => {
    const ws = setupWorkspace();
    ws.createTab("cmd", "C:\\one");
    ws.openSettingsTab();
    ws.closeTab(ws.tabs.value[0].id);

    expect(ws.serializeTerminalWorkspace()).toBeNull();
  });

  it("falls back to default shell when hydrating unknown shell ids", () => {
    const ws = setupWorkspace();
    const snapshot: PersistedTerminalWorkspaceV2 = {
      version: 2,
      groups: [],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Terminal",
          color: "none",
          split: "none",
          groupId: null,
          panes: [{ shellId: "missing-shell", cwd: "~", customTitle: null }],
        },
      ],
    };

    const restored = ws.hydrateTerminalWorkspace(snapshot, (id) =>
      id === "missing-shell" ? "powershell" : id,
    );
    const restoredTab = restored.tabs[0];
    if (!isTerminalTab(restoredTab)) throw new Error("expected terminal tab");
    expect(restoredTab.panes[0].shellId).toBe("powershell");
  });

  it("upgrades v1 hydrate input through parser-backed snapshot", () => {
    const ws = setupWorkspace();
    const snapshot: PersistedTerminalWorkspaceV1 = {
      version: 1,
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Terminal",
          color: "none",
          split: "none",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
      ],
    };
    const upgraded = parsePersistedTerminalWorkspace(snapshot);
    if (!upgraded) throw new Error("expected upgraded snapshot");
    const restored = ws.hydrateTerminalWorkspace(upgraded, (id) => id);
    expect(restored.terminalGroups).toEqual([]);
    expect(restored.tabs).toHaveLength(1);
  });

  it("preserves unresolved membership across hydrate -> serialize round-trip and avoids group ID collisions", () => {
    const ws = setupWorkspace();
    const snapshot = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [
        { id: "group-1", name: "Persisted One", order: 0 },
        { id: "group-2", name: "Persisted Two", order: 1 },
      ],
      collapsedGroupIds: [],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "Dangling",
          color: "none",
          split: "none",
          groupId: "group-missing",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "Valid",
          color: "none",
          split: "none",
          groupId: "group-1",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
      ],
    });
    expect(snapshot).not.toBeNull();

    const hydrated = ws.hydrateTerminalWorkspace(snapshot!, (id) => id);
    ws.tabs.value = hydrated.tabs;
    ws.activeTabId.value = hydrated.activeTabId;
    ws.activePaneId.value = hydrated.activePaneId;
    const danglingTab = hydrated.tabs[0];
    expect(isTerminalTab(danglingTab) && danglingTab.groupScope).toBe("unresolved");
    expect(isTerminalTab(danglingTab) && danglingTab.groupId).toBeNull();

    // Creating a new group MUST NOT collide with persisted group-1 / group-2 IDs
    const created = ws.createGroup("Fresh");
    expect(created.id).not.toBe("group-1");
    expect(created.id).not.toBe("group-2");
    expect(new Set(ws.terminalGroups.value.map((g) => g.id)).size).toBe(3);

    // Re-serializing preserves unresolved scope without promoting to public ungrouped
    const reserialized = ws.serializeTerminalWorkspace();
    expect(reserialized?.tabs[0]?.groupId).toBeNull();
    expect(reserialized?.tabs[0]?.groupScope).toBe("unresolved");
    expect(reserialized?.tabs[1]?.groupId).toBe("group-1");
  });

  it("round-trips private groups with literal 'ungrouped', 'isolated', and 'null' IDs without colliding with public or unresolved scopes", () => {
    const ws = setupWorkspace();
    const snapshot = parsePersistedTerminalWorkspace({
      version: 2,
      groups: [
        { id: "ungrouped", name: "Private Ungrouped", order: 0 },
        { id: "isolated", name: "Private Isolated", order: 1 },
        { id: "null", name: "Private Null", order: 2 },
      ],
      collapsedGroupIds: ["isolated"],
      activeTabIndex: 0,
      activePaneIndex: 0,
      tabs: [
        {
          title: "InPrivateUngrouped",
          color: "none",
          split: "none",
          groupId: "ungrouped",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "InPrivateIsolated",
          color: "none",
          split: "none",
          groupId: "isolated",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "InPrivateNull",
          color: "none",
          split: "none",
          groupId: "null",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "PublicUngrouped",
          color: "none",
          split: "none",
          groupId: null,
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
        {
          title: "CorruptDangling",
          color: "none",
          split: "none",
          groupId: "missing-group",
          panes: [{ shellId: "cmd", cwd: "~", customTitle: null }],
        },
      ],
    });
    expect(snapshot).not.toBeNull();

    const hydrated = ws.hydrateTerminalWorkspace(snapshot!, (id) => id);
    ws.tabs.value = hydrated.tabs;
    ws.activeTabId.value = hydrated.activeTabId;
    ws.activePaneId.value = hydrated.activePaneId;

    const termTabs = hydrated.tabs.filter(isTerminalTab);
    expect(termTabs.map((t) => [t.title, t.groupId, t.groupScope])).toEqual([
      ["InPrivateUngrouped", "ungrouped", "group"],
      ["InPrivateIsolated", "isolated", "group"],
      ["InPrivateNull", "null", "group"],
      ["PublicUngrouped", null, "ungrouped"],
      ["CorruptDangling", null, "unresolved"],
    ]);

    // Explicit move from private literal "ungrouped" to public Ungrouped (null) and vice versa
    ws.moveTabToGroup(termTabs[0]!.id, null);
    expect(termTabs[0]!.groupId).toBeNull();
    expect(termTabs[0]!.groupScope).toBe("ungrouped");
    ws.moveTabToGroup(termTabs[3]!.id, "isolated");
    expect(termTabs[3]!.groupId).toBe("isolated");
    expect(termTabs[3]!.groupScope).toBe("group");

    // Moving to an unknown group fails closed and leaves existing membership untouched
    ws.moveTabToGroup(termTabs[1]!.id, "unknown-group");
    expect(termTabs[1]!.groupId).toBe("isolated");
    expect(termTabs[1]!.groupScope).toBe("group");

    // Re-serialize preserves all literal private IDs and unresolved scope distinctly
    const reserialized = ws.serializeTerminalWorkspace();
    expect(reserialized?.groups.map((g) => g.id)).toEqual(["ungrouped", "isolated", "null"]);
    expect(reserialized?.collapsedGroupIds).toEqual(["isolated"]);
    expect(reserialized?.tabs.find((t) => t.title === "InPrivateIsolated")?.groupId).toBe("isolated");
    expect(reserialized?.tabs.find((t) => t.title === "InPrivateNull")?.groupId).toBe("null");
    expect(reserialized?.tabs.find((t) => t.title === "PublicUngrouped")?.groupId).toBe("isolated");
    expect(reserialized?.tabs.find((t) => t.title === "InPrivateUngrouped")?.groupId).toBeNull();
    expect(reserialized?.tabs.find((t) => t.title === "CorruptDangling")).toMatchObject({
      groupId: null,
      groupScope: "unresolved",
    });
  });
});
