import { invoke, isTauri } from "@tauri-apps/api/core";
import type { WorkspacePane } from "../types/terminal";
import { getCliAgentDefinition, type CliAgentId } from "./terminalAgentMode";
import type {
  TerminalNotificationKind,
  TerminalNotificationPayload,
} from "./terminalNotification";

export const APP_NOTIFICATION_TITLE = "OTerm";

export interface TerminalNotificationContent {
  title: string;
  body: string;
}

function resolveNotificationAgentName(
  pane: Pick<WorkspacePane, "activeAgentId">,
  completedAgentId?: CliAgentId | null,
): string | null {
  const agentId = pane.activeAgentId ?? completedAgentId ?? null;
  if (!agentId) return null;
  return getCliAgentDefinition(agentId).displayName;
}

function notificationHeadline(
  pane: Pick<WorkspacePane, "activeAgentId">,
  kind: TerminalNotificationKind,
  completedAgentId?: CliAgentId | null,
): string {
  const agentName = resolveNotificationAgentName(pane, completedAgentId);

  switch (kind) {
    case "needs_approval":
      return agentName ? `${agentName} needs approval` : "Approval required";
    case "needs_input":
      return agentName ? `${agentName} needs input` : "Input required";
    case "blocked":
      return agentName ? `${agentName} is blocked` : "Terminal blocked";
    case "done":
      return agentName ? `${agentName} finished` : "Task finished";
    case "explicit":
      return agentName ? `${agentName} needs attention` : "Terminal notification";
    case "ready":
    case "output":
    default:
      return agentName ? `${agentName} is ready` : "Terminal ready";
  }
}

/**
 * Only include safe pane identification (explicit user tab title or workspace folder name).
 * NEVER include oscTitle, prompt text, question content, command lines, or OSC bodies.
 */
function safeNotificationDetail(
  pane: Pick<WorkspacePane, "customTitle" | "cwd">,
): string | null {
  if (pane.customTitle?.trim()) return pane.customTitle.trim();
  const cwd = pane.cwd;
  if (cwd && cwd !== "~") {
    const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] || cwd;
  }
  return null;
}

export function buildTerminalNotificationContent(
  pane: Pick<
    WorkspacePane,
    "customTitle" | "oscTitle" | "activeAgentId" | "cwd" | "shellId"
  >,
  _shellLabel: string,
  payloadOrCompletedAgent?: CliAgentId | TerminalNotificationPayload | null,
): TerminalNotificationContent {
  const payload: TerminalNotificationPayload =
    payloadOrCompletedAgent && typeof payloadOrCompletedAgent === "object"
      ? payloadOrCompletedAgent
      : {
          kind: "ready",
          completedAgentId: payloadOrCompletedAgent ?? null,
        };

  const headline = notificationHeadline(
    pane,
    payload.kind,
    payload.completedAgentId,
  );
  const detail = safeNotificationDetail(pane);
  return {
    title: APP_NOTIFICATION_TITLE,
    body: detail ? `${headline} · ${detail}` : headline,
  };
}

export async function sendTerminalSystemNotification(
  content: TerminalNotificationContent,
): Promise<void> {
  if (!isTauri()) return;

  try {
    await invoke("send_desktop_notification", {
      title: content.title,
      body: content.body,
    });
  } catch {
    // OS denied notification or platform send failed — non-fatal.
  }
}
