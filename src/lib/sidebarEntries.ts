import type {
  FeatureSidebarEntry,
  GroupAttentionSummary,
  ShellProfile,
  TerminalSidebarEntry,
  TerminalSidebarSection,
  TerminalEntryColor,
  TerminalTabGroup,
  WorkspaceTab,
  WorkspaceTerminalTab,
} from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import { getCliAgentDefinition, type CliAgentId } from "./terminalAgentMode";
import { sortGroups } from "./terminalGroups";
import { collectUnambiguousGroupIds, resolveTabGroupScope } from "./terminalGroupScope";
import { summarizeGroupAttention } from "./sessionRadar";

export const ENTRY_COLORS = [
  { id: "none" as const, hex: "#5c5c5c", label: "None" },
  { id: "green" as const, hex: "#3dd68c", label: "Green" },
  { id: "blue" as const, hex: "#58a6ff", label: "Blue" },
  { id: "yellow" as const, hex: "#e3b341", label: "Yellow" },
  { id: "purple" as const, hex: "#bc8cff", label: "Purple" },
  { id: "pink" as const, hex: "#ff7eb6", label: "Pink" },
];

export function entryAccentColor(color: WorkspaceTerminalTab["color"]) {
  const match = ENTRY_COLORS.find((item) => item.id === color);
  if (match) return match.hex;
  return color && color !== "none" ? color : ENTRY_COLORS[0].hex;
}

export function shellLabelFor(shells: ShellProfile[], shellId: string) {
  return shells.find((shell) => shell.id === shellId)?.label ?? "Terminal";
}

export function paneDisplayTitle(
  pane: WorkspaceTerminalTab["panes"][number],
  shellLabel: string,
  splitIndex: number | null,
) {
  if (pane.customTitle?.trim()) return pane.customTitle.trim();
  // Agent brand/OSC belong in radar subtitle + badge — title stays project/cwd.
  const cwd = pane.cwd;
  let title = shellLabel;
  if (cwd && cwd !== "~") {
    const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    title = parts[parts.length - 1] || cwd;
  }
  if (splitIndex) title = `${title} (${splitIndex})`;
  return title;
}

/** Tab titles that are just the agent brand (legacy launchAgent rename) are not real renames. */
export function isDefaultTabTitle(tabTitle: string, activeAgentId: string | null | undefined) {
  if (tabTitle === "Terminal") return true;
  if (!activeAgentId) return false;
  return tabTitle === getCliAgentDefinition(activeAgentId as CliAgentId).displayName;
}

function paneSubtitle(pane: WorkspaceTerminalTab["panes"][number], shellLabel: string) {
  const cwd = pane.cwd;
  if (!cwd || cwd === "~") return shellLabel;
  return `${shellLabel} · ${cwd}`;
}

type PaneGitInfo = {
  branch: string | null;
  isRepo: boolean;
  changedFiles: number;
  additions: number;
  deletions: number;
  repoRoot: string | null;
  mainRepoRoot: string | null;
  isWorktree: boolean;
};

function buildPaneEntry(
  tab: WorkspaceTerminalTab,
  pane: WorkspaceTerminalTab["panes"][number],
  paneIndex: number,
  tabIndex: number,
  terminalTabCount: number,
  labels: Record<string, string>,
  activeTabId: string | null,
  activePaneId: string | null,
  git: PaneGitInfo | undefined,
): TerminalSidebarEntry {
  const shellLabel = labels[pane.shellId] ?? "Terminal";
  const splitIndex = tab.panes.length > 1 ? paneIndex + 1 : null;
  const baseTitle = isDefaultTabTitle(tab.title, pane.activeAgentId)
    ? paneDisplayTitle(pane, shellLabel, null)
    : tab.title;
  const title = splitIndex ? `${baseTitle} (${splitIndex})` : baseTitle;
  return {
    entryId: `${tab.id}:${pane.id}`,
    tabId: tab.id,
    paneId: pane.id,
    title,
    subtitle: paneSubtitle(pane, shellLabel),
    splitIndex,
    shellId: pane.shellId,
    shellLabel,
    cwd: pane.cwd,
    sessionId: pane.sessionId,
    activeAgentId: pane.activeAgentId,
    activeProcessName: pane.activeProcessName ?? null,
    activeProcessCmd: pane.activeProcessCmd ?? null,
    tabTitle: tab.title,
    renameDefault: baseTitle,
    tabColor: tab.color,
    gitBranch: git?.branch ?? null,
    gitIsRepo: git?.isRepo ?? false,
    gitChangedFiles: git?.changedFiles ?? 0,
    gitAdditions: git?.additions ?? 0,
    gitDeletions: git?.deletions ?? 0,
    gitRepoRoot: git?.repoRoot ?? null,
    gitMainRepoRoot: git?.mainRepoRoot ?? git?.repoRoot ?? null,
    gitIsWorktree: git?.isWorktree ?? false,
    isActive: tab.id === activeTabId && pane.id === activePaneId,
    hasUnseenNotification: pane.hasUnseenNotification,
    agentStatus: pane.agentStatus,
    agentStatusSeen: pane.agentStatusSeen,
    agentStatusReason: pane.agentStatusReason ?? null,
    agentStatusConfirmedCompletion: Boolean(pane.agentStatusConfirmedCompletion),
    canMoveUp: tabIndex > 0,
    canMoveDown: tabIndex < terminalTabCount - 1,
    entriesBelowCount: terminalTabCount - tabIndex - 1,
    canCloseOthers: terminalTabCount > 1,
    terminalTabIndex: tabIndex,
    isFirstPaneOfTab: paneIndex === 0,
    groupId: tab.groupId,
    groupScope: tab.groupScope,
  };
}

