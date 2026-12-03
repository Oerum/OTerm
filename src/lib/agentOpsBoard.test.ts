import { describe, expect, it } from "vitest";
import type { AgentSemanticStatus, WorkspaceTab } from "../types/terminal";
import { buildAgentOpsRows } from "./agentOpsBoard";

function terminalTab(
  id: string,
  panes: Array<{
    id: string;
    activeAgentId: string | null;
    agentStatus: AgentSemanticStatus;
    agentStatusSeen?: boolean;
    agentStatusConfirmedCompletion?: boolean;
    agentStatusReason?: string | null;
    cwd?: string;
    customTitle?: string | null;
  }>,
): WorkspaceTab {
  return {
    kind: "terminal",
    id,
    title: id,
    color: "none",
    split: "none",
    groupId: null,
    panes: panes.map((p) => ({
      id: p.id,
      sessionId: null,
      bootstrappingSessionId: null,
      shellId: "pwsh",
      cwd: p.cwd ?? "~/proj",
      customTitle: p.customTitle ?? null,
      activeAgentId: p.activeAgentId as any,
      oscTitle: null,
      hasUnseenNotification: false,
      agentStatus: p.agentStatus,
      agentStatusSeen: p.agentStatusSeen ?? true,
      agentStatusConfirmedCompletion: p.agentStatusConfirmedCompletion ?? false,
      agentStatusReason: p.agentStatusReason ?? null,
      sshEndpointId: null,
    })),
  };
}

describe("buildAgentOpsRows", () => {
  it("sorts needs_approval > blocked > needs_input > done > working > idle > unknown", () => {
    const tabs: WorkspaceTab[] = [
      terminalTab("t1", [
        { id: "p-unknown", activeAgentId: "claude", agentStatus: "unknown" },
        { id: "p-idle", activeAgentId: "claude", agentStatus: "idle" },
        { id: "p-none", activeAgentId: null, agentStatus: "unknown" },
      ]),
      terminalTab("t2", [
        {
          id: "p-input",
          activeAgentId: "agy",
          agentStatus: "needs_input",
          agentStatusReason: "Question waiting for answer",
        },
        {
          id: "p-blocked",
          activeAgentId: "codex",
          agentStatus: "blocked",
          agentStatusReason: "Rate limit reached",
        },
        { id: "p-working", activeAgentId: "gemini", agentStatus: "working" },
        {
          id: "p-done",
          activeAgentId: "claude",
          agentStatus: "idle",
          agentStatusSeen: false,
          agentStatusConfirmedCompletion: true,
        },
        {
          id: "p-approval",
          activeAgentId: "claude",
          agentStatus: "needs_approval",
          agentStatusReason: "Command approval required",
        },
      ]),
    ];

    const rows = buildAgentOpsRows(tabs);
    expect(rows.map((r) => r.paneId)).toEqual([
      "p-approval",
      "p-blocked",
      "p-input",
      "p-done",
      "p-working",
      "p-idle",
      "p-unknown",
    ]);
    expect(rows.map((r) => r.status)).toEqual([
      "needs_approval",
      "blocked",
      "needs_input",
      "done",
      "working",
      "idle",
      "unknown",
    ]);
    expect(rows[0]?.needsAttention).toBe(true);
    expect(rows[0]?.reason).toBe("Command approval required");
    expect(rows[1]?.needsAttention).toBe(true);
    expect(rows[1]?.reason).toBe("Rate limit reached");
    expect(rows[2]?.needsAttention).toBe(true);
    expect(rows[2]?.reason).toBe("Question waiting for answer");
    expect(rows[3]?.needsAttention).toBe(false);
    expect(rows[4]?.needsAttention).toBe(false);
  });

  it("returns empty when no agents active", () => {
    const tabs = [terminalTab("t1", [{ id: "p1", activeAgentId: null, agentStatus: "unknown" }])];
    expect(buildAgentOpsRows(tabs)).toEqual([]);
  });
});
