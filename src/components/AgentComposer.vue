<script setup lang="ts">
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  cancelDictationRecording,
  downloadDictationModel,
  getDictationStatus,
  listenDictationLivePartial,
  listenDictationModelDownloadProgress,
  startDictationRecording,
  stopDictationAndTranscribe,
  type DictationModelDownloadProgressEvent,
} from "../lib/dictationApi";
import {
  applyLiveDictationToDraft,
} from "../lib/dictationDraft";
import { isDictationShortcut } from "../lib/appKeyboardShortcuts";
import {
  attachmentDisplayName,
  readClipboardImagePaths,
  formatAgentComposerMessage,
  isMediaAttachmentPath,
  pickMediaAttachmentPaths,
} from "../lib/agentComposerAttachments";
import {
  submitAgentComposerText,
  submitTerminalComposerText,
} from "../lib/agentComposerSubmit";
import { getCliAgentDefinition, type CliAgentId } from "../lib/terminalAgentMode";
import { writeTerminal } from "../lib/terminalApi";
import { pushAppToast } from "../lib/appToast";
import { getAgentComposerDraft } from "../lib/agentComposerDrafts";
import { listDirectory, searchFiles } from "../lib/fsApi";
import {
  detectMentionQuery,
  formatMentionPath,
  insertMentionText,
} from "../lib/agentComposerMentions";
import type { FsEntry } from "../types/fs";
import AgentFooterBadge from "./AgentFooterBadge.vue";

const props = defineProps<{
  paneId: string;
  agentId?: CliAgentId | null;
  sessionId: string;
  cwd?: string;
  hideCloseButton?: boolean;
  transparent?: boolean;
  submitHandler?: (text: string) => Promise<void>;
}>();

const emit = defineEmits<{
  submitted: [text: string];
  close: [];
  layoutChange: [];
}>();

const TEXTAREA_MAX_HEIGHT_PX = 160;
let disposed = false;

const storedDraft = computed(() => getAgentComposerDraft(props.paneId));
const draft = computed({
  get: () => storedDraft.value.text,
  set: (text: string) => {
    if (disposed || storedDraft.value.sending) return;
    storedDraft.value.text = text;
  },
});
const attachments = computed({
  get: () => storedDraft.value.attachments,
  set: (paths: string[]) => {
    if (!disposed && !storedDraft.value.sending) storedDraft.value.attachments = paths;
  },
});
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const composerRef = ref<HTMLElement | null>(null);
const submitting = computed(() => storedDraft.value.sending);
const dragActive = ref(false);
const isFocused = ref(false);

type DictationUiState = "idle" | "downloading" | "recording" | "transcribing";

const dictationState = ref<DictationUiState>("idle");
const dictationError = ref<string | null>(null);
const downloadProgress = ref<DictationModelDownloadProgressEvent | null>(null);
const recordingStartedAt = ref<number | null>(null);
const recordingElapsedSec = ref(0);

let unlistenDownloadProgress: (() => void) | undefined;
let unlistenLivePartial: (() => void) | undefined;
let recordingTimer: ReturnType<typeof setInterval> | undefined;
let dictationBaseDraft: string | null = null;

const dictationBusy = computed(
  () => dictationState.value === "downloading" || dictationState.value === "transcribing",
);

const composerDisabled = computed(() => submitting.value || dictationBusy.value);

const textareaDisabled = computed(
  () => submitting.value || dictationBusy.value || dictationState.value === "recording",
);

const downloadProgressPercent = computed(() => {
  const progress = downloadProgress.value;
  if (!progress?.totalBytes) return null;
  return Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100));
});

const recordingTimerLabel = computed(() => {
  const minutes = Math.floor(recordingElapsedSec.value / 60)
    .toString()
    .padStart(2, "0");
  const seconds = (recordingElapsedSec.value % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
});

const agent = computed(() =>
  props.agentId ? getCliAgentDefinition(props.agentId) : null,
);

const composerTitle = computed(() => agent.value?.displayName ?? "Terminal");
const composerPlaceholder = computed(() =>
  agent.value ? "Message the agent…" : "Send to terminal…",
);

const canSubmit = computed(
  () =>
    Boolean(draft.value.trim()) ||
    attachments.value.some((path) => path.trim().length > 0),
);

let unlistenDragDrop: (() => void) | undefined;

watch(draft, () => {
  void nextTick(resizeTextarea);
});

function resizeTextarea() {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = "auto";
  const nextHeight = Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT_PX);
  el.style.height = `${nextHeight}px`;
  el.style.overflowY = el.scrollHeight > TEXTAREA_MAX_HEIGHT_PX ? "auto" : "hidden";
  emit("layoutChange");
}

