import { describe, expect, it } from "vitest";
import { useWorkspace } from "./useWorkspace";
import { isTerminalTab } from "../types/terminal";

function terminalTabIds(ws: ReturnType<typeof useWorkspace>) {
  return ws.tabs.value.filter(isTerminalTab).map((tab) => tab.id);
}

describe("splitActiveTabVertical", () => {
  it("persists vertical split through serialize/hydrate", () => {
    const ws = useWorkspace(() => "powershell");
    ws.createTab("powershell", "C:\\repo");
    ws.splitActiveTabVertical("powershell");
    const active = ws.activeTerminalTab.value;
    expect(active?.split).toBe("vertical");
    expect(active?.panes).toHaveLength(2);

    const snapshot = ws.serializeTerminalWorkspace();
    expect(snapshot?.tabs[0]?.split).toBe("vertical");

    const hydrated = ws.hydrateTerminalWorkspace(snapshot!, (id) => id);
    const tab = hydrated.tabs.find(isTerminalTab);
    expect(tab?.split).toBe("vertical");
    expect(tab?.panes).toHaveLength(2);
  });
});

describe("reorderTerminalTab", () => {
  function setup() {
    return useWorkspace(() => "powershell");
  }

  it("reorders terminal tabs while preserving feature tab positions", () => {
    const ws = setup();
    const t1 = ws.createTab("cmd", "C:\\one");
    const t2 = ws.createTab("cmd", "C:\\two");
    const t3 = ws.createTab("cmd", "C:\\three");
    ws.openSettingsTab();

    expect(ws.tabs.value.map((tab) => (isTerminalTab(tab) ? "terminal" : tab.kind))).toEqual([
      "terminal",
      "terminal",
      "terminal",
      "settings",
    ]);

    ws.reorderTerminalTab(t3.id, 0);

    expect(terminalTabIds(ws)).toEqual([t3.id, t1.id, t2.id]);
    const tabs = ws.tabs.value;
    expect(tabs[tabs.length - 1]?.kind).toBe("settings");
  });

  it("moveTab swaps adjacent terminal tabs only", () => {
    const ws = setup();
    const t1 = ws.createTab("cmd", "C:\\one");
    const t2 = ws.createTab("cmd", "C:\\two");
    ws.openDockerManagerTab();

    ws.moveTab(t2.id, "up");

    expect(terminalTabIds(ws)).toEqual([t2.id, t1.id]);
    expect(ws.tabs.value.some((tab) => tab.kind === "docker")).toBe(true);
  });

  it("moveTab does not move past terminal boundaries", () => {
    const ws = setup();
    const t1 = ws.createTab("cmd", "C:\\one");
    const t2 = ws.createTab("cmd", "C:\\two");

    ws.moveTab(t1.id, "up");
    expect(terminalTabIds(ws)).toEqual([t1.id, t2.id]);

    ws.moveTab(t2.id, "down");
    expect(terminalTabIds(ws)).toEqual([t1.id, t2.id]);
  });

  it("ignores reorder for non-terminal tab ids", () => {
    const ws = setup();
    ws.createTab("cmd", "C:\\one");
    const settings = ws.openSettingsTab();

    ws.reorderTerminalTab(settings.id, 0);

    expect(terminalTabIds(ws)).toHaveLength(1);
    const tabs = ws.tabs.value;
    expect(tabs[tabs.length - 1]?.id).toBe(settings.id);
  });
});

