import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import AgentsView from "./AgentsView.vue";
import agentsViewSource from "./AgentsView.vue?raw";
import {
  clientTestComponent,
  fireTestEvent,
  testButton,
  testNode,
  testNodes,
  testRenderer,
  testText,
} from "../lib/componentTestRenderer";
import { resolveAgentLaunchCommand, type AgentLaunchRequest } from "../lib/terminalAgentMode";
import { queryCodexMcpLaunch } from "../lib/terminalMcpApi";
import { reportTerminalMcpOperationalState } from "../lib/terminalMcpSettings";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));
vi.mock("./AgentFooterBadge.vue", () => ({ default: { render: () => null } }));

const View = clientTestComponent(AgentsView, agentsViewSource);
const program = "C:\\Fixture\\Codex\\codex.exe";
const trusted = { program, supportsNoDaemon: true };
const trustedPreview = `& '${program}' --no-daemon`;
const mounted: { unmount: () => void }[] = [];
const pending: ((spec: unknown) => void)[] = [];

function deferProbe() {
  let resolve!: (spec: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  invoke.mockReturnValueOnce(promise);
  pending.push(resolve);
  return resolve;
}

async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

function mountAgents(dispatch?: (request: AgentLaunchRequest) => Promise<string>) {
  const root = testNode("root");
  const visible = ref(true);
  const launch = vi.fn(dispatch);
  const app = testRenderer.createApp(defineComponent(() => () => visible.value
    ? h(View, { tabs: [], defaultShellId: "pwsh", onLaunchAgent: launch })
    : null));
  app.provide(ssrContextKey, { modules: new Set() });
  mounted.push(app);
  app.mount(root);

  function find(predicate: (node: ReturnType<typeof testNode>) => boolean) {
    const node = testNodes(root).find(predicate);
    if (!node) throw new Error("Expected launcher control");
    return node;
  }

  return {
    launch,
    select: (id: string) => fireTestEvent(find((node) => node.props["data-agent-id"] === id), "click"),
    useUnsloth: () => fireTestEvent(find((node) => node.props.title === "Launch via Unsloth local runtime"), "click"),
    preview() {
      const code = testNodes(root).find((node) => node.tag === "code");
      return code ? testText(code).trim() : undefined;
    },
    clickLaunch: () => fireTestEvent(testButton(root, "Launch Codex"), "click"),
    async filter(value: string) {
      const input = find((node) => node.props["aria-label"] === "Filter agents");
      input.value = value;
      await fireTestEvent(input, "input");
    },
    async hide() {
      visible.value = false;
      await nextTick();
    },
  };
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(null);
  reportTerminalMcpOperationalState("enabled");
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("ShadowRoot", class {});
});

afterEach(async () => {
  mounted.splice(0).forEach((app) => app.unmount());
  pending.splice(0).forEach((resolve) => resolve(null));
  await settle();
  reportTerminalMcpOperationalState("disabled");
  vi.unstubAllGlobals();
});

describe("AgentsView Codex command preview", () => {
  it("uses one fresh query after null while native Codex stays selected", async () => {
    const first = deferProbe();
    const retry = deferProbe();
    const view = mountAgents();
    await view.select("codex");
    expect(view.preview()).toBe("codex");
    expect(invoke.mock.calls).toEqual([["terminal_mcp_codex_launch"]]);

    first(null);
    await settle();
    expect(view.preview()).toBe("codex");
    expect(invoke.mock.calls).toEqual([["terminal_mcp_codex_launch"], ["terminal_mcp_codex_launch"]]);

    retry(trusted);
    await settle();
    expect(view.preview()).toBe(trustedPreview);
    expect(view.launch).not.toHaveBeenCalled();
  });

  it.each([true, false])("accepts a verified first result with flag support = %s", async (supportsNoDaemon) => {
    invoke.mockResolvedValueOnce({ program, supportsNoDaemon });
    const view = mountAgents();
    await view.select("codex");
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(view.preview()).toBe(supportsNoDaemon ? trustedPreview : `& '${program}'`);
    expect(view.launch).not.toHaveBeenCalled();
  });

  it("leaves the generic command after two unavailable replies", async () => {
    const view = mountAgents();
    await view.select("codex");
    await settle();
    await view.select("codex");
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.preview()).toBe("codex");
    expect(view.launch).not.toHaveBeenCalled();
  });

  it.each(["provider", "filter", "runtime", "settings", "unmount"] as const)(
    "discards a null first reply after %s invalidates the preview",
    async (change) => {
      const first = deferProbe();
      const view = mountAgents();
      await view.select("codex");
      expect(invoke).toHaveBeenCalledTimes(1);

      if (change === "provider") await view.select("claude");
      if (change === "filter") await view.filter("no matching launcher");
      if (change === "runtime") await view.useUnsloth();
      if (change === "settings") reportTerminalMcpOperationalState("disabled");
      if (change === "unmount") await view.hide();
      first(null);
      await settle();

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(view.launch).not.toHaveBeenCalled();
    },
  );

  it("discards a late retry result when filtering hides the selected agent", async () => {
    const first = deferProbe();
    const retry = deferProbe();
    invoke.mockResolvedValueOnce({ program: "C:\\Current\\codex.exe", supportsNoDaemon: false });
    const view = mountAgents();
    await view.select("codex");
    first(null);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);

    await view.filter("no matching launcher");
    expect(view.preview()).toBeUndefined();
    retry(trusted);
    await settle();
    expect(view.preview()).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(2);

    await view.filter("");
    await settle();
    expect(view.preview()).toBe("& 'C:\\Current\\codex.exe'");
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(view.launch).not.toHaveBeenCalled();
  });

  it("does not probe when Terminal MCP is disabled", async () => {
    reportTerminalMcpOperationalState("disabled");
    const view = mountAgents();
    await view.select("codex");
    await settle();
    expect(view.preview()).toBe("codex");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("allows explicit Launch to request current capability once after a successful preview", async () => {
    invoke.mockResolvedValueOnce(trusted).mockResolvedValueOnce({
      program: "C:\\Current\\codex.exe",
      supportsNoDaemon: true,
    });
    const view = mountAgents((request) => resolveAgentLaunchCommand(request, {
      terminalMcpEnabled: true,
      shellId: "pwsh",
      probeCodexLaunch: queryCodexMcpLaunch,
    }));
    await view.select("codex");
    await settle();
    expect(view.preview()).toBe(trustedPreview);
    expect(view.launch).not.toHaveBeenCalled();

    await view.clickLaunch();
    expect(view.launch).toHaveBeenCalledExactlyOnceWith({ agentId: "codex", runtime: "native" });
    await expect(view.launch.mock.results[0]!.value).resolves.toBe("& 'C:\\Current\\codex.exe' --no-daemon");
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
