import type {
  AgentSemanticStatus,
  GroupAttentionLevel,
  GroupAttentionSummary,
} from "../types/terminal";
import {
  agentStatusEffectiveReason,
  agentStatusLabel,
  displayAgentStatus,
  type AgentDisplayStatus,
} from "./agentStatus";

export type SessionAttention =
  | "needs-approval"
  | "blocked-agent"
  | "needs-input"
  | "done-agent"
  | "unseen-output"
  | "working-agent"
  | "idle-agent"
  | "failed-hint"
  | "dirty-git"
  | "running-process"
  | "none";

export type SessionRadarModel = {
  attention: SessionAttention;
  attentionRank: number;
  primaryBadge: "agent" | "process" | "git" | "ssh" | "none";
  statusLabel: string | null;
  agentDisplayStatus: AgentDisplayStatus | null;
  agentStatusReason: string | null;
  /** Dirty git +/- badge — independent of attention so agent/process rows keep stats. */
  showGitDiff: boolean;
};

export type SessionRadarInput = {
  activeAgentId: string | null | undefined;
  /** Brand name for subtitle (e.g. "Agy"); title stays project/cwd. */
  agentDisplayName?: string | null;
  agentStatus: AgentSemanticStatus;
  agentStatusSeen: boolean;
  agentStatusConfirmedCompletion?: boolean;
  agentStatusReason?: string | null;
  hasUnseenNotification: boolean;
  activeProcessCmd: string | null | undefined;
  gitIsRepo: boolean;
  gitBranch: string | null;
  gitChangedFiles: number;
  sshEndpointId?: string | null;
};

const RANK: Record<SessionAttention, number> = {
  "needs-approval": 0,
  "blocked-agent": 1,
  "needs-input": 2,
  "done-agent": 3,
  "unseen-output": 4,
  "working-agent": 5,
  "running-process": 6,
  "dirty-git": 7,
  "idle-agent": 8,
  "failed-hint": 9,
  none: 99,
};

function resolveAgentDisplayForRadar(
  entry: Pick<
    SessionRadarInput,
    | "activeAgentId"
    | "agentStatus"
    | "agentStatusSeen"
    | "agentStatusConfirmedCompletion"
  >,
): AgentDisplayStatus | null {
  const confirmedDone =
    entry.agentStatus === "idle" &&
    !entry.agentStatusSeen &&
    Boolean(entry.agentStatusConfirmedCompletion);
  if (!entry.activeAgentId && !confirmedDone) return null;
  return displayAgentStatus(
    entry.agentStatus,
    entry.agentStatusSeen,
    Boolean(entry.agentStatusConfirmedCompletion),
  );
}

function resolveAttention(
  agentDisplay: AgentDisplayStatus | null,
  hasUnseenNotification: boolean,
  processCmd: string | null,
  dirty: boolean,
): SessionAttention {
  if (agentDisplay === "needs_approval") return "needs-approval";
  if (agentDisplay === "blocked") return "blocked-agent";
  if (agentDisplay === "needs_input") return "needs-input";
  if (agentDisplay === "done") return "done-agent";
  if (hasUnseenNotification) return "unseen-output";
  if (agentDisplay === "working") return "working-agent";
  if (!agentDisplay && processCmd) return "running-process";
  if (dirty) return "dirty-git";
  if (agentDisplay === "idle") return "idle-agent";
  return "none";
}

function resolvePrimaryBadge(
  attention: SessionAttention,
  hasAgent: boolean,
  sshEndpointId?: string | null,
): SessionRadarModel["primaryBadge"] {
  if (
    hasAgent ||
    attention === "needs-approval" ||
    attention === "blocked-agent" ||
    attention === "needs-input" ||
    attention === "done-agent" ||
    attention === "working-agent" ||
    attention === "idle-agent"
  ) {
    return "agent";
  }
  if (attention === "running-process") return "process";
  if (attention === "dirty-git") return "git";
  if (sshEndpointId) return "ssh";
  return "none";
}

function resolveStatusLabel(
  attention: SessionAttention,
  entry: SessionRadarInput,
  processCmd: string | null,
  withBranch: (label: string) => string,
): string | null {
  switch (attention) {
    case "needs-approval":
      return withBranch(agentStatusLabel("needs_approval").toLowerCase());
    case "blocked-agent":
      return withBranch(agentStatusLabel("blocked").toLowerCase());
    case "needs-input":
      return withBranch(agentStatusLabel("needs_input").toLowerCase());
    case "done-agent":
      return withBranch(agentStatusLabel("done").toLowerCase());
    case "working-agent":
      return withBranch(agentStatusLabel("working").toLowerCase());
    case "unseen-output":
      return withBranch("new output");
    case "running-process":
      return processCmd ? withBranch(processCmd) : null;
    case "dirty-git":
      return entry.gitBranch
        ? `${entry.gitBranch} · ${entry.gitChangedFiles}`
        : `${entry.gitChangedFiles} changes`;
    case "idle-agent":
      return entry.gitBranch && entry.gitIsRepo && entry.gitChangedFiles > 0
        ? `${entry.gitBranch} · ${entry.gitChangedFiles}`
        : null;
    default:
      return null;
  }
}