function addAttachmentPaths(paths: string[]) {
  if (disposed || submitting.value) return;
  const incoming = paths.filter(isMediaAttachmentPath);
  if (incoming.length === 0) return;
  const merged = new Set(attachments.value);
  for (const path of incoming) {
    merged.add(path);
  }
  attachments.value = [...merged];
}

function clearRecordingTimer() {
  if (recordingTimer) {
    clearInterval(recordingTimer);
    recordingTimer = undefined;
  }
  recordingStartedAt.value = null;
  recordingElapsedSec.value = 0;
}

function startRecordingTimer() {
  clearRecordingTimer();
  recordingStartedAt.value = Date.now();
  recordingElapsedSec.value = 0;
  recordingTimer = setInterval(() => {
    if (recordingStartedAt.value == null) return;
    recordingElapsedSec.value = Math.floor((Date.now() - recordingStartedAt.value) / 1000);
  }, 250);
}

async function ensureDictationModel(isCurrent: () => boolean): Promise<boolean> {
  const status = await getDictationStatus();
  if (!isCurrent()) return false;
  if (status.modelInstalled) return true;

  dictationState.value = "downloading";
  downloadProgress.value = null;
  unlistenDownloadProgress?.();
  unlistenDownloadProgress = await listenDictationModelDownloadProgress((event) => {
    if (isCurrent()) downloadProgress.value = event;
  });
  if (!isCurrent()) {
    unlistenDownloadProgress();
    unlistenDownloadProgress = undefined;
    return false;
  }

  try {
    await downloadDictationModel();
    return isCurrent();
  } finally {
    unlistenDownloadProgress?.();
    unlistenDownloadProgress = undefined;
  }
}

function clearLiveDictation(revertDraft = false) {
  unlistenLivePartial?.();
  unlistenLivePartial = undefined;
  if (revertDraft && dictationBaseDraft !== null) {
    draft.value = dictationBaseDraft;
  }
  dictationBaseDraft = null;
}

async function startLiveDictationListener(isCurrent: () => boolean) {
  unlistenLivePartial?.();
  unlistenLivePartial = await listenDictationLivePartial((event) => {
    if (!isCurrent() || dictationState.value !== "recording" || dictationBaseDraft === null) return;
    draft.value = applyLiveDictationToDraft(dictationBaseDraft, event.text);
  });
  if (!isCurrent()) {
    unlistenLivePartial();
    unlistenLivePartial = undefined;
  }
}

async function toggleDictation() {
  if (disposed || submitting.value || dictationBusy.value) return;
  const saved = storedDraft.value;
  const isCurrent = () => !disposed && storedDraft.value === saved;

  dictationError.value = null;

  if (dictationState.value === "recording") {
    dictationState.value = "transcribing";
    clearRecordingTimer();
    const base = dictationBaseDraft ?? draft.value;
    try {
      const result = await stopDictationAndTranscribe();
      if (!isCurrent()) return;
      clearLiveDictation(false);
      if (result.text.trim()) {
        draft.value = applyLiveDictationToDraft(base, result.text);
      } else {
        draft.value = base;
      }
    } catch (error) {
      if (!isCurrent()) return;
      clearLiveDictation(false);
      draft.value = base;
      dictationError.value =
        error instanceof Error ? error.message : "Dictation failed";
    } finally {
      dictationState.value = "idle";
      downloadProgress.value = null;
    }
    return;
  }

  if (dictationState.value !== "idle") return;

  dictationState.value = "downloading";
  let recordingStarted = false;
  try {
    const ready = await ensureDictationModel(isCurrent);
    if (!isCurrent()) return;
    if (!ready) {
      dictationError.value = "Whisper model download failed";
      dictationState.value = "idle";
      return;
    }

    await startDictationRecording();
    recordingStarted = true;
    if (!isCurrent()) return;
    dictationBaseDraft = draft.value;
    await startLiveDictationListener(isCurrent);
    if (!isCurrent()) return;
    dictationState.value = "recording";
    startRecordingTimer();
  } catch (error) {
    if (!isCurrent()) return;
    clearLiveDictation(true);
    dictationError.value =
      error instanceof Error ? error.message : "Could not start recording";
    dictationState.value = "idle";
    clearRecordingTimer();
  } finally {
    if (recordingStarted && (!isCurrent() || dictationState.value !== "recording")) {
      void cancelDictationRecording().catch(() => undefined);
    }
  }
}

