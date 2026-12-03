import { getSetting, setSetting } from "./settingsStore";
import { createUniqueGroupId } from "./terminalGroupScope";
import type {
  PersistedTerminalTab,
  PersistedTerminalTabGroup,
  PersistedTerminalWorkspaceV1,
  PersistedTerminalWorkspaceV2,
  PersistedWorkspacePane,
  TerminalEntryColor,
  TerminalGroupScope,
} from "../types/terminal";

const WORKSPACE_TERMINAL_TABS_KEY = "oterm:workspace-terminal-tabs";

export const EMPTY_TERMINAL_WORKSPACE: PersistedTerminalWorkspaceV2 = {
  version: 2,
  groups: [],
  collapsedGroupIds: [],
  tabs: [],
  activeTabIndex: 0,
  activePaneIndex: 0,
};

function isTerminalColor(value: unknown): value is TerminalEntryColor {
  return typeof value === "string";
}

function isValidGroupScopeValue(value: unknown): value is TerminalGroupScope {
  return value === "group" || value === "ungrouped" || value === "unresolved";
}

function parsePane(value: unknown): PersistedWorkspacePane | null {
  if (!value || typeof value !== "object") return null;
  const pane = value as Record<string, unknown>;
  if (typeof pane.shellId !== "string" || !pane.shellId) return null;
  if (typeof pane.cwd !== "string" || !pane.cwd) return null;
  const customTitle =
    pane.customTitle === null
      ? null
      : typeof pane.customTitle === "string"
        ? pane.customTitle
        : null;
  const sshEndpointId =
    pane.sshEndpointId === null || typeof pane.sshEndpointId === "string"
      ? pane.sshEndpointId
      : null;
  return { shellId: pane.shellId, cwd: pane.cwd, customTitle, sshEndpointId };
}

function parseGroup(value: unknown): PersistedTerminalTabGroup | null {
  if (!value || typeof value !== "object") return null;
  const group = value as Record<string, unknown>;
  if (typeof group.id !== "string" || !group.id.trim()) return null;
  const name =
    typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Group";
  const order =
    typeof group.order === "number" && Number.isFinite(group.order) ? group.order : 0;
  const color =
    typeof group.color === "string" && isTerminalColor(group.color)
      ? group.color
      : "none";
  const worktreeBasePath =
    typeof group.worktreeBasePath === "string"
      ? group.worktreeBasePath.trim() || null
      : group.worktreeBasePath === null
        ? null
        : undefined;
  return {
    id: group.id,
    name,
    order,
    color,
    ...(worktreeBasePath !== undefined ? { worktreeBasePath } : {}),
  };
}

interface ParsedRawTab {
  title: string;
  color: TerminalEntryColor;
  split: "none" | "horizontal" | "vertical";
  groupId: string | null;
  unresolvedMembership: boolean;
  panes: PersistedWorkspacePane[];
}

function parseTab(value: unknown): ParsedRawTab | null {
  if (!value || typeof value !== "object") return null;
  const tab = value as Record<string, unknown>;
  if (tab.split !== "none" && tab.split !== "horizontal" && tab.split !== "vertical") {
    return null;
  }
  if (!isTerminalColor(tab.color)) return null;
  if (!Array.isArray(tab.panes) || tab.panes.length === 0) return null;

  const panes = tab.panes
    .map(parsePane)
    .filter((pane): pane is PersistedWorkspacePane => pane !== null);
  if (panes.length === 0) return null;

  const title = typeof tab.title === "string" && tab.title.trim() ? tab.title.trim() : "Terminal";
  const split =
    (tab.split === "horizontal" || tab.split === "vertical") && panes.length > 1
      ? tab.split
      : "none";

  let groupId: string | null = null;
  let unresolvedMembership = false;

  const rawScope = tab.groupScope;
  if (rawScope !== undefined && !isValidGroupScopeValue(rawScope)) {
    unresolvedMembership = true;
  } else if (rawScope === "unresolved") {
    unresolvedMembership = true;
  }

  const rawGroupId = tab.groupId;
  if (rawGroupId === undefined || rawGroupId === null) {
    if (rawScope === "group") {
      unresolvedMembership = true;
    }
    groupId = null;
  } else if (typeof rawGroupId === "string" && rawGroupId.trim().length > 0) {
    if (rawScope === "ungrouped") {
      unresolvedMembership = true;
      groupId = null;
    } else {
      groupId = rawGroupId;
    }
  } else {
    // Malformed non-null groupId (e.g. "", "   ", number, object, boolean) must NEVER normalize to public.
    unresolvedMembership = true;
    groupId = null;
  }

  return {
    title,
    color: tab.color,
    split,
    groupId: unresolvedMembership ? null : groupId,
    unresolvedMembership,
    panes: split === "none" ? [panes[0]!] : panes,
  };
}

