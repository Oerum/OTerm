<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import { getName, getVersion } from "@tauri-apps/api/app";
import { openUrl } from "../../lib/secureOpenUrl";
import MarkdownContent from "../MarkdownContent.vue";
import TerminalMcpSetup from "./TerminalMcpSetup.vue";
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  type PendingAppUpdate,
} from "../../lib/appUpdater";
import { pushAppToast } from "../../lib/appToast";
import { getSetting, setSetting } from "../../lib/settingsStore";
import { useTerminalMcpSettings } from "../../lib/terminalMcpSettings";

const GITHUB_REPO_URL = "https://github.com/Oerum/OTerm";
const RELEASES_URL = "https://github.com/Oerum/OTerm/releases";

type UpdateUiState =
  | "idle"
  | "checking"
  | "uptodate"
  | "available"
  | "downloading"
  | "error"
  | "skipped";

const appName = ref("OTerm");
const version = ref("");
const updateState = ref<UpdateUiState>("idle");
const statusMessage = ref<string | null>(null);
const pendingUpdate = shallowRef<PendingAppUpdate | null>(null);
const releaseNotes = ref<string | null>(null);
const availableVersion = ref<string | null>(null);
const lastCheckedAt = ref<Date | null>(null);
const downloadPercent = ref<number | null>(null);
const isDevBuild = import.meta.env.DEV;

const promptDefaultBranchPush = ref(getSetting("oterm.promptDefaultBranchPush") !== "false");

watch(promptDefaultBranchPush, (val) => {
  void setSetting("oterm.promptDefaultBranchPush", val ? "true" : "false");
});

const {
  enabled: terminalMcpEnabled,
  allowControl: terminalMcpAllowControl,
  operationalState: terminalMcpState,
  error: terminalMcpError,
  setEnabled: setTerminalMcpEnabled,
  setAllowControl: setTerminalMcpAllowControl,
} = useTerminalMcpSettings();
const togglingTerminalMcp = ref(false);
const togglingTerminalMcpControl = ref(false);

const terminalMcpBusy = computed(
  () => togglingTerminalMcp.value || terminalMcpState.value === "enabling",
);

const terminalMcpStatusLabel = computed(() => {
  switch (terminalMcpState.value) {
    case "enabled":
      return "Enabled";
    case "enabling":
      return "Enabling…";
    case "error":
      return "Failed";
    default:
      return "Disabled";
  }
});

const terminalMcpBadgeClass = computed(() => {
  switch (terminalMcpState.value) {
    case "enabled":
      return "bg-[var(--oterm-accent-dim)] text-[var(--oterm-accent)]";
    case "enabling":
      return "bg-amber-500/10 text-amber-300";
    case "error":
      return "bg-red-500/10 text-red-400";
    default:
      return "bg-white/5 text-[var(--oterm-muted)]";
  }
});

async function applyTerminalMcpToggle(checked: boolean) {
  togglingTerminalMcp.value = true;
  try {
    const ok = await setTerminalMcpEnabled(checked);
    if (checked && !ok) {
      pushAppToast(
        terminalMcpError.value ?? "Could not enable Terminal MCP.",
        "error",
      );
    }
  } finally {
    togglingTerminalMcp.value = false;
  }
}

async function onToggleTerminalMcp(event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  // Keep checkbox aligned with applied native state until activation/opt-out completes.
  input.checked = terminalMcpEnabled.value;
  await applyTerminalMcpToggle(checked);
}

async function onRetryTerminalMcp() {
  if (terminalMcpBusy.value) return;
  await applyTerminalMcpToggle(true);
}

async function onToggleTerminalMcpAllowControl(event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  input.checked = terminalMcpAllowControl.value;
  togglingTerminalMcpControl.value = true;
  try {
    const ok = await setTerminalMcpAllowControl(checked);
    if (checked && !ok) {
      pushAppToast(
        terminalMcpError.value ?? "Could not enable Terminal MCP controls.",
        "error",
      );
    }
  } finally {
    togglingTerminalMcpControl.value = false;
  }
}