async function cancelDictation() {
  const saved = storedDraft.value;
  dictationError.value = null;
  if (dictationState.value === "recording") {
    try {
      await cancelDictationRecording();
    } catch (error) {
      dictationError.value =
        error instanceof Error ? error.message : "Could not cancel recording";
    }
  }
  if (disposed || storedDraft.value !== saved) return;
  clearLiveDictation(true);
  clearRecordingTimer();
  dictationState.value = "idle";
  downloadProgress.value = null;
}

function removeAttachment(path: string) {
  attachments.value = attachments.value.filter((entry) => entry !== path);
}

async function pickAttachments() {
  const paths = await pickMediaAttachmentPaths();
  addAttachmentPaths(paths);
}

async function submitDraft() {
  const text = formatAgentComposerMessage(draft.value, attachments.value);
  if (disposed || !text || submitting.value || dictationState.value !== "idle") return;
  const saved = storedDraft.value;

  saved.sending = true;
  try {
    if (props.submitHandler) {
      await props.submitHandler(text);
    } else if (props.agentId) {
      await submitAgentComposerText(props.sessionId, props.agentId, text, writeTerminal);
    } else {
      await submitTerminalComposerText(props.sessionId, text, writeTerminal);
    }
    saved.text = "";
    saved.attachments = [];
    if (!disposed) emit("submitted", text);
  } catch (error) {
    pushAppToast(error instanceof Error ? error.message : "Could not send the draft.", "error");
  } finally {
    saved.sending = false;
  }
}

interface MentionSuggestionItem extends FsEntry {
  relativePath: string;
}

const mentionActive = ref(false);
const mentionQuery = ref("");
const suggestions = ref<MentionSuggestionItem[]>([]);
const activeMentionIndex = ref(0);
const mentionLoading = ref(false);
const mentionListRef = ref<HTMLElement | null>(null);
let mentionSearchTimer: number | undefined;
let mentionRequestId = 0;

function scrollToActiveMention() {
  void nextTick(() => {
    const list = mentionListRef.value;
    if (!list) return;
    const activeEl = list.children[activeMentionIndex.value] as HTMLElement | undefined;
    if (activeEl) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  });
}

function updateMentionState() {
  const el = textareaRef.value;
  const cursorIndex = el ? el.selectionStart : draft.value.length;
  const match = detectMentionQuery(draft.value, cursorIndex);

  if (!match) {
    closeMentionMenu();
    return;
  }

  const queryChanged = match.query !== mentionQuery.value || !mentionActive.value;
  mentionActive.value = true;
  if (queryChanged) {
    mentionQuery.value = match.query;
    scheduleMentionSearch(match.query);
  }
}

function closeMentionMenu() {
  mentionActive.value = false;
  mentionQuery.value = "";
  suggestions.value = [];
  activeMentionIndex.value = 0;
  mentionLoading.value = false;
  window.clearTimeout(mentionSearchTimer);
}

function scheduleMentionSearch(query: string) {
  window.clearTimeout(mentionSearchTimer);
  mentionSearchTimer = window.setTimeout(() => {
    void fetchMentionSuggestions(query);
  }, 80);
}

async function fetchMentionSuggestions(query: string) {
  const reqId = ++mentionRequestId;
  mentionLoading.value = true;
  try {
    let rawEntries: FsEntry[] = [];
    const root = props.cwd || undefined;
    if (!query) {
      rawEntries = await listDirectory(root, false);
    } else {
      rawEntries = await searchFiles(query, root, false);
    }

    if (reqId !== mentionRequestId) return;

    const items: MentionSuggestionItem[] = rawEntries
      .map((entry) => ({
        ...entry,
        relativePath: formatMentionPath(entry.path, props.cwd),
      }))
      .filter((entry) => entry.relativePath.length > 0)
      .slice(0, 30);

    suggestions.value = items;
    activeMentionIndex.value = 0;
  } catch {
    if (reqId !== mentionRequestId) return;
    suggestions.value = [];
  } finally {
    if (reqId === mentionRequestId) {
      mentionLoading.value = false;
    }
  }
}

function selectMention(item: MentionSuggestionItem) {
  const el = textareaRef.value;
  const cursorIndex = el ? el.selectionStart : draft.value.length;

  const result = insertMentionText(draft.value, cursorIndex, item.path, props.cwd);
  draft.value = result.text;
  closeMentionMenu();

  void nextTick(() => {
    if (textareaRef.value) {
      textareaRef.value.focus();
      textareaRef.value.setSelectionRange(result.newCursorIndex, result.newCursorIndex);
    }
    resizeTextarea();
  });
}

