import { computed, ref, type Ref } from "vue";
import type { TerminalGroupScope, TerminalSidebarEntry } from "../types/terminal";

const DRAG_THRESHOLD_PX = 4;

const TERMINAL_ROW_DRAG_BLOCK_SELECTOR =
  "button, input, textarea, [data-terminal-entry-actions], .term-entry-menu";

export type DragGroupSectionTarget =
  | { kind: "group"; groupId: string }
  | { kind: "ungrouped" }
  | { kind: "isolated" };

export function isTerminalRowDragBlocked(target: Element): boolean {
  return !!target.closest(TERMINAL_ROW_DRAG_BLOCK_SELECTOR);
}

function getTabGroupBounds(listEl: HTMLElement) {
  const groups = new Map<number, { top: number; bottom: number }>();
  const nodes = listEl.querySelectorAll<HTMLElement>("[data-terminal-tab-index]");
  for (const node of nodes) {
    const idx = Number.parseInt(node.dataset.terminalTabIndex ?? "", 10);
    if (!Number.isFinite(idx)) continue;
    const rect = node.getBoundingClientRect();
    const existing = groups.get(idx);
    if (existing) {
      existing.top = Math.min(existing.top, rect.top);
      existing.bottom = Math.max(existing.bottom, rect.bottom);
    } else {
      groups.set(idx, { top: rect.top, bottom: rect.bottom });
    }
  }
  return [...groups.entries()].sort((a, b) => a[1].top - b[1].top);
}

export function resolveDropBeforeIndex(clientY: number, listEl: HTMLElement): number | null {
  const bounds = getTabGroupBounds(listEl);
  if (!bounds.length) return null;
  for (const [index, group] of bounds) {
    const mid = (group.top + group.bottom) / 2;
    if (clientY < mid) return index;
  }
  return bounds[bounds.length - 1]![0] + 1;
}

export const GROUP_SECTION_UNGROUPED_TOKEN = "scope:ungrouped";
export const GROUP_SECTION_ISOLATED_TOKEN = "scope:isolated";
const GROUP_SECTION_GROUP_PREFIX = "group:";

export function encodeGroupSectionTarget(target: DragGroupSectionTarget): string {
  if (target.kind === "ungrouped") return GROUP_SECTION_UNGROUPED_TOKEN;
  if (target.kind === "isolated") return GROUP_SECTION_ISOLATED_TOKEN;
  if (target.groupId.trim().length === 0) return "";
  return `${GROUP_SECTION_GROUP_PREFIX}${target.groupId}`;
}

export function parseGroupSectionTarget(raw: string): DragGroupSectionTarget | undefined {
  if (raw === GROUP_SECTION_ISOLATED_TOKEN) return { kind: "isolated" };
  if (raw === GROUP_SECTION_UNGROUPED_TOKEN) return { kind: "ungrouped" };
  if (raw.startsWith(GROUP_SECTION_GROUP_PREFIX)) {
    const groupId = raw.slice(GROUP_SECTION_GROUP_PREFIX.length);
    if (groupId.trim().length === 0) return undefined;
    return { kind: "group", groupId };
  }
  // Fail closed on missing, raw/unencoded, or corrupt section markers.
  return undefined;
}

export function parseGroupSectionId(raw: string): string | null | undefined {
  const target = parseGroupSectionTarget(raw);
  if (!target || target.kind === "isolated") return undefined;
  return target.kind === "group" ? target.groupId : null;
}

export function resolveGroupSectionTarget(
  clientY: number,
  listEl: HTMLElement,
): DragGroupSectionTarget | undefined {
  const nodes = listEl.querySelectorAll<HTMLElement>("[data-terminal-group-section]");
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (clientY < rect.top || clientY > rect.bottom) continue;
    return parseGroupSectionTarget(node.dataset.terminalGroupSection ?? "");
  }
  return undefined;
}

