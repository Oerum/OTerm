<script setup lang="ts">
import { computed } from "vue";
import {
  agentStatusIconKind,
  agentStatusTextClass,
  type AgentDisplayStatus,
} from "../lib/agentStatus";

const props = withDefaults(
  defineProps<{
    status: AgentDisplayStatus;
    size?: number;
  }>(),
  { size: 11 },
);

const kind = computed(() => agentStatusIconKind(props.status));
const colorClass = computed(() => agentStatusTextClass(props.status));
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center justify-center"
    :class="colorClass"
    aria-hidden="true"
  >
    <!-- Red: Needs approval (shield with exclamation) -->
    <svg
      v-if="kind === 'approval'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M8 1.5 13 3.5v4c0 3.2-2.1 5.6-5 7-2.9-1.4-5-3.8-5-7v-4L8 1.5Z" />
      <line x1="8" y1="5.2" x2="8" y2="8.4" />
      <circle cx="8" cy="10.8" r="0.6" fill="currentColor" stroke="none" />
    </svg>

    <!-- Red: Blocked (stop / prohibit circle with slash — distinct from approval shield) -->
    <svg
      v-else-if="kind === 'blocked'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="6" />
      <line x1="4" y1="4" x2="12" y2="12" />
    </svg>

    <!-- Violet: Needs input (question circle — distinct from red approval & blocked) -->
    <svg
      v-else-if="kind === 'question'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M6.2 6.3a1.9 1.9 0 0 1 3.6.7c0 1.2-1.8 1.4-1.8 2.4" />
      <circle cx="8" cy="11.6" r="0.6" fill="currentColor" stroke="none" />
    </svg>

    <!-- Teal: Done (confirmed unseen completion checkmark circle) -->
    <svg
      v-else-if="kind === 'done'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="m5.3 8.2 1.8 1.8 3.6-3.8" />
    </svg>

    <!-- Amber: Working (reduced-motion safe pulsing activity dot + static ring) -->
    <svg
      v-else-if="kind === 'working'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
    >
      <circle cx="8" cy="8" r="5.5" stroke-opacity="0.3" stroke-width="1.5" />
      <circle
        cx="8"
        cy="8"
        r="2.8"
        fill="currentColor"
        stroke="none"
        class="motion-safe:animate-pulse"
      />
    </svg>

    <!-- Green: Idle (known ready steady dot) -->
    <svg
      v-else-if="kind === 'idle'"
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
    >
      <circle cx="8" cy="8" r="3.4" fill="currentColor" />
    </svg>

    <!-- Muted: Unknown (hollow neutral ring) -->
    <svg
      v-else
      :width="size"
      :height="size"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
    >
      <circle cx="8" cy="8" r="4" stroke-dasharray="2.4 2" />
    </svg>
  </span>
</template>