export function buildTerminalEntries(
  tabs: WorkspaceTab[],
  shells: ShellProfile[],
  activeTabId: string | null,
  activePaneId: string | null,
  gitByPane: Map<string, PaneGitInfo>,
  groups?: readonly Pick<TerminalTabGroup, "id">[],
): TerminalSidebarEntry[] {
  const labels = Object.fromEntries(shells.map((shell) => [shell.id, shell.label]));
  const terminalTabs = tabs.filter(isTerminalTab);
  const validIds = groups ? collectUnambiguousGroupIds(groups).validIds : null;

  return terminalTabs.flatMap((tab, tabIndex) => {
    const resolved = validIds ? resolveTabGroupScope(tab, validIds) : null;
    return tab.panes.map((pane, paneIndex) => {
      const entry = buildPaneEntry(
        tab,
        pane,
        paneIndex,
        tabIndex,
        terminalTabs.length,
        labels,
        activeTabId,
        activePaneId,
        gitByPane.get(pane.id),
      );
      if (!resolved) return entry;
      return {
        ...entry,
        groupId: resolved.kind === "group" ? resolved.groupId : null,
        groupScope: resolved.kind,
      };
    });
  });
}

function pushTabEntries(
  tabList: WorkspaceTerminalTab[],
  entriesByTabId: Map<string, TerminalSidebarEntry[]>,
  sections: TerminalSidebarSection[],
) {
  for (const tab of tabList) {
    const tabEntries = entriesByTabId.get(tab.id);
    if (!tabEntries) continue;
    for (const entry of tabEntries) {
      sections.push({ kind: "entry", entry });
    }
  }
}

