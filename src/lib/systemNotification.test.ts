import { describe, expect, it } from "vitest";
import {
  APP_NOTIFICATION_TITLE,
  buildTerminalNotificationContent,
} from "./systemNotification";

describe("buildTerminalNotificationContent", () => {
  const basePane = {
    customTitle: null,
    oscTitle: null,
    activeAgentId: null,
    cwd: "~/projects/oterm",
    shellId: "pwsh",
  } as const;

  it("brands notifications as OTerm with distinct actionable headlines", () => {
    const claudePane = { ...basePane, activeAgentId: "claude" as const };
    expect(
      buildTerminalNotificationContent(claudePane, "PowerShell", { kind: "needs_approval" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Claude Code needs approval · oterm",
    });

    expect(
      buildTerminalNotificationContent(claudePane, "PowerShell", { kind: "needs_input" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Claude Code needs input · oterm",
    });

    expect(
      buildTerminalNotificationContent(claudePane, "PowerShell", { kind: "blocked" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Claude Code is blocked · oterm",
    });

    expect(
      buildTerminalNotificationContent(claudePane, "PowerShell", { kind: "done" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Claude Code finished · oterm",
    });

    expect(
      buildTerminalNotificationContent(claudePane, "PowerShell", { kind: "explicit" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Claude Code needs attention · oterm",
    });
  });

  it("preserves shell lifecycle notifications without leaking shell label when cwd is home", () => {
    expect(
      buildTerminalNotificationContent({ ...basePane, cwd: "~" }, "Windows PowerShell"),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Terminal ready",
    });

    expect(buildTerminalNotificationContent(basePane, "Windows PowerShell")).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Terminal ready · oterm",
    });

    expect(
      buildTerminalNotificationContent(basePane, "Windows PowerShell", { kind: "explicit" }),
    ).toEqual({
      title: APP_NOTIFICATION_TITLE,
      body: "Terminal notification · oterm",
    });
  });

  it("hides prompt content and oscTitle from OS alerts, using only customTitle or cwd basename", () => {
    const withOscPrompt = buildTerminalNotificationContent(
      {
        ...basePane,
        activeAgentId: "codex",
        oscTitle: "SECRET_API_KEY=sk-12345 delete production DB?",
      },
      "PowerShell",
      { kind: "needs_approval" },
    );
    expect(withOscPrompt.body).toBe("Codex needs approval · oterm");
    expect(withOscPrompt.body).not.toContain("SECRET_API_KEY");
    expect(withOscPrompt.body).not.toContain("production DB");

    const withCustomTitle = buildTerminalNotificationContent(
      {
        ...basePane,
        activeAgentId: "agy",
        customTitle: "Billing Service",
        oscTitle: "Should I drop table users?",
      },
      "PowerShell",
      { kind: "needs_input" },
    );
    expect(withCustomTitle.body).toBe("Agy needs input · Billing Service");
    expect(withCustomTitle.body).not.toContain("drop table");
  });

  it("uses completed agent identity after activeAgentId was cleared", () => {
    const content = buildTerminalNotificationContent(basePane, "Windows PowerShell", {
      kind: "done",
      completedAgentId: "cursor",
    });
    expect(content.title).toBe(APP_NOTIFICATION_TITLE);
    expect(content.body).toBe("Cursor finished · oterm");

    const legacyReady = buildTerminalNotificationContent(
      basePane,
      "Windows PowerShell",
      "cursor",
    );
    expect(legacyReady.body).toBe("Cursor is ready · oterm");
  });
});
