// @vitest-environment jsdom
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandPaletteItem } from "../lib/commandPaletteItems";

vi.mock("../lib/keybindSettings", () => ({
  getKeybind: () => ({ ctrl: true, key: "k" }),
  formatKeybind: () => "Ctrl+K",
}));

import CommandPalette from "./CommandPalette.vue";

const sampleItems: CommandPaletteItem[] = [
  {
    id: "cmd-new-terminal",
    category: "actions",
    label: "New terminal",
    keywords: "new terminal",
    hint: "Ctrl+T",
    action: { type: "new-terminal" },
  },
  {
    id: "cmd-toggle-sidebar",
    category: "actions",
    label: "Toggle sidebar",
    keywords: "sidebar",
    action: { type: "toggle-sidebar" },
  },
  {
    id: "cmd-open-settings",
    category: "settings",
    label: "Open settings",
    keywords: "settings",
    action: { type: "open-settings" },
  },
];

let cleanupHost: (() => void) | null = null;

afterEach(() => {
  cleanupHost?.();
  cleanupHost = null;
  document.body.innerHTML = "";
});

function mountPalette(initialOptions?: {
  open?: boolean;
  items?: CommandPaletteItem[];
  onSelectFocusTarget?: () => HTMLElement;
}) {
  const host = document.createElement("div");
  document.body.appendChild(host);

  const open = ref(initialOptions?.open ?? false);
  const query = ref("");
  const items = ref(initialOptions?.items ?? sampleItems);
  const activeIndex = ref(0);
  const movedDeltas: number[] = [];
  const selectedItems: CommandPaletteItem[] = [];
  let closeCount = 0;

  let triggerRef: HTMLButtonElement | null = null;
  let destinationRef: HTMLInputElement | null = null;

  const App = defineComponent({
    setup() {
      return () =>
        h("div", [
          h(
            "button",
            {
              type: "button",
              "data-testid": "trigger",
              ref: (el) => {
                triggerRef = el as HTMLButtonElement | null;
              },
              onClick: () => {
                open.value = true;
              },
            },
            "Open palette",
          ),
          h("input", {
            type: "text",
            "aria-label": "Destination input",
            "data-testid": "destination",
            ref: (el) => {
              destinationRef = el as HTMLInputElement | null;
            },
          }),
          h(CommandPalette, {
            open: open.value,
            query: query.value,
            items: items.value,
            activeIndex: activeIndex.value,
            "onUpdate:query": (value: string) => {
              query.value = value;
            },
            onClose: () => {
              closeCount += 1;
              open.value = false;
            },
            onSelect: (item: CommandPaletteItem) => {
              selectedItems.push(item);
              open.value = false;
              initialOptions?.onSelectFocusTarget?.()?.focus();
            },
            "onMove-active": (delta: number) => {
              movedDeltas.push(delta);
            },
            "onSet-active": (index: number) => {
              activeIndex.value = index;
            },
          }),
        ]);
    },
  });

  const app = createApp(App);
  app.mount(host);
  cleanupHost = () => {
    app.unmount();
    host.remove();
  };

  return {
    host,
    open,
    query,
    items,
    activeIndex,
    movedDeltas,
    selectedItems,
    getCloseCount: () => closeCount,
    getTrigger: () => triggerRef!,
    getDestination: () => destinationRef!,
  };
}

