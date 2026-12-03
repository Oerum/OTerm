import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ssrContextKey } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { writeClipboardText } from "../../lib/clipboard";
import {
  clientTestComponent, fireTestEvent, testButton, testNode, testRenderer, testText, testTextarea,
} from "../../lib/componentTestRenderer";
import TerminalMcpSetup from "./TerminalMcpSetup.vue";
import source from "./TerminalMcpSetup.vue?raw";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("../../lib/clipboard", () => ({ writeClipboardText: vi.fn() }));

const setup = clientTestComponent(TerminalMcpSetup, source);
const helper = String.raw`C:\Users\O'Brien\OTerm CUDA\oterm-terminal-mcp.exe`;
function mount() {
  const root = testNode("root");
  const app = testRenderer.createApp(setup);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(root);
  return { root, app };
}
beforeEach(() => vi.mocked(isTauri).mockReturnValue(true));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

it.each([
  ["Codex", ["codex", "mcp", "add", "oterm-terminals", "--"]],
  ["Claude Code", ["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", "oterm-terminals", "--"]],
  ["Antigravity", ["agy", "mcp", "add", "--type", "stdio", "oterm-terminals"]],
] as const)("copies the %s user registration with the installed helper as one argument", async (client, args) => {
  const { root, app } = mount();
  vi.mocked(invoke).mockResolvedValue(helper);
  await fireTestEvent(testButton(root, `Copy ${client} prompt`), "click");
  expect(invoke).toHaveBeenCalledWith("terminal_mcp_helper_path");
  expect(writeClipboardText).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify([...args, helper])));
  expect(testText(root)).toContain(`Copied the ${client} setup prompt.`);
  app.unmount();
});

it("copies recovery instructions when the helper is missing, including on a failed clipboard retry", async () => {
  const { root, app } = mount();
  const copy = testButton(root, "Copy Codex prompt");
  vi.mocked(invoke).mockRejectedValue("Install the bundled helper.");
  await fireTestEvent(copy, "click");
  expect(testText(root)).toContain("Install the bundled helper.");
  const prompt = vi.mocked(writeClipboardText).mock.calls[0]![0];
  expect(prompt).toContain("Replace HELPER_PATH");
  expect(prompt).toContain("stop before registration");
  vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error("Clipboard unavailable"));
  await fireTestEvent(copy, "click");
  expect(testTextarea(root).props.value).toBe(prompt);
  expect(testText(root)).toContain("Clipboard unavailable");
  app.unmount();
});

it("uses the browser clipboard in the web preview without calling a desktop command", async () => {
  vi.mocked(isTauri).mockReturnValue(false);
  const copy = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const { root, app } = mount();
  await fireTestEvent(testButton(root, "Copy Claude Code prompt"), "click");
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("Claude Code"));
  expect(invoke).not.toHaveBeenCalled();
  app.unmount();
});
