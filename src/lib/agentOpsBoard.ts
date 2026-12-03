import {
  agentStatusEffectiveReason,
  agentStatusPriority,
  displayAgentStatus,
  isActionableAgentStatus,
  type AgentDisplayStatus,
} from "./agentStatus";
import type { CliAgentId } from "./terminalAgentMode";
import { getCliAgentDefinition } from "./terminalAgentMode";
import type { WorkspaceTab } from "../types/terminal";
import { isTerminalTab } from "../types/terminal";

export type AgentOpsRow = {
  tabId: string;
  paneId: string;
  agentId: CliAgentId;
  title: string;
  status: AgentDisplayStatus;
  reason: string | null;
  needsAttention: boolean;
  cwd: string | null;
};

export function buildAgentOpsRows(tabs: WorkspaceTab[]): AgentOpsRow[] {
  const rows: AgentOpsRow[] = [];
  for (const tab of tabs) {
    if (!isTerminalTab(tab)) continue;
    for (const pane of tab.panes) {
      if (!pane.activeAgentId) continue;
      const status = displayAgentStatus(
        pane.agentStatus,
        pane.agentStatusSeen,
        Boolean(pane.agentStatusConfirmedCompletion),
      );
      const title =
        pane.customTitle?.trim() ||
        pane.oscTitle?.trim() ||
        getCliAgentDefinition(pane.activeAgentId).displayName;
      rows.push({
        tabId: tab.id,
        paneId: pane.id,
        agentId: pane.activeAgentId,
        title,
        status,
        reason: agentStatusEffectiveReason(status, pane.agentStatusReason),
        needsAttention: isActionableAgentStatus(status),
        cwd: pane.cwd ?? null,
      });
    }
  }
  rows.sort((a, b) => {
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    const rank = agentStatusPriority(a.status) - agentStatusPriority(b.status);
    if (rank !== 0) return rank;
    return a.title.localeCompare(b.title);
  });
  return rows;
}
