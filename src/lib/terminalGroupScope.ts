import type {
  ClosedTerminalSession,
  TerminalGroupScope,
  TerminalTabGroup,
  WorkspaceTerminalTab,
} from "../types/terminal";

export type ResolvedTabGroupScope =
  | { kind: "group"; groupId: string }
  | { kind: "ungrouped" }
  | { kind: "unresolved" };

export interface TabGroupAssignment {
  groupId: string | null;
  groupScope: TerminalGroupScope;
}

let fallbackGroupCounter = 0;

/**
 * Generate a collision-proof group ID that cannot collide with persisted or live group IDs.
 */
export function createUniqueGroupId(existingIds: Iterable<string>): string {
  const taken = new Set(existingIds);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    let candidate: string;
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      candidate = `group-${crypto.randomUUID()}`;
    } else {
      fallbackGroupCounter += 1;
      candidate = `group-${Date.now().toString(36)}-${fallbackGroupCounter}-${Math.random().toString(36).slice(2, 10)}`;
    }
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  let suffix = 1;
  while (taken.has(`group-fallback-${suffix}`)) {
    suffix += 1;
  }
  return `group-fallback-${suffix}`;
}

/**
 * Compute unambiguous valid group IDs (excluding empty/whitespace or duplicate IDs).
 */
export function collectUnambiguousGroupIds(
  groups: readonly Pick<TerminalTabGroup, "id">[],
): { validIds: Set<string>; duplicateIds: Set<string> } {
  const counts = new Map<string, number>();
  for (const group of groups) {
    if (typeof group.id !== "string" || group.id.trim().length === 0) continue;
    counts.set(group.id, (counts.get(group.id) ?? 0) + 1);
  }
  const validIds = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const [id, count] of counts) {
    if (count === 1) validIds.add(id);
    else duplicateIds.add(id);
  }
  return { validIds, duplicateIds };
}

/**
 * Fail-closed group scope resolver.
 * Unknown, malformed, dangling, or duplicate membership NEVER normalizes to public ungrouped.
 */
export function resolveTabGroupScope(
  tab: Pick<WorkspaceTerminalTab, "groupId" | "groupScope">,
  validGroupIds: ReadonlySet<string>,
): ResolvedTabGroupScope {
  if (tab.groupScope === "unresolved") {
    return { kind: "unresolved" };
  }
  if (
    tab.groupScope !== undefined &&
    tab.groupScope !== "group" &&
    tab.groupScope !== "ungrouped"
  ) {
    return { kind: "unresolved" };
  }

  if (tab.groupId === null) {
    if (tab.groupScope === "group") {
      return { kind: "unresolved" };
    }
    return { kind: "ungrouped" };
  }

  if (typeof tab.groupId !== "string" || tab.groupId.trim().length === 0) {
    return { kind: "unresolved" };
  }

  if (tab.groupScope === "ungrouped") {
    return { kind: "unresolved" };
  }

  if (!validGroupIds.has(tab.groupId)) {
    return { kind: "unresolved" };
  }

  return { kind: "group", groupId: tab.groupId };
}

/**
 * Category scope check for Terminal MCP access:
 * - Unresolved/malformed/dangling membership is fail-closed (never allowed as caller or target).
 * - Grouped caller can access live targets in the exact same valid group and public Ungrouped panes.
 * - Ungrouped caller can only access live targets in the public Ungrouped scope.
 */
export function canCallerAccessTargetScope(
  callerScope: ResolvedTabGroupScope,
  targetScope: ResolvedTabGroupScope,
): boolean {
  if (callerScope.kind === "unresolved" || targetScope.kind === "unresolved") {
    return false;
  }
  if (callerScope.kind === "group") {
    return (
      targetScope.kind === "ungrouped" ||
      (targetScope.kind === "group" && targetScope.groupId === callerScope.groupId)
    );
  }
  return targetScope.kind === "ungrouped";
}

/**
 * Retain group category when launching an agent or creating a terminal from an active tab.
 * Never silently downgrades an unresolved tab to public ungrouped.
 */
export function inheritTabGroupMembership(
  activeTab: Pick<WorkspaceTerminalTab, "groupId" | "groupScope"> | null | undefined,
  groups: readonly Pick<TerminalTabGroup, "id">[],
): TabGroupAssignment {
  if (!activeTab) {
    return { groupId: null, groupScope: "ungrouped" };
  }
  const { validIds } = collectUnambiguousGroupIds(groups);
  const resolved = resolveTabGroupScope(activeTab, validIds);
  if (resolved.kind === "group") {
    return { groupId: resolved.groupId, groupScope: "group" };
  }
  if (resolved.kind === "unresolved") {
    return { groupId: null, groupScope: "unresolved" };
  }
  return { groupId: null, groupScope: "ungrouped" };
}

/**
 * Retain group category when reopening a closed terminal tab.
 * If the tab's original group no longer exists (or was unresolved), fail-closed to "unresolved"
 * instead of silently promoting it to public ungrouped.
 */
export function resolveReopenGroupMembership(
  closed: Pick<ClosedTerminalSession, "groupId" | "groupScope">,
  groups: readonly Pick<TerminalTabGroup, "id">[],
): TabGroupAssignment & { groupMissing: boolean } {
  if (closed.groupScope === "unresolved") {
    return { groupId: null, groupScope: "unresolved", groupMissing: true };
  }
  if (closed.groupId === null || closed.groupId === undefined) {
    if (closed.groupScope === "group") {
      return { groupId: null, groupScope: "unresolved", groupMissing: true };
    }
    return { groupId: null, groupScope: "ungrouped", groupMissing: false };
  }
  const { validIds } = collectUnambiguousGroupIds(groups);
  if (typeof closed.groupId === "string" && validIds.has(closed.groupId)) {
    return { groupId: closed.groupId, groupScope: "group", groupMissing: false };
  }
  return { groupId: null, groupScope: "unresolved", groupMissing: true };
}
