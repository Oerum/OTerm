import type { CliAgentId } from "./terminalAgentMode";

export type Osc9ProgressState = 0 | 1 | 2 | 3 | 4;

export type ParsedOsc9 =
  | {
      kind: "progress";
      state: Osc9ProgressState;
      progress: number | null;
    }
  | {
      kind: "notification";
      body: string;
    };

export interface ParsedOscNotification {
  protocol: "osc9" | "osc777" | "osc99";
  title: string;
  body: string;
}

export interface AgentOscNotificationSignal {
  kind: "needs_approval" | "needs_input" | "blocked" | "done";
  reason: string;
  /** In-memory normalized occurrence fingerprint; never shown in OS alerts. */
  fingerprint: string;
}

const MAX_OSC_TEXT_LEN = 1024;
const MAX_OSC99_PENDING = 8;

function capLength(value: string): string {
  return value.length <= MAX_OSC_TEXT_LEN ? value : value.slice(0, MAX_OSC_TEXT_LEN);
}

function clampText(value: string): string {
  return capLength(value.trim());
}

/**
 * Parse the payload passed to xterm's `parser.registerOscHandler(9, ...)`.
 * Distinguishes ConEmu / Windows Terminal progress (`9;4;...`) from desktop notifications (`9;<text>`).
 */
export function parseOsc9Payload(data: string): ParsedOsc9 | null {
  if (!data) return null;

  // ConEmu / Windows Terminal progress sequence: ESC ] 9 ; 4 ; <state> [; <progress>] ST
  if (data === "4" || data.startsWith("4;")) {
    const parts = data.split(";");
    const rawState = parts[1] ?? "0";
    const stateNum = Number.parseInt(rawState, 10);
    if (!Number.isInteger(stateNum) || stateNum < 0 || stateNum > 4) {
      return null;
    }
    let progress: number | null = null;
    if (parts[2] !== undefined && parts[2] !== "") {
      const parsedProgress = Number.parseInt(parts[2], 10);
      if (Number.isFinite(parsedProgress)) {
        progress = Math.max(0, Math.min(100, parsedProgress));
      }
    }
    return {
      kind: "progress",
      state: stateNum as Osc9ProgressState,
      progress,
    };
  }

  const body = clampText(data);
  if (!body) return null;
  return { kind: "notification", body };
}

/**
 * Parse the payload passed to xterm's `parser.registerOscHandler(777, ...)`.
 * Only accepts valid `notify;<title>;<body>` (or `notify;<title>`) notifications.
 */
export function parseOsc777Payload(data: string): ParsedOscNotification | null {
  if (!data.startsWith("notify;")) return null;
  const rest = data.slice("notify;".length);
  const sep = rest.indexOf(";");
  const rawTitle = sep === -1 ? rest : rest.slice(0, sep);
  const rawBody = sep === -1 ? "" : rest.slice(sep + 1);
  const title = clampText(rawTitle);
  const body = clampText(rawBody);
  if (!title && !body) return null;
  return {
    protocol: "osc777",
    title,
    body,
  };
}

