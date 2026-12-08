<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {
  encodeGroupSectionTarget,
  GROUP_SECTION_ISOLATED_TOKEN,
  GROUP_SECTION_UNGROUPED_TOKEN,
  useTerminalTabDragReorder,
  type DragGroupSectionTarget,
} from "../composables/useTerminalTabDragReorder";
import { getGitStatus } from "../lib/gitApi";
import { createGitRefreshQueue } from "../lib/gitRefreshQueue";
import {
  buildFeatureEntries,
  buildTerminalEntries,
  buildTerminalSidebarSections,
  groupTerminalSidebarSections,
  entryAccentColor,
  isRepoCluster,
  isWorktreeCluster,
  nestEntriesByPath,
  type TerminalCategoryItem,
  type TerminalSidebarCategory,
} from "../lib/sidebarEntries";
import { writeClipboardText } from "../lib/clipboard";
import type {
  CreateMenuAction,
  SaveProfileDraft,
  ShellProfile,
  TerminalEntryColor,
  TerminalMenuActionId,
  TerminalSidebarEntry as TerminalSidebarEntryModel,
  TerminalSidebarSection,
  TerminalTabGroup,
  WorkspaceTab,
} from "../types/terminal";
import { isTerminalTab } from "../types/terminal";
import TerminalCreateMenu from "./TerminalCreateMenu.vue";
import TerminalGroupHeader from "./TerminalGroupHeader.vue";
import SidebarBoundEntry from "./SidebarBoundEntry.vue";

const props = defineProps<{
  tabs: WorkspaceTab[];
  terminalGroups: TerminalTabGroup[];
  collapsedGroupIds: string[];
  activeTabId: string | null;
  activePaneId: string | null;
  shells: ShellProfile[];
  defaultShellId: string;
  canReopenClosed: boolean;
  gitRefreshToken?: number;
  gitExplicitRefreshToken?: number;
  gitPollingEnabled?: boolean;
  activePaneGit?: {
    paneId: string;
    branch: string | null;
    isRepo: boolean;
    changedFiles: number;
    additions: number;
    deletions: number;
    repoRoot: string | null;
  };
  widthPx?: number;
  worktreeAvailable?: boolean;
  mcpEnabled?: boolean;
}>();

const emit = defineEmits<{
  select: [tabId: string, paneId: string];
  close: [tabId: string];
  closeMany: [tabIds: string[]];
  add: [shellId?: string, groupId?: string | null];
  split: [shellId: string];
  reopenClosed: [];
  setDefaultShell: [shellId: string];
  renameTab: [tabId: string, title: string];
  moveTab: [tabId: string, direction: "up" | "down"];
  reorderTab: [tabId: string, toTerminalIndex: number, groupId?: string | null];
  colorChange: [tabId: string, color: TerminalEntryColor];
  groupColorChange: [groupId: string, color: TerminalEntryColor];
  saveProfile: [draft: SaveProfileDraft];
  createGroup: [];
  renameGroup: [groupId: string, name: string];
  deleteGroup: [groupId: string];
  toggleGroupCollapsed: [groupId: string];
  moveTabToGroup: [tabId: string, groupId: string | null];
  newGroupAndMove: [tabId: string];
  openWorktreeManager: [];
}>();

const newMenuOpen = ref(false);
const newMenuRef = ref<HTMLElement | null>(null);
const newButtonRef = ref<HTMLElement | null>(null);
const terminalListRef = ref<HTMLElement | null>(null);
const openMenuEntryId = ref<string | null>(null);
const openMenuGroupId = ref<string | null>(null);
const renamingEntryId = ref<string | null>(null);
const renamingGroupId = ref<string | null>(null);
const renamingGroupDraft = ref("");
const toastMessage = ref<string | null>(null);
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

const EMPTY_PANE_GIT: PaneGitInfo = {
  branch: null,
  isRepo: false,
  changedFiles: 0,
  additions: 0,
  deletions: 0,
  repoRoot: null,
  mainRepoRoot: null,
  isWorktree: false,
};

const gitByPane = shallowRef(new Map<string, PaneGitInfo>());
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const featureEntries = computed(() =>
  buildFeatureEntries(props.tabs, props.activeTabId),
);

function featureEntryBadge(
  kind: "pullRequests" | "branchManager" | "issues" | "docker" | "processManager" | "sshSftp" | "settings" | "worktreeManager",
) {
  if (kind === "pullRequests") return "PR";
  if (kind === "branchManager") return "Br";
  if (kind === "worktreeManager") return "Wt";
  if (kind === "issues") return "Is";
  if (kind === "processManager") return "Pm";
  if (kind === "sshSftp") return "SF";
  if (kind === "settings") return "⚙";
  return "Dk";
}

const terminalEntries = computed(() => {
  const entries = buildTerminalEntries(
    props.tabs,
    props.shells,
    props.activeTabId,
    props.activePaneId,
    gitByPane.value,
    props.terminalGroups,
  );
  return applyGitOverride(entries);
});

