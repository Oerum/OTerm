import { describe, expect, it } from "vitest";
import {
  agentStatusBadgeClass,
  agentStatusDefaultReason,
  agentStatusDotClass,
  agentStatusEffectiveReason,
  agentStatusIconKind,
  agentStatusLabel,
  agentStatusPriority,
  agentStatusTextClass,
  displayAgentStatus,
  isActionableAgentStatus,
  toMcpTerminalStatus,
} from "./agentStatus";

describe("displayAgentStatus", () => {
  it("maps unseen idle to done ONLY when confirmedCompletion is true", () => {
    expect(displayAgentStatus("idle", false, true)).toBe("done");
    expect(displayAgentStatus("idle", false, false)).toBe("idle");
    expect(displayAgentStatus("idle", false)).toBe("idle");
    expect(displayAgentStatus("idle", true, true)).toBe("idle");
  });

  it("preserves actionable, working, and unknown states directly", () => {
    expect(displayAgentStatus("working", false, false)).toBe("working");
    expect(displayAgentStatus("needs_input", false, false)).toBe("needs_input");
    expect(displayAgentStatus("needs_approval", false, false)).toBe("needs_approval");
    expect(displayAgentStatus("blocked", false, false)).toBe("blocked");
    expect(displayAgentStatus("unknown", false, false)).toBe("unknown");
  });
});

describe("semantic metadata & visual separation", () => {
  it("provides distinct labels, icons, reasons, and colors across all 7 display states", () => {
    expect(agentStatusLabel("working")).toBe("Working");
    expect(agentStatusLabel("needs_input")).toBe("Needs input");
    expect(agentStatusLabel("needs_approval")).toBe("Needs approval");
    expect(agentStatusLabel("blocked")).toBe("Blocked");
    expect(agentStatusLabel("done")).toBe("Done");
    expect(agentStatusLabel("idle")).toBe("Idle");
    expect(agentStatusLabel("unknown")).toBe("Unknown");

    // Needs approval and Blocked are both red but distinct label, icon, and reason
    expect(agentStatusIconKind("needs_approval")).toBe("approval");
    expect(agentStatusIconKind("blocked")).toBe("blocked");
    expect(agentStatusDefaultReason("needs_approval")).toBe("Approval required");
    expect(agentStatusDefaultReason("blocked")).toBe("Intervention required");
    expect(agentStatusTextClass("needs_approval")).toContain("red");
    expect(agentStatusTextClass("blocked")).toContain("red");

    // Distinct semantic palette accents
    expect(agentStatusTextClass("working")).toContain("amber");
    expect(agentStatusTextClass("needs_input")).toContain("violet");
    expect(agentStatusTextClass("done")).toContain("teal");
    expect(agentStatusTextClass("idle")).toContain("emerald");
    expect(agentStatusTextClass("unknown")).toContain("muted");

    // Reduced-motion safe working pulse
    expect(agentStatusDotClass("working")).toContain("motion-safe:animate-pulse");
    expect(agentStatusDotClass("working")).not.toMatch(/(?:^|\s)animate-pulse(?:\s|$)/);

    expect(agentStatusBadgeClass("needs_input")).toContain("violet");
    expect(agentStatusEffectiveReason("needs_approval", "Command approval required")).toBe(
      "Command approval required",
    );
    expect(agentStatusEffectiveReason("needs_approval", "   ")).toBe("Approval required");
  });

  it("classifies actionable statuses and ranks urgency canonically", () => {
    expect(isActionableAgentStatus("needs_approval")).toBe(true);
    expect(isActionableAgentStatus("blocked")).toBe(true);
    expect(isActionableAgentStatus("needs_input")).toBe(true);
    expect(isActionableAgentStatus("done")).toBe(false);
    expect(isActionableAgentStatus("working")).toBe(false);
    expect(isActionableAgentStatus("idle")).toBe(false);
    expect(isActionableAgentStatus("unknown")).toBe(false);

    expect(agentStatusPriority("needs_approval")).toBeLessThan(agentStatusPriority("blocked"));
    expect(agentStatusPriority("blocked")).toBeLessThan(agentStatusPriority("needs_input"));
    expect(agentStatusPriority("needs_input")).toBeLessThan(agentStatusPriority("done"));
    expect(agentStatusPriority("done")).toBeLessThan(agentStatusPriority("working"));
    expect(agentStatusPriority("working")).toBeLessThan(agentStatusPriority("idle"));
    expect(agentStatusPriority("idle")).toBeLessThan(agentStatusPriority("unknown"));
  });
});

describe("toMcpTerminalStatus", () => {
  it("derives stable MCP status from the unified per-pane state", () => {
    const base = {
      activeAgentId: "codex" as const,
      agentStatus: "working" as const,
      agentStatusSeen: true,
      agentStatusConfirmedCompletion: false,
      activeProcessCmd: null,
      sshEndpointId: null,
      sessionId: "sess-1",
    };

    expect(toMcpTerminalStatus(base)).toBe("working");
    expect(toMcpTerminalStatus({ ...base, agentStatus: "needs_approval" })).toBe("needs_approval");
    expect(toMcpTerminalStatus({ ...base, agentStatus: "needs_input" })).toBe("needs_input");
    expect(toMcpTerminalStatus({ ...base, agentStatus: "blocked" })).toBe("blocked");
    expect(
      toMcpTerminalStatus({
        ...base,
        agentStatus: "idle",
        agentStatusSeen: false,
        agentStatusConfirmedCompletion: true,
      }),
    ).toBe("done");
    expect(
      toMcpTerminalStatus({
        ...base,
        agentStatus: "idle",
        agentStatusSeen: false,
        agentStatusConfirmedCompletion: false,
      }),
    ).toBe("idle");
    expect(
      toMcpTerminalStatus({
        ...base,
        activeAgentId: null,
        agentStatus: "unknown",
        activeProcessCmd: "npm test",
      }),
    ).toBe("working");
    expect(
      toMcpTerminalStatus({
        ...base,
        activeAgentId: null,
        agentStatus: "unknown",
        sshEndpointId: "ssh-prod",
      }),
    ).toBe("unknown");
    expect(
      toMcpTerminalStatus({
        ...base,
        activeAgentId: null,
        agentStatus: "unknown",
      }),
    ).toBe("idle");
  });
});