const statusTone = computed(() => {
  if (updateState.value === "available") return "accent";
  if (updateState.value === "uptodate") return "success";
  if (updateState.value === "error") return "danger";
  if (updateState.value === "skipped") return "muted";
  return "neutral";
});

const statusLabel = computed(() => {
  switch (updateState.value) {
    case "checking":
      return "Checking for updates…";
    case "uptodate":
      return "Up to date";
    case "available":
      return "Update available";
    case "downloading":
      return "Downloading update";
    case "error":
      return "Update check failed";
    case "skipped":
      return "Updates unavailable";
    default:
      return "Not checked yet";
  }
});

const lastCheckedLabel = computed(() => {
  if (!lastCheckedAt.value) {
    return null;
  }
  return lastCheckedAt.value.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
});

const checking = computed(() => updateState.value === "checking");
const installing = computed(() => updateState.value === "downloading");

onMounted(() => {
  void getName()
    .then((value) => {
      appName.value = value;
    })
    .catch((err) => {
      console.error("Failed to load app name:", err);
    });

  void getVersion()
    .then((value) => {
      version.value = value;
    })
    .catch((err) => {
      console.error("Failed to load app version:", err);
    });

  if (!isDevBuild) {
    void onCheck({ silent: true });
  } else {
    updateState.value = "skipped";
    statusMessage.value = "Updates are not checked in development builds.";
  }
});

async function onCheck(options?: { silent?: boolean }) {
  updateState.value = "checking";
  statusMessage.value = null;
  pendingUpdate.value = null;
  releaseNotes.value = null;
  availableVersion.value = null;
  downloadPercent.value = null;

  try {
    const result = await checkForAppUpdate();
    lastCheckedAt.value = new Date();

    if (result.status === "available") {
      pendingUpdate.value = result.update;
      availableVersion.value = result.version;
      releaseNotes.value = result.notes?.trim() || null;
      updateState.value = "available";
      statusMessage.value = options?.silent
        ? `Version ${result.version} is available.`
        : `Version ${result.version} is ready to install.`;
      return;
    }

    if (result.status === "uptodate") {
      updateState.value = "uptodate";
      statusMessage.value = options?.silent
        ? null
        : "You're on the latest version.";
      return;
    }

    if (result.status === "skipped") {
      updateState.value = "skipped";
      statusMessage.value = result.reason;
      return;
    }

    if (result.status === "error") {
      updateState.value = "error";
      statusMessage.value = result.message;
    }
  } catch (err) {
    updateState.value = "error";
    statusMessage.value = err instanceof Error ? err.message : String(err);
  }
}

async function onInstall() {
  if (!pendingUpdate.value) {
    return;
  }

  updateState.value = "downloading";
  downloadPercent.value = 0;
  statusMessage.value = "Downloading update. The app will restart when finished.";

  try {
    const installed = await downloadAndInstallUpdate(pendingUpdate.value, {
      onProgress: (progress) => {
        downloadPercent.value = progress.percent ?? null;
        statusMessage.value = progress.label;
      },
    });
    if (!installed) {
      updateState.value = "available";
      statusMessage.value = "Update install failed. Try again or download from GitHub Releases.";
    }
  } finally {
    downloadPercent.value = null;
    if (updateState.value === "downloading") {
      updateState.value = pendingUpdate.value ? "available" : "idle";
    }
  }
}

async function openExternal(url: string) {
  try {
    await openUrl(url);
  } catch (err) {
    console.error("Failed to open URL:", err);
  }
}
</script>

