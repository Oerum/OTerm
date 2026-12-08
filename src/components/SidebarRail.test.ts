import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import SidebarRail from "./SidebarRail.vue";
import sidebarRailSource from "./SidebarRail.vue?raw";
import TerminalGroupHeader from "./TerminalGroupHeader.vue";
import terminalGroupHeaderSource from "./TerminalGroupHeader.vue?raw";
import {
  clientTestComponent,
  fireTestEvent,
  testNode,
  testNodes,
  testRenderer,
} from "../lib/componentTestRenderer";
import {
  GROUP_SECTION_ISOLATED_TOKEN,
  GROUP_SECTION_UNGROUPED_TOKEN,
  parseGroupSectionTarget,
} from "../composables/useTerminalTabDragReorder";
import type { ShellProfile, TerminalTabGroup, WorkspaceTerminalTab } from "../types/terminal";
import type { GitStatus } from "../types/git";
import { getGitStatus } from "../lib/gitApi";

vi.mock("../lib/gitApi", () => ({
  getGitStatus: vi.fn(async () => ({
    branch: null,
    isRepo: false,
    changedFiles: 0,
    additions: 0,
    deletions: 0,
    repoRoot: null,
    mainRepoRoot: null,
    isWorktree: false,
  })),
}));
vi.mock("../lib/clipboard", () => ({
  writeClipboardText: vi.fn(async () => {}),
}));
vi.mock("./TerminalCreateMenu.vue", () => ({ default: { render: () => null } }));
vi.mock("./TerminalGroupMenu.vue", () => ({ default: { render: () => null } }));
vi.mock("./MoreMenuDotsIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("./AgentStatusGlyph.vue", () => ({ default: { render: () => null } }));
vi.mock("./SidebarBoundEntry.vue", () => ({
  default: defineComponent({
    props: ["entry"],
    setup(props) {
      return () => h("div", {
        "data-test-entry": props.entry?.entryId,
        "data-test-git-branch": props.entry?.gitBranch,
      });
    },
  }),
}));

clientTestComponent(TerminalGroupHeader, terminalGroupHeaderSource);
const Rail = clientTestComponent(SidebarRail, sidebarRailSource);

const shells: ShellProfile[] = [
  { id: "pwsh", label: "PowerShell", program: "pwsh", args: [] },
];

function makeTab(
  id: string,
  title: string,
  cwd: string,
  groupId: string | null,
  groupScope: "group" | "ungrouped" | "unresolved",
): WorkspaceTerminalTab {
  return {
    id,
    kind: "terminal",
    title,
    color: "none",
    split: "none",
    groupId,
    groupScope,
    panes: [
      {
        id: `${id}-p1`,
        shellId: "pwsh",
        cwd,
        sessionId: `${id}-s1`,
        bootstrappingSessionId: null,
        activeAgentId: null,
        oscTitle: null,
        hasUnseenNotification: false,
        agentStatus: "unknown",
        agentStatusSeen: true,
        customTitle: null,
        sshEndpointId: null,
      },
    ],
  };
}

describe("SidebarRail reserved group ID DOM and collapse-scope isolation", () => {
  const mounted: { unmount: () => void }[] = [];

  beforeEach(() => {
    vi.stubGlobal("window", {
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    vi.stubGlobal("document", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    while (mounted.length) mounted.pop()?.unmount();
    vi.unstubAllGlobals();
  });

  it("coalesces sidebar Git waves, keeps a fresh trailing refresh, and rejects old pane paths", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setInterval, clearInterval });
    const root = testNode("root");
    const tabsAt = (cwd: string) => [
      makeTab("first", "First", cwd, null, "ungrouped"),
      makeTab("second", "Second", cwd, null, "ungrouped"),
    ];
    const status = (branch: string): GitStatus => ({
      branch, isRepo: true, upstream: null, ahead: 0, behind: 0, changedFiles: 0,
      additions: 0, deletions: 0, repoRoot: "/repo", mainRepoRoot: "/repo", isWorktree: false,
    });
    const tabs = ref(tabsAt("/old"));
    const token = ref(0);
    const explicit = ref(0);
    const enabled = ref(true);
    const mock = vi.mocked(getGitStatus);
    mock.mockClear();
    let settleOld!: (value: GitStatus) => void;
    let settleFirstNew!: (value: GitStatus) => void;
    mock.mockReturnValueOnce(new Promise((resolve) => { settleOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { settleFirstNew = resolve; }))
      .mockResolvedValueOnce(status("fresh"));
    const app = testRenderer.createApp(defineComponent(() => () => h(Rail, {
      tabs: tabs.value, terminalGroups: [], collapsedGroupIds: [], activeTabId: "first",
      activePaneId: "first-p1", shells, defaultShellId: "pwsh", canReopenClosed: false,
      gitRefreshToken: token.value, gitExplicitRefreshToken: explicit.value, gitPollingEnabled: enabled.value,
    })));
    app.provide(ssrContextKey, { modules: new Set() });
    app.mount(root);
    const displayedBranches = () => testNodes(root).flatMap((node) => (
      node.props["data-test-git-branch"] ? [node.props["data-test-git-branch"]] : []
    ));
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mock.mock.calls).toEqual([["/old"]]);

      tabs.value = tabsAt("/new");
      token.value += 1;
      await nextTick();
      expect(mock.mock.calls).toEqual([["/old"]]);
      settleOld(status("obsolete"));
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.mock.calls).toEqual([["/old"], ["/new"]]);
      expect(displayedBranches()).toEqual([]);

      token.value += 1;
      await nextTick();
      token.value += 1;
      await nextTick();
      settleFirstNew(status("older"));
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.mock.calls).toEqual([["/old"], ["/new"], ["/new"]]);
      expect(displayedBranches()).toEqual(["fresh", "fresh"]);

      enabled.value = false;
      token.value += 1;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mock).toHaveBeenCalledTimes(3);
      enabled.value = true;
      token.value += 1;
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenLastCalledWith("/new");
      expect(mock).toHaveBeenCalledTimes(4);

      let finishBlur!: (value: GitStatus) => void;
      mock.mockReturnValueOnce(new Promise((resolve) => { finishBlur = resolve; }));
      token.value += 1;
      await vi.advanceTimersByTimeAsync(0);
      token.value += 1;
      await nextTick();
      enabled.value = false;
      await nextTick();
      finishBlur(status("before blur"));
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(5);
      explicit.value += 1;
      token.value += 1;
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(6);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it("emits collision-free encoded section/drop/group tokens and keeps collapse keys separate for literal 'isolated', 'ungrouped', and 'null' private groups", async () => {
    const groups: TerminalTabGroup[] = [
      { id: "isolated", name: "Literal Isolated", order: 0, color: "blue" },
      { id: "ungrouped", name: "Literal Ungrouped", order: 1, color: "green" },
      { id: "null", name: "Literal Null", order: 2, color: "purple" },
    ];

    const sharedCwd = "C:\\repo\\shared";
    const tabs: WorkspaceTerminalTab[] = [
      makeTab("t-iso-1", "Iso1", "C:\\repo\\iso", "isolated", "group"),
      // Two tabs at the same path inside private group "ungrouped" -> creates a collapsible path cluster
      makeTab("t-ung-priv-1", "PrivUng1", sharedCwd, "ungrouped", "group"),
      makeTab("t-ung-priv-2", "PrivUng2", sharedCwd, "ungrouped", "group"),
      makeTab("t-null-1", "Null1", "C:\\repo\\null", "null", "group"),
      // Two tabs at the exact same path inside public Ungrouped -> creates a separate collapsible path cluster
      makeTab("t-pub-1", "Pub1", sharedCwd, null, "ungrouped"),
      makeTab("t-pub-2", "Pub2", sharedCwd, null, "ungrouped"),
      // Unresolved tab -> renders under Isolated section
      makeTab("t-unresolved", "Unres1", "C:\\repo\\broken", null, "unresolved"),
    ];

    const root = testNode("root");
    const app = testRenderer.createApp(
      defineComponent(() => () =>
        h(Rail, {
          tabs,
          terminalGroups: groups,
          collapsedGroupIds: [],
          activeTabId: "t-iso-1",
          activePaneId: "t-iso-1-p1",
          shells,
          defaultShellId: "pwsh",
          canReopenClosed: false,
        }),
      ),
    );
    app.provide(ssrContextKey, { modules: new Set() });
    app.mount(root);
    mounted.push(app);
    await nextTick();

    const allNodes = testNodes(root);
    const sectionTokens = allNodes
      .map((n) => n.props["data-terminal-group-section"])
      .filter((v): v is string => typeof v === "string");

    expect(sectionTokens).toEqual([
      "group:isolated",
      "group:ungrouped",
      "group:null",
      GROUP_SECTION_UNGROUPED_TOKEN,
      GROUP_SECTION_ISOLATED_TOKEN,
    ]);
    expect(new Set(sectionTokens).size).toBe(5);
    expect(sectionTokens.map((token) => parseGroupSectionTarget(token))).toEqual([
      { kind: "group", groupId: "isolated" },
      { kind: "group", groupId: "ungrouped" },
      { kind: "group", groupId: "null" },
      { kind: "ungrouped" },
      { kind: "isolated" },
    ]);

    const dropTokens = allNodes
      .map((n) => n.props["data-terminal-group-drop"])
      .filter((v): v is string => typeof v === "string");
    const groupIdTokens = allNodes
      .map((n) => n.props["data-group-id"])
      .filter((v): v is string => typeof v === "string");

    expect(dropTokens).toEqual(sectionTokens);
    expect(groupIdTokens).toEqual(sectionTokens);

    // Collapsing the shared-path cluster inside private group "ungrouped" MUST NOT collapse
    // the identically-pathed cluster inside public Ungrouped.
    const sharedClusterButtons = allNodes.filter(
      (n) => n.tag === "button" && n.props.title === sharedCwd,
    );
    expect(sharedClusterButtons).toHaveLength(2);
    expect(sharedClusterButtons[0]!.props["aria-expanded"]).toBe(true);
    expect(sharedClusterButtons[1]!.props["aria-expanded"]).toBe(true);

    await fireTestEvent(sharedClusterButtons[0]!, "click");

    const afterButtons = testNodes(root).filter(
      (n) => n.tag === "button" && n.props.title === sharedCwd,
    );
    expect(afterButtons).toHaveLength(2);
    expect(afterButtons[0]!.props["aria-expanded"]).toBe(false);
    expect(afterButtons[1]!.props["aria-expanded"]).toBe(true);
  });
});
