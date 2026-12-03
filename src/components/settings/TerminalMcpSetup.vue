<script setup lang="ts">
import { ref } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { writeClipboardText } from "../../lib/clipboard";

const clients = {
  Codex: ["codex", "mcp", "add", "oterm-terminals", "--"],
  "Claude Code": ["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", "oterm-terminals", "--"],
  Antigravity: ["agy", "mcp", "add", "--type", "stdio", "oterm-terminals"],
};
const copying = ref(false);
const manualCopy = ref("");
const feedback = ref("");

async function copyPrompt(client: keyof typeof clients) {
  if (copying.value) return;
  copying.value = true;
  feedback.value = "";
  manualCopy.value = "";
  try {
    const desktop = isTauri();
    let helper: string | undefined;
    let lookupMessage = "";
    if (desktop) {
      try {
        helper = await invoke<string>("terminal_mcp_helper_path");
      } catch (reason) {
        lookupMessage = typeof reason === "string" ? reason : "OTerm could not locate its helper.";
      }
    }
    const argv = JSON.stringify([...clients[client], helper || "HELPER_PATH"]);
    const prompt = [
      `Register the bundled OTerm helper as a user-level stdio MCP server named oterm-terminals for ${client}.`,
      ...(!helper ? [
        "Find oterm-terminal-mcp (oterm-terminal-mcp.exe on Windows) beside the OTerm executable hosting this pane. For an AppImage, use a permanent extracted installation.",
        "Replace HELPER_PATH below with the verified absolute path. If the helper is missing, tell me to update OTerm or build its development helper and stop before registration.",
      ] : []),
      "If that entry already points to this executable, keep it. Otherwise create or update only that entry.",
      `Use this registration command, passing each JSON array element as one literal argument: ${argv}`,
      "Confirm the registered executable path. If a restart is needed, tell me to restart this CLI inside a local OTerm pane.",
      "Once connected, call list_terminals and read_terminal without a handle to verify access to your own pane.",
    ].join("\n");
    try {
      if (desktop) await writeClipboardText(prompt);
      else await navigator.clipboard.writeText(prompt);
      feedback.value = [`Copied the ${client} setup prompt.`, lookupMessage].filter(Boolean).join(" ");
    } catch {
      manualCopy.value = prompt;
      feedback.value = "Clipboard unavailable. Select and copy the prompt below.";
    }
  } finally {
    copying.value = false;
  }
}
</script>

<template>
  <div class="space-y-2 border-t border-[var(--oterm-border)] pt-3">
    <p class="text-xs font-medium text-[var(--oterm-text)]">Set up an agent</p>
    <p class="text-xs text-[var(--oterm-muted)]">
      Enable Terminal MCP, then copy a setup prompt and paste it into the matching CLI in a local OTerm pane.
      Register once per agent and restart it to load the tools.
    </p>
    <div class="flex flex-wrap gap-2">
      <button
        v-for="(_, client) in clients"
        :key="client"
        type="button"
        :disabled="copying"
        class="rounded-md border border-[var(--oterm-border)] px-3 py-1.5 text-xs text-[var(--oterm-text)] hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)] disabled:opacity-50"
        @click="copyPrompt(client)"
      >Copy {{ client }} prompt</button>
    </div>
    <p v-if="feedback" role="status" class="text-xs text-[var(--oterm-muted)]">{{ feedback }}</p>
    <textarea
      v-if="manualCopy" readonly :value="manualCopy" aria-label="Agent setup prompt" rows="5"
      class="w-full rounded-md border border-[var(--oterm-border)] bg-[var(--oterm-bg)] p-2 text-xs text-[var(--oterm-text)]"
    />
  </div>
</template>
