import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ssrContextKey } from "vue";
import WorktreeManagerView from "./WorktreeManagerView.vue";
import worktreeManagerViewSource from "./WorktreeManagerView.vue?raw";
import {
  clientTestComponent,
  fireTestEvent,
  testButton,
  testNode,
  testNodes,
  testRenderer,
  testText,
} from "../lib/componentTestRenderer";

const {
  listGitWorktrees,
  removeGitWorktree,
  getSourceControlStatus,
  deleteBranch,
  pushAppToast,
} = vi.hoisted(() => ({
  listGitWorktrees: vi.fn(),
  removeGitWorktree: vi.fn(),
  getSourceControlStatus: vi.fn(),
  deleteBranch: vi.fn(),
  pushAppToast: vi.fn(),
}));

vi.mock("../lib/gitApi", () => ({
  listGitWorktrees,
  removeGitWorktree,
  getSourceControlStatus,
}));
vi.mock("../lib/branchManagerApi", () => ({ deleteBranch }));
vi.mock("../lib/appToast", () => ({ pushAppToast }));
vi.mock("./UiGlyph.vue", () => ({ default: { render: () => null } }));

const View = clientTestComponent(WorktreeManagerView, worktreeManagerViewSource);
const mounted: { unmount: () => void }[] = [];

const linkedWorktree = {
  path: "/repo/.worktrees/feature-a11y",
  branch: "feature/a11y",
  head: "abcdef1234567890",
  isMain: false,
};

const mainWorktree = {
  path: "/repo",
  branch: "main",
  head: "1234567890abcdef",
  isMain: true,
};

async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

async function mountView() {
  const root = testNode("root");
  const app = testRenderer.createApp(
    defineComponent(() => () => h(View, { repoRoot: "/repo", active: true })),
  );
  app.provide(ssrContextKey, { modules: new Set() });
  mounted.push(app);
  app.mount(root);
  await settle();
  return root;
}

function classTokens(node: ReturnType<typeof testNode>) {
  return String(node.props.class ?? "").trim().split(/\s+/);
}

function findRemoveTrigger(root: ReturnType<typeof testNode>) {
  const found = testNodes(root).find(
    (n) => n.tag === "button" && n.props.title === "Remove worktree",
  );
  if (!found) throw new Error("Remove trigger button not found");
  return found;
}

beforeEach(() => {
  listGitWorktrees.mockReset().mockResolvedValue([mainWorktree, linkedWorktree]);
  getSourceControlStatus.mockReset().mockResolvedValue({
    isRepo: true,
    changedFiles: 0,
    additions: 0,
    deletions: 0,
    ahead: 0,
    behind: 0,
  });
  removeGitWorktree.mockReset().mockResolvedValue(undefined);
  deleteBranch.mockReset().mockResolvedValue(undefined);
  pushAppToast.mockReset();
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("ShadowRoot", class {});
});

afterEach(() => {
  mounted.splice(0).forEach((app) => app.unmount());
  vi.unstubAllGlobals();
});

describe("WorktreeManagerView remove keyboard accessibility", () => {
  it("expands remove actions on click, moves focus to Worktree, and restores focus on cancel", async () => {
    const root = await mountView();

    const removeBtn = findRemoveTrigger(root);
    const worktreeBtn = testButton(root, "Worktree");
    const branchBtn = testButton(root, "+ Branch");
    const terminalBtns = testNodes(root).filter(
      (n) => n.tag === "button" && n.props.title === "Open terminal in this worktree",
    );

    expect(testText(removeBtn)).toContain("Remove");
    expect(terminalBtns).toHaveLength(2);
    expect(removeBtn.props["aria-expanded"]).toBe(false);
    expect(removeBtn.props["aria-label"]).toBe("Remove worktree feature-a11y");
    expect(worktreeBtn.props["aria-label"]).toBe("Remove worktree feature-a11y");
    expect(branchBtn.props["aria-label"]).toBe(
      "Remove worktree feature-a11y and delete branch feature/a11y",
    );

    for (const btn of [...terminalBtns, removeBtn, worktreeBtn, branchBtn]) {
      expect(btn.props.type).toBe("button");
      expect(classTokens(btn)).toContain("focus-visible:ring-2");
      expect(classTokens(btn)).toContain("focus-visible:ring-[var(--oterm-accent)]/50");
    }

    const actionsRow = worktreeBtn.parent!;
    expect(classTokens(actionsRow)).toContain("hidden");

    const removeFocus = vi.fn();
    const worktreeFocus = vi.fn();
    removeBtn.focus = removeFocus;
    worktreeBtn.focus = worktreeFocus;

    await fireTestEvent(removeBtn, "click");
    await nextTick();

    expect(removeBtn.props["aria-expanded"]).toBe(true);
    expect(classTokens(removeBtn)).toContain("hidden");
    expect(classTokens(actionsRow)).toContain("flex");
    expect(classTokens(actionsRow)).not.toContain("hidden");
    expect(worktreeFocus).toHaveBeenCalledTimes(1);

    const cancelBtn = testNodes(root).find(
      (n) => n.tag === "button" && n.props["aria-label"] === "Cancel worktree removal",
    );
    expect(cancelBtn).toBeDefined();
    expect(classTokens(cancelBtn!)).toContain("focus-visible:ring-2");

    await fireTestEvent(cancelBtn!, "click");
    await nextTick();

    expect(removeBtn.props["aria-expanded"]).toBe(false);
    expect(classTokens(actionsRow)).toContain("hidden");
    expect(removeFocus).toHaveBeenCalledTimes(1);
  });

  it("collapses expanded remove options only when focus leaves the remove container", async () => {
    const root = await mountView();
    const removeBtn = findRemoveTrigger(root);
    const worktreeBtn = testButton(root, "Worktree");
    const branchBtn = testButton(root, "+ Branch");
    const removeContainer = removeBtn.parent!;

    await fireTestEvent(removeBtn, "click");
    await nextTick();
    expect(removeBtn.props["aria-expanded"]).toBe(true);

    Object.assign(removeContainer, {
      contains: (target: unknown) => target === worktreeBtn || target === branchBtn,
    });
    const onFocusout = removeContainer.props.onFocusout as (event: unknown) => void;

    onFocusout({ currentTarget: removeContainer, relatedTarget: branchBtn });
    await nextTick();
    expect(removeBtn.props["aria-expanded"]).toBe(true);

    onFocusout({ currentTarget: removeContainer, relatedTarget: testNode("outside") });
    await nextTick();
    expect(removeBtn.props["aria-expanded"]).toBe(false);
  });

  it("executes worktree and branch deletion via activated buttons", async () => {
    const root = await mountView();
    const removeBtn = findRemoveTrigger(root);

    await fireTestEvent(removeBtn, "click");
    await fireTestEvent(testButton(root, "+ Branch"), "click");
    await settle();

    expect(removeGitWorktree).toHaveBeenCalledWith("/repo", linkedWorktree.path, false);
    expect(deleteBranch).toHaveBeenCalledWith("/repo", "feature/a11y", false, true);
    expect(removeBtn.props["aria-expanded"]).toBe(false);
  });
});
