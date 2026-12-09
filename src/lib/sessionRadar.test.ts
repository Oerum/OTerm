import { describe, expect, it } from "vitest";
import {
  buildSessionRadar,
  summarizeGroupAttention,
  type SessionRadarInput,
} from "./sessionRadar";

const base: SessionRadarInput = {
  activeAgentId: null,
  agentStatus: "unknown",
  agentStatusSeen: true,
  agentStatusConfirmedCompletion: false,
  hasUnseenNotification: false,
  activeProcessCmd: null,
  gitIsRepo: false,
  gitBranch: null,
  gitChangedFiles: 0,
  sshEndpointId: null,
};

describe("buildSessionRadar", () => {
  it("returns none when idle shell", () => {
    const model = buildSessionRadar(base);
    expect(model.attention).toBe("none");
    expect(model.attentionRank).toBeGreaterThan(0);
    expect(model.primaryBadge).toBe("none");
    expect(model.agentDisplayStatus).toBeNull();
  });

  it("ranks needs_approval > blocked > needs_input > done > unseen > working > process > dirty-git > idle", () => {
    const approval = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "needs_approval",
      hasUnseenNotification: true,
    });
    const blocked = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "blocked",
      hasUnseenNotification: true,
      activeProcessCmd: "npm test",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 3,
    });
    const input = buildSessionRadar({
      ...base,
      activeAgentId: "codex",
      agentStatus: "needs_input",
    });
    const done = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentStatus: "idle",
      agentStatusSeen: false,
      agentStatusConfirmedCompletion: true,
    });
    const unseen = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "working",
      hasUnseenNotification: true,
    });
    const working = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "working",
      activeProcessCmd: "npm test",
    });
    const dirty = buildSessionRadar({
      ...base,
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 1,
    });

    expect(approval.attention).toBe("needs-approval");
    expect(blocked.attention).toBe("blocked-agent");
    expect(blocked.statusLabel).toBe("blocked · main");
    expect(blocked.showGitDiff).toBe(true);
    expect(input.attention).toBe("needs-input");
    expect(done.attention).toBe("done-agent");
    expect(done.agentDisplayStatus).toBe("done");
    expect(unseen.attention).toBe("unseen-output");
    expect(working.attention).toBe("working-agent");

    expect(approval.attentionRank).toBeLessThan(blocked.attentionRank);
    expect(blocked.attentionRank).toBeLessThan(input.attentionRank);
    expect(input.attentionRank).toBeLessThan(done.attentionRank);
    expect(done.attentionRank).toBeLessThan(unseen.attentionRank);
    expect(unseen.attentionRank).toBeLessThan(working.attentionRank);
    expect(working.attentionRank).toBeLessThan(dirty.attentionRank);
  });

  it("never reports done for unconfirmed unseen idle", () => {
    const unconfirmed = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "idle",
      agentStatusSeen: false,
      agentStatusConfirmedCompletion: false,
    });
    expect(unconfirmed.agentDisplayStatus).toBe("idle");
    expect(unconfirmed.attention).toBe("idle-agent");
  });

  it("keeps git diff badge + branch when agent is working on dirty tree", () => {
    const model = buildSessionRadar({
      ...base,
      activeAgentId: "claude",
      agentStatus: "working",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 46,
    });
    expect(model.attention).toBe("working-agent");
    expect(model.showGitDiff).toBe(true);
    expect(model.statusLabel).toBe("working · main");
  });

  it("prefixes agent brand in subtitle so title can stay project name", () => {
    const model = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentDisplayName: "Agy",
      agentStatus: "working",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 46,
    });
    expect(model.statusLabel).toBe("Agy · working · main");
  });

  it("shows idle agent brand (and branch when dirty) when no higher status", () => {
    const idle = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentDisplayName: "Agy",
      agentStatus: "idle",
    });
    expect(idle.attention).toBe("idle-agent");
    expect(idle.agentDisplayStatus).toBe("idle");
    expect(idle.statusLabel).toBe("Agy");

    const dirtyIdle = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentDisplayName: "Agy",
      agentStatus: "idle",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 2,
    });
    expect(dirtyIdle.attention).toBe("dirty-git");
    expect(dirtyIdle.statusLabel).toBe("Agy · main · 2");

    const idleWithMcpChild = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentDisplayName: "Agy",
      agentStatus: "idle",
      activeProcessCmd: "nuget.mcp.server",
    });
    expect(idleWithMcpChild.attention).toBe("idle-agent");
    expect(idleWithMcpChild.statusLabel).toBe("Agy");

    const dirtyIdleWithMcpChild = buildSessionRadar({
      ...base,
      activeAgentId: "agy",
      agentDisplayName: "Agy",
      agentStatus: "idle",
      activeProcessCmd: "nuget.mcp.server",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 2,
    });
    expect(dirtyIdleWithMcpChild.attention).toBe("dirty-git");
    expect(dirtyIdleWithMcpChild.statusLabel).toBe("Agy · main · 2");
  });

  it("prioritizes running process over dirty git and hides git diff when clean", () => {
    const running = buildSessionRadar({
      ...base,
      activeProcessCmd: "npm test",
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 2,
    });
    expect(running.attention).toBe("running-process");
    expect(running.primaryBadge).toBe("process");
    expect(running.statusLabel).toBe("npm test · main");

    const clean = buildSessionRadar({
      ...base,
      gitIsRepo: true,
      gitBranch: "main",
      gitChangedFiles: 0,
    });
    expect(clean.showGitDiff).toBe(false);

    const ssh = buildSessionRadar({ ...base, sshEndpointId: "e1" });
    expect(ssh.primaryBadge).toBe("ssh");
  });
});