export function buildTerminalSidebarSections(
  groups: TerminalTabGroup[],
  collapsedGroupIds: string[],
  tabs: WorkspaceTab[],
  shells: ShellProfile[],
  activeTabId: string | null,
  activePaneId: string | null,
  gitByPane: Map<string, PaneGitInfo>,
): TerminalSidebarSection[] {
  const { validIds } = collectUnambiguousGroupIds(groups);
  const validGroups = sortGroups(groups.filter((group) => validIds.has(group.id)));
  const collapsedSet = new Set(collapsedGroupIds);
  const labels = Object.fromEntries(shells.map((shell) => [shell.id, shell.label]));
  const terminalTabs = tabs.filter(isTerminalTab);

  const tabsByGroupId = new Map<string, WorkspaceTerminalTab[]>();
  const looseTabs: WorkspaceTerminalTab[] = [];
  const unresolvedTabs: WorkspaceTerminalTab[] = [];
  const entriesByTabId = new Map<string, TerminalSidebarEntry[]>();

  for (let tabIndex = 0; tabIndex < terminalTabs.length; tabIndex += 1) {
    const tab = terminalTabs[tabIndex]!;
    const resolved = resolveTabGroupScope(tab, validIds);
    const resolvedGroupId = resolved.kind === "group" ? resolved.groupId : null;

    if (resolved.kind === "group") {
      let bucket = tabsByGroupId.get(resolved.groupId);
      if (!bucket) {
        bucket = [];
        tabsByGroupId.set(resolved.groupId, bucket);
      }
      bucket.push(tab);
    } else if (resolved.kind === "ungrouped") {
      looseTabs.push(tab);
    } else {
      unresolvedTabs.push(tab);
    }

    entriesByTabId.set(
      tab.id,
      tab.panes.map((pane, paneIndex) => ({
        ...buildPaneEntry(
          tab,
          pane,
          paneIndex,
          tabIndex,
          terminalTabs.length,
          labels,
          activeTabId,
          activePaneId,
          gitByPane.get(pane.id),
        ),
        groupId: resolvedGroupId,
        groupScope: resolved.kind,
      })),
    );
  }

  const sections: TerminalSidebarSection[] = [];

  for (const group of validGroups) {
    const groupTabs = tabsByGroupId.get(group.id) ?? [];
    const groupAttention = summarizeGroupAttention(
      groupTabs.flatMap((tab) =>
        tab.panes.map((pane) => ({
          activeAgentId: pane.activeAgentId,
          agentStatus: pane.agentStatus,
          agentStatusSeen: pane.agentStatusSeen,
          agentStatusConfirmedCompletion: pane.agentStatusConfirmedCompletion,
          hasUnseenNotification: pane.hasUnseenNotification,
          isActive: tab.id === activeTabId && pane.id === activePaneId,
        })),
      ),
    );
    const collapsed = collapsedSet.has(group.id);
    sections.push({
      kind: "group-header",
      groupId: group.id,
      name: group.name,
      tabCount: groupTabs.length,
      collapsed,
      color: group.color || "none",
      ...(groupAttention.level !== "none" ? { attention: groupAttention } : {}),
    });
    if (!collapsed) {
      pushTabEntries(groupTabs, entriesByTabId, sections);
    }
  }

  if (looseTabs.length > 0) {
    if (validGroups.length > 0 || unresolvedTabs.length > 0) {
      sections.push({ kind: "ungrouped-header", tabCount: looseTabs.length });
    }
    pushTabEntries(looseTabs, entriesByTabId, sections);
  }

  if (unresolvedTabs.length > 0) {
    sections.push({ kind: "isolated-header", tabCount: unresolvedTabs.length });
    pushTabEntries(unresolvedTabs, entriesByTabId, sections);
  }

  return sections;
}

export type TerminalSidebarCategory =
  | {
      kind: "group";
      groupId: string;
      name: string;
      tabCount: number;
      collapsed: boolean;
      color: TerminalEntryColor;
      attention?: GroupAttentionSummary;
      entries: TerminalSidebarEntry[];
    }
  | {
      kind: "ungrouped";
      showHeader: boolean;
      tabCount?: number;
      entries: TerminalSidebarEntry[];
    }
  | {
      kind: "isolated";
      showHeader: true;
      tabCount: number;
      entries: TerminalSidebarEntry[];
    };

export function groupTerminalSidebarSections(
  sections: TerminalSidebarSection[],
): TerminalSidebarCategory[] {
  const categories: TerminalSidebarCategory[] = [];
  let current: TerminalSidebarCategory | null = null;

  for (const section of sections) {
    if (section.kind === "group-header") {
      if (current) categories.push(current);
      current = {
        kind: "group",
        groupId: section.groupId,
        name: section.name,
        tabCount: section.tabCount,
        collapsed: section.collapsed,
        color: section.color,
        ...(section.attention ? { attention: section.attention } : {}),
        entries: [],
      };
    } else if (section.kind === "ungrouped-header") {
      if (current) categories.push(current);
      current = {
        kind: "ungrouped",
        showHeader: true,
        tabCount: section.tabCount,
        entries: [],
      };
    } else if (section.kind === "isolated-header") {
      if (current) categories.push(current);
      current = {
        kind: "isolated",
        showHeader: true,
        tabCount: section.tabCount,
        entries: [],
      };
    } else if (section.kind === "entry") {
      if (!current) {
        current = { kind: "ungrouped", showHeader: false, entries: [] };
      }
      current.entries.push(section.entry);
    }
  }

  if (current) categories.push(current);
  return categories;
}

export type TerminalWorktreeCluster = {
  kind: "worktree";
  worktreeKey: string;
  label: string;
  path: string;
  entries: TerminalSidebarEntry[];
};

export type TerminalRepoCluster = {
  kind: "repo";
  repoKey: string;
  label: string;
  path: string;
  totalCount: number;
  items: (TerminalSidebarEntry | TerminalWorktreeCluster)[];
};