function parseTabs(rawTabs: unknown): ParsedRawTab[] {
  if (!Array.isArray(rawTabs) || rawTabs.length === 0) return [];
  return rawTabs
    .map(parseTab)
    .filter((tab): tab is ParsedRawTab => tab !== null);
}

function parseGroups(rawGroups: unknown): {
  groups: PersistedTerminalTabGroup[];
  unambiguousValidIds: Set<string>;
} {
  if (!Array.isArray(rawGroups)) {
    return { groups: [], unambiguousValidIds: new Set() };
  }

  const parsed = rawGroups
    .map(parseGroup)
    .filter((group): group is PersistedTerminalTabGroup => group !== null);

  const idCounts = new Map<string, number>();
  for (const group of parsed) {
    idCounts.set(group.id, (idCounts.get(group.id) ?? 0) + 1);
  }

  const unambiguousValidIds = new Set<string>();
  const reservedIds = new Set<string>();
  for (const [id, count] of idCounts) {
    reservedIds.add(id);
    if (count === 1) {
      unambiguousValidIds.add(id);
    }
  }

  const groups: PersistedTerminalTabGroup[] = [];
  for (const group of parsed) {
    if (unambiguousValidIds.has(group.id)) {
      groups.push(group);
    } else {
      // Colliding duplicate group IDs get fresh non-colliding IDs;
      // tabs referencing the ambiguous ID are quarantined as unresolved (fail-closed).
      const freshId = createUniqueGroupId(reservedIds);
      reservedIds.add(freshId);
      groups.push({ ...group, id: freshId });
    }
  }

  return { groups, unambiguousValidIds };
}

function parseActiveIndices(
  data: Record<string, unknown>,
  tabs: { panes: PersistedWorkspacePane[] }[],
): Pick<PersistedTerminalWorkspaceV2, "activeTabIndex" | "activePaneIndex"> {
  const activeTabIndex =
    typeof data.activeTabIndex === "number" && Number.isInteger(data.activeTabIndex)
      ? Math.max(0, Math.min(data.activeTabIndex, tabs.length - 1))
      : 0;

  const maxPaneIndex = tabs[activeTabIndex]?.panes.length ?? 1;
  const activePaneIndex =
    typeof data.activePaneIndex === "number" && Number.isInteger(data.activePaneIndex)
      ? Math.max(0, Math.min(data.activePaneIndex, maxPaneIndex - 1))
      : 0;

  return { activeTabIndex, activePaneIndex };
}