<template>
  <div class="space-y-6">
    <div>
      <h3 class="text-base font-medium text-[var(--oterm-text)]">About</h3>
      <p class="mt-1.5 text-sm leading-relaxed text-[var(--oterm-faint)]">
        Version information and signed updates from GitHub Releases.
      </p>
    </div>

    <div
      class="rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-sidebar)] p-5"
    >
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p class="text-lg font-medium text-[var(--oterm-text)]">{{ appName }}</p>
          <p class="mt-1 font-mono text-sm text-[var(--oterm-muted)]">
            Version {{ version || "…" }}
          </p>
          <p class="mt-2 text-[10px] uppercase tracking-wide text-[var(--oterm-faint)]">
            Licensed under AGPL-3.0-or-later
          </p>
        </div>

        <span
          class="rounded-full px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide"
          :class="{
            'bg-[var(--oterm-accent-dim)] text-[var(--oterm-accent)]': statusTone === 'accent',
            'bg-emerald-500/10 text-emerald-400': statusTone === 'success',
            'bg-red-500/10 text-red-400': statusTone === 'danger',
            'bg-white/5 text-[var(--oterm-muted)]':
              statusTone === 'muted' || statusTone === 'neutral',
          }"
        >
          {{ statusLabel }}
        </span>
      </div>
    </div>

    <div class="space-y-4 rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-sidebar)] p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p class="text-xs font-medium text-[var(--oterm-text)]">Software updates</p>
          <p v-if="lastCheckedLabel" class="mt-1 text-[10px] text-[var(--oterm-faint)]">
            Last checked {{ lastCheckedLabel }}
          </p>
        </div>

        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="rounded-md border border-[var(--oterm-border)] px-3 py-1.5 text-xs text-[var(--oterm-text)] transition hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="checking || installing"
            @click="onCheck()"
          >
            {{ checking ? "Checking…" : "Check for updates" }}
          </button>
          <button
            v-if="pendingUpdate"
            type="button"
            class="rounded-md bg-[var(--oterm-accent)] px-3 py-1.5 text-xs font-medium text-[var(--oterm-bg)] transition hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="installing"
            @click="onInstall"
          >
            {{ installing ? "Installing…" : `Install v${availableVersion}` }}
          </button>
        </div>
      </div>

      <div
        v-if="installing && downloadPercent !== null"
        class="space-y-1.5"
        aria-live="polite"
      >
        <div class="h-1.5 overflow-hidden rounded-full bg-white/5">
          <div
            class="h-full rounded-full bg-[var(--oterm-accent)] transition-[width] duration-150"
            :style="{ width: `${downloadPercent}%` }"
          />
        </div>
        <p class="text-[10px] text-[var(--oterm-faint)]">{{ downloadPercent }}%</p>
      </div>

      <p v-if="statusMessage" class="text-xs leading-relaxed text-[var(--oterm-muted)]">
        {{ statusMessage }}
      </p>

      <div
        v-if="pendingUpdate && availableVersion"
        class="space-y-2 rounded-md border border-[var(--oterm-border)] bg-[var(--oterm-bg)]/40 p-3"
      >
        <p class="text-xs font-medium text-[var(--oterm-text)]">
          What's new in v{{ availableVersion }}
        </p>
        <div class="max-h-48 overflow-y-auto pr-1">
          <MarkdownContent
            v-if="releaseNotes"
            :source="releaseNotes"
            empty-text="No release notes were published for this version."
          />
          <p v-else class="text-xs text-[var(--oterm-faint)]">
            No release notes were published for this version.
          </p>
        </div>
      </div>
    </div>

    <div class="space-y-4 rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-sidebar)] p-4">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p class="text-xs font-medium text-[var(--oterm-text)]">
            Terminal MCP
          </p>
          <p class="mt-1 text-[10px] leading-relaxed text-[var(--oterm-faint)]">
            Allow connected local CLI agents running in OTerm to inspect live terminal screens and control local terminals in their group. Off by default.
          </p>
        </div>
        <span
          class="rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide"
          :class="terminalMcpBadgeClass"
          :data-terminal-mcp-state="terminalMcpState"
        >
          {{ terminalMcpStatusLabel }}
        </span>
      </div>

      <div class="flex items-start gap-3">
        <input
          id="terminal-mcp-enabled"
          :checked="terminalMcpEnabled"
          :disabled="terminalMcpBusy"
          type="checkbox"
          class="mt-0.5 h-4 w-4 rounded border-[var(--oterm-border)] bg-transparent text-[var(--oterm-accent)] focus:ring-[var(--oterm-accent)] disabled:cursor-not-allowed disabled:opacity-60"
          @change="onToggleTerminalMcp"
        />
        <label for="terminal-mcp-enabled" class="space-y-1 text-xs text-[var(--oterm-text)]">
          <span class="block font-medium">
            Enable Terminal MCP
          </span>
          <span class="block text-[11px] leading-relaxed text-[var(--oterm-muted)]">
            Grouped agents can access terminals in their own group and Ungrouped terminals. Ungrouped agents can only access Ungrouped terminals.
            <strong class="font-medium text-amber-300">
              Eligible ungrouped terminal screens are publicly readable by connected local agents
            </strong>
            when enabled. Place sensitive or SSH terminals in a group to isolate them.
          </span>
        </label>
      </div>

      <div
        class="flex items-start gap-3 pl-7 transition-opacity"
        :class="{ 'opacity-65': !terminalMcpEnabled }"
      >
        <input
          id="terminal-mcp-allow-control"
          :checked="terminalMcpAllowControl"
          :disabled="terminalMcpBusy || togglingTerminalMcpControl"
          type="checkbox"
          class="mt-0.5 h-4 w-4 rounded border-[var(--oterm-border)] bg-transparent text-[var(--oterm-accent)] focus:ring-[var(--oterm-accent)] disabled:cursor-not-allowed disabled:opacity-60"
          @change="onToggleTerminalMcpAllowControl"
        />
        <label for="terminal-mcp-allow-control" class="space-y-1 text-xs text-[var(--oterm-text)]">
          <span class="block font-medium">
            Allow agents to control terminals
          </span>
          <span class="block text-[11px] leading-relaxed text-[var(--oterm-muted)]">
            Lets connected agents create new local terminals in their group, reorder or flip/swap split layouts within the same group, and write commands or control keys to other local terminals (never self or SSH). Uncheck to restrict Terminal MCP to read-only access.
          </span>
        </label>
      </div>

      <div
        v-if="terminalMcpState === 'error'"
        role="alert"
        class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
      >
        <span class="min-w-0 flex-1">
          {{ terminalMcpError || "Terminal MCP failed to activate. Reads remain disabled." }}
        </span>
        <button
          type="button"
          class="shrink-0 rounded border border-red-400/40 px-2.5 py-1 text-[11px] font-medium text-red-200 transition hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="terminalMcpBusy"
          @click="onRetryTerminalMcp"
        >
          Retry
        </button>
      </div>
      <TerminalMcpSetup />
    </div>

    <div class="space-y-4 rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-sidebar)] p-4">
      <div>
        <p class="text-xs font-medium text-[var(--oterm-text)]">Source Control</p>
        <p class="mt-1 text-[10px] text-[var(--oterm-faint)]">
          Configure safety warnings for git actions.
        </p>
      </div>

      <div class="flex items-center gap-3">
        <input
          id="prompt-default-branch"
          v-model="promptDefaultBranchPush"
          type="checkbox"
          class="h-4 w-4 rounded border-[var(--oterm-border)] bg-transparent text-[var(--oterm-accent)] focus:ring-[var(--oterm-accent)]"
        />
        <label for="prompt-default-branch" class="text-xs text-[var(--oterm-text)]">
          Prompt before pushing to default branches (main, master)
        </label>
      </div>
    </div>

    <div class="space-y-2">
      <p class="text-xs font-medium text-[var(--oterm-muted)]">Links</p>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="rounded-md border border-[var(--oterm-border)] px-3 py-1.5 text-xs text-[var(--oterm-text)] transition hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-elevated)]"
          @click="openExternal(RELEASES_URL)"
        >
          View releases
        </button>
        <button
          type="button"
          class="rounded-md border border-[var(--oterm-border)] px-3 py-1.5 text-xs text-[var(--oterm-text)] transition hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-elevated)]"
          @click="openExternal(GITHUB_REPO_URL)"
        >
          GitHub repository
        </button>
      </div>
    </div>
  </div>
</template>