function applyGitOverride<T extends { paneId: string; gitBranch: string | null; gitIsRepo: boolean; gitChangedFiles: number; gitAdditions: number; gitDeletions: number; gitRepoRoot: string | null }>(
  entries: T[],
): T[] {
  const override = props.activePaneGit;
  if (!override?.paneId) return entries;
  return entries.map((entry) =>
    entry.paneId !== override.paneId
      ? entry
      : {
          ...entry,
          gitBranch: override.branch,
          gitIsRepo: override.isRepo,
          gitChangedFiles: override.changedFiles,
          gitAdditions: override.additions,
          gitDeletions: override.deletions,
          gitRepoRoot: override.repoRoot,
        },
  );
}

const terminalSections = computed((): TerminalSidebarSection[] => {
  const sections = buildTerminalSidebarSections(
    props.terminalGroups,
    props.collapsedGroupIds,
    props.tabs,
    props.shells,
    props.activeTabId,
    props.activePaneId,
    gitByPane.value,
  );
  const override = props.activePaneGit;
  if (!override?.paneId) return sections;
  return sections.map((section) => {
    if (section.kind !== "entry" || section.entry.paneId !== override.paneId) return section;
    return {
      kind: "entry",
      entry: {
        ...section.entry,
        gitBranch: override.branch,
        gitIsRepo: override.isRepo,
        gitChangedFiles: override.changedFiles,
        gitAdditions: override.additions,
        gitDeletions: override.deletions,
        gitRepoRoot: override.repoRoot,
      },
    };
  });
});

const terminalCategories = computed(() => groupTerminalSidebarSections(terminalSections.value));

const nestedCategories = computed(() =>
  terminalCategories.value.map((cat) => ({
    ...cat,
    items: nestEntriesByPath(cat.entries),
  })),
);

/** Session-only repo-cluster collapse; keyed by categoryScope::repoKey. */
const collapsedRepoKeys = shallowRef<string[]>([]);
/** Session-only worktree-cluster collapse; keyed by categoryScope::repoKey::worktreeKey. */
const collapsedWorktreeKeys = shallowRef<string[]>([]);

function categorySectionTarget(category: TerminalSidebarCategory): DragGroupSectionTarget {
  if (category.kind === "group") {
    return { kind: "group", groupId: category.groupId };
  }
  if (category.kind === "isolated") {
    return { kind: "isolated" };
  }
  return { kind: "ungrouped" };
}

function categoryScope(category: TerminalSidebarCategory): string {
  return encodeGroupSectionTarget(categorySectionTarget(category));
}

function repoCollapseKey(category: TerminalSidebarCategory, repoKey: string): string {
  return `${categoryScope(category)}::repo::${repoKey}`;
}

function isRepoCollapsed(category: TerminalSidebarCategory, repoKey: string): boolean {
  return collapsedRepoKeys.value.includes(repoCollapseKey(category, repoKey));
}

function toggleRepoCollapsed(category: TerminalSidebarCategory, repoKey: string) {
  const key = repoCollapseKey(category, repoKey);
  if (collapsedRepoKeys.value.includes(key)) {
    collapsedRepoKeys.value = collapsedRepoKeys.value.filter((id) => id !== key);
  } else {
    collapsedRepoKeys.value = [...collapsedRepoKeys.value, key];
  }
}

function worktreeCollapseKey(
  category: TerminalSidebarCategory,
  repoKey: string,
  worktreeKey: string,
): string {
  return `${categoryScope(category)}::wt::${repoKey}::${worktreeKey}`;
}

function isWorktreeCollapsed(
  category: TerminalSidebarCategory,
  repoKey: string,
  worktreeKey: string,
): boolean {
  return collapsedWorktreeKeys.value.includes(worktreeCollapseKey(category, repoKey, worktreeKey));
}

function toggleWorktreeCollapsed(
  category: TerminalSidebarCategory,
  repoKey: string,
  worktreeKey: string,
) {
  const key = worktreeCollapseKey(category, repoKey, worktreeKey);
  if (collapsedWorktreeKeys.value.includes(key)) {
    collapsedWorktreeKeys.value = collapsedWorktreeKeys.value.filter((id) => id !== key);
  } else {
    collapsedWorktreeKeys.value = [...collapsedWorktreeKeys.value, key];
  }
}

function categoryShowsEntries(
  category: (typeof nestedCategories.value)[number],
): boolean {
  if (category.kind === "group") return !category.collapsed;
  return true;
}

function asSidebarEntry(item: TerminalCategoryItem): TerminalSidebarEntryModel {
  return item as TerminalSidebarEntryModel;
}

const {
  draggingTabId,
  onDragPointerDown,
  isDropTarget,
  isDropTargetAfter,
  isGroupDropTarget,
  isDraggingTab,
  getEntryDragStyle,
} = useTerminalTabDragReorder(terminalEntries, (tabId, toTerminalIndex, groupId) => {
  emit("reorderTab", tabId, toTerminalIndex, groupId);
});

