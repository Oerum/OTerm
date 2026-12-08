<script setup lang="ts">
import { ref, computed, onUnmounted } from "vue";
import {
  ALL_KEYBIND_ACTIONS,
  type KeybindAction,
  type Keybind,
  getKeybind,
  setKeybind,
  formatKeybind,
  parseKeyboardEventToKeybind,
} from "../../lib/keybindSettings";
import { pushAppToast } from "../../lib/appToast";

const actionLabels: Record<KeybindAction, string> = {
  "terminal-new": "New Terminal (Grouped)",
  "terminal-new-ungrouped": "New Terminal (Ungrouped)",
  "terminal-reopen": "Reopen Closed Terminal",
  "command-palette": "Command Palette",
  "history-palette": "Command History (Palette)",
  "reload-window": "Reload Window",
  dictation: "Dictation",
  "tab-cycle": "Cycle Tabs",
  "terminal-set-default": "Set Default Shell (Menu)",
  "file-save": "Save File",
  "focus-branch-filter": "Focus Branch Filter",
  "navigate-parent-commit": "Navigate to Parent Commit",
  "navigate-child-commit": "Navigate to Child Commit",
  refresh: "Refresh Local/Remote SFTP",
  "delete-item": "Delete Item (SFTP)",
  "composer-toggle": "Toggle Agent Composer (Composer)",
  "toggle-sidebar": "Toggle Sidebar",
  "toggle-tools": "Toggle Tools Panel",
  "toggle-source-control": "Toggle Source Control",
  "toggle-agent-ops": "Toggle Agent Ops",
  "split-horizontal": "Split Terminal Horizontal",
  "close-tab": "Close Active Tab",
};

const groups = [
  {
    name: "General",
    actions: [
      "command-palette",
      "history-palette",
      "reload-window",
      "dictation",
      "tab-cycle",
    ] as KeybindAction[],
  },
  {
    name: "Terminal",
    actions: [
      "terminal-new",
      "terminal-new-ungrouped",
      "terminal-reopen",
      "terminal-set-default",
      "composer-toggle",
      "split-horizontal",
      "close-tab",
    ] as KeybindAction[],
  },
  {
    name: "Layout",
    actions: [
      "toggle-sidebar",
      "toggle-tools",
      "toggle-source-control",
      "toggle-agent-ops",
    ] as KeybindAction[],
  },
  {
    name: "Git",
    actions: [
      "file-save",
      "focus-branch-filter",
      "navigate-parent-commit",
      "navigate-child-commit",
    ] as KeybindAction[],
  },
  {
    name: "SFTP / Remote",
    actions: ["refresh", "delete-item"] as KeybindAction[],
  },
];

const searchQuery = ref("");
const searchInputRef = ref<HTMLInputElement | null>(null);
const recordingAction = ref<KeybindAction | null>(null);

const currentBindings = ref<Record<KeybindAction, Keybind>>(
  ALL_KEYBIND_ACTIONS.reduce((acc, action) => {
    acc[action] = getKeybind(action);
    return acc;
  }, {} as Record<KeybindAction, Keybind>)
);

const filteredGroups = computed(() => {
  const query = searchQuery.value.toLowerCase().trim();
  if (!query) return groups;

  return groups
    .map((group) => {
      const filteredActions = group.actions.filter((action) => {
        const label = actionLabels[action].toLowerCase();
        const actionStr = action.toLowerCase();
        return label.includes(query) || actionStr.includes(query);
      });
      return {
        ...group,
        actions: filteredActions,
      };
    })
    .filter((group) => group.actions.length > 0);
});

function startRecording(action: KeybindAction) {
  if (recordingAction.value === action) {
    stopRecording();
    return;
  }
  stopRecording();
  recordingAction.value = action;
  window.addEventListener("keydown", handleKeydown, true);
}

function stopRecording() {
  recordingAction.value = null;
  window.removeEventListener("keydown", handleKeydown, true);
}

function clearSearch() {
  searchQuery.value = "";
  searchInputRef.value?.focus();
}

onUnmounted(stopRecording);

async function handleKeydown(event: KeyboardEvent) {
  if (!recordingAction.value) return;

  event.preventDefault();
  event.stopImmediatePropagation();

  if (event.key === "Escape") {
    stopRecording();
    return;
  }

  const newBind = parseKeyboardEventToKeybind(event);
  if (newBind) {
    const action = recordingAction.value;
    stopRecording();
    try {
      await setKeybind(action, newBind);
      currentBindings.value[action] = newBind;
      pushAppToast(`Shortcut for "${actionLabels[action]}" updated`, "success");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string" && error.trim()
            ? error
            : "Failed to save shortcut";
      pushAppToast(message, "error");
    }
  }
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h2 class="text-base font-semibold text-[var(--oterm-text)]">Key Mapping</h2>
        <p class="mt-1 text-sm text-[var(--oterm-muted)]">
          Customize keyboard shortcuts for application actions.
        </p>
      </div>

      <div class="relative w-full sm:w-64">
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          type="text"
          placeholder="Search shortcuts..."
          aria-label="Search shortcuts"
          class="w-full rounded-md border border-[var(--oterm-border)] bg-[var(--oterm-bg)] py-1.5 pl-3 pr-8 text-sm text-[var(--oterm-text)] placeholder-[var(--oterm-muted)] focus:border-[var(--oterm-accent)] focus:outline-none"
          @focus="stopRecording"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--oterm-muted)] hover:text-[var(--oterm-text)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-bg)]"
          aria-label="Clear search"
          @click="clearSearch"
        >
          <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>

    <p class="sr-only" aria-live="polite">
      {{ recordingAction ? `Recording shortcut for ${actionLabels[recordingAction]}. Press keys or Escape to cancel.` : "" }}
    </p>

    <div v-if="filteredGroups.length === 0" class="rounded-lg border border-[var(--oterm-border)] p-8 text-center text-sm text-[var(--oterm-muted)]">
      No shortcuts matching "{{ searchQuery }}"
    </div>

    <div v-else class="flex flex-col gap-6">
      <div
        v-for="group in filteredGroups"
        :key="group.name"
        class="flex flex-col gap-2"
      >
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[var(--oterm-muted)] px-1">
          {{ group.name }}
        </h3>
        
        <div class="rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-panel)]">
          <div
            v-for="action in group.actions"
            :key="action"
            class="flex items-center justify-between border-b border-[var(--oterm-border)] p-4 last:border-b-0"
          >
            <div class="text-sm font-medium text-[var(--oterm-text)]">
              {{ actionLabels[action] }}
            </div>
            <button
              type="button"
              class="min-w-[120px] rounded-md border border-[var(--oterm-border)] px-3 py-1.5 text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-panel)]"
              :class="
                recordingAction === action
                  ? 'bg-[var(--oterm-accent)] text-black border-transparent shadow-[0_0_0_2px_rgba(0,229,186,0.3)] font-medium'
                  : 'bg-white/5 hover:bg-white/10 text-[var(--oterm-text)]'
              "
              :aria-pressed="recordingAction === action"
              :aria-label="
                recordingAction === action
                  ? `Recording shortcut for ${actionLabels[action]}. Press keys or Escape to cancel.`
                  : `Change shortcut for ${actionLabels[action]}: ${formatKeybind(currentBindings[action])}`
              "
              @click="startRecording(action)"
              @blur="recordingAction === action && stopRecording()"
            >
              <template v-if="recordingAction === action">
                Press keys… (Esc)
              </template>
              <template v-else>
                {{ formatKeybind(currentBindings[action]) }}
              </template>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