describe("summarizeGroupAttention", () => {
  it("rolls up the highest priority attention across panes in a collapsed group", () => {
    const summary = summarizeGroupAttention([
      {
        activeAgentId: "codex",
        agentStatus: "working",
        agentStatusSeen: true,
        hasUnseenNotification: false,
      },
      {
        activeAgentId: "claude",
        agentStatus: "needs_input",
        agentStatusSeen: false,
        hasUnseenNotification: true,
      },
      {
        activeAgentId: "agy",
        agentStatus: "needs_approval",
        agentStatusSeen: false,
        hasUnseenNotification: true,
      },
    ]);
    expect(summary.level).toBe("needs_approval");
    expect(summary.urgentCount).toBe(2);
    expect(summary.needsApprovalCount).toBe(1);
    expect(summary.blockedCount).toBe(0);
    expect(summary.needsInputCount).toBe(1);
    expect(summary.workingCount).toBe(1);
    expect(summary.label).toBe("1 needs approval, 1 needs input");

    // Homogeneous urgent counts stay concise while 3-way heterogeneous counts report every kind accurately
    const twoApprovals = summarizeGroupAttention([
      { activeAgentId: "claude", agentStatus: "needs_approval", agentStatusSeen: false, hasUnseenNotification: true },
      { activeAgentId: "codex", agentStatus: "needs_approval", agentStatusSeen: false, hasUnseenNotification: true },
    ]);
    expect(twoApprovals.needsApprovalCount).toBe(2);
    expect(twoApprovals.label).toBe("2 needs approval");

    const threeKinds = summarizeGroupAttention([
      { activeAgentId: "claude", agentStatus: "needs_approval", agentStatusSeen: false, hasUnseenNotification: true },
      { activeAgentId: "codex", agentStatus: "blocked", agentStatusSeen: false, hasUnseenNotification: true },
      { activeAgentId: "agy", agentStatus: "needs_input", agentStatusSeen: false, hasUnseenNotification: true },
    ]);
    expect(threeKinds).toMatchObject({
      level: "needs_approval",
      urgentCount: 3,
      needsApprovalCount: 1,
      blockedCount: 1,
      needsInputCount: 1,
      label: "1 needs approval, 1 blocked, 1 needs input",
    });
  });

  it("surfaces confirmed done without promoting unconfirmed idle", () => {
    const doneSummary = summarizeGroupAttention([
      {
        activeAgentId: "codex",
        agentStatus: "idle",
        agentStatusSeen: false,
        agentStatusConfirmedCompletion: true,
        hasUnseenNotification: true,
      },
    ]);
    expect(doneSummary.level).toBe("done");
    expect(doneSummary.doneCount).toBe(1);
    expect(doneSummary.label).toBe("1 done");

    const readySummary = summarizeGroupAttention([
      {
        activeAgentId: "codex",
        agentStatus: "idle",
        agentStatusSeen: false,
        agentStatusConfirmedCompletion: false,
        hasUnseenNotification: false,
      },
    ]);
    expect(readySummary.level).toBe("idle");
    expect(readySummary.doneCount).toBe(0);
    expect(readySummary.label).toBe("Ready");
  });
});