function onKeydown(event: KeyboardEvent) {
  if (mentionActive.value && (suggestions.value.length > 0 || mentionLoading.value)) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (suggestions.value.length > 0) {
        activeMentionIndex.value = (activeMentionIndex.value + 1) % suggestions.value.length;
        scrollToActiveMention();
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (suggestions.value.length > 0) {
        activeMentionIndex.value =
          (activeMentionIndex.value - 1 + suggestions.value.length) % suggestions.value.length;
        scrollToActiveMention();
      }
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (suggestions.value.length > 0) {
        event.preventDefault();
        const selected = suggestions.value[activeMentionIndex.value];
        if (selected) {
          selectMention(selected);
        }
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeMentionMenu();
      return;
    }
  }

  if (isDictationShortcut(event)) {
    event.preventDefault();
    void toggleDictation();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    emit("close");
    return;
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void submitDraft();
    return;
  }
}

async function onPaste(event: ClipboardEvent) {
  const paths = await readClipboardImagePaths({
    clipboardData: event.clipboardData,
    destination: "composer",
  });
  if (paths.length === 0) return;
  event.preventDefault();
  addAttachmentPaths(paths);
}

async function focusComposer() {
  await nextTick();
  textareaRef.value?.focus();
}

onMounted(() => {
  void nextTick(resizeTextarea);
  void (async () => {
    try {
      const scaleFactor = await getCurrentWindow().scaleFactor();
      unlistenDragDrop = await getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "over") {
          if (!composerRef.value) return;
          const pos = event.payload.position.toLogical(scaleFactor);
          const rect = composerRef.value.getBoundingClientRect();
          const inBounds = rect.width > 0 && rect.height > 0 && pos.x >= rect.left && pos.x <= rect.right && pos.y >= rect.top && pos.y <= rect.bottom;
          dragActive.value = inBounds;
          return;
        }
        if (event.payload.type === "leave") {
          dragActive.value = false;
          return;
        }
        if (event.payload.type === "drop") {
          dragActive.value = false;
          if (!composerRef.value) return;
          const pos = event.payload.position.toLogical(scaleFactor);
          const rect = composerRef.value.getBoundingClientRect();
          const inBounds = rect.width > 0 && rect.height > 0 && pos.x >= rect.left && pos.x <= rect.right && pos.y >= rect.top && pos.y <= rect.bottom;
          if (inBounds && event.payload.paths.length > 0) {
            addAttachmentPaths(event.payload.paths);
          }
        }
      });
    } catch {
      // Drag-drop is optional outside the Tauri webview.
    }
  })();
});

onBeforeUnmount(() => {
  clearLiveDictation(true);
  disposed = true;
  unlistenDragDrop?.();
  unlistenDownloadProgress?.();
  clearRecordingTimer();
  if (dictationState.value === "recording") {
    void cancelDictationRecording().catch(() => undefined);
  }
});

function insertText(text: string) {
  const sanitized = text.replace(/[\x00-\x1f\x7f\x80-\x9f]/g, "");
  if (!sanitized) return;
  const prefix = draft.value.length > 0 && !draft.value.endsWith(" ") ? " " : "";
  draft.value += prefix + sanitized;
}

defineExpose({
  focusComposer,
  toggleDictation,
  addAttachmentPaths,
  insertText,
  isBusy: () => submitting.value || dictationState.value !== "idle",
});
</script>