function showToast(message: string) {
  toastMessage.value = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMessage.value = null;
  }, 1800);
}

async function fetchPaneGit(cwd: string): Promise<PaneGitInfo> {
  try {
    const status = await getGitStatus(cwd === "~" ? undefined : cwd);
    return {
      branch: status.branch,
      isRepo: status.isRepo,
      changedFiles: status.changedFiles,
      additions: status.additions,
      deletions: status.deletions,
      repoRoot: status.repoRoot ?? null,
      mainRepoRoot: status.mainRepoRoot ?? status.repoRoot ?? null,
      isWorktree: status.isWorktree ?? false,
    };
  } catch {
    return { ...EMPTY_PANE_GIT };
  }
}

const paneCwds = computed(() => {
  const cwds = new Map<string, string>();
  for (const tab of props.tabs) {
    if (!isTerminalTab(tab)) continue;
    for (const pane of tab.panes) {
      if (pane.cwd) cwds.set(pane.id, pane.cwd);
    }
  }
  return cwds;
});

let gitGeneration = 0;
let menuCwds = new Set<string>();
const gitRefresh = createGitRefreshQueue(async ({ full: allPanes, explicit }) => {
  if (!explicit && props.gitPollingEnabled === false) return;
  const generation = gitGeneration;
  const panes = paneCwds.value;
  const selected = menuCwds;
  menuCwds = new Set();
  const cwds = new Set([...panes.values()].filter((cwd) => allPanes || selected.has(cwd)));
  if (!cwds.size) return;
  const results = new Map(await Promise.all([...cwds].map(async (cwd) => (
    [cwd, await fetchPaneGit(cwd)] as const
  ))));
  if (generation !== gitGeneration) return;

  const next = new Map(gitByPane.value);
  for (const [paneId, cwd] of panes) {
    const res = results.get(cwd);
    if (res) next.set(paneId, res);
  }
  gitByPane.value = next;
});

let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let pollingInterval: number | undefined;

watch(paneCwds, (current, previous) => {
  if (previous && current.size === previous.size && [...current].every(([id, cwd]) => previous.get(id) === cwd)) {
    return;
  }
  gitGeneration += 1;
  if (previous && gitByPane.value.size) {
    gitByPane.value = new Map([...gitByPane.value].filter(([id]) => (
      current.has(id) && previous.get(id) === current.get(id)
    )));
  }
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
  gitRefreshTimer = null;
  if (props.gitPollingEnabled === false) return;
  gitRefreshTimer = setTimeout(() => {
    gitRefreshTimer = null;
    if (props.gitPollingEnabled !== false) void gitRefresh.refresh(true);
  }, 300);
}, { immediate: true, flush: "sync" });

watch(
  [() => props.gitRefreshToken, () => props.gitExplicitRefreshToken],
  ([, explicitToken], [, previousExplicitToken]) => {
    const explicit = explicitToken !== previousExplicitToken;
    if (!explicit && props.gitPollingEnabled === false) return;
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    gitRefreshTimer = null;
    void gitRefresh.refresh(true, explicit);
  },
);

onMounted(() => {
  pollingInterval = window.setInterval(() => {
    if (props.gitPollingEnabled !== false && !gitRefreshTimer && !gitRefresh.busy()) {
      void gitRefresh.refresh(true);
    }
  }, 10000);
});

onBeforeUnmount(() => {
  gitGeneration += 1;
  gitRefresh.dispose();
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
  window.clearInterval(pollingInterval);
});

function selectFeatureTab(tabId: string) {
  emit("select", tabId, "");
}

watch(openMenuEntryId, (entryId) => {
  if (!entryId) return;
  const entry = terminalEntries.value.find((item) => item.entryId === entryId);
  if (entry) {
    menuCwds.add(entry.cwd);
    void gitRefresh.refresh(false, true);
  }
});

function toggleNewMenu() {
  if (props.shells.length === 0) return;
  openMenuEntryId.value = null;
  newMenuOpen.value = !newMenuOpen.value;
}

function onCreateSelect(action: CreateMenuAction) {
  newMenuOpen.value = false;
  if (action.kind === "default-terminal") {
    emit("add", props.defaultShellId, undefined);
    return;
  }
  if (action.kind === "ungrouped-terminal") {
    emit("add", props.defaultShellId, null);
    return;
  }
  if (action.kind === "shell") {
    emit("add", action.shellId, undefined);
    return;
  }
  if (action.kind === "reopen-closed") {
    emit("reopenClosed");
  }
}

function onSetDefaultShell(shellId: string) {
  emit("setDefaultShell", shellId);
  showToast(`${props.shells.find((s) => s.id === shellId)?.label ?? "Shell"} is now default`);
}

function setMenuOpen(entryId: string, open: boolean) {
  openMenuEntryId.value = open ? entryId : null;
  newMenuOpen.value = false;
}