export function resolveGroupSection(clientY: number, listEl: HTMLElement): string | null | undefined {
  const target = resolveGroupSectionTarget(clientY, listEl);
  if (!target || target.kind === "isolated") return undefined;
  return target.kind === "group" ? target.groupId : null;
}

export function resolveGroupHeader(clientY: number, listEl: HTMLElement): boolean {
  const nodes = listEl.querySelectorAll<HTMLElement>("[data-terminal-group-drop]");
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (clientY >= rect.top && clientY <= rect.bottom) return true;
  }
  return false;
}

function entryResolvedScope(
  entry: Pick<TerminalSidebarEntry, "groupId" | "groupScope">,
): TerminalGroupScope {
  if (entry.groupScope === "unresolved") return "unresolved";
  if (entry.groupScope === "ungrouped") return "ungrouped";
  if (entry.groupScope === "group") return entry.groupId ? "group" : "unresolved";
  return entry.groupId ? "group" : "ungrouped";
}

function indexBeforeSection(
  entries: TerminalSidebarEntry[],
  target: DragGroupSectionTarget,
  excludeTabId: string,
): number {
  let index = 0;
  for (const entry of entries) {
    if (entry.isFirstPaneOfTab && entry.tabId !== excludeTabId) {
      const scope = entryResolvedScope(entry);
      const matches =
        target.kind === "group"
          ? scope === "group" && entry.groupId === target.groupId
          : target.kind === "ungrouped"
            ? scope === "ungrouped"
            : scope === "unresolved";
      if (matches) return index;
      index++;
    }
  }
  return index;
}

export interface DragDropOutcome {
  shouldDrop: boolean;
  targetIndex: number;
  explicitGroupId: string | null | undefined;
}

/**
 * Pure drop-outcome resolver that keeps `unresolved` (`Isolated`) membership strictly distinct
 * from public `Ungrouped`:
 * - Reordering inside `Isolated` NEVER emits `groupId = null` (preserves `unresolved` scope).
 * - Dragging an `Isolated` tab onto `Ungrouped` or a valid group triggers an explicit move EVEN
 *   when `terminalTabIndex` does not change (`moved === false`).
 */
export function resolveDragDropOutcome(input: {
  fromTerminalIndex: number;
  beforeIndex: number | null;
  tabCount: number;
  currentGroupId: string | null;
  currentGroupScope?: TerminalGroupScope;
  targetSection: DragGroupSectionTarget | undefined;
}): DragDropOutcome {
  if (input.beforeIndex == null || input.fromTerminalIndex < 0) {
    return { shouldDrop: false, targetIndex: input.fromTerminalIndex, explicitGroupId: undefined };
  }

  let targetIndex = input.beforeIndex;
  if (targetIndex > input.fromTerminalIndex) targetIndex -= 1;

  const moved =
    targetIndex !== input.fromTerminalIndex &&
    targetIndex >= 0 &&
    targetIndex < input.tabCount;

  const currentScope = entryResolvedScope({
    groupId: input.currentGroupId,
    groupScope: input.currentGroupScope,
  });

  if (!input.targetSection || input.targetSection.kind === "isolated") {
    return {
      shouldDrop: moved,
      targetIndex,
      explicitGroupId: undefined,
    };
  }

  const explicitGroupId =
    input.targetSection.kind === "group" ? input.targetSection.groupId : null;
  const membershipChanged =
    input.targetSection.kind === "ungrouped"
      ? currentScope !== "ungrouped" || input.currentGroupId !== null
      : currentScope !== "group" || input.currentGroupId !== input.targetSection.groupId;

  if (moved || membershipChanged) {
    return {
      shouldDrop: true,
      targetIndex: Math.max(0, Math.min(targetIndex, input.tabCount)),
      explicitGroupId,
    };
  }

  return { shouldDrop: false, targetIndex, explicitGroupId: undefined };
}

