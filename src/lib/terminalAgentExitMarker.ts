import { detectCliAgent, type CliAgentId } from "./terminalAgentMode";

const MARKER_PREFIX = "\x1b]OTermAgentExit;code=";
const MARKER_SUFFIX = "\x1b\\";
const AGENT_EXIT_MARKER_PATTERN = new RegExp(
  `${escapeRegExp(MARKER_PREFIX)}([^\\x1b]*)${escapeRegExp(MARKER_SUFFIX)}`,
  "g",
);

export interface ParsedAgentExitMarker {
  /** Parsed integer exit code, or null if the shell emitted an empty/non-numeric code (unknown, never 0). */
  exitCode: number | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function supportsAgentExitMarker(shellId: string): boolean {
  return shellId !== "cmd";
}

export function buildAgentExitMarkerSuffix(shellId: string): string | null {
  if (!supportsAgentExitMarker(shellId)) return null;

  if (shellId === "pwsh" || shellId === "powershell") {
    return "; $__oterm_ec = if (-not $?) { if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 } } elseif ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 }; Write-Host -NoNewline ([char]27 + ']OTermAgentExit;code=' + $__oterm_ec + [char]27 + '\\')";
  }

  if (shellId === "fish") {
    return "; printf '\\033]OTermAgentExit;code=%s\\033\\\\' $status";
  }

  if (shellId === "nu") {
    return '; print $"\\e]OTermAgentExit;code=($env.LAST_EXIT_CODE)\\e\\\\"';
  }

  return "; printf '\\033]OTermAgentExit;code=%s\\033\\\\' $?";
}

/**
 * Plan exit-marker augmentation for a typed Enter keypress using strictly pre-write shell context.
 */
export function planTypedEnterExitMarker(input: {
  data: string;
  commandLine: string;
  shellId: string;
  preWriteAgentId: CliAgentId | null;
  isSshSession: boolean;
  cursorAtEol?: boolean;
}): { payload: string; armedAgentId: CliAgentId | null } {
  // Only augment a standalone terminating Enter keypress when effective EOL is confirmed.
  // Combined text+newline chunks or mid-line/navigated/opaque cursors must pass untouched.
  const isStandaloneEnter =
    input.data === "\r" || input.data === "\n" || input.data === "\r\n";
  if (
    input.preWriteAgentId ||
    input.isSshSession ||
    !isStandaloneEnter ||
    input.cursorAtEol === false
  ) {
    return { payload: input.data, armedAgentId: null };
  }
  const agentId = detectCliAgent(input.commandLine);
  const suffix = agentId ? buildAgentExitMarkerSuffix(input.shellId) : null;
  if (!agentId || !suffix) {
    return { payload: input.data, armedAgentId: null };
  }
  return {
    payload: `${suffix}${input.data}`,
    armedAgentId: agentId,
  };
}

/**
 * Plan exit-marker augmentation for a full shell command submitted via GUI launcher,
 * command history, or shell-mode composer.
 */
export function planShellCommandExitMarker(input: {
  command: string;
  shellId: string;
  preWriteAgentId: CliAgentId | null;
  isSshSession: boolean;
}): { commandToWrite: string; launchedAgentId: CliAgentId | null; armedExitMarker: boolean } {
  const trimmed = input.command.trim();
  if (!trimmed || input.preWriteAgentId || input.isSshSession) {
    return { commandToWrite: trimmed, launchedAgentId: null, armedExitMarker: false };
  }
  const launchedAgentId = detectCliAgent(trimmed);
  const suffix =
    launchedAgentId && !trimmed.includes("\n")
      ? buildAgentExitMarkerSuffix(input.shellId)
      : null;
  return {
    commandToWrite: suffix ? `${trimmed}${suffix}` : trimmed,
    launchedAgentId,
    armedExitMarker: Boolean(launchedAgentId && suffix),
  };
}

export function formatAgentExitMarker(exitCode: number): string {
  return `${MARKER_PREFIX}${exitCode}${MARKER_SUFFIX}`;
}

export function parseAgentExitMarkers(data: string): ParsedAgentExitMarker[] {
  const markers: ParsedAgentExitMarker[] = [];
  for (const match of data.matchAll(AGENT_EXIT_MARKER_PATTERN)) {
    const raw = (match[1] ?? "").trim();
    const exitCode = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
    markers.push({ exitCode });
  }
  AGENT_EXIT_MARKER_PATTERN.lastIndex = 0;
  return markers;
}

export function stripAgentExitMarkers(data: string): string {
  return data.replace(AGENT_EXIT_MARKER_PATTERN, "");
}

export function splitAgentExitMarkerCarry(buffer: string): {
  processable: string;
  carry: string;
} {
  const holdStart = findAgentExitMarkerCarryStart(buffer);
  if (holdStart === -1) {
    return { processable: buffer, carry: "" };
  }
  return {
    processable: buffer.slice(0, holdStart),
    carry: buffer.slice(holdStart),
  };
}

function findAgentExitMarkerCarryStart(text: string): number {
  let idx = text.lastIndexOf("\x1b");
  while (idx !== -1) {
    const tail = text.slice(idx);
    if (tail.startsWith(MARKER_PREFIX) && !tail.includes(MARKER_SUFFIX)) {
      return idx;
    }
    if (
      MARKER_PREFIX.startsWith(tail) &&
      tail.length < MARKER_PREFIX.length
    ) {
      return idx;
    }
    if (idx === 0) break;
    idx = text.lastIndexOf("\x1b", idx - 1);
  }
  return -1;
}

export function processAgentExitMarkerChunk(
  carry: string,
  chunk: string,
): {
  carry: string;
  stripped: string;
  markers: ParsedAgentExitMarker[];
} {
  const combined = carry + chunk;
  const { processable, carry: nextCarry } = splitAgentExitMarkerCarry(combined);
  const markers = parseAgentExitMarkers(processable);
  return {
    carry: nextCarry,
    stripped: stripAgentExitMarkers(processable),
    markers,
  };
}
