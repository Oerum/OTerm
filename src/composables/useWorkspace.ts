import { computed, ref, watch } from "vue";
import { cwdForNewTerminal } from "../lib/newTerminalCwd";
import type { CliAgentId } from "../lib/terminalAgentMode";
import { normalizeOscTitle } from "../lib/terminalOscTitle";
import type {
  AgentSemanticStatus,
  PersistedTerminalWorkspaceV2,
  ShellProfile,
  TerminalEntryColor,
  TerminalGroupScope,
  TerminalTabGroup,
  WorkspacePane,
  WorkspaceTab,
  WorkspaceTerminalTab,
} from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import { nextGroupOrder, sortGroups } from "../lib/terminalGroups";
import {
  collectUnambiguousGroupIds,
  createUniqueGroupId,
  resolveTabGroupScope,
  type ResolvedTabGroupScope,
} from "../lib/terminalGroupScope";

export interface CreateTerminalTabOptions {
  shellId?: string;
  cwd?: string;
  groupId?: string | null;
  groupScope?: TerminalGroupScope;
  title?: string | null;
  initialSessionId?: string | null;
  activate?: boolean;
}

export interface SplitTabOptions {
  shellId?: string;
  cwd?: string;
  customTitle?: string | null;
  initialSessionId?: string | null;
  activate?: boolean;
}

export type ScopeTabPlacement =
  | { kind: "position"; position: number }
  | { kind: "direction"; direction: "up" | "down" | "top" | "bottom" }
  | { kind: "before"; anchorTabId: string }
  | { kind: "after"; anchorTabId: string };

function sameResolvedScope(
  a: ResolvedTabGroupScope,
  b: ResolvedTabGroupScope,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "group" && b.kind === "group") {
    return a.groupId === b.groupId;
  }
  return a.kind === "ungrouped";
}

let nextId = 1;
function uid(prefix: string) {
  return `${prefix}-${nextId++}`;
}

function restoreGroupsFromSnapshot(snapshot: PersistedTerminalWorkspaceV2): {
  groups: TerminalTabGroup[];
  validGroupIds: Set<string>;
} {
  const { validIds } = collectUnambiguousGroupIds(snapshot.groups);
  const reserved = new Set(snapshot.groups.map((group) => group.id));
  const groups = sortGroups(
    snapshot.groups.map((group) => {
      const id = validIds.has(group.id) ? group.id : createUniqueGroupId(reserved);
      reserved.add(id);
      return {
        id,
        name: group.name,
        order: group.order,
        color: group.color || "none",
        worktreeBasePath: group.worktreeBasePath ?? null,
      };
    }),
  );
  return { groups, validGroupIds: validIds };
}

function restoreTabsFromSnapshot(
  snapshot: PersistedTerminalWorkspaceV2,
  validGroupIds: Set<string>,
  resolveShellId: (shellId: string) => string,
): WorkspaceTerminalTab[] {
  return snapshot.tabs.map((saved) => {
    const panes = saved.panes.map((savedPane) => ({
      id: uid("pane"),
      sessionId: null,
      bootstrappingSessionId: null,
      shellId: resolveShellId(savedPane.shellId),
      cwd: savedPane.cwd,
      customTitle: savedPane.customTitle,
      activeAgentId: null,
      oscTitle: null,
      hasUnseenNotification: false,
      agentStatus: "unknown" as const,
      agentStatusSeen: true,
      agentStatusReason: null,
      agentStatusConfirmedCompletion: false,
      agentStatusOccurrenceId: 0,
      sshEndpointId: savedPane.sshEndpointId ?? null,
    }));
    const resolvedScope = resolveTabGroupScope(
      {
        groupId: saved.groupId === undefined ? null : saved.groupId,
        groupScope: saved.groupScope,
      },
      validGroupIds,
    );
    return {
      kind: "terminal" as const,
      id: uid("tab"),
      title: saved.title,
      color: saved.color,
      groupId: resolvedScope.kind === "group" ? resolvedScope.groupId : null,
      groupScope: resolvedScope.kind,
      split: saved.split,
      panes,
    };
  });
}