function getVisualTabs(listEl: HTMLElement) {
  const nodes = listEl.querySelectorAll<HTMLElement>("[data-terminal-tab-id]");
  const tabs: Array<{ tabId: string; rect: DOMRect }> = [];
  const seenIds = new Set<string>();
  for (const node of nodes) {
    const tabId = node.dataset.terminalTabId;
    if (!tabId || seenIds.has(tabId)) continue;
    seenIds.add(tabId);
    tabs.push({
      tabId,
      rect: node.getBoundingClientRect(),
    });
  }
  return tabs.sort((a, b) => a.rect.top - b.rect.top);
}

export function useTerminalTabDragReorder(
  entriesRef: Ref<TerminalSidebarEntry[]>,
  onDrop: (tabId: string, toTerminalIndex: number, groupId?: string | null) => void,
) {
  const draggingTabId = ref<string | null>(null);
  const dropBeforeIndex = ref<number | null>(null);
  const dropSection = ref<DragGroupSectionTarget | undefined>(undefined);
  const dropInGroupSection = ref(false);
  const dropShowsInsertLine = ref(true);

  // Smooth drag calculations
  const draggedHeight = ref<number>(0);
  const dragDisplacementX = ref<number>(0);
  const dragDisplacementY = ref<number>(0);
  const draggedTerminalIndex = ref<number>(-1);
  const dropVisualTargetIndex = ref<number | null>(null);

  // Cached geometry data to prevent layout calculations during active dragging
  interface CachedGroupSection {
    target: DragGroupSectionTarget;
    rect: DOMRect;
  }

  interface CachedVisualTab {
    tabId: string;
    top: number;
    bottom: number;
    height: number;
  }

  let cachedBounds: Array<[number, { top: number; bottom: number }]> = [];
  let cachedGroupSections: CachedGroupSection[] = [];
  let cachedGroupHeaders: DOMRect[] = [];
  let cachedVisualTabs: CachedVisualTab[] = [];

  function resolveVisualTargetIndex(adjustedClientY: number): number {
    if (!cachedVisualTabs.length) return 0;
    for (let i = 0; i < cachedVisualTabs.length; i++) {
      const tab = cachedVisualTabs[i];
      const mid = (tab.top + tab.bottom) / 2;
      if (adjustedClientY < mid) {
        return i;
      }
    }
    return cachedVisualTabs.length;
  }

  function resolveDropBeforeIndexCached(adjustedClientY: number): number | null {
    if (!cachedBounds.length) return null;
    for (const [index, group] of cachedBounds) {
      const mid = (group.top + group.bottom) / 2;
      if (adjustedClientY < mid) return index;
    }
    return cachedBounds[cachedBounds.length - 1]![0] + 1;
  }

  function resolveGroupSectionCached(adjustedClientY: number): DragGroupSectionTarget | undefined {
    for (const item of cachedGroupSections) {
      if (adjustedClientY >= item.rect.top && adjustedClientY <= item.rect.bottom) {
        return item.target;
      }
    }
    return undefined;
  }

  function resolveGroupHeaderCached(adjustedClientY: number): boolean {
    for (const rect of cachedGroupHeaders) {
      if (adjustedClientY >= rect.top && adjustedClientY <= rect.bottom) {
        return true;
      }
    }
    return false;
  }


  function updateDropStateCached(adjustedClientY: number, tabId: string) {
    const beforeIndex = resolveDropBeforeIndexCached(adjustedClientY);
    const targetSection = resolveGroupSectionCached(adjustedClientY);

    // Track visual target index in the visible list for anim shifting
    dropVisualTargetIndex.value = resolveVisualTargetIndex(adjustedClientY);

    if (targetSection !== undefined) {
      dropSection.value = targetSection;
      dropInGroupSection.value = targetSection.kind !== "isolated";
      const overHeader = resolveGroupHeaderCached(adjustedClientY);
      if (beforeIndex == null || overHeader) {
        dropBeforeIndex.value = indexBeforeSection(entriesRef.value, targetSection, tabId);
        dropShowsInsertLine.value = false;
      } else {
        dropBeforeIndex.value = beforeIndex;
        dropShowsInsertLine.value = true;
      }
      return;
    }

    dropSection.value = undefined;
    dropInGroupSection.value = false;
    dropShowsInsertLine.value = true;
    dropBeforeIndex.value = beforeIndex;
  }

  function onDragPointerDown(
    tabId: string,
    terminalTabIndex: number,
    event: PointerEvent,
    listEl: HTMLElement | null,
    handleEl: HTMLElement | null,
  ) {
    if (event.button !== 0 || !listEl || !handleEl) return;

    const handle = handleEl;
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let active = false;
    let startScrollTop = listEl.scrollTop;

    const onMove = (e: PointerEvent) => {
      if (!active) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < DRAG_THRESHOLD_PX) return;
        active = true;
        e.preventDefault();
        e.stopPropagation();
        handle.setPointerCapture(pointerId);
        draggingTabId.value = tabId;
        draggedTerminalIndex.value = terminalTabIndex;

        // Measure all split panes belonging to this tab for correct visual shift height
        const paneNodes = listEl.querySelectorAll<HTMLElement>(`[data-terminal-tab-id="${tabId}"]`);
        let totalHeight = 0;
        for (const node of paneNodes) {
          totalHeight += node.getBoundingClientRect().height + 4; // height + gap-1 (4px)
        }
        draggedHeight.value = totalHeight;

        // Cache positions at drag start to eliminate layout calculations and jitter
        startScrollTop = listEl.scrollTop;
        cachedBounds = getTabGroupBounds(listEl);

        cachedGroupSections = [];
        const sectionNodes = listEl.querySelectorAll<HTMLElement>(`[data-terminal-group-section]`);
        for (const node of sectionNodes) {
          const target = parseGroupSectionTarget(node.dataset.terminalGroupSection ?? "");
          if (!target) continue;
          cachedGroupSections.push({
            target,
            rect: node.getBoundingClientRect(),
          });
        }

        cachedGroupHeaders = [];
        const headerNodes = listEl.querySelectorAll<HTMLElement>("[data-terminal-group-drop]");
        for (const node of headerNodes) {
          cachedGroupHeaders.push(node.getBoundingClientRect());
        }

        cachedVisualTabs = getVisualTabs(listEl).map((t) => ({
          tabId: t.tabId,
          top: t.rect.top,
          bottom: t.rect.bottom,
          height: t.rect.height,
        }));

        dropBeforeIndex.value = terminalTabIndex;
        dropSection.value = undefined;
        dropInGroupSection.value = false;
        dropShowsInsertLine.value = true;
        dropVisualTargetIndex.value = cachedVisualTabs.findIndex((t) => t.tabId === tabId);
      }

      const currentScrollDiff = listEl.scrollTop - startScrollTop;
      const adjustedClientY = e.clientY + currentScrollDiff;

      dragDisplacementX.value = e.clientX - startX;
      dragDisplacementY.value = e.clientY - startY;

      updateDropStateCached(adjustedClientY, tabId);
    };

    const onEnd = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);

      if (!active) {
        draggedTerminalIndex.value = -1;
        return;
      }

      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }

      const beforeIndex = dropBeforeIndex.value;
      const targetSection = dropSection.value;

      draggingTabId.value = null;
      dropBeforeIndex.value = null;
      dropSection.value = undefined;
      dropInGroupSection.value = false;
      dropShowsInsertLine.value = true;
      draggedTerminalIndex.value = -1;
      dragDisplacementX.value = 0;
      dragDisplacementY.value = 0;
      draggedHeight.value = 0;
      dropVisualTargetIndex.value = null;

      cachedBounds = [];
      cachedGroupSections = [];
      cachedGroupHeaders = [];
      cachedVisualTabs = [];

      const draggedEntry = entriesRef.value.find(
        (entry) => entry.tabId === tabId && entry.isFirstPaneOfTab,
      );
      const outcome = resolveDragDropOutcome({
        fromTerminalIndex: terminalTabIndex,
        beforeIndex,
        tabCount: terminalTabCount.value,
        currentGroupId: draggedEntry?.groupId ?? null,
        currentGroupScope: draggedEntry?.groupScope,
        targetSection,
      });

      if (outcome.shouldDrop) {
        onDrop(tabId, outcome.targetIndex, outcome.explicitGroupId);
      }
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  }

  const terminalTabCount = computed(() => {
    let count = 0;
    for (const e of entriesRef.value) {
      if (e.isFirstPaneOfTab) count++;
    }
    return count;
  });

  function isDropTarget(entry: TerminalSidebarEntry) {
    return (
      dropBeforeIndex.value != null &&
      dropShowsInsertLine.value &&
      entry.isFirstPaneOfTab &&
      entry.terminalTabIndex === dropBeforeIndex.value
    );
  }

  function isDropTargetAfter(entry: TerminalSidebarEntry) {
    const beforeIndex = dropBeforeIndex.value;
    const tabCount = terminalTabCount.value;
    return (
      beforeIndex != null &&
      dropShowsInsertLine.value &&
      beforeIndex === tabCount &&
      entry.isFirstPaneOfTab &&
      entry.terminalTabIndex === tabCount - 1
    );
  }

  function isGroupDropTarget(target: DragGroupSectionTarget): boolean {
    if (!dropInGroupSection.value || !dropSection.value) return false;
    if (target.kind === "isolated") return false;
    if (target.kind === "ungrouped") return dropSection.value.kind === "ungrouped";
    return dropSection.value.kind === "group" && dropSection.value.groupId === target.groupId;
  }

  function isDraggingTab(entry: TerminalSidebarEntry) {
    return draggingTabId.value === entry.tabId;
  }

  function getEntryDragStyle(entry: TerminalSidebarEntry) {
    if (draggingTabId.value === null) return undefined;

    // Dragged entry style: lifted, follow pointer with shadow, no transitions
    if (entry.tabId === draggingTabId.value) {
      return {
        transform: `translate3d(${dragDisplacementX.value}px, ${dragDisplacementY.value}px, 0) scale(1.02)`,
        zIndex: 50,
        pointerEvents: "none" as const,
        boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.4), 0 8px 10px -6px rgba(0, 0, 0, 0.4)",
        transition: "none",
      };
    }

    // Other entries style: shift up or down to make a gap
    if (
      dropBeforeIndex.value === null ||
      draggedTerminalIndex.value === -1 ||
      !cachedVisualTabs.length ||
      dropVisualTargetIndex.value === null
    ) {
      return undefined;
    }

    const from = cachedVisualTabs.findIndex((t) => t.tabId === draggingTabId.value);
    if (from === -1) return undefined;

    const visualIndex = cachedVisualTabs.findIndex((t) => t.tabId === entry.tabId);
    if (visualIndex === -1) return undefined;

    const target = dropVisualTargetIndex.value;
    const H = draggedHeight.value;

    let shiftY = 0;
    if (from < target) {
      if (visualIndex > from && visualIndex < target) {
        shiftY = -H;
      }
    } else if (from > target) {
      if (visualIndex >= target && visualIndex < from) {
        shiftY = H;
      }
    }

    if (shiftY !== 0) {
      return {
        transform: `translate3d(0, ${shiftY}px, 0)`,
        transition: "transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)",
      };
    }

    return {
      transform: "translate3d(0, 0, 0)",
      transition: "transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
  }

  return {
    draggingTabId,
    dropBeforeIndex,
    onDragPointerDown,
    isDropTarget,
    isDropTargetAfter,
    isGroupDropTarget,
    isDraggingTab,
    getEntryDragStyle,
  };
}