function decodeBase64Utf8(value: string): string {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

/**
 * Stateful Kitty OSC 99 assembler (`OSC 99 ; <meta> ; <payload> ST`).
 * Ignores capability queries (`p=?`) and control packets (`p=close`/`p=alive`),
 * buffers chunked `d=0` notifications until `d=1`, and emits once per notification.
 */
export function createOsc99Assembler() {
  const pending = new Map<string, { title: string; body: string }>();

  function reset() {
    pending.clear();
  }

  function push(data: string): ParsedOscNotification | null {
    const sep = data.indexOf(";");
    if (sep === -1) return null;

    const metaRaw = data.slice(0, sep);
    const payloadRaw = data.slice(sep + 1);

    let id = "";
    let payloadType = "title";
    let done = true;
    let encodedBase64 = false;

    if (metaRaw) {
      for (const pair of metaRaw.split(":")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        if (eq === -1) continue;
        const key = pair.slice(0, eq);
        const val = pair.slice(eq + 1);
        if (key === "i") id = val;
        else if (key === "p") payloadType = val;
        else if (key === "d") done = val !== "0";
        else if (key === "e") encodedBase64 = val === "1";
      }
    }

    // Capability queries and non-display lifecycle actions are not notifications.
    if (
      payloadType === "?" ||
      payloadType === "query" ||
      payloadType === "close" ||
      payloadType === "alive"
    ) {
      if (payloadType === "close" && id) pending.delete(id);
      return null;
    }

    const decoded = encodedBase64 ? decodeBase64Utf8(payloadRaw) : payloadRaw;
    const entry = pending.get(id) ?? { title: "", body: "" };

    if (payloadType === "body") {
      entry.body = capLength(`${entry.body}${decoded}`);
    } else if (payloadType === "title") {
      entry.title = capLength(`${entry.title}${decoded}`);
    }

    if (!done) {
      if (!pending.has(id) && pending.size >= MAX_OSC99_PENDING) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      pending.set(id, entry);
      return null;
    }

    pending.delete(id);
    const title = clampText(entry.title);
    const body = clampText(entry.body);
    if (!title && !body) return null;
    return {
      protocol: "osc99",
      title,
      body,
    };
  }

  return { push, reset };
}

function normalizeFingerprint(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b\d+\s*(?:ms|s|m|h|sec|secs|min|mins)\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function hasProviderOscAttribution(
  agentId: CliAgentId,
  notification: Pick<ParsedOscNotification, "title" | "body">,
): boolean {
  const title = notification.title.trim();
  const body = notification.body.trim();
  if (agentId === "claude") {
    return (
      /^claude(?:\s+code)?\b/i.test(title) ||
      (!title && /^claude(?:\s+code)?\b/i.test(body))
    );
  }
  if (agentId === "codex") {
    return (
      /^(?:openai\s+)?codex\b/i.test(title) ||
      (!title && /^(?:openai\s+)?codex\b/i.test(body))
    );
  }
  if (agentId === "agy") {
    return (
      /^(?:agy|antigravity(?:\s+cli)?)\b/i.test(title) ||
      (!title && /^(?:agy|antigravity(?:\s+cli)?)\b/i.test(body))
    );
  }
  return false;
}

/**
 * Map explicitly provider-attributed OSC notifications (Claude Code, Codex, Agy) into
 * safe semantic hint categories without exposing raw prompt content.
 * Unattributed titles/bodies (e.g. "Build / Compilation completed") always return `null`.
 * Note: OSC text notifications are low-trust hints only and must not unilaterally establish
 * semantic agent states without trusted hooks or live rendered widget evidence.
 */
export function classifyAgentOscNotification(
  agentId: CliAgentId | null,
  notification: Pick<ParsedOscNotification, "title" | "body">,
): AgentOscNotificationSignal | null {
  if (!agentId) return null;
  const combined = `${notification.title} ${notification.body}`.trim();
  if (
    (agentId === "agy" || agentId === "gemini") &&
    /^antigravity cli is ready for input[.!]?$/i.test(combined)
  ) {
    return {
      kind: "done",
      reason: "Turn completed",
      fingerprint: "osc:agy:done:antigravity cli is ready for input",
    };
  }
  if (!hasProviderOscAttribution(agentId, notification)) return null;
  if (!combined) return null;
  const fp = normalizeFingerprint(combined);

  if (agentId === "claude") {
    if (
      /\b(?:needs your permission|permission(?:\s+prompt|\s+needed|\s+required)?|approval\s+(?:needed|required|requested))\b/i.test(
        combined,
      )
    ) {
      return {
        kind: "needs_approval",
        reason: "Tool approval required",
        fingerprint: `osc:claude:approval:${fp}`,
      };
    }
    if (
      /\b(?:waiting for (?:your )?input|needs your input|elicitation|question|select an option)\b/i.test(
        combined,
      )
    ) {
      return {
        kind: "needs_input",
        reason: "Waiting for your input",
        fingerprint: `osc:claude:input:${fp}`,
      };
    }
    if (/\b(?:finished|completed|task complete|turn complete|done|ready for input)\b/i.test(combined)) {
      return {
        kind: "done",
        reason: "Turn completed",
        fingerprint: `osc:claude:done:${fp}`,
      };
    }
    return null;
  }

  if (agentId === "codex") {
    if (/\b(?:approval\s+requested|approval\s+required|approve\s+(?:command|edit|patch|tool)|permission\s+required)\b/i.test(combined)) {
      return {
        kind: "needs_approval",
        reason: "Approval required",
        fingerprint: `osc:codex:approval:${fp}`,
      };
    }
    if (/\b(?:waiting for (?:your )?input|needs (?:your )?input|request_user_input|question)\b/i.test(combined)) {
      return {
        kind: "needs_input",
        reason: "Waiting for your input",
        fingerprint: `osc:codex:input:${fp}`,
      };
    }
    if (/\b(?:agent\s+turn\s+complete|turn\s+complet(?:e|ed)|codex\s+(?:finished|done|ready)|task\s+complete)\b/i.test(combined)) {
      return {
        kind: "done",
        reason: "Turn completed",
        fingerprint: `osc:codex:done:${fp}`,
      };
    }
    if (/\b(?:rate\s+limit|authentication\s+required|login\s+required|quota\s+exceeded)\b/i.test(combined)) {
      return {
        kind: "blocked",
        reason: "Intervention required",
        fingerprint: `osc:codex:blocked:${fp}`,
      };
    }
    return null;
  }

  if (agentId === "agy") {
    if (/\b(?:approval\s+(?:required|requested)|needs\s+approval|allow\s+tool|permission\s+required)\b/i.test(combined)) {
      return {
        kind: "needs_approval",
        reason: "Approval required",
        fingerprint: `osc:agy:approval:${fp}`,
      };
    }
    if (/\b(?:waiting for (?:your )?input|needs (?:your )?input|ask_question|question\s+waiting|select an option)\b/i.test(combined)) {
      return {
        kind: "needs_input",
        reason: "Waiting for your input",
        fingerprint: `osc:agy:input:${fp}`,
      };
    }
    if (/\b(?:turn\s+complet(?:e|ed)|task\s+complet(?:e|ed)|agy\s+(?:finished|done|ready)|finished)\b/i.test(combined)) {
      return {
        kind: "done",
        reason: "Turn completed",
        fingerprint: `osc:agy:done:${fp}`,
      };
    }
    if (/\b(?:rate\s+limit|authentication\s+required|login\s+required|blocked)\b/i.test(combined)) {
      return {
        kind: "blocked",
        reason: "Intervention required",
        fingerprint: `osc:agy:blocked:${fp}`,
      };
    }
    return null;
  }

  return null;
}
