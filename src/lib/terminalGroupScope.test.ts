import { describe, expect, it } from "vitest";
import {
  canCallerAccessTargetScope,
  collectUnambiguousGroupIds,
  createUniqueGroupId,
  inheritTabGroupMembership,
  resolveReopenGroupMembership,
  resolveTabGroupScope,
} from "./terminalGroupScope";

describe("createUniqueGroupId", () => {
  it("generates unique group IDs that cannot collide with existing persisted IDs", () => {
    const existing = new Set(["group-1", "group-2", "work"]);
    const created = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const id = createUniqueGroupId([...existing, ...created]);
      expect(existing.has(id)).toBe(false);
      expect(created.has(id)).toBe(false);
      expect(id.startsWith("group-")).toBe(true);
      created.add(id);
    }
  });
});

describe("collectUnambiguousGroupIds & resolveTabGroupScope", () => {
  it("excludes duplicate or blank group IDs and fails closed on dangling/malformed/contradictory tabs", () => {
    const { validIds, duplicateIds } = collectUnambiguousGroupIds([
      { id: "g1" },
      { id: "dup" },
      { id: "dup" },
      { id: "   " },
    ]);
    expect([...validIds]).toEqual(["g1"]);
    expect([...duplicateIds]).toEqual(["dup"]);

    expect(resolveTabGroupScope({ groupId: "g1" }, validIds)).toEqual({
      kind: "group",
      groupId: "g1",
    });
    expect(resolveTabGroupScope({ groupId: null }, validIds)).toEqual({ kind: "ungrouped" });
    expect(resolveTabGroupScope({ groupId: null, groupScope: "ungrouped" }, validIds)).toEqual({
      kind: "ungrouped",
    });

    // Fail-closed cases: NEVER normalize to public ungrouped
    expect(resolveTabGroupScope({ groupId: "missing" }, validIds)).toEqual({ kind: "unresolved" });
    expect(resolveTabGroupScope({ groupId: "dup" }, validIds)).toEqual({ kind: "unresolved" });
    expect(resolveTabGroupScope({ groupId: "   " }, validIds)).toEqual({ kind: "unresolved" });
    expect(resolveTabGroupScope({ groupId: null, groupScope: "unresolved" }, validIds)).toEqual({
      kind: "unresolved",
    });
    expect(resolveTabGroupScope({ groupId: null, groupScope: "group" }, validIds)).toEqual({
      kind: "unresolved",
    });
    expect(resolveTabGroupScope({ groupId: "g1", groupScope: "ungrouped" }, validIds)).toEqual({
      kind: "unresolved",
    });
    expect(
      resolveTabGroupScope({ groupId: null, groupScope: "bogus" as any }, validIds),
    ).toEqual({ kind: "unresolved" });
  });
});

describe("canCallerAccessTargetScope", () => {
  it("allows grouped callers to access their own group plus Ungrouped, ungrouped callers only Ungrouped, and denies unresolved on either side", () => {
    const g1 = { kind: "group" as const, groupId: "g1" };
    const g2 = { kind: "group" as const, groupId: "g2" };
    const ungrouped = { kind: "ungrouped" as const };
    const unresolved = { kind: "unresolved" as const };

    // All four valid directions
    expect(canCallerAccessTargetScope(g1, g1)).toBe(true);
    expect(canCallerAccessTargetScope(g1, ungrouped)).toBe(true);
    expect(canCallerAccessTargetScope(g1, g2)).toBe(false);
    expect(canCallerAccessTargetScope(ungrouped, ungrouped)).toBe(true);
    expect(canCallerAccessTargetScope(ungrouped, g1)).toBe(false);

    // Unresolved is denied as caller and as target
    expect(canCallerAccessTargetScope(unresolved, unresolved)).toBe(false);
    expect(canCallerAccessTargetScope(unresolved, ungrouped)).toBe(false);
    expect(canCallerAccessTargetScope(ungrouped, unresolved)).toBe(false);
    expect(canCallerAccessTargetScope(g1, unresolved)).toBe(false);
    expect(canCallerAccessTargetScope(unresolved, g1)).toBe(false);
  });
});

describe("inheritTabGroupMembership & resolveReopenGroupMembership", () => {
  const groups = [{ id: "g1" }, { id: "g2" }];

  it("retains valid group, ungrouped, or fail-closed unresolved when launching agent or terminal", () => {
    expect(inheritTabGroupMembership({ groupId: "g1", groupScope: "group" }, groups)).toEqual({
      groupId: "g1",
      groupScope: "group",
    });
    expect(inheritTabGroupMembership({ groupId: null, groupScope: "ungrouped" }, groups)).toEqual({
      groupId: null,
      groupScope: "ungrouped",
    });
    expect(inheritTabGroupMembership({ groupId: null, groupScope: "unresolved" }, groups)).toEqual({
      groupId: null,
      groupScope: "unresolved",
    });
    expect(inheritTabGroupMembership({ groupId: "deleted", groupScope: "group" }, groups)).toEqual({
      groupId: null,
      groupScope: "unresolved",
    });
    expect(inheritTabGroupMembership(null, groups)).toEqual({
      groupId: null,
      groupScope: "ungrouped",
    });
  });

  it("retains existing group on reopen and fails closed if original group was deleted", () => {
    expect(
      resolveReopenGroupMembership({ groupId: "g1", groupScope: "group" }, groups),
    ).toEqual({
      groupId: "g1",
      groupScope: "group",
      groupMissing: false,
    });

    expect(
      resolveReopenGroupMembership({ groupId: "deleted-group", groupScope: "group" }, groups),
    ).toEqual({
      groupId: null,
      groupScope: "unresolved",
      groupMissing: true,
    });

    expect(
      resolveReopenGroupMembership({ groupId: null, groupScope: "ungrouped" }, groups),
    ).toEqual({
      groupId: null,
      groupScope: "ungrouped",
      groupMissing: false,
    });

    expect(
      resolveReopenGroupMembership({ groupId: null, groupScope: "unresolved" }, groups),
    ).toEqual({
      groupId: null,
      groupScope: "unresolved",
      groupMissing: true,
    });
  });
});
