import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import type { TerminalSidebarEntry } from "../types/terminal";
import {
  encodeGroupSectionTarget,
  GROUP_SECTION_ISOLATED_TOKEN,
  GROUP_SECTION_UNGROUPED_TOKEN,
  isTerminalRowDragBlocked,
  parseGroupSectionId,
  parseGroupSectionTarget,
  resolveDragDropOutcome,
  resolveDropBeforeIndex,
  resolveGroupHeader,
  resolveGroupSection,
  resolveGroupSectionTarget,
  useTerminalTabDragReorder,
} from "./useTerminalTabDragReorder";

function mockRect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: 100,
    width: 100,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function mockNode(dataset: Record<string, string>, top: number, bottom: number): HTMLElement {
  return {
    dataset,
    getBoundingClientRect: () => mockRect(top, bottom),
  } as HTMLElement;
}

function buildListFixture() {
  const workToken = encodeGroupSectionTarget({ kind: "group", groupId: "g1" });
  const workSection = mockNode({ terminalGroupSection: workToken }, 0, 200);
  const workHeader = mockNode({ terminalGroupDrop: workToken, groupId: workToken }, 0, 30);
  const workEntry = mockNode({ terminalTabIndex: "0" }, 40, 90);
  const ungroupedSection = mockNode(
    { terminalGroupSection: GROUP_SECTION_UNGROUPED_TOKEN },
    210,
    320,
  );
  const ungroupedEntry = mockNode({ terminalTabIndex: "1" }, 240, 300);

  return {
    querySelectorAll(selector: string) {
      if (selector === "[data-terminal-group-section]") {
        return [workSection, ungroupedSection] as unknown as NodeListOf<HTMLElement>;
      }
      if (selector === "[data-terminal-group-drop]") {
        return [workHeader] as unknown as NodeListOf<HTMLElement>;
      }
      if (selector === "[data-terminal-tab-index]") {
        return [workEntry, ungroupedEntry] as unknown as NodeListOf<HTMLElement>;
      }
      return [] as unknown as NodeListOf<HTMLElement>;
    },
  } as HTMLElement;
}

describe("isTerminalRowDragBlocked", () => {
  function mockElement(tag: string, attrs: Record<string, string> = {}): HTMLElement {
    const el = {
      tagName: tag.toUpperCase(),
      closest(selector: string) {
        if (selector.includes("data-terminal-entry-actions") && attrs.actions) return el;
        if (selector.includes("button") && tag === "button") return el;
        if (selector.includes("term-entry-menu") && attrs.menu) return el;
        if (parent) return parent.closest(selector);
        return null;
      },
    } as unknown as HTMLElement;
    let parent: HTMLElement | null = null;

    const setParent = (p: HTMLElement | null) => {
      parent = p;
    };
    (el as any).setParent = setParent;
    return el;
  }

  function buildEntryDom() {
    const root = mockElement("div", { menuRoot: "1" });
    const row = mockElement("div");
    const content = mockElement("span");
    const actions = mockElement("div", { actions: "1" });
    const closeBtn = mockElement("button");

    (root as any).setParent(null);
    (row as any).setParent(root);
    (content as any).setParent(row);
    (actions as any).setParent(row);
    (closeBtn as any).setParent(actions);

    return { root, row, content, actions, closeBtn };
  }

  it("allows drag from row content even when entry has menu-root wrapper", () => {
    const { content } = buildEntryDom();
    expect(isTerminalRowDragBlocked(content)).toBe(false);
  });

  it("blocks drag from action buttons area", () => {
    const { closeBtn } = buildEntryDom();
    expect(isTerminalRowDragBlocked(closeBtn)).toBe(true);
  });

  it("blocks drag from actions wrapper", () => {
    const { actions } = buildEntryDom();
    expect(isTerminalRowDragBlocked(actions)).toBe(true);
  });
});

