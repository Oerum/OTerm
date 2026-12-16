import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsMock = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    getSetting: vi.fn((key: string) => store.get(key) ?? null),
    setSetting: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  };
});

vi.mock("./settingsStore", () => ({
  getSetting: settingsMock.getSetting,
  setSetting: settingsMock.setSetting,
}));

import {
  getTerminalMcpError,
  getTerminalMcpOperationalState,
  initTerminalMcpSettings,
  isTerminalMcpControlAllowed,
  isTerminalMcpEnabled,
  parseTerminalMcpAllowControlSetting,
  parseTerminalMcpEnabledSetting,
  registerTerminalMcpAllowControlSync,
  registerTerminalMcpSync,
  reportTerminalMcpOperationalState,
  resetTerminalMcpSettingsForTests,
  setTerminalMcpAllowControl,
  setTerminalMcpEnabled,
  TERMINAL_MCP_ALLOW_CONTROL_SETTING_KEY,
  TERMINAL_MCP_ENABLED_SETTING_KEY,
  useTerminalMcpSettings,
} from "./terminalMcpSettings";

describe("terminalMcpSettings", () => {
  beforeEach(() => {
    settingsMock.store.clear();
    vi.clearAllMocks();
    resetTerminalMcpSettingsForTests();
  });

  it("defaults to disabled (false) and fails closed on any non-'true' persisted value", async () => {
    expect(parseTerminalMcpEnabledSetting(null)).toBe(false);
    expect(parseTerminalMcpEnabledSetting(undefined)).toBe(false);
    expect(parseTerminalMcpEnabledSetting("")).toBe(false);
    expect(parseTerminalMcpEnabledSetting("false")).toBe(false);
    expect(parseTerminalMcpEnabledSetting("1")).toBe(false);
    expect(parseTerminalMcpEnabledSetting("TRUE")).toBe(false);
    expect(parseTerminalMcpEnabledSetting("true")).toBe(true);

    await initTerminalMcpSettings();
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(useTerminalMcpSettings().enabled.value).toBe(false);
  });

  it("persists opt-in enable and disable transitions through settingsStore", async () => {
    await initTerminalMcpSettings();
    expect(isTerminalMcpEnabled()).toBe(false);

    await setTerminalMcpEnabled(true);
    expect(isTerminalMcpEnabled()).toBe(true);
    expect(settingsMock.setSetting).toHaveBeenCalledWith(
      TERMINAL_MCP_ENABLED_SETTING_KEY,
      "true",
    );

    // Reload picks up persisted enabled state
    resetTerminalMcpSettingsForTests();
    await initTerminalMcpSettings();
    expect(isTerminalMcpEnabled()).toBe(true);

    await setTerminalMcpEnabled(false);
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(settingsMock.setSetting).toHaveBeenLastCalledWith(
      TERMINAL_MCP_ENABLED_SETTING_KEY,
      "false",
    );
  });

  it("awaits registered opt-out sync barrier before flipping disabled UI state and persisting", async () => {
    await initTerminalMcpSettings();
    let resolveDisable!: () => void;
    const syncCalls: boolean[] = [];

    registerTerminalMcpSync(async (enabled) => {
      syncCalls.push(enabled);
      if (!enabled) {
        await new Promise<void>((resolve) => {
          resolveDisable = resolve;
        });
      }
    });

    await setTerminalMcpEnabled(true);
    expect(isTerminalMcpEnabled()).toBe(true);
    expect(syncCalls).toEqual([true]);

    const disablePromise = setTerminalMcpEnabled(false);
    // While native disable/invalidation is still held, UI must not show disabled yet.
    expect(isTerminalMcpEnabled()).toBe(true);
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBe("true");
    expect(syncCalls).toEqual([true, false]);

    resolveDisable();
    await disablePromise;
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBe("false");
  });

  it("commits opt-out even if sync handler rejects, and prevents stale disable from overwriting newer enable", async () => {
    await initTerminalMcpSettings();
    registerTerminalMcpSync(async (enabled) => {
      if (!enabled) throw new Error("native unavailable");
    });

    await setTerminalMcpEnabled(true);
    await setTerminalMcpEnabled(false);
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBe("false");

    // Held disable superseded by enable must not revert enabledRef to false
    let resolveDisable!: () => void;
    registerTerminalMcpSync(async (enabled) => {
      if (!enabled) {
        await new Promise<void>((resolve) => {
          resolveDisable = resolve;
        });
      }
    });
    await setTerminalMcpEnabled(true);
    const staleDisable = setTerminalMcpEnabled(false);
    const reEnable = setTerminalMcpEnabled(true);
    resolveDisable();
    await Promise.all([staleDisable, reEnable]);
    expect(isTerminalMcpEnabled()).toBe(true);
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBe("true");
  });

  it("surfaces enabling/error states without persisting true on native failure, and recovers on retry (R1-12)", async () => {
    await initTerminalMcpSettings();
    let resolveEnable!: (ok: boolean) => void;
    registerTerminalMcpSync(
      (enabled) =>
        enabled
          ? new Promise<boolean>((resolve) => {
              resolveEnable = resolve;
            })
          : Promise.resolve(true),
    );

    const pending = setTerminalMcpEnabled(true);
    expect(getTerminalMcpOperationalState()).toBe("enabling");
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBeUndefined();

    resolveEnable(false);
    expect(await pending).toBe(false);
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(getTerminalMcpOperationalState()).toBe("error");
    expect(getTerminalMcpError()).toBeTruthy();
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBeUndefined();

    // Startup failure reporting flips applied state to visible error/off
    reportTerminalMcpOperationalState("error", "Native broker bind failed");
    expect(isTerminalMcpEnabled()).toBe(false);
    expect(getTerminalMcpOperationalState()).toBe("error");
    expect(getTerminalMcpError()).toBe("Native broker bind failed");

    // Explicit retry after recovery succeeds and persists "true"
    registerTerminalMcpSync(async () => true);
    expect(await setTerminalMcpEnabled(true)).toBe(true);
    expect(isTerminalMcpEnabled()).toBe(true);
    expect(getTerminalMcpOperationalState()).toBe("enabled");
    expect(getTerminalMcpError()).toBeNull();
    expect(settingsMock.store.get(TERMINAL_MCP_ENABLED_SETTING_KEY)).toBe("true");
  });

  it("defaults allowControl to true when unset, fails closed on malformed values, and awaits revocation sync", async () => {
    expect(parseTerminalMcpAllowControlSetting(null)).toBe(true);
    expect(parseTerminalMcpAllowControlSetting(undefined)).toBe(true);
    expect(parseTerminalMcpAllowControlSetting("true")).toBe(true);
    expect(parseTerminalMcpAllowControlSetting("false")).toBe(false);
    expect(parseTerminalMcpAllowControlSetting("1")).toBe(false);
    expect(parseTerminalMcpAllowControlSetting("corrupt")).toBe(false);

    await initTerminalMcpSettings();
    expect(isTerminalMcpControlAllowed()).toBe(true);
    expect(useTerminalMcpSettings().allowControl.value).toBe(true);

    let resolveRevoke!: () => void;
    registerTerminalMcpAllowControlSync(async (allow) => {
      if (!allow) {
        await new Promise<void>((resolve) => {
          resolveRevoke = resolve;
        });
      }
      return true;
    });

    const revoke = setTerminalMcpAllowControl(false);
    expect(isTerminalMcpControlAllowed()).toBe(true);
    resolveRevoke();
    expect(await revoke).toBe(true);
    expect(isTerminalMcpControlAllowed()).toBe(false);
    expect(settingsMock.store.get(TERMINAL_MCP_ALLOW_CONTROL_SETTING_KEY)).toBe("false");

    resetTerminalMcpSettingsForTests();
    await initTerminalMcpSettings();
    expect(isTerminalMcpControlAllowed()).toBe(false);

    expect(await setTerminalMcpAllowControl(true)).toBe(true);
    expect(isTerminalMcpControlAllowed()).toBe(true);
    expect(settingsMock.store.get(TERMINAL_MCP_ALLOW_CONTROL_SETTING_KEY)).toBe("true");
  });
});