async function copyText(text: string, label: string) {
  try {
    await writeClipboardText(text);
    showToast(label);
  } catch {
    showToast("Copy failed");
  }
}

function findEntry(entryId: string) {
  return terminalEntries.value.find((item) => item.entryId === entryId);
}

function closeTabsRelativeTo(
  entry: TerminalSidebarEntryModel,
  mode: "other" | "below",
) {
  openMenuEntryId.value = null;
  if (mode === "other") {
    const ids = props.tabs.filter((tab) => tab.id !== entry.tabId).map((tab) => tab.id);
    if (ids.length) emit("closeMany", ids);
    return;
  }
  const index = props.tabs.findIndex((tab) => tab.id === entry.tabId);
  if (index === -1) return;
  const ids = props.tabs.slice(index + 1).map((tab) => tab.id);
  if (ids.length) emit("closeMany", ids);
}

function saveEntryAsProfile(entry: TerminalSidebarEntryModel) {
  openMenuEntryId.value = null;
  emit("saveProfile", {
    label: entry.title,
    shellId: entry.shellId,
    cwd: entry.cwd,
    color: entry.tabColor,
  });
  showToast(`Saved profile "${entry.title}"`);
}

function splitEntryPane(entry: TerminalSidebarEntryModel) {
  emit("select", entry.tabId, entry.paneId);
  nextTick(() => {
    emit("split", entry.shellId);
  });
  openMenuEntryId.value = null;
}

async function onEntryAction(entryId: string, actionId: TerminalMenuActionId) {
  const entry = findEntry(entryId);
  if (!entry) return;

  switch (actionId) {
    case "share-session": {
      if (!entry.sessionId) return;
      await copyText(`oterm://session/${entry.sessionId}`, "Share link copied");
      openMenuEntryId.value = null;
      break;
    }
    case "copy-branch":
      if (entry.gitBranch) await copyText(entry.gitBranch, "Copied branch");
      break;
    case "copy-pane-title":
      await copyText(entry.title, "Copied pane title");
      break;
    case "copy-working-directory":
      await copyText(entry.cwd, "Copied working directory");
      break;
    case "rename-tab":
      openMenuEntryId.value = null;
      renamingEntryId.value = entryId;
      break;
    case "move-up":
      emit("moveTab", entry.tabId, "up");
      openMenuEntryId.value = null;
      break;
    case "move-down":
      emit("moveTab", entry.tabId, "down");
      openMenuEntryId.value = null;
      break;
    case "close-tab":
      openMenuEntryId.value = null;
      emit("close", entry.tabId);
      break;
    case "close-other-tabs":
      closeTabsRelativeTo(entry, "other");
      break;
    case "close-tabs-below":
      closeTabsRelativeTo(entry, "below");
      break;
    case "save-as-profile":
      saveEntryAsProfile(entry);
      break;
    case "split-pane":
      splitEntryPane(entry);
      break;
  }
}

function onMoveToGroup(entryId: string, groupId: string | null) {
  const entry = findEntry(entryId);
  if (!entry) return;
  emit("moveTabToGroup", entry.tabId, groupId);
  openMenuEntryId.value = null;
}

function onNewGroupAndMove(entryId: string) {
  const entry = findEntry(entryId);
  if (!entry) return;
  emit("newGroupAndMove", entry.tabId);
  openMenuEntryId.value = null;
}

function startGroupRename(groupId: string, name: string) {
  renamingGroupId.value = groupId;
  renamingGroupDraft.value = name;
}

function commitGroupRename(groupId: string, name: string) {
  renamingGroupId.value = null;
  emit("renameGroup", groupId, name.trim() || "Group");
}

function cancelGroupRename() {
  renamingGroupId.value = null;
}

function getCategoryDropStyle(category: TerminalSidebarCategory) {
  const target = categorySectionTarget(category);
  if (target.kind === "isolated") return undefined;
  const isTarget = isGroupDropTarget(target);
  if (!isTarget) return undefined;

  const colorId = category.kind === "group" ? category.color : "none";
  if (colorId === "none") {
    // Premium subtle steel-grey/white highlight for "none" groups and ungrouped section
    return {
      backgroundColor: "rgba(255, 255, 255, 0.03)",
      borderColor: "rgba(255, 255, 255, 0.15)",
    };
  }

  const hex = entryAccentColor(colorId);
  return {
    backgroundColor: `${hex}0d`, // ~5% opacity
    borderColor: `${hex}40`,     // ~25% opacity
  };
}

function setGroupMenuOpen(groupId: string, open: boolean) {
  openMenuGroupId.value = open ? groupId : null;
  openMenuEntryId.value = null;
  newMenuOpen.value = false;
}

function onEntryColorChange(entryId: string, color: TerminalEntryColor) {
  const entry = findEntry(entryId);
  if (!entry) return;
  emit("colorChange", entry.tabId, color);
  openMenuEntryId.value = null;
}

function onDocumentClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (newMenuOpen.value) {
    if (!newMenuRef.value?.contains(target) && !newButtonRef.value?.contains(target)) {
      newMenuOpen.value = false;
    }
  }
  if (openMenuEntryId.value) {
    const inMenu = (target as Element | null)?.closest("[data-terminal-entry-menu-root]");
    if (!inMenu) openMenuEntryId.value = null;
  }
  if (openMenuGroupId.value) {
    const inMenu = (target as Element | null)?.closest("[data-terminal-group-menu-root]");
    if (!inMenu) openMenuGroupId.value = null;
  }
}

function onSidebarScroll() {
  if (openMenuEntryId.value) openMenuEntryId.value = null;
  if (openMenuGroupId.value) openMenuGroupId.value = null;
  if (renamingEntryId.value) renamingEntryId.value = null;
}

function onRenameCommit(tabId: string, title: string) {
  renamingEntryId.value = null;
  emit("renameTab", tabId, title);
}

function onRenameCancel() {
  renamingEntryId.value = null;
}

function sidebarEntryBind(entry: TerminalSidebarEntryModel) {
  return {
    entry,
    groups: props.terminalGroups,
    mcpEnabled: props.mcpEnabled,
    menuOpen: openMenuEntryId.value === entry.entryId,
    renaming: renamingEntryId.value === entry.entryId,
    dragging: isDraggingTab(entry),
    dropTarget: isDropTarget(entry),
    dropTargetAfter: isDropTargetAfter(entry),
    dragStyle: getEntryDragStyle(entry),
    isDraggingAny: draggingTabId.value !== null,
  };
}

function onSidebarEntryDragStart(
  tabId: string,
  tabIndex: number,
  event: PointerEvent,
  handleEl: HTMLElement,
) {
  onDragPointerDown(tabId, tabIndex, event, terminalListRef.value, handleEl);
}

const sidebarEntryOn = {
  select: (tabId: string, paneId: string) => emit("select", tabId, paneId),
  menuToggle: setMenuOpen,
  action: onEntryAction,
  moveToGroup: onMoveToGroup,
  newGroupAndMove: onNewGroupAndMove,
  colorChange: onEntryColorChange,
  renameCommit: onRenameCommit,
  renameCancel: onRenameCancel,
  dragStart: onSidebarEntryDragStart,
};

onMounted(() => {
  document.addEventListener("mousedown", onDocumentClick);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocumentClick);
  if (toastTimer) clearTimeout(toastTimer);
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
});
</script>

