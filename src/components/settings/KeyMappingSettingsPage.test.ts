import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import KeyMappingSettingsPage from "./KeyMappingSettingsPage.vue";
import keyMappingSource from "./KeyMappingSettingsPage.vue?raw";
import { getKeybind } from "../../lib/keybindSettings";
import {
  clientTestComponent,
  fireTestEvent,
  testNode,
  testNodes,
  testRenderer,
  testText,
  type TestNode,
} from "../../lib/componentTestRenderer";

const { invoke, pushAppToast } = vi.hoisted(() => ({
  invoke: vi.fn(),
  pushAppToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));
vi.mock("../../lib/appToast", () => ({ pushAppToast }));

const Page = clientTestComponent(KeyMappingSettingsPage, keyMappingSource);
const mounted: { unmount: () => void }[] = [];

type KeyListener = (event: KeyboardEvent) => void;

function createWindowStub() {
  const captureListeners = new Set<KeyListener>();
  const stub = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: vi.fn((type: string, listener: KeyListener, capture?: boolean) => {
      if (type === "keydown" && capture) captureListeners.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: KeyListener, capture?: boolean) => {
      if (type === "keydown" && capture) captureListeners.delete(listener);
    }),
    dispatchCaptureKeydown(init: {
      key: string;
      ctrlKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
      metaKey?: boolean;
    }) {
      const event = {
        key: init.key,
        ctrlKey: Boolean(init.ctrlKey),
        altKey: Boolean(init.altKey),
        shiftKey: Boolean(init.shiftKey),
        metaKey: Boolean(init.metaKey),
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      } as unknown as KeyboardEvent;
      for (const listener of [...captureListeners]) {
        listener(event);
      }
      return event;
    },
    listenerCount: () => captureListeners.size,
  };
  return stub;
}

let windowStub: ReturnType<typeof createWindowStub>;

function mountPage() {
  const root = testNode("root");
  const visible = ref(true);
  const app = testRenderer.createApp(
    defineComponent(() => () => (visible.value ? h(Page) : null)),
  );
  app.provide(ssrContextKey, { modules: new Set() });
  mounted.push(app);
  app.mount(root);
  return {
    root,
    async unmountView() {
      visible.value = false;
      await nextTick();
    },
  };
}

function findInput(root: TestNode): TestNode {
  const input = testNodes(root).find((node) => node.tag === "input");
  if (!input) throw new Error("Expected search input");
  return input;
}

function findShortcutButton(root: TestNode, actionLabel: string): TestNode {
  const btn = testNodes(root).find(
    (node) =>
      node.tag === "button" &&
      typeof node.props["aria-label"] === "string" &&
      node.props["aria-label"].includes(actionLabel),
  );
  if (!btn) throw new Error(`Expected shortcut button for ${actionLabel}`);
  return btn;
}

async function fireFocusEvent(target: TestNode, name: "onFocus" | "onBlur") {
  const handler = target.props[name];
  if (typeof handler === "function") await handler({ target });
  await nextTick();
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  pushAppToast.mockReset();
  windowStub = createWindowStub();
  vi.stubGlobal("window", windowStub);
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("ShadowRoot", class {});
});

afterEach(() => {
  mounted.splice(0).forEach((app) => app.unmount());
  vi.unstubAllGlobals();
});