describe("parseGroupSectionId", () => {
  it("maps encoded ungrouped token to null and fails closed on empty/raw/corrupt markers", () => {
    expect(parseGroupSectionId(GROUP_SECTION_UNGROUPED_TOKEN)).toBeNull();
    expect(parseGroupSectionId(GROUP_SECTION_ISOLATED_TOKEN)).toBeUndefined();
    expect(parseGroupSectionId("ungrouped")).toBeUndefined();
    expect(parseGroupSectionId("isolated")).toBeUndefined();
    expect(parseGroupSectionId("null")).toBeUndefined();
    expect(parseGroupSectionId("")).toBeUndefined();
    expect(parseGroupSectionId("group:")).toBeUndefined();
    expect(parseGroupSectionId("group:   ")).toBeUndefined();
  });

  it("round-trips valid and reserved-word private group ids collision-free", () => {
    expect(parseGroupSectionId(encodeGroupSectionTarget({ kind: "group", groupId: "g1" }))).toBe("g1");
    expect(
      parseGroupSectionId(encodeGroupSectionTarget({ kind: "group", groupId: "isolated" })),
    ).toBe("isolated");
    expect(
      parseGroupSectionId(encodeGroupSectionTarget({ kind: "group", groupId: "ungrouped" })),
    ).toBe("ungrouped");
    expect(
      parseGroupSectionId(encodeGroupSectionTarget({ kind: "group", groupId: "null" })),
    ).toBe("null");
    expect(
      parseGroupSectionId(encodeGroupSectionTarget({ kind: "group", groupId: "scope:ungrouped" })),
    ).toBe("scope:ungrouped");
  });
});

describe("resolveGroupSection", () => {
  it("returns group id when pointer is over an entry inside a section", () => {
    const listEl = buildListFixture();
    expect(resolveGroupSection(65, listEl)).toBe("g1");
  });

  it("returns null when pointer is over the ungrouped section", () => {
    const listEl = buildListFixture();
    expect(resolveGroupSection(260, listEl)).toBeNull();
  });

  it("returns undefined when pointer is outside all sections", () => {
    const listEl = buildListFixture();
    expect(resolveGroupSection(500, listEl)).toBeUndefined();
  });
});

describe("resolveGroupHeader", () => {
  it("detects when pointer is over a group header band", () => {
    const listEl = buildListFixture();
    expect(resolveGroupHeader(10, listEl)).toBe(true);
    expect(resolveGroupHeader(65, listEl)).toBe(false);
  });
});

describe("resolveDropBeforeIndex", () => {
  it("returns insert index based on tab midpoint", () => {
    const listEl = buildListFixture();
    expect(resolveDropBeforeIndex(50, listEl)).toBe(0);
    expect(resolveDropBeforeIndex(250, listEl)).toBe(1);
    expect(resolveDropBeforeIndex(310, listEl)).toBe(2);
  });

  it("handles out-of-order visual tabs correctly using visual top sorting", () => {
    // Visually, entry with index 1 is at the top (top: 40, bottom: 90)
    // and entry with index 0 is at the bottom (top: 240, bottom: 300)
    const topEntry = mockNode({ terminalTabIndex: "1" }, 40, 90);
    const bottomEntry = mockNode({ terminalTabIndex: "0" }, 240, 300);
    const listEl = {
      querySelectorAll(selector: string) {
        if (selector === "[data-terminal-tab-index]") {
          return [topEntry, bottomEntry] as unknown as NodeListOf<HTMLElement>;
        }
        return [] as unknown as NodeListOf<HTMLElement>;
      },
    } as HTMLElement;

    // Hovering above topEntry (Y = 50) should return 1 (the index of topEntry)
    expect(resolveDropBeforeIndex(50, listEl)).toBe(1);
    // Hovering between topEntry and bottomEntry (Y = 150) should return 0 (the index of bottomEntry)
    expect(resolveDropBeforeIndex(150, listEl)).toBe(0);
    // Hovering below bottomEntry (Y = 320) should return 1 (index of the bottom-most entry plus 1, which visually is bottomEntry (index 0) + 1 = 1)
    expect(resolveDropBeforeIndex(320, listEl)).toBe(1);
  });
});

