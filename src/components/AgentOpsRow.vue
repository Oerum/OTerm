<script setup lang="ts">
import {
  agentStatusBadgeClass,
  agentStatusLabel,
  agentStatusRowSurfaceClass,
  agentStatusTextClass,
} from "../lib/agentStatus";
import type { AgentOpsRow } from "../lib/agentOpsBoard";
import AgentFooterBadge from "./AgentFooterBadge.vue";
import AgentStatusGlyph from "./AgentStatusGlyph.vue";

defineProps<{
  row: AgentOpsRow;
  attention?: boolean;
}>();

const emit = defineEmits<{
  jump: [tabId: string, paneId: string];
}>();
</script>

<template>
  <li
    class="flex items-center gap-3 rounded-lg border px-3 py-2"
    :class="
      attention
        ? agentStatusRowSurfaceClass(row.status)
        : 'border-[var(--oterm-border)] bg-[var(--oterm-panel)]'
    "
  >
    <AgentFooterBadge :agent-id="row.agentId" size="sm" />
    <div class="min-w-0 flex-1">
      <div class="truncate text-xs font-medium text-[var(--oterm-text)]">{{ row.title }}</div>
      <div
        v-if="row.needsAttention && row.reason"
        class="truncate text-[10px]"
        :class="agentStatusTextClass(row.status)"
      >
        {{ row.reason }}
      </div>
      <div class="truncate font-mono text-[10px] text-[var(--oterm-faint)]">{{ row.cwd }}</div>
    </div>
    <span
      class="inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none"
      :class="agentStatusBadgeClass(row.status)"
      :title="row.reason ? `${agentStatusLabel(row.status)} · ${row.reason}` : agentStatusLabel(row.status)"
    >
      <AgentStatusGlyph :status="row.status" :size="10" />
      <span>{{ agentStatusLabel(row.status) }}</span>
    </span>
    <button
      type="button"
      class="rounded px-2 py-1 text-[11px] text-[var(--oterm-accent)] hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--oterm-accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--oterm-panel)]"
      :aria-label="`Jump to ${row.title}`"
      @click="emit('jump', row.tabId, row.paneId)"
    >
      Jump
    </button>
  </li>
</template>