describe("terminal groups", () => {
  function setup() {
    return useWorkspace(() => "powershell");
  }

  it("moves tabs into groups and ungroups on delete", () => {
    const ws = setup();
    const t1 = ws.createTab("cmd", "C:\\one");
    ws.createTab("cmd", "C:\\two");
    ws.createTab("cmd", "C:\\three");
    const group = ws.createGroup("Work");
    ws.moveTabToGroup(t1.id, group.id);
    const moved = ws.tabs.value.find((tab) => tab.id === t1.id);
    expect(isTerminalTab(moved!) && moved.groupId).toBe(group.id);

    ws.deleteGroup(group.id);
    const ungrouped = ws.tabs.value.find((tab) => tab.id === t1.id);
    expect(isTerminalTab(ungrouped!) && ungrouped.groupId).toBeNull();
    expect(ws.terminalGroups.value).toHaveLength(0);
  });

  it("reorders terminal tabs after assigning a shared group", () => {
    const ws = setup();
    const t1 = ws.createTab("cmd", "C:\\one");
    const t2 = ws.createTab("cmd", "C:\\two");
    ws.createTab("cmd", "C:\\three");
    const group = ws.createGroup("Work");
    ws.setTabGroup(t1.id, group.id);
    ws.setTabGroup(t2.id, group.id);

    ws.reorderTerminalTab(t2.id, 0);
    expect(terminalTabIds(ws)).toEqual([t2.id, t1.id, ws.tabs.value.filter(isTerminalTab)[2]!.id]);
  });

  it("preserves group identity across horizontal and vertical splits and fails closed on unknown group assignment", () => {
    const ws = setup();
    const group = ws.createGroup("Backend");
    const t1 = ws.createTab("cmd", "C:\\one", group.id, "group");
    expect(t1.groupId).toBe(group.id);
    expect(t1.groupScope).toBe("group");

    ws.splitActiveTabHorizontal("cmd");
    expect(ws.activeTerminalTab.value?.groupId).toBe(group.id);
    expect(ws.activeTerminalTab.value?.groupScope).toBe("group");

    ws.splitActiveTabVertical("cmd");
    expect(ws.activeTerminalTab.value?.groupId).toBe(group.id);
    expect(ws.activeTerminalTab.value?.groupScope).toBe("group");

    // Assigning a nonexistent group id rejects the invalid move and preserves existing valid group
    ws.setTabGroup(t1.id, "nonexistent-group");
    const preserved = ws.tabs.value.find((tab) => tab.id === t1.id);
    expect(isTerminalTab(preserved!) && preserved.groupId).toBe(group.id);
    expect(isTerminalTab(preserved!) && preserved.groupScope).toBe("group");

    // Creating a tab with an unknown group id fails closed to unresolved (never public ungrouped)
    const dangling = ws.createTab("cmd", "C:\\two", "nonexistent-group", "group");
    expect(dangling.groupId).toBeNull();
    expect(dangling.groupScope).toBe("unresolved");

    // Explicit user move to Ungrouped (null) sets public ungrouped deliberately
    ws.moveTabToGroup(dangling.id, null);
    const moved = ws.tabs.value.find((tab) => tab.id === dangling.id);
    expect(isTerminalTab(moved!) && moved.groupId).toBeNull();
    expect(isTerminalTab(moved!) && moved.groupScope).toBe("ungrouped");
  });

  it("creates background tabs, splits any tab, removes one split pane, and reorders strictly within group scope", () => {
    const ws = setup();
    const g1 = ws.createGroup("Alpha");
    const g2 = ws.createGroup("Beta");
    const a1 = ws.createTab("cmd", "C:\\a1", g1.id, "group");
    const b1 = ws.createTab("cmd", "C:\\b1", g2.id, "group");
    const a2 = ws.createTerminalTab({
      shellId: "cmd",
      cwd: "C:\\a2",
      groupId: g1.id,
      groupScope: "group",
      title: "Worker",
      initialSessionId: "sess-a2",
      activate: false,
    });
    const a3 = ws.createTerminalTab({
      shellId: "cmd",
      cwd: "C:\\a3",
      groupId: g1.id,
      groupScope: "group",
      activate: false,
    });

    // Background tab did not steal focus from b1.
    expect(ws.activeTabId.value).toBe(b1.id);
    expect(a2.title).toBe("Worker");
    expect(a2.panes[0]?.sessionId).toBe("sess-a2");

    // Reordering a3 up within g1 skips over b1 (which is in g2) and leaves b1's slot untouched.
    expect(ws.reorderTerminalTabWithinScope(a3.id, { kind: "direction", direction: "up" })).toBe(1);
    expect(terminalTabIds(ws)).toEqual([a1.id, b1.id, a3.id, a2.id]);
    expect(ws.reorderTerminalTabWithinScope(a2.id, { kind: "before", anchorTabId: a1.id })).toBe(0);
    expect(terminalTabIds(ws)).toEqual([a2.id, b1.id, a1.id, a3.id]);
    expect(ws.reorderTerminalTabWithinScope(a2.id, { kind: "after", anchorTabId: a3.id })).toBe(2);
    expect(terminalTabIds(ws)).toEqual([a1.id, b1.id, a3.id, a2.id]);
    // Cross-group anchor fails cleanly without mutating.
    expect(ws.reorderTerminalTabWithinScope(a2.id, { kind: "before", anchorTabId: b1.id })).toBeNull();
    expect(ws.getTerminalTabPositionWithinScope(a2.id)).toBe(2);

    // Split a non-active tab, flip orientation, swap panes, then remove one pane without closing the tab.
    const splitPane = ws.splitTab(a1.id, "horizontal", {
      shellId: "cmd",
      cwd: "C:\\a1",
      customTitle: "Split",
      initialSessionId: "sess-split",
      activate: false,
    });
    expect(splitPane).not.toBeNull();
    expect(ws.activeTabId.value).toBe(b1.id);
    expect(ws.splitTab(a1.id, "vertical")).toBeNull();
    expect(ws.updateTabSplitLayout(a1.id, { split: "vertical", swapPanes: true })).toBe(true);
    expect(a1.split).toBe("vertical");
    expect(a1.panes[0]?.id).toBe(splitPane!.id);

    expect(ws.removePane(a1.id, splitPane!.id)).toBe(true);
    expect(a1.split).toBe("none");
    expect(a1.panes).toHaveLength(1);
    expect(ws.updateTabSplitLayout(a1.id, { split: "horizontal" })).toBe(false);
  });
});