describe("CommandPalette", () => {
  it("exposes dialog, combobox, listbox, option, presentation, and status ARIA attributes", async () => {
    const state = mountPalette({ open: true });
    await nextTick();
    await nextTick();

    const dialog = state.host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-label")).toBe("Command palette");

    const input = state.host.querySelector("input[role='combobox']") as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.getAttribute("aria-label")).toBe("Command search");
    expect(input?.getAttribute("aria-autocomplete")).toBe("list");
    expect(input?.getAttribute("aria-haspopup")).toBe("listbox");
    expect(input?.getAttribute("aria-expanded")).toBe("true");
    expect(input?.getAttribute("aria-controls")).toBe("command-palette-listbox");
    expect(input?.getAttribute("aria-activedescendant")).toBe("command-palette-option-0");

    const listbox = state.host.querySelector('[role="listbox"]');
    expect(listbox?.id).toBe("command-palette-listbox");
    expect(listbox?.getAttribute("aria-label")).toBe("Commands");

    const options = Array.from(state.host.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(3);
    expect(options[0].id).toBe("command-palette-option-0");
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");
    expect(options[0].getAttribute("tabindex")).toBe("-1");
    expect(options[0].className).toContain("focus-visible:ring-[var(--oterm-accent)]");

    const categoryHeaders = Array.from(state.host.querySelectorAll('[role="presentation"]'));
    expect(categoryHeaders.map((el) => el.textContent?.trim())).toEqual(["Actions", "Settings"]);

    state.activeIndex.value = 1;
    await nextTick();
    expect(input?.getAttribute("aria-activedescendant")).toBe("command-palette-option-1");
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(options[1].getAttribute("aria-selected")).toBe("true");

    state.items.value = [];
    await nextTick();
    expect(input?.getAttribute("aria-expanded")).toBe("false");
    expect(input?.getAttribute("aria-controls")).toBeNull();
    expect(input?.getAttribute("aria-activedescendant")).toBeNull();
    expect(state.host.querySelector('[role="listbox"]')).toBeNull();

    const emptyStatus = state.host.querySelector('[role="status"]');
    expect(emptyStatus?.getAttribute("aria-live")).toBe("polite");
    expect(emptyStatus?.textContent?.trim()).toBe("No matching commands.");
  });

  it("keeps Tab contained on the search input and supports keyboard navigation inside the dialog", async () => {
    const state = mountPalette({ open: true });
    await nextTick();
    await nextTick();

    const input = state.host.querySelector("input[aria-label='Command search']") as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    const optionButton = state.host.querySelectorAll("button")[1] as HTMLButtonElement;
    optionButton.focus();

    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    optionButton.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    optionButton.focus();
    const downEvent = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    optionButton.dispatchEvent(downEvent);
    expect(downEvent.defaultPrevented).toBe(true);
    expect(state.movedDeltas).toEqual([1]);

    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    optionButton.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(state.selectedItems).toEqual([sampleItems[0]]);
  });

  it("focuses the input on open and restores prior focus when dismissed without selection", async () => {
    const state = mountPalette({ open: false });
    await nextTick();

    const trigger = state.getTrigger();
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    state.open.value = true;
    await nextTick();
    await nextTick();

    const input = state.host.querySelector("input[aria-label='Command search']") as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();
    expect(state.getCloseCount()).toBe(1);
    expect(document.activeElement).toBe(trigger);

    // Also restore focus on backdrop click.
    state.open.value = true;
    await nextTick();
    await nextTick();
    const overlay = state.host.querySelector(".fixed, .absolute") as HTMLElement;
    overlay.click();
    await nextTick();
    await nextTick();
    expect(state.getCloseCount()).toBe(2);
    expect(document.activeElement).toBe(trigger);
  });

  it("does not steal focus back to the trigger when closed via command selection", async () => {
    let destinationEl: HTMLElement | null = null;
    const state = mountPalette({
      open: false,
      onSelectFocusTarget: () => destinationEl!,
    });
    await nextTick();
    destinationEl = state.getDestination();

    const trigger = state.getTrigger();
    trigger.focus();
    state.open.value = true;
    await nextTick();
    await nextTick();

    const input = state.host.querySelector("input[aria-label='Command search']") as HTMLInputElement;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(state.selectedItems).toEqual([sampleItems[0]]);
    expect(document.activeElement).toBe(destinationEl);

    trigger.focus();
    state.open.value = true;
    await nextTick();
    await nextTick();
    const secondOption = state.host.querySelectorAll('[role="option"]')[1] as HTMLButtonElement;
    secondOption.click();
    await nextTick();
    await nextTick();

    expect(state.selectedItems).toEqual([sampleItems[0], sampleItems[1]]);
    expect(document.activeElement).toBe(destinationEl);
  });
});