<template>
  <div
    ref="composerRef"
    class="agent-composer shrink-0 px-4 py-3"
    :class="[
      transparent 
        ? 'bg-transparent border-t-0' 
        : 'border-t border-[var(--oterm-border)] bg-[var(--oterm-elevated)]'
    ]"
    @mousedown.stop
  >
    <div
      class="mx-auto flex w-full max-w-4xl flex-col gap-2 overflow-hidden rounded-2xl border bg-[var(--oterm-bg)] px-3 py-2.5 transition-colors duration-150"
      :class="[
        dragActive 
          ? 'border-[var(--oterm-accent)] ring-1 ring-[var(--oterm-accent)]/20 shadow-[0_0_15px_rgba(0,229,186,0.15)]' 
          : isFocused
            ? 'border-[var(--oterm-accent)]/45 ring-1 ring-[var(--oterm-accent)]/15 shadow-[0_6px_28px_rgba(0,0,0,0.35),0_0_12px_rgba(0,0,0,0.08)]'
            : 'border-[var(--oterm-border-strong)] shadow-[0_4px_20px_rgba(0,0,0,0.2)]'
      ]"
      :style="agent && !dragActive && !isFocused ? { borderColor: `${agent.brandColor}33` } : undefined"
    >
      <div class="flex shrink-0 items-center gap-2 text-xs text-[var(--oterm-faint)]">
        <AgentFooterBadge v-if="agentId" :agent-id="agentId" />
        <span class="font-medium text-[var(--oterm-text)]">{{ composerTitle }}</span>
        <button
          v-if="!hideCloseButton"
          type="button"
          class="ml-auto rounded px-2 py-0.5 text-[var(--oterm-faint)] btn-premium"
          title="Close composer (Escape)"
          aria-label="Close composer"
          @click="emit('close')"
        >
          Close
        </button>
      </div>
      <!-- Mention Autocomplete Popover -->
      <div
        v-if="mentionActive"
        class="relative z-30 flex max-h-60 w-full flex-col overflow-hidden rounded-xl border border-[var(--oterm-border-strong)] bg-[var(--oterm-elevated)] p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
      >
        <div class="flex items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-[var(--oterm-faint)] border-b border-[var(--oterm-border)]/50">
          <span class="flex items-center gap-1.5">
            <span>Files &amp; Folders</span>
            <span v-if="mentionLoading" class="text-[10px] text-[var(--oterm-accent)] animate-pulse">Searching…</span>
          </span>
          <span class="hidden sm:inline">↑↓ navigate · Enter/Tab select · Esc close</span>
        </div>
        <div
          v-if="suggestions.length > 0"
          ref="mentionListRef"
          class="max-h-48 overflow-y-auto oterm-scroll py-1 space-y-0.5"
        >
          <button
            v-for="(item, idx) in suggestions"
            :key="item.path"
            type="button"
            class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors"
            :class="[
              idx === activeMentionIndex
                ? 'bg-[var(--oterm-accent)]/15 text-[var(--oterm-accent)] font-medium ring-1 ring-[var(--oterm-accent)]/30'
                : 'text-[var(--oterm-text)] hover:bg-white/5'
            ]"
            @mousedown.prevent="selectMention(item)"
            @mouseenter="activeMentionIndex = idx"
          >
            <span class="shrink-0 text-sm leading-none">
              {{ item.isDir ? '📁' : '📄' }}
            </span>
            <span class="truncate font-mono text-[var(--oterm-text)]">{{ item.relativePath }}</span>
            <span
              v-if="item.isDir"
              class="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase font-semibold bg-blue-500/20 text-blue-300"
            >
              Folder
            </span>
          </button>
        </div>
        <div
          v-else-if="!mentionLoading"
          class="px-3 py-2 text-xs text-[var(--oterm-faint)] italic"
        >
          No matching files or folders found
        </div>
      </div>
      <textarea
        ref="textareaRef"
        v-model="draft"
        rows="1"
        class="min-h-[2.25rem] max-h-40 w-full shrink-0 resize-none overflow-y-auto oterm-scroll bg-transparent font-mono text-sm leading-relaxed text-[var(--oterm-text)] outline-none placeholder:text-[var(--oterm-faint)]"
        :placeholder="composerPlaceholder"
        :disabled="textareaDisabled"
        spellcheck="false"
        autocorrect="off"
        autocapitalize="off"
        @focus="isFocused = true"
        @blur="isFocused = false"
        @keydown="onKeydown"
        @keyup="updateMentionState"
        @click="updateMentionState"
        @input="updateMentionState"
        @paste="onPaste"
      />
      <div
        v-if="attachments.length > 0"
        class="flex shrink-0 flex-wrap gap-2"
      >
        <div
          v-for="path in attachments"
          :key="path"
          class="flex max-w-full items-center gap-1.5 rounded-full border border-[var(--oterm-border)] bg-[var(--oterm-elevated)] px-2.5 py-1 text-xs text-[var(--oterm-text)]"
        >
          <span class="truncate" :title="path">{{ attachmentDisplayName(path) }}</span>
          <button
            type="button"
            class="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--oterm-faint)] transition-colors hover:bg-white/10 hover:text-[var(--oterm-text)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-elevated)]"
            :title="`Remove ${attachmentDisplayName(path)}`"
            :aria-label="`Remove ${attachmentDisplayName(path)}`"
            @click="removeAttachment(path)"
          >
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="m3 3 10 10M13 3 3 13" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>
      </div>
      <div class="flex shrink-0 flex-col gap-1.5">
        <div class="flex items-center justify-between gap-3 text-xs">
          <div class="flex min-w-0 items-center gap-2">
            <button
              type="button"
              class="shrink-0 rounded-md border border-[var(--oterm-border)] px-2.5 py-1 text-[var(--oterm-text)] btn-premium disabled:opacity-40"
              :disabled="composerDisabled"
              title="Attach image or video"
              @click="pickAttachments"
            >
              Attach
            </button>
            <button
              v-if="dictationState === 'idle'"
              type="button"
              class="shrink-0 rounded-md border border-[var(--oterm-border)] px-2 py-1 text-[var(--oterm-text)] btn-premium disabled:opacity-40"
              :disabled="composerDisabled"
              title="Dictate with local Whisper (Ctrl+F)"
              aria-label="Dictate"
              @click="toggleDictation"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M8 1.5a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0V4A2.5 2.5 0 0 0 8 1.5Z" />
                <path d="M4 7.5a4 4 0 0 0 8 0H10.5a2.5 2.5 0 0 1-5 0H4Z" />
                <path d="M7.25 12.75V14h1.5v-1.25H7.25Z" />
                <path d="M5.5 14.25c0 .69.56 1.25 1.25 1.25h2.5c.69 0 1.25-.56 1.25-1.25H5.5Z" />
              </svg>
            </button>
            <div
              v-else-if="dictationState === 'downloading'"
              class="flex min-w-[10rem] items-center gap-2 text-[var(--oterm-faint)]"
            >
              <div class="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--oterm-border)]">
                <div
                  class="h-full bg-[var(--oterm-accent)] transition-all"
                  :style="{ width: `${downloadProgressPercent ?? 8}%` }"
                />
              </div>
              <span class="shrink-0">Downloading model…</span>
            </div>
            <div
              v-else-if="dictationState === 'recording'"
              class="inline-flex items-center gap-2"
            >
              <span class="relative flex h-2.5 w-2.5">
                <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />
                <span class="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
              </span>
              <span class="font-mono text-[var(--oterm-text)]">{{ recordingTimerLabel }}</span>
              <button
                type="button"
                class="rounded-md border border-red-500/40 px-2 py-0.5 text-red-300 btn-premium hover:bg-red-500/10"
                title="Stop and transcribe (Ctrl+F)"
                aria-label="Stop and transcribe"
                @click="toggleDictation"
              >
                Stop
              </button>
              <button
                type="button"
                class="rounded-md px-2 py-0.5 text-[var(--oterm-faint)] btn-premium hover:text-[var(--oterm-text)]"
                title="Cancel recording"
                aria-label="Cancel recording"
                @click="cancelDictation"
              >
                Cancel
              </button>
            </div>
            <div
              v-else-if="dictationState === 'transcribing'"
              class="inline-flex items-center gap-2 text-[var(--oterm-text)]"
            >
              <svg
                class="animate-spin"
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                aria-hidden="true"
              >
                <circle cx="8" cy="8" r="6" stroke-opacity="0.25" stroke-width="2" />
                <path d="M14 8a6 6 0 0 0-6-6" stroke-width="2" stroke-linecap="round" />
              </svg>
              Transcribing…
            </div>
          </div>
          <button
            type="button"
            class="shrink-0 rounded-md bg-[var(--oterm-accent)] px-3 py-1.5 text-xs font-medium text-[var(--oterm-bg)] btn-premium disabled:opacity-40"
            :disabled="!canSubmit || composerDisabled"
            @click="submitDraft"
          >
            Send
          </button>
        </div>
        <div class="flex items-center justify-between gap-3 text-[10px] leading-none text-[var(--oterm-faint)]">
          <span class="hidden min-w-0 truncate sm:inline">Paste or drop images · Type @ to mention files</span>
          <span class="hidden shrink-0 text-right lg:inline">
            Enter send · Shift+Enter newline · @ mention file/folder · Ctrl+F dictate · Ctrl+V image · Esc close
          </span>
          <span class="hidden shrink-0 text-right md:inline lg:hidden">
            Enter send · @ mention · Ctrl+F dictate · Esc close
          </span>
          <span class="shrink-0 md:hidden">Enter send · Esc close</span>
        </div>
      </div>
      <p
        v-if="dictationError"
        class="shrink-0 text-xs text-red-400"
      >
        {{ dictationError }}
      </p>
    </div>
  </div>
</template>