function buildWorkspaceV2(
  groups: PersistedTerminalTabGroup[],
  unambiguousValidIds: ReadonlySet<string>,
  tabs: ParsedRawTab[],
  collapsedGroupIds: string[],
  activeTabIndex: number,
  activePaneIndex: number,
): PersistedTerminalWorkspaceV2 {
  const resolvedTabs: PersistedTerminalTab[] = tabs.map((tab) => {
    if (tab.unresolvedMembership) {
      return {
        title: tab.title,
        color: tab.color,
        split: tab.split,
        groupId: null,
        groupScope: "unresolved",
        panes: tab.panes,
      };
    }

    if (tab.groupId !== null) {
      if (unambiguousValidIds.has(tab.groupId)) {
        return {
          title: tab.title,
          color: tab.color,
          split: tab.split,
          groupId: tab.groupId,
          panes: tab.panes,
        };
      }
      // Dangling or duplicate-collided groupId MUST NOT normalize to public ungrouped.
      return {
        title: tab.title,
        color: tab.color,
        split: tab.split,
        groupId: null,
        groupScope: "unresolved",
        panes: tab.panes,
      };
    }

    return {
      title: tab.title,
      color: tab.color,
      split: tab.split,
      groupId: null,
      panes: tab.panes,
    };
  });

  return {
    version: 2,
    groups,
    collapsedGroupIds: collapsedGroupIds.filter((id) => unambiguousValidIds.has(id)),
    tabs: resolvedTabs,
    activeTabIndex,
    activePaneIndex,
  };
}

function upgradePersistedTerminalWorkspaceV1(
  snapshot: PersistedTerminalWorkspaceV1,
): PersistedTerminalWorkspaceV2 {
  const tabs: ParsedRawTab[] = snapshot.tabs.map((tab) => ({
    title: tab.title,
    color: tab.color,
    split: tab.split,
    groupId: null,
    unresolvedMembership: tab.groupScope === "unresolved",
    panes: tab.panes,
  }));
  return buildWorkspaceV2([], new Set(), tabs, [], snapshot.activeTabIndex, snapshot.activePaneIndex);
}

function parsePersistedTerminalWorkspaceV2(
  raw: unknown,
): PersistedTerminalWorkspaceV2 | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  if (data.version !== 2) return null;

  const tabs = parseTabs(data.tabs);
  if (tabs.length === 0) return null;

  const { groups, unambiguousValidIds } = parseGroups(data.groups);

  const collapsedGroupIds = Array.isArray(data.collapsedGroupIds)
    ? data.collapsedGroupIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];

  const { activeTabIndex, activePaneIndex } = parseActiveIndices(data, tabs);
  return buildWorkspaceV2(
    groups,
    unambiguousValidIds,
    tabs,
    collapsedGroupIds,
    activeTabIndex,
    activePaneIndex,
  );
}

function parsePersistedTerminalWorkspaceV1(
  raw: unknown,
): PersistedTerminalWorkspaceV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  if (data.version !== 1) return null;

  const rawTabs = parseTabs(data.tabs);
  if (rawTabs.length === 0) return null;

  const tabs: PersistedTerminalTab[] = rawTabs.map((tab) => ({
    title: tab.title,
    color: tab.color,
    split: tab.split,
    groupId: null,
    ...(tab.unresolvedMembership || tab.groupId !== null ? { groupScope: "unresolved" as const } : {}),
    panes: tab.panes,
  }));
  const { activeTabIndex, activePaneIndex } = parseActiveIndices(data, tabs);
  return { version: 1, tabs, activeTabIndex, activePaneIndex };
}

export function parsePersistedTerminalWorkspace(
  raw: unknown,
): PersistedTerminalWorkspaceV2 | null {
  const v2 = parsePersistedTerminalWorkspaceV2(raw);
  if (v2) return v2;

  const v1 = parsePersistedTerminalWorkspaceV1(raw);
  if (v1) return upgradePersistedTerminalWorkspaceV1(v1);

  return null;
}

export function loadPersistedTerminalWorkspace(): PersistedTerminalWorkspaceV2 | null {
  const raw = getSetting(WORKSPACE_TERMINAL_TABS_KEY);
  if (!raw) return null;
  try {
    return parsePersistedTerminalWorkspace(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function savePersistedTerminalWorkspace(
  snapshot: PersistedTerminalWorkspaceV2,
): Promise<void> {
  await setSetting(WORKSPACE_TERMINAL_TABS_KEY, JSON.stringify(snapshot));
}
