import type { AgentSemanticStatus, WorkspacePane } from "../types/terminal";

export type AgentDisplayStatus = AgentSemanticStatus | "done";

export type AgentStatusIconKind =
  | "working"
  | "question"
  | "approval"
  | "blocked"
  | "done"
  | "idle"
  | "unknown";

export interface AgentStatusUpdate {
  status: AgentSemanticStatus;
  reason: string | null;
  confirmedCompletion: boolean;
  occurrenceId: number;
}

/**
 * Resolve display status from semantic status + seen + confirmedCompletion.
 * Teal "done" is ONLY shown for a confirmed unseen completion, never for startup idle or crashes.
 */
export function displayAgentStatus(
  status: AgentSemanticStatus,
  seen: boolean,
  confirmedCompletion = false,
): AgentDisplayStatus {
  if (status === "idle" && !seen && confirmedCompletion) return "done";
  return status;
}

export function isActionableAgentStatus(
  status: AgentDisplayStatus,
): status is "needs_approval" | "blocked" | "needs_input" {
  return (
    status === "needs_approval" ||
    status === "blocked" ||
    status === "needs_input"
  );
}

export function agentStatusPriority(status: AgentDisplayStatus): number {
  switch (status) {
    case "needs_approval":
      return 0;
    case "blocked":
      return 1;
    case "needs_input":
      return 2;
    case "done":
      return 3;
    case "working":
      return 4;
    case "idle":
      return 5;
    default:
      return 6;
  }
}

export function agentStatusLabel(status: AgentDisplayStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "needs_input":
      return "Needs input";
    case "needs_approval":
      return "Needs approval";
    case "blocked":
      return "Blocked";
    case "done":
      return "Done";
    case "idle":
      return "Idle";
    default:
      return "Unknown";
  }
}

export function agentStatusDefaultReason(status: AgentDisplayStatus): string | null {
  switch (status) {
    case "needs_approval":
      return "Approval required";
    case "blocked":
      return "Intervention required";
    case "needs_input":
      return "Waiting for your input";
    case "done":
      return "Turn completed";
    case "working":
      return "Running";
    case "idle":
      return "Ready";
    default:
      return null;
  }
}

export function agentStatusEffectiveReason(
  status: AgentDisplayStatus,
  reason?: string | null,
): string | null {
  const trimmed = reason?.trim();
  if (trimmed) return trimmed;
  return agentStatusDefaultReason(status);
}

export function agentStatusIconKind(status: AgentDisplayStatus): AgentStatusIconKind {
  switch (status) {
    case "working":
      return "working";
    case "needs_input":
      return "question";
    case "needs_approval":
      return "approval";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "idle":
      return "idle";
    default:
      return "unknown";
  }
}

export function agentStatusDotClass(status: AgentDisplayStatus): string {
  switch (status) {
    case "needs_approval":
      return "bg-red-400";
    case "blocked":
      return "bg-red-500";
    case "needs_input":
      return "bg-violet-400";
    case "working":
      return "bg-amber-400 motion-safe:animate-pulse";
    case "done":
      return "bg-teal-400";
    case "idle":
      return "bg-emerald-400";
    default:
      return "bg-[var(--oterm-muted)]";
  }
}

export function agentStatusTextClass(status: AgentDisplayStatus): string {
  switch (status) {
    case "needs_approval":
    case "blocked":
      return "text-red-400";
    case "needs_input":
      return "text-violet-400";
    case "working":
      return "text-amber-400";
    case "done":
      return "text-teal-400";
    case "idle":
      return "text-emerald-400";
    default:
      return "text-[var(--oterm-muted)]";
  }
}

export function agentStatusBadgeClass(status: AgentDisplayStatus): string {
  switch (status) {
    case "needs_approval":
    case "blocked":
      return "border-red-400/30 bg-red-500/12 text-red-300";
    case "needs_input":
      return "border-violet-400/30 bg-violet-500/12 text-violet-300";
    case "working":
      return "border-amber-400/25 bg-amber-500/10 text-amber-300";
    case "done":
      return "border-teal-400/30 bg-teal-500/12 text-teal-300";
    case "idle":
      return "border-emerald-400/25 bg-emerald-500/10 text-emerald-300";
    default:
      return "border-white/10 bg-white/[0.04] text-[var(--oterm-muted)]";
  }
}

export function agentStatusRowSurfaceClass(status: AgentDisplayStatus): string {
  switch (status) {
    case "needs_approval":
    case "blocked":
      return "border-red-400/25 bg-red-500/[0.06]";
    case "needs_input":
      return "border-violet-400/25 bg-violet-500/[0.06]";
    case "done":
      return "border-teal-400/20 bg-teal-500/[0.04]";
    default:
      return "border-[var(--oterm-border)] bg-[var(--oterm-panel)]";
  }
}

/**
 * Stable MCP status string derived from the same per-pane/session-turn state
 * driving sidebar, collapsed groups, Agents board, and footer.
 */
export function toMcpTerminalStatus(
  pane: Pick<
    WorkspacePane,
    | "activeAgentId"
    | "agentStatus"
    | "agentStatusSeen"
    | "agentStatusConfirmedCompletion"
    | "activeProcessCmd"
    | "sshEndpointId"
    | "sessionId"
  >,
): AgentDisplayStatus {
  const confirmedDone =
    pane.agentStatus === "idle" &&
    !pane.agentStatusSeen &&
    Boolean(pane.agentStatusConfirmedCompletion);
  if (pane.activeAgentId || confirmedDone) {
    return displayAgentStatus(
      pane.agentStatus,
      pane.agentStatusSeen,
      Boolean(pane.agentStatusConfirmedCompletion),
    );
  }
  if (pane.activeProcessCmd?.trim()) return "working";
  if (pane.sshEndpointId) return "unknown";
  return pane.sessionId ? "idle" : "unknown";
}