describe("KeyMappingSettingsPage accessibility and recording lifecycle", () => {
  it("exposes accessible labels, explicit button types, and focus-visible rings on all buttons", async () => {
    const { root } = mountPage();
    const searchInput = findInput(root);
    expect(searchInput.props["aria-label"]).toBe("Search shortcuts");

    searchInput.value = "Command Palette";
    await fireTestEvent(searchInput, "input");

    const buttons = testNodes(root).filter((node) => node.tag === "button");
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const btn of buttons) {
      expect(btn.props.type).toBe("button");
      const tokens = String(btn.props.class).trim().split(/\s+/);
      expect(tokens).toContain("focus-visible:ring-2");
      expect(tokens).toContain("focus-visible:ring-[var(--oterm-accent)]/50");
    }

    const clearBtn = testNodes(root).find(
      (node) => node.tag === "button" && node.props["aria-label"] === "Clear search",
    );
    expect(clearBtn).toBeDefined();

    const paletteBtn = findShortcutButton(root, "Command Palette");
    expect(paletteBtn.props["aria-pressed"]).toBe(false);
    expect(paletteBtn.props["aria-label"]).toContain("Change shortcut for Command Palette");
  });

  it("announces recording state with an Escape hint, allows click-to-cancel, and cleans up on unmount", async () => {
    const { root, unmountView } = mountPage();
    const paletteBtn = findShortcutButton(root, "Command Palette");

    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(1);
    expect(paletteBtn.props["aria-pressed"]).toBe(true);
    expect(testText(paletteBtn).trim()).toBe("Press keys… (Esc)");
    expect(paletteBtn.props["aria-label"]).toContain("Escape to cancel");

    const liveRegion = testNodes(root).find((node) => node.props["aria-live"] === "polite");
    expect(liveRegion).toBeDefined();
    expect(testText(liveRegion!)).toContain("Recording shortcut for Command Palette");

    // Clicking the active recording button again cancels recording.
    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(0);
    expect(paletteBtn.props["aria-pressed"]).toBe(false);

    // Unmounting while recording must remove the capture-phase keydown listener.
    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(1);
    await unmountView();
    expect(windowStub.listenerCount()).toBe(0);

    const keyEvent = windowStub.dispatchCaptureKeydown({ key: "x" });
    expect(keyEvent.preventDefault).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("cancels recording when focus moves to search or the button blurs, and recovers cleanly if saving fails", async () => {
    const { root } = mountPage();
    const searchInput = findInput(root);
    const paletteBtn = findShortcutButton(root, "Command Palette");

    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(1);
    await fireFocusEvent(searchInput, "onFocus");
    expect(windowStub.listenerCount()).toBe(0);
    expect(paletteBtn.props["aria-pressed"]).toBe(false);

    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(1);
    await fireFocusEvent(paletteBtn, "onBlur");
    expect(windowStub.listenerCount()).toBe(0);
    expect(paletteBtn.props["aria-pressed"]).toBe(false);

    const originalText = testText(paletteBtn).trim();
    expect(originalText).toBe("Ctrl+K");
    invoke.mockRejectedValueOnce(new Error("Disk full"));
    await fireTestEvent(paletteBtn, "click");
    windowStub.dispatchCaptureKeydown({ key: "p", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();

    expect(windowStub.listenerCount()).toBe(0);
    expect(paletteBtn.props["aria-pressed"]).toBe(false);
    expect(testText(paletteBtn).trim()).toBe(originalText);
    expect(getKeybind("command-palette")).toEqual({ ctrl: true, key: "k" });
    expect(pushAppToast).toHaveBeenCalledWith("Disk full", "error");

    // Escape cancels recording without saving.
    await fireTestEvent(paletteBtn, "click");
    expect(windowStub.listenerCount()).toBe(1);
    const escEvent = windowStub.dispatchCaptureKeydown({ key: "Escape" });
    await nextTick();
    expect(escEvent.preventDefault).toHaveBeenCalled();
    expect(windowStub.listenerCount()).toBe(0);
    expect(paletteBtn.props["aria-pressed"]).toBe(false);

    // Successful rebind updates visible label, aria-label, and toasts success.
    await fireTestEvent(paletteBtn, "click");
    windowStub.dispatchCaptureKeydown({ key: "p", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(windowStub.listenerCount()).toBe(0);
    expect(testText(paletteBtn).trim()).toBe("Ctrl+P");
    expect(paletteBtn.props["aria-label"]).toBe("Change shortcut for Command Palette: Ctrl+P");
    expect(pushAppToast).toHaveBeenCalledWith('Shortcut for "Command Palette" updated', "success");

    // Tauri string rejection preserves prior custom binding in both UI and settings cache.
    invoke.mockRejectedValueOnce("Permission denied");
    await fireTestEvent(paletteBtn, "click");
    windowStub.dispatchCaptureKeydown({ key: "j", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(testText(paletteBtn).trim()).toBe("Ctrl+P");
    expect(getKeybind("command-palette").key).toBe("p");
    expect(pushAppToast).toHaveBeenCalledWith("Permission denied", "error");

    // Clear search clears the query and restores focus to the search input.
    const focusSpy = vi.spyOn(searchInput, "focus");
    searchInput.value = "Command";
    await fireTestEvent(searchInput, "input");
    const clearBtn = testNodes(root).find(
      (node) => node.tag === "button" && node.props["aria-label"] === "Clear search",
    );
    expect(clearBtn).toBeDefined();
    await fireTestEvent(clearBtn!, "click");
    expect(searchInput.value).toBe("");
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(
      testNodes(root).find(
        (node) => node.tag === "button" && node.props["aria-label"] === "Clear search",
      ),
    ).toBeUndefined();
  });
});