export type TerminalCategoryItem =
  | TerminalSidebarEntry
  | TerminalWorktreeCluster
  | TerminalRepoCluster;

export function isRepoCluster(item: TerminalCategoryItem): item is TerminalRepoCluster {
  return "kind" in item && item.kind === "repo";
}

export function isWorktreeCluster(
  item: TerminalCategoryItem | TerminalSidebarEntry,
): item is TerminalWorktreeCluster {
  return "kind" in item && item.kind === "worktree";
}

/** Windows-friendly key: unify separators, strip trailing slash, lowercase. */
function normalizePathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function repoDisplayFor(entry: TerminalSidebarEntry): string | null {
  const raw = entry.gitMainRepoRoot || entry.gitRepoRoot || entry.cwd;
  if (!raw || raw === "~") return null;
  return raw;
}

function worktreeDisplayFor(entry: TerminalSidebarEntry): string | null {
  const raw = entry.gitRepoRoot || entry.cwd;
  if (!raw || raw === "~") return null;
  return raw;
}

export function pathClusterKey(entry: TerminalSidebarEntry): string | null {
  const display = repoDisplayFor(entry);
  if (!display) return null;
  return normalizePathKey(display);
}

export function worktreeClusterKey(entry: TerminalSidebarEntry): string | null {
  const display = worktreeDisplayFor(entry);
  if (!display) return null;
  return normalizePathKey(display);
}

function pathBasename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

/** Nest shared repositories and keep linked-worktree folders visible, even for one entry. */
export function nestEntriesByPath(entries: TerminalSidebarEntry[]): TerminalCategoryItem[] {
  const repoCounts = new Map<string, number>();
  for (const entry of entries) {
    const key = pathClusterKey(entry);
    if (!key) continue;
    repoCounts.set(key, (repoCounts.get(key) ?? 0) + 1);
  }

  const emittedRepos = new Set<string>();
  const items: TerminalCategoryItem[] = [];

  for (const entry of entries) {
    const repoKey = pathClusterKey(entry);
    if (!repoKey || ((repoCounts.get(repoKey) ?? 0) < 2 && worktreeClusterKey(entry) === repoKey)) {
      items.push(entry);
      continue;
    }
    if (emittedRepos.has(repoKey)) continue;
    emittedRepos.add(repoKey);

    const members = entries.filter((item) => pathClusterKey(item) === repoKey);
    const repoPath = repoDisplayFor(members[0]!)!;
    const repoLabel = pathBasename(repoPath);

    // Group members by their individual worktree/folder path
    const wtCounts = new Map<string, number>();
    for (const member of members) {
      const wtKey = worktreeClusterKey(member);
      if (!wtKey) continue;
      wtCounts.set(wtKey, (wtCounts.get(wtKey) ?? 0) + 1);
    }

    const distinctWtKeys = Array.from(wtCounts.keys());
    const isSingleMainWorktreeOnly =
      distinctWtKeys.length === 1 && distinctWtKeys[0] === repoKey;

    const repoItems: (TerminalSidebarEntry | TerminalWorktreeCluster)[] = [];

    if (isSingleMainWorktreeOnly) {
      repoItems.push(...members);
    } else {
      const emittedWts = new Set<string>();
      for (const member of members) {
        const wtKey = worktreeClusterKey(member);
        if (!wtKey || (wtKey === repoKey && (wtCounts.get(wtKey) ?? 0) < 2)) {
          repoItems.push(member);
          continue;
        }
        if (emittedWts.has(wtKey)) continue;
        emittedWts.add(wtKey);

        const wtMembers = members.filter((m) => worktreeClusterKey(m) === wtKey);
        const wtPath = worktreeDisplayFor(wtMembers[0]!)!;
        const wtLabel = pathBasename(wtPath);

        repoItems.push({
          kind: "worktree",
          worktreeKey: wtKey,
          label: wtLabel,
          path: wtPath,
          entries: wtMembers,
        });
      }
    }

    items.push({
      kind: "repo",
      repoKey,
      label: repoLabel,
      path: repoPath,
      totalCount: members.length,
      items: repoItems,
    });
  }

  return items;
}

/** Hard-cut: tools are summonable windows, never session-list peers. */
export function buildFeatureEntries(
  _tabs: WorkspaceTab[],
  _activeTabId: string | null,
): FeatureSidebarEntry[] {
  return [];
}
