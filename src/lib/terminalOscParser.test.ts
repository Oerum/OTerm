import { describe, expect, it } from "vitest";
import {
  classifyAgentOscNotification,
  createOsc99Assembler,
  parseOsc777Payload,
  parseOsc9Payload,
} from "./terminalOscParser";

describe("parseOsc9Payload", () => {
  it("parses ConEmu / Windows Terminal OSC 9;4 progress separately from notifications", () => {
    expect(parseOsc9Payload("4;1;45")).toEqual({ kind: "progress", state: 1, progress: 45 });
    expect(parseOsc9Payload("4;3")).toEqual({ kind: "progress", state: 3, progress: null });
    expect(parseOsc9Payload("4;0")).toEqual({ kind: "progress", state: 0, progress: null });
    expect(parseOsc9Payload("4;2;150")).toEqual({ kind: "progress", state: 2, progress: 100 });
    expect(parseOsc9Payload("4;9;10")).toBeNull();
  });

  it("parses desktop notification payloads for OSC 9", () => {
    expect(parseOsc9Payload("Claude Code needs your permission to run bash")).toEqual({
      kind: "notification",
      body: "Claude Code needs your permission to run bash",
    });
    expect(parseOsc9Payload("   ")).toBeNull();
  });
});

describe("parseOsc777Payload", () => {
  it("accepts only valid notify; payloads", () => {
    expect(parseOsc777Payload("notify;Codex;Approval requested")).toEqual({
      protocol: "osc777",
      title: "Codex",
      body: "Approval requested",
    });
    expect(parseOsc777Payload("notify;Task complete")).toEqual({
      protocol: "osc777",
      title: "Task complete",
      body: "",
    });
    expect(parseOsc777Payload("notify;;")).toBeNull();
    expect(parseOsc777Payload("other;foo;bar")).toBeNull();
  });
});

describe("createOsc99Assembler", () => {
  it("ignores capability queries and lifecycle control frames", () => {
    const osc99 = createOsc99Assembler();
    expect(osc99.push("i=1:p=?;")).toBeNull();
    expect(osc99.push("i=1:p=query;")).toBeNull();
    expect(osc99.push("i=1:p=alive;")).toBeNull();
    expect(osc99.push("i=1:p=close;")).toBeNull();
  });

  it("buffers chunked d=0 notifications and emits once on d=1, including base64 UTF-8", () => {
    const osc99 = createOsc99Assembler();
    // "Claude" in base64 = Q2xhdWRl
    expect(osc99.push("i=req1:d=0:p=title:e=1;Q2xhdWRl")).toBeNull();
    expect(osc99.push("i=req1:d=0:p=body;Waiting for ")).toBeNull();
    expect(osc99.push("i=req1:d=1:p=body;your input")).toEqual({
      protocol: "osc99",
      title: "Claude",
      body: "Waiting for your input",
    });
    // Subsequent notification with same id starts fresh
    expect(osc99.push("i=req1:d=1:p=title;Done")).toEqual({
      protocol: "osc99",
      title: "Done",
      body: "",
    });
  });
});

describe("classifyAgentOscNotification", () => {
  it("classifies Claude, Codex, and Agy notifications into safe semantic categories without leaking prompt text", () => {
    const claudeApproval = classifyAgentOscNotification("claude", {
      title: "Claude Code",
      body: "Claude needs your permission to run rm -rf /secret",
    });
    expect(claudeApproval).toMatchObject({
      kind: "needs_approval",
      reason: "Tool approval required",
    });
    expect(claudeApproval?.reason).not.toContain("secret");

    const codexInput = classifyAgentOscNotification("codex", {
      title: "Codex",
      body: "Waiting for your input on database choice",
    });
    expect(codexInput).toMatchObject({
      kind: "needs_input",
      reason: "Waiting for your input",
    });

    const codexDone = classifyAgentOscNotification("codex", {
      title: "Codex",
      body: "agent turn complete",
    });
    expect(codexDone).toMatchObject({
      kind: "done",
      reason: "Turn completed",
    });

    const agyBlocked = classifyAgentOscNotification("agy", {
      title: "Agy",
      body: "Rate limit reached",
    });
    expect(agyBlocked).toMatchObject({
      kind: "blocked",
      reason: "Intervention required",
    });

    // Unattributed generic text (even with words like completed/permission/question) returns null (R1-09)
    expect(
      classifyAgentOscNotification("claude", {
        title: "Build",
        body: "Compilation completed",
      }),
    ).toBeNull();
    expect(
      classifyAgentOscNotification("claude", {
        title: "Shell",
        body: "Permission needed for tool",
      }),
    ).toBeNull();
    expect(
      classifyAgentOscNotification("codex", {
        title: "Script",
        body: "Question waiting for your input",
      }),
    ).toBeNull();
    expect(
      classifyAgentOscNotification("claude", {
        title: "Build",
        body: "Webpack compiled 42 modules",
      }),
    ).toBeNull();
    expect(
      classifyAgentOscNotification(null, {
        title: "Shell",
        body: "Task complete",
      }),
    ).toBeNull();
  });
});