describe("R1-14 isolated drag-drop isolation and same-index explicit move", () => {
  it("parses encoded isolated, ungrouped, and private reserved-id sections distinctly without collision", () => {
    expect(parseGroupSectionTarget(GROUP_SECTION_ISOLATED_TOKEN)).toEqual({ kind: "isolated" });
    expect(parseGroupSectionTarget(GROUP_SECTION_UNGROUPED_TOKEN)).toEqual({ kind: "ungrouped" });
    expect(parseGroupSectionTarget(encodeGroupSectionTarget({ kind: "group", groupId: "g1" }))).toEqual({
      kind: "group",
      groupId: "g1",
    });
    expect(
      parseGroupSectionTarget(encodeGroupSectionTarget({ kind: "group", groupId: "isolated" })),
    ).toEqual({ kind: "group", groupId: "isolated" });
    expect(
      parseGroupSectionTarget(encodeGroupSectionTarget({ kind: "group", groupId: "ungrouped" })),
    ).toEqual({ kind: "group", groupId: "ungrouped" });
    expect(
      parseGroupSectionTarget(encodeGroupSectionTarget({ kind: "group", groupId: "null" })),
    ).toEqual({ kind: "group", groupId: "null" });
    // Raw unencoded or blank strings fail closed to undefined
    expect(parseGroupSectionTarget("isolated")).toBeUndefined();
    expect(parseGroupSectionTarget("ungrouped")).toBeUndefined();
    expect(parseGroupSectionTarget("null")).toBeUndefined();
    expect(parseGroupSectionTarget("")).toBeUndefined();
    expect(encodeGroupSectionTarget({ kind: "group", groupId: "   " })).toBe("");

    const isolatedPrivateSection = mockNode(
      { terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "isolated" }) },
      0,
      100,
    );
    const ungroupedPrivateSection = mockNode(
      { terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "ungrouped" }) },
      110,
      210,
    );
    const nullPrivateSection = mockNode(
      { terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "null" }) },
      220,
      320,
    );
    const publicUngroupedSection = mockNode(
      { terminalGroupSection: GROUP_SECTION_UNGROUPED_TOKEN },
      330,
      420,
    );
    const isolatedSection = mockNode(
      { terminalGroupSection: GROUP_SECTION_ISOLATED_TOKEN },
      430,
      520,
    );
    const corruptSection = mockNode({ terminalGroupSection: "ungrouped" }, 530, 600);
    const listEl = {
      querySelectorAll(selector: string) {
        if (selector === "[data-terminal-group-section]") {
          return [
            isolatedPrivateSection,
            ungroupedPrivateSection,
            nullPrivateSection,
            publicUngroupedSection,
            isolatedSection,
            corruptSection,
          ] as unknown as NodeListOf<HTMLElement>;
        }
        return [] as unknown as NodeListOf<HTMLElement>;
      },
    } as HTMLElement;
    expect(resolveGroupSectionTarget(50, listEl)).toEqual({ kind: "group", groupId: "isolated" });
    expect(resolveGroupSection(50, listEl)).toBe("isolated");
    expect(resolveGroupSectionTarget(150, listEl)).toEqual({ kind: "group", groupId: "ungrouped" });
    expect(resolveGroupSection(150, listEl)).toBe("ungrouped");
    expect(resolveGroupSectionTarget(260, listEl)).toEqual({ kind: "group", groupId: "null" });
    expect(resolveGroupSection(260, listEl)).toBe("null");
    expect(resolveGroupSectionTarget(360, listEl)).toEqual({ kind: "ungrouped" });
    expect(resolveGroupSection(360, listEl)).toBeNull();
    expect(resolveGroupSectionTarget(460, listEl)).toEqual({ kind: "isolated" });
    expect(resolveGroupSection(460, listEl)).toBeUndefined();
    expect(resolveGroupSectionTarget(560, listEl)).toBeUndefined();
    expect(resolveGroupSection(560, listEl)).toBeUndefined();
  });

  it("separates drop highlights, normal reorder, and explicit moves for private literal 'isolated', 'ungrouped', 'null' groups", () => {
    const makeEntry = (
      tabId: string,
      terminalTabIndex: number,
      groupId: string | null,
      groupScope: "group" | "ungrouped" | "unresolved",
    ): TerminalSidebarEntry =>
      ({
        entryId: `${tabId}:p1`,
        tabId,
        paneId: "p1",
        isFirstPaneOfTab: true,
        terminalTabIndex,
        groupId,
        groupScope,
      }) as TerminalSidebarEntry;

    const entries = ref<TerminalSidebarEntry[]>([
      makeEntry("t-priv-iso", 0, "isolated", "group"),
      makeEntry("t-priv-ung", 1, "ungrouped", "group"),
      makeEntry("t-priv-null", 2, "null", "group"),
      makeEntry("t-pub", 3, null, "ungrouped"),
      makeEntry("t-unresolved", 4, null, "unresolved"),
    ]);

    const onDrop = vi.fn();
    const drag = useTerminalTabDragReorder(entries, onDrop);

    const sections = [
      mockNode({ terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "isolated" }) }, 0, 80),
      mockNode({ terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "ungrouped" }) }, 90, 170),
      mockNode({ terminalGroupSection: encodeGroupSectionTarget({ kind: "group", groupId: "null" }) }, 180, 260),
      mockNode({ terminalGroupSection: GROUP_SECTION_UNGROUPED_TOKEN }, 270, 350),
      mockNode({ terminalGroupSection: GROUP_SECTION_ISOLATED_TOKEN }, 360, 440),
    ];
    const headers = [
      mockNode({ terminalGroupDrop: encodeGroupSectionTarget({ kind: "group", groupId: "isolated" }) }, 0, 20),
      mockNode({ terminalGroupDrop: encodeGroupSectionTarget({ kind: "group", groupId: "ungrouped" }) }, 90, 110),
      mockNode({ terminalGroupDrop: encodeGroupSectionTarget({ kind: "group", groupId: "null" }) }, 180, 200),
      mockNode({ terminalGroupDrop: GROUP_SECTION_UNGROUPED_TOKEN }, 270, 290),
      mockNode({ terminalGroupDrop: GROUP_SECTION_ISOLATED_TOKEN }, 360, 380),
    ];
    const tabNodes = [
      mockNode({ terminalTabIndex: "0", terminalTabId: "t-priv-iso" }, 30, 70),
      mockNode({ terminalTabIndex: "1", terminalTabId: "t-priv-ung" }, 120, 160),
      mockNode({ terminalTabIndex: "2", terminalTabId: "t-priv-null" }, 210, 250),
      mockNode({ terminalTabIndex: "3", terminalTabId: "t-pub" }, 300, 340),
      mockNode({ terminalTabIndex: "4", terminalTabId: "t-unresolved" }, 390, 430),
    ];

    const listEl = {
      scrollTop: 0,
      querySelectorAll(selector: string) {
        if (selector === "[data-terminal-group-section]") return sections as unknown as NodeListOf<HTMLElement>;
        if (selector === "[data-terminal-group-drop]") return headers as unknown as NodeListOf<HTMLElement>;
        if (selector === "[data-terminal-tab-index]" || selector === "[data-terminal-tab-id]") {
          return tabNodes as unknown as NodeListOf<HTMLElement>;
        }
        const tabMatch = selector.match(/^\[data-terminal-tab-id="([^"]+)"\]$/);
        if (tabMatch) {
          return tabNodes.filter((n) => n.dataset.terminalTabId === tabMatch[1]) as unknown as NodeListOf<HTMLElement>;
        }
        return [] as unknown as NodeListOf<HTMLElement>;
      },
    } as HTMLElement;

    const createHandle = () => {
      const listeners = new Map<string, Set<(e: PointerEvent) => void>>();
      let captured = false;
      const handle = {
        setPointerCapture: () => {
          captured = true;
        },
        hasPointerCapture: () => captured,
        releasePointerCapture: () => {
          captured = false;
        },
        addEventListener: (type: string, fn: (e: PointerEvent) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: (e: PointerEvent) => void) => {
          listeners.get(type)?.delete(fn);
        },
        dispatch: (type: string, clientY: number) => {
          const ev = {
            button: 0,
            pointerId: 1,
            clientX: 10,
            clientY,
            preventDefault: () => {},
            stopPropagation: () => {},
          } as PointerEvent;
          for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
        },
      };
      return handle;
    };

    // 1. Drag unresolved Isolated tab over private group "isolated" -> ONLY private group "isolated" highlights,
    //    and drop emits explicit groupId === "isolated"!
    const h1 = createHandle();
    drag.onDragPointerDown(
      "t-unresolved",
      4,
      { button: 0, pointerId: 1, clientX: 10, clientY: 410 } as PointerEvent,
      listEl,
      h1 as unknown as HTMLElement,
    );
    h1.dispatch("pointermove", 10); // over private group "isolated" header
    expect(drag.isGroupDropTarget({ kind: "group", groupId: "isolated" })).toBe(true);
    expect(drag.isGroupDropTarget({ kind: "isolated" })).toBe(false);
    expect(drag.isGroupDropTarget({ kind: "ungrouped" })).toBe(false);

    // Move over public Ungrouped header -> ONLY public Ungrouped highlights, NOT private group "ungrouped"!
    h1.dispatch("pointermove", 280);
    expect(drag.isGroupDropTarget({ kind: "ungrouped" })).toBe(true);
    expect(drag.isGroupDropTarget({ kind: "group", groupId: "ungrouped" })).toBe(false);
    expect(drag.isGroupDropTarget({ kind: "group", groupId: "null" })).toBe(false);

    // Move over private group "ungrouped" header -> ONLY private group "ungrouped" highlights!
    h1.dispatch("pointermove", 100);
    expect(drag.isGroupDropTarget({ kind: "group", groupId: "ungrouped" })).toBe(true);
    expect(drag.isGroupDropTarget({ kind: "ungrouped" })).toBe(false);

    // Move back over private group "isolated" header and drop
    h1.dispatch("pointermove", 10);
    h1.dispatch("pointerup", 10);
    expect(onDrop).toHaveBeenLastCalledWith("t-unresolved", 0, "isolated");

    // 2. Drag private group "ungrouped" tab onto public Ungrouped -> explicit groupId === null
    const h2 = createHandle();
    drag.onDragPointerDown(
      "t-priv-ung",
      1,
      { button: 0, pointerId: 1, clientX: 10, clientY: 140 } as PointerEvent,
      listEl,
      h2 as unknown as HTMLElement,
    );
    h2.dispatch("pointermove", 280);
    h2.dispatch("pointerup", 280);
    expect(onDrop).toHaveBeenLastCalledWith("t-priv-ung", 1, null);

    // 3. Drag public Ungrouped tab onto private group "null" -> explicit groupId === "null"
    const h3 = createHandle();
    drag.onDragPointerDown(
      "t-pub",
      3,
      { button: 0, pointerId: 1, clientX: 10, clientY: 320 } as PointerEvent,
      listEl,
      h3 as unknown as HTMLElement,
    );
    h3.dispatch("pointermove", 190);
    h3.dispatch("pointerup", 190);
    expect(onDrop).toHaveBeenLastCalledWith("t-pub", 2, "null");

    // 4. Normal reorder inside private group "isolated" preserves "isolated" membership
    expect(
      resolveDragDropOutcome({
        fromTerminalIndex: 0,
        beforeIndex: 2,
        tabCount: 3,
        currentGroupId: "isolated",
        currentGroupScope: "group",
        targetSection: { kind: "group", groupId: "isolated" },
      }),
    ).toEqual({ shouldDrop: true, targetIndex: 1, explicitGroupId: "isolated" });
  });

  it("reorders inside Isolated without emitting groupId=null, and allows same-index explicit drop from Isolated to Ungrouped or a group", () => {
    // Reordering inside Isolated MUST preserve unresolved scope (explicitGroupId === undefined)
    expect(
      resolveDragDropOutcome({
        fromTerminalIndex: 0,
        beforeIndex: 2,
        tabCount: 2,
        currentGroupId: null,
        currentGroupScope: "unresolved",
        targetSection: { kind: "isolated" },
      }),
    ).toEqual({ shouldDrop: true, targetIndex: 1, explicitGroupId: undefined });

    // Dropping an Isolated tab onto the Ungrouped header at the SAME terminalTabIndex (moved === false)
    // MUST still emit explicitGroupId = null so App.vue runs the barrier + moves with disclosure.
    expect(
      resolveDragDropOutcome({
        fromTerminalIndex: 0,
        beforeIndex: 0,
        tabCount: 2,
        currentGroupId: null,
        currentGroupScope: "unresolved",
        targetSection: { kind: "ungrouped" },
      }),
    ).toEqual({ shouldDrop: true, targetIndex: 0, explicitGroupId: null });

    // Dropping an Isolated tab onto a valid group at the same index explicitly moves it to that group
    expect(
      resolveDragDropOutcome({
        fromTerminalIndex: 0,
        beforeIndex: 0,
        tabCount: 2,
        currentGroupId: null,
        currentGroupScope: "unresolved",
        targetSection: { kind: "group", groupId: "g1" },
      }),
    ).toEqual({ shouldDrop: true, targetIndex: 0, explicitGroupId: "g1" });

    // Dropping a genuinely ungrouped tab onto Ungrouped at the same index remains a no-op
    expect(
      resolveDragDropOutcome({
        fromTerminalIndex: 0,
        beforeIndex: 0,
        tabCount: 2,
        currentGroupId: null,
        currentGroupScope: "ungrouped",
        targetSection: { kind: "ungrouped" },
      }),
    ).toEqual({ shouldDrop: false, targetIndex: 0, explicitGroupId: undefined });
  });
});