function activeFocusFromSnapshot(
  snapshot: PersistedTerminalWorkspaceV2,
  restoredTabs: WorkspaceTerminalTab[],
): { activeTab: WorkspaceTerminalTab; activePaneId: string | null } {
  const activeTabIndex = Math.max(
    0,
    Math.min(snapshot.activeTabIndex, restoredTabs.length - 1),
  );
  const activeTab = restoredTabs[activeTabIndex]!;
  const activePaneIndex = Math.max(
    0,
    Math.min(snapshot.activePaneIndex, activeTab.panes.length - 1),
  );
  return {
    activeTab,
    activePaneId: activeTab.panes[activePaneIndex]?.id ?? null,
  };
}

export function useWorkspace(getDefaultShellId: () => string) {
  const shells = ref<ShellProfile[]>([]);
  const tabs = ref<WorkspaceTab[]>([]);
  const terminalGroups = ref<TerminalTabGroup[]>([]);
  const collapsedGroupIds = ref<string[]>([]);
  const activeTabId = ref<string | null>(null);
  const activePaneId = ref<string | null>(null);
  const mruTabIds = ref<string[]>([]);

  watch(activeTabId, (id) => {
    if (id) {
      mruTabIds.value = mruTabIds.value.filter((x) => x !== id);
      mruTabIds.value.push(id);
    }
  }, { immediate: true });

  let lastActiveTerminalTabId: string | null = null;
  let lastActiveTerminalPaneId: string | null = null;

  function rememberActiveTerminal(tabId: string, paneId: string | null) {
    lastActiveTerminalTabId = tabId;
    lastActiveTerminalPaneId = paneId;
  }

  const activeTab = computed(() =>
    tabs.value.find((tab) => tab.id === activeTabId.value) ?? null,
  );

  const activeTerminalTab = computed(() => {
    const tab = activeTab.value;
    return tab && isTerminalTab(tab) ? tab : null;
  });

  const activePane = computed(() => {
    const tab = activeTerminalTab.value;
    if (!tab) return null;
    return tab.panes.find((pane) => pane.id === activePaneId.value) ?? tab.panes[0] ?? null;
  });

  function createPane(shellId?: string, cwd?: string): WorkspacePane {
    return {
      id: uid("pane"),
      sessionId: null,
      bootstrappingSessionId: null,
      shellId: shellId ?? getDefaultShellId(),
      cwd: cwd ?? "~",
      customTitle: null,
      activeAgentId: null,
      oscTitle: null,
      hasUnseenNotification: false,
      agentStatus: "unknown",
      agentStatusSeen: true,
      agentStatusReason: null,
      agentStatusConfirmedCompletion: false,
      agentStatusOccurrenceId: 0,
      sshEndpointId: null,
    };
  }

  function createTerminalTab(options: CreateTerminalTabOptions = {}) {
    const pane = createPane(
      options.shellId,
      cwdForNewTerminal(activePane.value?.cwd, options.cwd),
    );
    if (options.initialSessionId) {
      pane.sessionId = options.initialSessionId;
    }
    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
    const resolved = resolveTabGroupScope(
      { groupId: options.groupId ?? null, groupScope: options.groupScope },
      validIds,
    );
    const tab: WorkspaceTerminalTab = {
      kind: "terminal",
      id: uid("tab"),
      title: options.title?.trim() || "Terminal",
      color: "none",
      groupId: resolved.kind === "group" ? resolved.groupId : null,
      groupScope: resolved.kind,
      panes: [pane],
      split: "none",
    };
    tabs.value.push(tab);
    if (options.activate !== false) {
      activeTabId.value = tab.id;
      activePaneId.value = pane.id;
      rememberActiveTerminal(tab.id, pane.id);
    }
    return tab;
  }

  function createTab(
    shellId?: string,
    cwd?: string,
    groupId: string | null = null,
    groupScope?: TerminalGroupScope,
  ) {
    return createTerminalTab({ shellId, cwd, groupId, groupScope, activate: true });
  }

  function openPullRequestsTab(repoRoot: string) {
    const existing = tabs.value.find(
      (tab) => tab.kind === "pullRequests" && tab.repoRoot === repoRoot,
    );
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "pullRequests",
      id: uid("pr-tab"),
      title: "Pull Requests",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openBranchManagerTab(repoRoot: string) {
    const existing = tabs.value.find(
      (tab) => tab.kind === "branchManager" && tab.repoRoot === repoRoot,
    );
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "branchManager",
      id: crypto.randomUUID(),
      title: "Branches",
      repoRoot,
    };
    tabs.value = [...tabs.value, tab];
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openWorktreeManagerTab(repoRoot: string) {
    const existing = tabs.value.find(
      (tab) => tab.kind === "worktreeManager" && tab.repoRoot === repoRoot,
    );
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "worktreeManager",
      id: crypto.randomUUID(),
      title: "Worktrees",
      repoRoot,
    };
    tabs.value = [...tabs.value, tab];
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openIssuesTab(repoRoot: string) {
    const existing = tabs.value.find(
      (tab) => tab.kind === "issues" && tab.repoRoot === repoRoot,
    );
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "issues",
      id: uid("issues-tab"),
      title: "Issues",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openRebaseTab(repoRoot: string) {
    const existing = tabs.value.find((tab) => tab.kind === "rebase" && tab.repoRoot === repoRoot);
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "rebase",
      id: uid("rebase-tab"),
      title: "Rebase",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openMergeTab(repoRoot: string) {
    const existing = tabs.value.find((tab) => tab.kind === "merge" && tab.repoRoot === repoRoot);
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "merge",
      id: uid("merge-tab"),
      title: "Merge Conflicts",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openStashTab(repoRoot: string) {
    const existing = tabs.value.find((tab) => tab.kind === "stash" && tab.repoRoot === repoRoot);
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "stash",
      id: uid("stash-tab"),
      title: "Stashes",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openAiPreflightTab(repoRoot: string) {
    const existing = tabs.value.find((tab) => tab.kind === "aiPreflight" && tab.repoRoot === repoRoot);
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "aiPreflight",
      id: uid("ai-preflight-tab"),
      title: "AI Pre-flight",
      repoRoot,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openDockerManagerTab() {
    const existing = tabs.value.find((tab) => tab.kind === "docker");
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "docker",
      id: uid("docker-tab"),
      title: "Docker",
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openProcessManagerTab() {
    const existing = tabs.value.find((tab) => tab.kind === "processManager");
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "processManager",
      id: uid("process-manager-tab"),
      title: "Processes",
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openSshSftpTab() {
    const existing = tabs.value.find((tab) => tab.kind === "sshSftp");
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "sshSftp",
      id: uid("ssh-sftp-tab"),
      title: "SSH/SFTP",
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function openSettingsTab() {
    const existing = tabs.value.find((tab) => tab.kind === "settings");
    if (existing) {
      activeTabId.value = existing.id;
      activePaneId.value = null;
      return existing;
    }
    const tab: WorkspaceTab = {
      kind: "settings",
      id: uid("settings-tab"),
      title: "Settings",
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    activePaneId.value = null;
    return tab;
  }

  function closeTab(tabId: string) {
    const index = tabs.value.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    tabs.value.splice(index, 1);
    mruTabIds.value = mruTabIds.value.filter((x) => x !== tabId);

    if (activeTabId.value === tabId) {
      let nextId: string | null = null;
      for (let i = mruTabIds.value.length - 1; i >= 0; i--) {
        if (tabs.value.some((t) => t.id === mruTabIds.value[i])) {
          nextId = mruTabIds.value[i];
          break;
        }
      }

      const next = nextId 
        ? tabs.value.find((t) => t.id === nextId) ?? null
        : tabs.value[index] ?? tabs.value[index - 1] ?? null;

      activeTabId.value = next?.id ?? null;
      const nextPane =
        next && isTerminalTab(next) ? (next.panes[0]?.id ?? null) : null;
      activePaneId.value = nextPane;
      if (next && isTerminalTab(next)) {
        rememberActiveTerminal(next.id, nextPane);
      }
    }
  }

  function splitTab(
    tabId: string,
    direction: "horizontal" | "vertical",
    options?: SplitTabOptions,
  ): WorkspacePane | null {
    const tab = findTerminalTab(tabId);
    if (!tab || tab.panes.length >= 2) return null;
    const baseCwd = tab.panes[0]?.cwd;
    const pane = createPane(
      options?.shellId,
      cwdForNewTerminal(baseCwd, options?.cwd),
    );
    pane.customTitle = options?.customTitle?.trim() || null;
    if (options?.initialSessionId) {
      pane.sessionId = options.initialSessionId;
    }
    tab.split = direction;
    tab.panes.push(pane);
    if (options?.activate === true) {
      activeTabId.value = tab.id;
      activePaneId.value = pane.id;
      rememberActiveTerminal(tab.id, pane.id);
    }
    return pane;
  }

  function removePane(tabId: string, paneId: string): boolean {
    const tab = findTerminalTab(tabId);
    if (!tab || tab.panes.length < 2) return false;
    const index = tab.panes.findIndex((pane) => pane.id === paneId);
    if (index === -1) return false;
    tab.panes.splice(index, 1);
    tab.split = "none";
    if (activeTabId.value === tabId && activePaneId.value === paneId) {
      const surviving = tab.panes[0]?.id ?? null;
      activePaneId.value = surviving;
      rememberActiveTerminal(tabId, surviving);
    }
    return true;
  }

  function updateTabSplitLayout(
    tabId: string,
    options: { split?: "horizontal" | "vertical"; swapPanes?: boolean },
  ): boolean {
    const tab = findTerminalTab(tabId);
    if (!tab || tab.panes.length !== 2) return false;
    if (options.split) {
      tab.split = options.split;
    }
    if (options.swapPanes) {
      tab.panes = [tab.panes[1]!, tab.panes[0]!];
    }
    return true;
  }

  function splitActiveTabHorizontal(shellId?: string) {
    const tab = activeTerminalTab.value;
    if (!tab || tab.split === "horizontal" || tab.panes.length >= 2) return;
    tab.split = "horizontal";
    tab.panes.push(
      createPane(shellId, cwdForNewTerminal(activePane.value?.cwd)),
    );
  }

  function splitActiveTabVertical(shellId?: string) {
    const tab = activeTerminalTab.value;
    if (!tab || tab.split === "vertical" || tab.panes.length >= 2) return;
    tab.split = "vertical";
    tab.panes.push(
      createPane(shellId, cwdForNewTerminal(activePane.value?.cwd)),
    );
  }

  function selectTab(tabId: string, paneId?: string) {
    activeTabId.value = tabId;
    const tab = tabs.value.find((item) => item.id === tabId);
    if (!tab || !isTerminalTab(tab)) {
      activePaneId.value = null;
      return;
    }
    const pane =
      paneId && tab.panes.some((item) => item.id === paneId)
        ? paneId
        : (tab.panes[0]?.id ?? null);
    activePaneId.value = pane;
    rememberActiveTerminal(tabId, pane);
  }

  function selectPane(paneId: string, markSeen = true) {
    activePaneId.value = paneId;
    if (markSeen) {
      setPaneUnseenNotification(paneId, false);
      markPaneAgentStatusSeen(paneId);
    }
    for (const tab of tabs.value) {
      if (!isTerminalTab(tab)) continue;
      if (tab.panes.some((pane) => pane.id === paneId)) {
        rememberActiveTerminal(tab.id, paneId);
        break;
      }
    }
  }

  function updateTerminalPane(
    paneId: string,
    mutate: (pane: WorkspacePane) => void,
  ) {
    for (const tab of tabs.value) {
      if (!isTerminalTab(tab)) continue;
      const pane = tab.panes.find((item) => item.id === paneId);
      if (pane) {
        mutate(pane);
        return;
      }
    }
  }

  function setPaneUnseenNotification(paneId: string, value: boolean) {
    updateTerminalPane(paneId, (pane) => {
      pane.hasUnseenNotification = value;
    });
  }

  function setPaneAgentStatus(
    paneId: string,
    status: AgentSemanticStatus,
    seen?: boolean,
    details?: {
      reason?: string | null;
      confirmedCompletion?: boolean;
      occurrenceId?: number;
    },
  ) {
    updateTerminalPane(paneId, (pane) => {
      pane.agentStatus = status;
      if (seen !== undefined) pane.agentStatusSeen = seen;
      if (details?.reason !== undefined) pane.agentStatusReason = details.reason;
      if (details?.confirmedCompletion !== undefined) {
        pane.agentStatusConfirmedCompletion = details.confirmedCompletion;
      }
      if (details?.occurrenceId !== undefined) {
        pane.agentStatusOccurrenceId = details.occurrenceId;
      }
    });
  }

  function markPaneAgentStatusSeen(paneId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.agentStatusSeen = true;
    });
  }

  function setPaneSession(paneId: string, sessionId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.sessionId = sessionId;
      pane.bootstrappingSessionId = null;
    });
  }

  function setPaneBootstrappingSession(paneId: string, sessionId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.bootstrappingSessionId = sessionId;
    });
  }

  function clearPaneBootstrappingSession(paneId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.bootstrappingSessionId = null;
      if (!pane.sessionId) {
        pane.activeProcessName = null;
        pane.activeProcessCmd = null;
      }
    });
  }

  function clearPaneSession(paneId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.sessionId = null;
      pane.bootstrappingSessionId = null;
      pane.activeAgentId = null;
      pane.activeProcessName = null;
      pane.activeProcessCmd = null;
      pane.oscTitle = null;
      pane.hasUnseenNotification = false;
      pane.agentStatus = "unknown";
      pane.agentStatusSeen = true;
      pane.agentStatusReason = null;
      pane.agentStatusConfirmedCompletion = false;
      pane.agentStatusOccurrenceId = 0;
      pane.sshEndpointId = null;
    });
  }

  function setPaneSshEndpoint(paneId: string, endpointId: string | null) {
    updateTerminalPane(paneId, (pane) => {
      pane.sshEndpointId = endpointId;
    });
  }

  function setPaneCwd(paneId: string, cwd: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.cwd = cwd;
    });
  }

  function setPaneAgent(paneId: string, agentId: CliAgentId | null) {
    updateTerminalPane(paneId, (pane) => {
      pane.activeAgentId = agentId;
    });
  }

  function setPaneProcess(
    paneId: string,
    processName: string | null,
    command: string | null,
  ) {
    updateTerminalPane(paneId, (pane) => {
      pane.activeProcessName = processName;
      pane.activeProcessCmd = command;
    });
  }

  function setPaneOscTitle(paneId: string, title: string | null) {
    updateTerminalPane(paneId, (pane) => {
      pane.oscTitle = title === null ? null : normalizeOscTitle(title);
    });
  }

  function setPaneShell(paneId: string, shellId: string) {
    updateTerminalPane(paneId, (pane) => {
      pane.shellId = shellId;
    });
  }

  function setTabTitle(tabId: string, title: string) {
    const tab = tabs.value.find((item) => item.id === tabId);
    if (!tab || !isTerminalTab(tab)) return;
    const trimmed = title.trim();
    tab.title = trimmed || "Terminal";
  }

  function setTabColor(tabId: string, color: TerminalEntryColor) {
    const tab = tabs.value.find((item) => item.id === tabId);
    if (tab && isTerminalTab(tab)) tab.color = color;
  }

  function findTerminalTab(tabId: string) {
    const tab = tabs.value.find((item) => item.id === tabId);
    return tab && isTerminalTab(tab) ? tab : null;
  }

  function createGroup(name = "New group") {
    const existingIds = new Set<string>(terminalGroups.value.map((group) => group.id));
    for (const tab of tabs.value) {
      if (isTerminalTab(tab) && tab.groupId) {
        existingIds.add(tab.groupId);
      }
    }
    const group: TerminalTabGroup = {
      id: createUniqueGroupId(existingIds),
      name: name.trim() || "New group",
      order: nextGroupOrder(terminalGroups.value),
      color: "none",
      worktreeBasePath: null,
    };
    terminalGroups.value.push(group);
    return group;
  }

  function renameGroup(groupId: string, name: string) {
    const group = terminalGroups.value.find((item) => item.id === groupId);
    if (!group) return;
    group.name = name.trim() || "Group";
  }

  function setGroupColor(groupId: string, color: TerminalEntryColor) {
    const group = terminalGroups.value.find((item) => item.id === groupId);
    if (group) group.color = color;
  }

  function setGroupWorktreeBasePath(groupId: string, path: string) {
    const group = terminalGroups.value.find((item) => item.id === groupId);
    if (!group) return;
    const trimmed = path.trim();
    group.worktreeBasePath = trimmed || null;
  }

  function deleteGroup(groupId: string) {
    terminalGroups.value = terminalGroups.value.filter((group) => group.id !== groupId);
    collapsedGroupIds.value = collapsedGroupIds.value.filter((id) => id !== groupId);
    for (const tab of tabs.value) {
      if (isTerminalTab(tab) && tab.groupId === groupId) {
        tab.groupId = null;
        tab.groupScope = "ungrouped";
      }
    }
  }

  function setTabGroup(tabId: string, groupId: string | null) {
    const tab = findTerminalTab(tabId);
    if (!tab) return;
    if (groupId !== null) {
      const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
      if (!validIds.has(groupId)) return;
      tab.groupId = groupId;
      tab.groupScope = "group";
      return;
    }
    tab.groupId = null;
    tab.groupScope = "ungrouped";
  }

  function toggleGroupCollapsed(groupId: string) {
    if (collapsedGroupIds.value.includes(groupId)) {
      collapsedGroupIds.value = collapsedGroupIds.value.filter((id) => id !== groupId);
      return;
    }
    collapsedGroupIds.value = [...collapsedGroupIds.value, groupId];
  }

  function isGroupCollapsed(groupId: string) {
    return collapsedGroupIds.value.includes(groupId);
  }

  function moveTabToGroup(tabId: string, groupId: string | null, toTerminalIndex?: number) {
    const tab = findTerminalTab(tabId);
    if (!tab) return;
    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
    if (groupId !== null) {
      if (!validIds.has(groupId)) return;
      tab.groupId = groupId;
      tab.groupScope = "group";
    } else {
      tab.groupId = null;
      tab.groupScope = "ungrouped";
    }

    if (toTerminalIndex !== undefined) {
      reorderTerminalTab(tabId, toTerminalIndex);
      return;
    }

    const terminalTabs = tabs.value.filter(isTerminalTab);
    const others = terminalTabs.filter((item) => item.id !== tabId);
    let targetIndex = others.length;
    for (let i = others.length - 1; i >= 0; i--) {
      const otherScope = resolveTabGroupScope(others[i]!, validIds);
      const matchesTarget =
        groupId === null
          ? otherScope.kind === "ungrouped"
          : otherScope.kind === "group" && otherScope.groupId === groupId;
      if (matchesTarget) {
        targetIndex = i + 1;
        break;
      }
    }
    reorderTerminalTab(tabId, Math.min(targetIndex, others.length));
  }

  function reorderTerminalTab(tabId: string, toTerminalIndex: number) {
    const terminalTabs = tabs.value.filter(isTerminalTab);
    const fromIndex = terminalTabs.findIndex((tab) => tab.id === tabId);
    if (fromIndex === -1) return;
    if (toTerminalIndex < 0 || toTerminalIndex >= terminalTabs.length) return;
    if (fromIndex === toTerminalIndex) return;

    const reordered = [...terminalTabs];
    const [moved] = reordered.splice(fromIndex, 1);
    reordered.splice(toTerminalIndex, 0, moved);

    let cursor = 0;
    tabs.value = tabs.value.map((tab) =>
      isTerminalTab(tab) ? reordered[cursor++]! : tab,
    );
  }

  function getTerminalTabPositionWithinScope(tabId: string): number | null {
    const targetTab = findTerminalTab(tabId);
    if (!targetTab) return null;
    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
    const targetScope = resolveTabGroupScope(targetTab, validIds);
    if (targetScope.kind === "unresolved") return null;
    const scopeTabs = tabs.value.filter(
      (tab): tab is WorkspaceTerminalTab =>
        isTerminalTab(tab) && sameResolvedScope(resolveTabGroupScope(tab, validIds), targetScope),
    );
    const idx = scopeTabs.findIndex((tab) => tab.id === tabId);
    return idx >= 0 ? idx : null;
  }

  function reorderTerminalTabWithinScope(
    tabId: string,
    placement: ScopeTabPlacement,
  ): number | null {
    const targetTab = findTerminalTab(tabId);
    if (!targetTab) return null;
    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
    const targetScope = resolveTabGroupScope(targetTab, validIds);
    if (targetScope.kind === "unresolved") return null;

    const scopeTabs = tabs.value.filter(
      (tab): tab is WorkspaceTerminalTab =>
        isTerminalTab(tab) && sameResolvedScope(resolveTabGroupScope(tab, validIds), targetScope),
    );
    const fromIndex = scopeTabs.findIndex((tab) => tab.id === tabId);
    if (fromIndex === -1) return null;

    let reordered: WorkspaceTerminalTab[];
    if (placement.kind === "position") {
      const targetIndex = Math.max(0, Math.min(placement.position, scopeTabs.length - 1));
      if (targetIndex === fromIndex) return fromIndex;
      reordered = [...scopeTabs];
      const [moved] = reordered.splice(fromIndex, 1);
      reordered.splice(targetIndex, 0, moved!);
    } else if (placement.kind === "direction") {
      const targetIndex =
        placement.direction === "top"
          ? 0
          : placement.direction === "bottom"
            ? scopeTabs.length - 1
            : placement.direction === "up"
              ? Math.max(0, fromIndex - 1)
              : Math.min(scopeTabs.length - 1, fromIndex + 1);
      if (targetIndex === fromIndex) return fromIndex;
      reordered = [...scopeTabs];
      const [moved] = reordered.splice(fromIndex, 1);
      reordered.splice(targetIndex, 0, moved!);
    } else {
      if (!scopeTabs.some((tab) => tab.id === placement.anchorTabId)) {
        return null;
      }
      if (placement.anchorTabId === tabId) return fromIndex;
      const without = scopeTabs.filter((tab) => tab.id !== tabId);
      const anchorIndex = without.findIndex((tab) => tab.id === placement.anchorTabId);
      if (anchorIndex === -1) return null;
      const insertAt = placement.kind === "before" ? anchorIndex : anchorIndex + 1;
      reordered = [...without];
      reordered.splice(insertAt, 0, targetTab);
    }

    const scopeTabIds = new Set(scopeTabs.map((tab) => tab.id));
    let cursor = 0;
    tabs.value = tabs.value.map((tab) =>
      isTerminalTab(tab) && scopeTabIds.has(tab.id) ? reordered[cursor++]! : tab,
    );
    return reordered.findIndex((tab) => tab.id === tabId);
  }

  function moveTab(tabId: string, direction: "up" | "down") {
    const terminalTabs = tabs.value.filter(isTerminalTab);
    const index = terminalTabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= terminalTabs.length) return;
    reorderTerminalTab(tabId, target);
  }

  function closeOtherTabs(keepTabId: string) {
    tabs.value = tabs.value.filter((tab) => tab.id === keepTabId);
    activeTabId.value = keepTabId;
    const kept = tabs.value[0];
    activePaneId.value =
      kept && isTerminalTab(kept) ? (kept.panes[0]?.id ?? null) : null;
  }

  function closeTabsBelow(tabId: string) {
    const index = tabs.value.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    const kept = tabs.value.slice(0, index + 1);
    const removedIds = tabs.value.slice(index + 1).map((t) => t.id);
    const removedActive = !kept.some((tab) => tab.id === activeTabId.value);
    tabs.value = kept;
    mruTabIds.value = mruTabIds.value.filter((id) => !removedIds.includes(id));

    if (removedActive) {
      activeTabId.value = tabId;
      const tab = kept[index];
      activePaneId.value =
        tab && isTerminalTab(tab) ? (tab.panes[0]?.id ?? null) : null;
    }
  }

  function tabIdsBelow(tabId: string) {
    const index = tabs.value.findIndex((tab) => tab.id === tabId);
    if (index === -1) return [];
    return tabs.value.slice(index + 1).map((tab) => tab.id);
  }

  function serializeTerminalWorkspace(): PersistedTerminalWorkspaceV2 | null {
    const terminalTabs = tabs.value.filter(isTerminalTab);
    if (terminalTabs.length === 0) return null;

    const focusTabId =
      activeTab.value && isTerminalTab(activeTab.value)
        ? activeTabId.value
        : lastActiveTerminalTabId;
    let activeTabIndex = terminalTabs.findIndex((tab) => tab.id === focusTabId);
    if (activeTabIndex < 0) activeTabIndex = 0;

    const activeTerminal = terminalTabs[activeTabIndex];
    const focusPaneId =
      activeTab.value && isTerminalTab(activeTab.value)
        ? activePaneId.value
        : lastActiveTerminalPaneId;
    let activePaneIndex = activeTerminal.panes.findIndex(
      (pane) => pane.id === focusPaneId,
    );
    if (activePaneIndex < 0) activePaneIndex = 0;

    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);

    return {
      version: 2,
      groups: sortGroups(terminalGroups.value).map((group) => ({
        id: group.id,
        name: group.name,
        order: group.order,
        color: group.color,
        ...(group.worktreeBasePath ? { worktreeBasePath: group.worktreeBasePath } : {}),
      })),
      collapsedGroupIds: [...collapsedGroupIds.value],
      activeTabIndex,
      activePaneIndex,
      tabs: terminalTabs.map((tab) => {
        const resolved = resolveTabGroupScope(tab, validIds);
        return {
          title: tab.title,
          color: tab.color,
          split: tab.split,
          groupId: resolved.kind === "group" ? resolved.groupId : null,
          ...(resolved.kind === "unresolved" ? { groupScope: "unresolved" as const } : {}),
          panes: tab.panes.map((pane) => ({
            shellId: pane.shellId,
            cwd: pane.cwd,
            customTitle: pane.customTitle,
            sshEndpointId: pane.sshEndpointId,
          })),
        };
      }),
    };
  }

  function hydrateTerminalWorkspace(
    snapshot: PersistedTerminalWorkspaceV2,
    resolveShellId: (shellId: string) => string,
  ): {
    tabs: WorkspaceTab[];
    terminalGroups: TerminalTabGroup[];
    collapsedGroupIds: string[];
    activeTabId: string;
    activePaneId: string | null;
  } {
    const { groups, validGroupIds } = restoreGroupsFromSnapshot(snapshot);
    terminalGroups.value = groups;
    collapsedGroupIds.value = snapshot.collapsedGroupIds.filter((id) => validGroupIds.has(id));

    const restoredTabs = restoreTabsFromSnapshot(snapshot, validGroupIds, resolveShellId);
    const { activeTab, activePaneId: paneId } = activeFocusFromSnapshot(snapshot, restoredTabs);
    rememberActiveTerminal(activeTab.id, paneId);

    return {
      tabs: restoredTabs,
      terminalGroups: terminalGroups.value,
      collapsedGroupIds: collapsedGroupIds.value,
      activeTabId: activeTab.id,
      activePaneId: paneId,
    };
  }

  return {
    shells,
    tabs,
    terminalGroups,
    collapsedGroupIds,
    activeTabId,
    activePaneId,
    activeTab,
    activeTerminalTab,
    activePane,
    createTab,
    createTerminalTab,
    openPullRequestsTab,
    openBranchManagerTab,
    openWorktreeManagerTab,
    openIssuesTab,
    openRebaseTab,
    openMergeTab,
    openStashTab,
    openAiPreflightTab,
    openDockerManagerTab,
    openProcessManagerTab,
    openSshSftpTab,
    openSettingsTab,
    closeTab,
    splitTab,
    removePane,
    updateTabSplitLayout,
    splitActiveTabHorizontal,
    splitActiveTabVertical,
    selectTab,
    selectPane,
    setPaneSession,
    setPaneBootstrappingSession,
    clearPaneBootstrappingSession,
    clearPaneSession,
    setPaneSshEndpoint,
    setPaneCwd,
    setPaneAgent,
    setPaneProcess,
    setPaneOscTitle,
    setPaneUnseenNotification,
    setPaneAgentStatus,
    markPaneAgentStatusSeen,
    setPaneShell,
    setTabTitle,
    setTabColor,
    createGroup,
    renameGroup,
    deleteGroup,
    setGroupColor,
    setGroupWorktreeBasePath,
    setTabGroup,
    toggleGroupCollapsed,
    isGroupCollapsed,
    moveTabToGroup,
    moveTab,
    reorderTerminalTab,
    reorderTerminalTabWithinScope,
    getTerminalTabPositionWithinScope,
    closeOtherTabs,
    closeTabsBelow,
    tabIdsBelow,
    serializeTerminalWorkspace,
    hydrateTerminalWorkspace,
  };
}