<template>
  <aside
    class="terminal-sidebar relative z-20 flex shrink-0 flex-col bg-[var(--oterm-sidebar)]"
    :style="{ width: widthPx ? `${widthPx}px` : '224px' }"
    @contextmenu.prevent
  >
    <div class="relative px-3 py-2.5">
      <div class="flex items-center justify-between">
        <span class="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--oterm-faint)]">
          Terminals
        </span>

        <div class="flex items-center gap-0.5">
          <button
            type="button"
            class="no-drag flex h-7 w-7 items-center justify-center rounded-md text-[var(--oterm-muted)] btn-premium"
            title="New group"
            aria-label="New group"
            @click.stop="emit('createGroup')"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="M2 3.5h8M2 6.5h5M2 9.5h8" stroke-width="1.2" stroke-linecap="round" />
            </svg>
          </button>

          <button
            ref="newButtonRef"
            type="button"
            class="no-drag flex h-7 w-7 items-center justify-center rounded-md text-[var(--oterm-muted)] btn-premium disabled:opacity-40"
            :class="newMenuOpen ? 'bg-white/5 text-[var(--oterm-text)]' : ''"
            title="New terminal"
            aria-label="New terminal"
            aria-haspopup="menu"
            :aria-expanded="newMenuOpen"
            :disabled="shells.length === 0"
            @click.stop="toggleNewMenu"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor">
              <path d="M6 2.5v7M2.5 6h7" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </button>
        </div>
      </div>

      <div
        v-if="newMenuOpen"
        ref="newMenuRef"
        class="no-drag absolute inset-x-3 top-full z-50 mt-0.5"
      >
        <TerminalCreateMenu
          :shells="shells"
          :default-shell-id="defaultShellId"
          :can-reopen-closed="canReopenClosed"
          @select="onCreateSelect"
          @set-default="onSetDefaultShell"
          @close="newMenuOpen = false"
        />
      </div>
    </div>

    <div
      ref="terminalListRef"
      class="oterm-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden pl-0.5 pr-1 pb-2 sidebar-scroll-container"
      @scroll="onSidebarScroll"
    >
      <div class="flex flex-col min-h-full w-full pointer-events-auto">
      <div v-if="featureEntries.length > 0" class="mb-2 space-y-0.5">
        <p class="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--oterm-faint)]">
          Tools
        </p>
        <button
          v-for="entry in featureEntries"
          :key="entry.entryId"
          type="button"
          class="no-drag group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm btn-premium"
          :class="
            entry.isActive
              ? 'bg-white/[0.08] text-[var(--oterm-text)]'
              : 'text-[var(--oterm-muted)] hover:bg-white/5 hover:text-[var(--oterm-text)]'
          "
          @click="selectFeatureTab(entry.tabId)"
        >
          <span
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--oterm-bg)] text-[10px] font-semibold uppercase text-[var(--oterm-muted)]"
          >
            {{ featureEntryBadge(entry.kind) }}
          </span>
          <span class="min-w-0 flex-1 truncate">{{ entry.title }}</span>
          <span
            role="button"
            tabindex="0"
            class="no-drag shrink-0 rounded p-0.5 text-[var(--oterm-faint)] opacity-0 transition hover:bg-white/10 hover:text-[var(--oterm-text)] group-hover:opacity-100"
            title="Close"
            aria-label="Close tab"
            @click.stop="emit('close', entry.tabId)"
            @keydown.enter.stop="emit('close', entry.tabId)"
            @keydown.space.prevent.stop="emit('close', entry.tabId)"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="M2.5 2.5 7.5 7.5M7.5 2.5 2.5 7.5" stroke-width="1.2" stroke-linecap="round" />
            </svg>
          </span>
        </button>
      </div>

      <p
        v-if="terminalSections.length === 0 && featureEntries.length === 0"
        class="px-1.5 py-2 text-[0.75rem] text-[var(--oterm-faint)]"
      >
        No open terminals
      </p>

      <template v-for="category in nestedCategories" :key="categoryScope(category)">
        <div
          class="rounded-lg border border-transparent transition-all duration-[120ms] group-category flex flex-col gap-1"
          :style="getCategoryDropStyle(category)"
          :data-terminal-group-section="categoryScope(category)"
        >
           <TerminalGroupHeader
            v-if="category.kind === 'group'"
            data-terminal-group-menu-root
            :group-id="category.groupId"
            :name="category.name"
            :tab-count="category.tabCount"
            :collapsed="category.collapsed"
            :color="category.color"
            :attention="category.attention"
            :renaming="renamingGroupId === category.groupId"
            :menu-open="openMenuGroupId === category.groupId"
            v-model:rename-value="renamingGroupDraft"
            :is-dragging-any="draggingTabId !== null"
            @toggle-collapse="emit('toggleGroupCollapsed', category.groupId)"
            @rename-commit="(name) => commitGroupRename(category.groupId, name)"
            @rename-cancel="cancelGroupRename"
            @delete-group="emit('deleteGroup', category.groupId)"
            @color-change="(color) => emit('groupColorChange', category.groupId, color)"
            @menu-toggle="(open) => setGroupMenuOpen(category.groupId, open)"
            @start-rename="startGroupRename(category.groupId, category.name)"
          />

          <div
            v-else-if="category.kind === 'isolated'"
            class="no-drag flex w-full items-center gap-1 rounded-md px-1.5 py-1 text-left transition select-none mt-2.5"
            :data-terminal-group-drop="GROUP_SECTION_ISOLATED_TOKEN"
            :data-group-id="GROUP_SECTION_ISOLATED_TOKEN"
          >
            <span class="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--oterm-faint)]">
              Isolated
            </span>
            <span
              class="shrink-0 rounded border border-white/10 bg-white/[0.04] px-1 py-px text-[8px] font-medium uppercase tracking-wider text-[var(--oterm-muted)]"
              title="Isolated from Terminal MCP — move explicitly to a group or Ungrouped to change visibility"
            >
              Isolated
            </span>
            <span class="shrink-0 font-mono text-[10px] text-[var(--oterm-faint)]">({{ category.tabCount }})</span>
          </div>

          <div
            v-else-if="category.showHeader"
            class="no-drag flex w-full items-center gap-1 rounded-md px-1.5 py-1 text-left transition select-none mt-2.5"
            :data-terminal-group-drop="GROUP_SECTION_UNGROUPED_TOKEN"
            :data-group-id="GROUP_SECTION_UNGROUPED_TOKEN"
          >
            <span class="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--oterm-faint)]">
              Ungrouped
            </span>
            <span
              v-if="mcpEnabled"
              class="shrink-0 rounded border border-amber-400/25 bg-amber-500/10 px-1 py-px text-[8px] font-medium uppercase tracking-wider text-amber-300"
              title="Ungrouped screens are publicly readable by connected local agents"
            >
              Shared
            </span>
            <span class="shrink-0 font-mono text-[10px] text-[var(--oterm-faint)]">({{ category.tabCount }})</span>
          </div>

          <div
            v-if="categoryShowsEntries(category) && category.items.length > 0"
            class="flex flex-col gap-1"
            :class="
              category.kind === 'group'
                ? 'group-guide-line mt-0.5 ml-1.5 pl-1'
                : ''
            "
            :style="
              category.kind === 'group'
                ? {
                    '--guide-color-base':
                      category.color === 'none'
                        ? 'rgba(255, 255, 255, 0.04)'
                        : `${entryAccentColor(category.color)}12`,
                    '--guide-color-hover':
                      category.color === 'none'
                        ? 'rgba(255, 255, 255, 0.14)'
                        : `${entryAccentColor(category.color)}28`,
                  }
                : undefined
            "
          >
            <template
              v-for="item in category.items"
              :key="
                isRepoCluster(item)
                  ? `repo:${item.repoKey}`
                  : isWorktreeCluster(item)
                    ? `wt:${item.worktreeKey}`
                    : item.entryId
              "
            >
              <!-- 1. Repository Cluster Header -->
              <div v-if="isRepoCluster(item)" class="flex flex-col gap-1 first:mt-0 mt-2.5 mb-1.5">
                <button
                  type="button"
                  class="no-drag group/repo flex w-full items-center gap-1 rounded-md px-1 py-1 text-left transition select-none hover:bg-white/[0.03]"
                  :title="item.path"
                  :aria-expanded="!isRepoCollapsed(category, item.repoKey)"
                  :aria-label="
                    isRepoCollapsed(category, item.repoKey)
                      ? `Expand ${item.label}`
                      : `Collapse ${item.label}`
                  "
                  @click="toggleRepoCollapsed(category, item.repoKey)"
                >
                  <span class="flex h-5 w-3 shrink-0 items-center justify-center text-[var(--oterm-faint)]">
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      class="transition-transform duration-[120ms]"
                      :class="isRepoCollapsed(category, item.repoKey) ? '' : 'rotate-90'"
                    >
                      <polyline points="6 3 11 8 6 13" />
                    </svg>
                  </span>
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    class="shrink-0 text-[var(--oterm-muted)]"
                  >
                    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 2h4.5A1.5 1.5 0 0 1 14 6.5v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-8z" />
                  </svg>
                  <span
                    class="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-[0.04em] text-[var(--oterm-muted)] group-hover/repo:text-[var(--oterm-text)]"
                  >
                    {{ item.label }}
                  </span>
                  <span class="shrink-0 font-mono text-[10px] text-[var(--oterm-faint)]">
                    {{ item.totalCount }}
                  </span>
                </button>

                <!-- Repo Sub-Items (Worktrees + Direct entries) -->
                <div
                  v-if="!isRepoCollapsed(category, item.repoKey)"
                  class="group-guide-line ml-1.5 pl-1 flex flex-col gap-1 mt-0.5"
                  style="--guide-color-base: rgba(255, 255, 255, 0.04); --guide-color-hover: rgba(255, 255, 255, 0.14)"
                >
                  <template
                    v-for="subItem in item.items"
                    :key="isWorktreeCluster(subItem) ? `wt:${subItem.worktreeKey}` : subItem.entryId"
                  >
                    <!-- Worktree Sub-Group -->
                    <div v-if="isWorktreeCluster(subItem)" class="flex flex-col gap-0.5 first:mt-0 mt-1">
                      <button
                        type="button"
                        class="no-drag group/wt flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left transition select-none hover:bg-white/[0.03]"
                        :title="subItem.path"
                        :aria-expanded="!isWorktreeCollapsed(category, item.repoKey, subItem.worktreeKey)"
                        :aria-label="
                          isWorktreeCollapsed(category, item.repoKey, subItem.worktreeKey)
                            ? `Expand ${subItem.label}`
                            : `Collapse ${subItem.label}`
                        "
                        @click="toggleWorktreeCollapsed(category, item.repoKey, subItem.worktreeKey)"
                      >
                        <span class="flex h-5 w-3 shrink-0 items-center justify-center text-[var(--oterm-faint)]">
                          <svg
                            width="9"
                            height="9"
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2.5"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            class="transition-transform duration-[120ms]"
                            :class="isWorktreeCollapsed(category, item.repoKey, subItem.worktreeKey) ? '' : 'rotate-90'"
                          >
                            <polyline points="6 3 11 8 6 13" />
                          </svg>
                        </span>
                        <span
                          class="min-w-0 flex-1 truncate text-[10.5px] font-medium tracking-[0.03em] text-[var(--oterm-muted)] group-hover/wt:text-[var(--oterm-text)]"
                        >
                          {{ subItem.label }}
                        </span>
                        <span class="shrink-0 font-mono text-[9.5px] text-[var(--oterm-faint)]">
                          {{ subItem.entries.length }}
                        </span>
                      </button>

                      <div
                        v-if="!isWorktreeCollapsed(category, item.repoKey, subItem.worktreeKey)"
                        class="group-guide-line ml-1.5 pl-1 flex flex-col gap-1"
                        style="--guide-color-base: rgba(255, 255, 255, 0.04); --guide-color-hover: rgba(255, 255, 255, 0.14)"
                      >
                        <SidebarBoundEntry
                          v-for="entry in subItem.entries"
                          :key="entry.entryId"
                          v-bind="sidebarEntryBind(entry)"
                          v-on="sidebarEntryOn"
                        />
                      </div>
                    </div>

                    <!-- Direct Leaf Entry inside Repo -->
                    <SidebarBoundEntry
                      v-else
                      v-bind="sidebarEntryBind(asSidebarEntry(subItem))"
                      v-on="sidebarEntryOn"
                    />
                  </template>
                </div>
              </div>

              <!-- 2. Standalone Worktree/Path Cluster (e.g. non-git directory with multiple entries) -->
              <div v-else-if="isWorktreeCluster(item)" class="flex flex-col gap-1 first:mt-0 mt-2 mb-1">
                <button
                  type="button"
                  class="no-drag group/path flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left transition select-none hover:bg-white/[0.03]"
                  :title="item.path"
                  :aria-expanded="!isWorktreeCollapsed(category, 'standalone', item.worktreeKey)"
                  :aria-label="
                    isWorktreeCollapsed(category, 'standalone', item.worktreeKey)
                      ? `Expand ${item.label}`
                      : `Collapse ${item.label}`
                  "
                  @click="toggleWorktreeCollapsed(category, 'standalone', item.worktreeKey)"
                >
                  <span class="flex h-5 w-3 shrink-0 items-center justify-center text-[var(--oterm-faint)]">
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      class="transition-transform duration-[120ms]"
                      :class="isWorktreeCollapsed(category, 'standalone', item.worktreeKey) ? '' : 'rotate-90'"
                    >
                      <polyline points="6 3 11 8 6 13" />
                    </svg>
                  </span>
                  <span
                    class="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-[0.04em] text-[var(--oterm-muted)] group-hover/path:text-[var(--oterm-text)]"
                  >
                    {{ item.label }}
                  </span>
                  <span class="shrink-0 font-mono text-[10px] text-[var(--oterm-faint)]">
                    {{ item.entries.length }}
                  </span>
                </button>
                <div
                  v-if="!isWorktreeCollapsed(category, 'standalone', item.worktreeKey)"
                  class="group-guide-line ml-1.5 pl-1 flex flex-col gap-1"
                  style="--guide-color-base: rgba(255, 255, 255, 0.04); --guide-color-hover: rgba(255, 255, 255, 0.14)"
                >
                  <SidebarBoundEntry
                    v-for="entry in item.entries"
                    :key="entry.entryId"
                    v-bind="sidebarEntryBind(entry)"
                    v-on="sidebarEntryOn"
                  />
                </div>
              </div>

              <!-- 3. Standalone Single Terminal Entry -->
              <SidebarBoundEntry
                v-else
                v-bind="sidebarEntryBind(asSidebarEntry(item))"
                v-on="sidebarEntryOn"
              />
            </template>
          </div>
        </div>
      </template>
      </div>
    </div>

    <div class="shrink-0 border-t border-[var(--oterm-border)] h-9 flex items-center px-2 bg-[var(--oterm-panel)]">
      <button
        type="button"
        class="no-drag flex w-full h-6 items-center justify-center gap-1.5 rounded border border-[var(--oterm-border)] bg-white/[0.02] text-[10px] font-medium text-[var(--oterm-text)] transition hover:border-[var(--oterm-border-strong)] hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-40"
        :disabled="!worktreeAvailable"
        title="Manage git worktrees"
        aria-label="Manage worktrees"
        @click.stop="emit('openWorktreeManager')"
      >
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
          <path
            d="M4 2.5h5.5a1.5 1.5 0 0 1 1.5 1.5v2M4 13.5h5.5a1.5 1.5 0 0 0 1.5-1.5v-2M2.5 8h11"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
        <span>Git Worktree</span>
      </button>
    </div>

    <Transition name="sidebar-toast">
      <p
        v-if="toastMessage"
        class="no-drag pointer-events-none absolute bottom-16 left-2 right-2 rounded-md bg-[var(--oterm-elevated)] px-2 py-1.5 text-center text-[11px] text-[var(--oterm-text)] shadow-lg ring-1 ring-[var(--oterm-border-strong)]"
      >
        {{ toastMessage }}
      </p>
    </Transition>
  </aside>
</template>

<style scoped>
.sidebar-scroll-container {
  margin-right: -80px !important;
  padding-right: 84px !important; /* 80px shift + 4px (px-1) original padding */
  pointer-events: none;
  scrollbar-width: none !important; /* Firefox */
  -ms-overflow-style: none !important; /* IE/Edge */
}

.sidebar-scroll-container::-webkit-scrollbar {
  display: none !important; /* Chrome, Safari, Opera */
}

.sidebar-toast-enter-active,
.sidebar-toast-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}

.sidebar-toast-enter-from,
.sidebar-toast-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

.group-guide-line {
  border-left: 1px solid var(--guide-color-base);
  transition: border-color 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.group-category:hover .group-guide-line {
  border-left-color: var(--guide-color-hover);
}
</style>