export function buildSessionRadar(entry: SessionRadarInput): SessionRadarModel {
  const hasAgent = Boolean(entry.activeAgentId);
  const agentDisplay = resolveAgentDisplayForRadar(entry);
  const processCmd = entry.activeProcessCmd?.trim() || null;
  const dirty = entry.gitIsRepo && entry.gitChangedFiles > 0;

  const attention = resolveAttention(
    agentDisplay,
    entry.hasUnseenNotification,
    processCmd,
    dirty,
  );
  const primaryBadge = resolvePrimaryBadge(attention, hasAgent, entry.sshEndpointId);

  const withBranch = (label: string) =>
    dirty && entry.gitBranch ? `${label} · ${entry.gitBranch}` : label;

  let statusLabel = resolveStatusLabel(attention, entry, processCmd, withBranch);

  const agentLabel = entry.agentDisplayName?.trim() || null;
  if (agentLabel) {
    statusLabel = statusLabel ? `${agentLabel} · ${statusLabel}` : withBranch(agentLabel);
  }

  return {
    attention,
    attentionRank: RANK[attention],
    primaryBadge,
    statusLabel,
    agentDisplayStatus: agentDisplay,
    agentStatusReason: agentDisplay
      ? agentStatusEffectiveReason(agentDisplay, entry.agentStatusReason)
      : null,
    showGitDiff: dirty,
  };
}

const GROUP_LEVEL_RANK: Record<GroupAttentionLevel, number> = {
  needs_approval: 0,
  blocked: 1,
  needs_input: 2,
  done: 3,
  unseen: 4,
  working: 5,
  idle: 6,
  none: 99,
};

export type GroupAttentionPaneInput = {
  activeAgentId: string | null | undefined;
  agentStatus: AgentSemanticStatus;
  agentStatusSeen: boolean;
  agentStatusConfirmedCompletion?: boolean;
  hasUnseenNotification: boolean;
  isActive?: boolean;
};

function pickHigherGroupAttention(
  current: GroupAttentionLevel,
  candidate: GroupAttentionLevel,
): GroupAttentionLevel {
  return GROUP_LEVEL_RANK[candidate] < GROUP_LEVEL_RANK[current]
    ? candidate
    : current;
}

/**
 * Aggregate per-pane/session-turn states for collapsed-group attention indicators.
 */
export function summarizeGroupAttention(
  panes: readonly GroupAttentionPaneInput[],
): GroupAttentionSummary {
  let highest: GroupAttentionLevel = "none";
  let needsApprovalCount = 0;
  let blockedCount = 0;
  let needsInputCount = 0;
  let doneCount = 0;
  let unseenCount = 0;
  let workingCount = 0;

  for (const pane of panes) {
    const agentDisplay = resolveAgentDisplayForRadar(pane);
    if (agentDisplay === "needs_approval") {
      needsApprovalCount += 1;
      highest = pickHigherGroupAttention(highest, "needs_approval");
    } else if (agentDisplay === "blocked") {
      blockedCount += 1;
      highest = pickHigherGroupAttention(highest, "blocked");
    } else if (agentDisplay === "needs_input") {
      needsInputCount += 1;
      highest = pickHigherGroupAttention(highest, "needs_input");
    } else if (agentDisplay === "done") {
      doneCount += 1;
      highest = pickHigherGroupAttention(highest, "done");
    } else if (agentDisplay === "working") {
      workingCount += 1;
      highest = pickHigherGroupAttention(highest, "working");
    } else if (agentDisplay === "idle") {
      highest = pickHigherGroupAttention(highest, "idle");
    }

    if (pane.hasUnseenNotification && !pane.isActive && agentDisplay !== "done") {
      unseenCount += 1;
      highest = pickHigherGroupAttention(highest, "unseen");
    }
  }

  const urgentCount = needsApprovalCount + blockedCount + needsInputCount;

  let label: string | null = null;
  if (urgentCount > 0) {
    const parts: string[] = [];
    if (needsApprovalCount > 0) parts.push(`${needsApprovalCount} needs approval`);
    if (blockedCount > 0) parts.push(`${blockedCount} blocked`);
    if (needsInputCount > 0) parts.push(`${needsInputCount} needs input`);
    label = parts.join(", ");
  } else if (highest === "done") {
    label = `${doneCount} done`;
  } else if (highest === "unseen") {
    label = `${unseenCount} unread`;
  } else if (highest === "working") {
    label = `${workingCount} working`;
  } else if (highest === "idle") {
    label = "Ready";
  }

  return {
    level: highest,
    urgentCount,
    needsApprovalCount,
    blockedCount,
    needsInputCount,
    doneCount,
    unseenCount,
    workingCount,
    label,
  };
}
