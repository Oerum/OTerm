import { ref, readonly } from "vue";
import { getSetting, setSetting } from "./settingsStore";
import type { TerminalMcpOperationalState } from "./terminalMcpBridge";

export type { TerminalMcpOperationalState };

export const TERMINAL_MCP_ENABLED_SETTING_KEY = "oterm:terminal-mcp-enabled";

export type TerminalMcpSyncHandler = (enabled: boolean) => Promise<boolean | void>;

const desiredEnabledRef = ref(false);
const enabledRef = ref(false);
const operationalStateRef = ref<TerminalMcpOperationalState>("disabled");
const errorRef = ref<string | null>(null);
let syncHandler: TerminalMcpSyncHandler | null = null;
let toggleSeq = 0;

/**
 * Fail-closed boolean parser for persisted MCP opt-in setting.
 * Defaults to false (disabled) unless strictly persisted as `"true"`.
 */
export function parseTerminalMcpEnabledSetting(raw: string | null | undefined): boolean {
  return raw === "true";
}

export function registerTerminalMcpSync(handler: TerminalMcpSyncHandler | null): void {
  syncHandler = handler;
}

/**
 * Reflect applied native bridge operational state in UI settings (including startup failure,
 * runtime backend loss, pending enable, and recovery after retry).
 */
export function reportTerminalMcpOperationalState(
  state: TerminalMcpOperationalState,
  error: string | null = null,
): void {
  operationalStateRef.value = state;
  errorRef.value = state === "error" ? (error ?? "Terminal MCP backend unavailable") : null;
  enabledRef.value = state === "enabled";
}

export async function initTerminalMcpSettings(): Promise<void> {
  try {
    const persisted = parseTerminalMcpEnabledSetting(
      getSetting(TERMINAL_MCP_ENABLED_SETTING_KEY),
    );
    desiredEnabledRef.value = persisted;
    if (persisted) {
      if (syncHandler) {
        enabledRef.value = false;
        operationalStateRef.value = "enabling";
      } else {
        enabledRef.value = true;
        operationalStateRef.value = "enabled";
      }
    } else {
      enabledRef.value = false;
      operationalStateRef.value = "disabled";
    }
    errorRef.value = null;
  } catch {
    desiredEnabledRef.value = false;
    enabledRef.value = false;
    operationalStateRef.value = "disabled";
    errorRef.value = null;
  }
}

/**
 * Persist and synchronize Terminal MCP opt-in against applied native operational state.
 * - Disabling awaits native disable + invalidate before committing disabled UI state.
 * - Enabling awaits native activation before setting applied `enabled` or persisting `"true"`;
 *   backend failure leaves applied state visibly `"error"` / off without persisting `"true"`.
 */
export async function setTerminalMcpEnabled(enabled: boolean): Promise<boolean> {
  const next = Boolean(enabled);
  const mySeq = ++toggleSeq;

  if (!next) {
    desiredEnabledRef.value = false;
    if (syncHandler) {
      try {
        await syncHandler(false);
      } catch {
        // Leave reads fail-closed while allowing the user's opt-out to commit.
      }
    }
    if (mySeq !== toggleSeq) return false;
    enabledRef.value = false;
    operationalStateRef.value = "disabled";
    errorRef.value = null;
    await setSetting(TERMINAL_MCP_ENABLED_SETTING_KEY, "false");
    return true;
  }

  desiredEnabledRef.value = true;
  errorRef.value = null;

  if (!syncHandler) {
    enabledRef.value = true;
    operationalStateRef.value = "enabled";
    await setSetting(TERMINAL_MCP_ENABLED_SETTING_KEY, "true");
    return true;
  }

  enabledRef.value = false;
  operationalStateRef.value = "enabling";

  let activated = false;
  let failureMessage: string | null = null;
  try {
    const result = await syncHandler(true);
    activated = result !== false;
  } catch (err) {
    activated = false;
    failureMessage =
      err instanceof Error && err.message.trim().length > 0
        ? err.message.trim()
        : "Failed to enable Terminal MCP";
  }

  if (mySeq !== toggleSeq) return false;

  if (!activated) {
    desiredEnabledRef.value = false;
    enabledRef.value = false;
    operationalStateRef.value = "error";
    errorRef.value =
      failureMessage ?? errorRef.value ?? "Terminal MCP backend failed to activate";
    return false;
  }

  enabledRef.value = true;
  operationalStateRef.value = "enabled";
  errorRef.value = null;
  await setSetting(TERMINAL_MCP_ENABLED_SETTING_KEY, "true");
  return true;
}

/** Applied operational enabled state (`true` only when native activation succeeded or no bridge is registered). */
export function isTerminalMcpEnabled(): boolean {
  return enabledRef.value;
}

/** Persisted/user-requested opt-in preference used by bridge startup before native activation completes. */
export function isTerminalMcpDesired(): boolean {
  return desiredEnabledRef.value;
}

export function getTerminalMcpOperationalState(): TerminalMcpOperationalState {
  return operationalStateRef.value;
}

export function getTerminalMcpError(): string | null {
  return errorRef.value;
}

export function resetTerminalMcpSettingsForTests(): void {
  desiredEnabledRef.value = false;
  enabledRef.value = false;
  operationalStateRef.value = "disabled";
  errorRef.value = null;
  syncHandler = null;
  toggleSeq = 0;
}

export function useTerminalMcpSettings() {
  return {
    enabled: readonly(enabledRef),
    operationalState: readonly(operationalStateRef),
    error: readonly(errorRef),
    setEnabled: setTerminalMcpEnabled,
  };
}
