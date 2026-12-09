// @vitest-environment jsdom
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BranchRefInfo,
  CommitDetails,
  CommitGraphPage,
  GraphCommit,
  TagRefInfo,
} from "../types/branchManager";

const mockState = vi.hoisted(() => ({
  branches: [] as BranchRefInfo[],
  tags: [] as TagRefInfo[],
  graphCommits: [] as GraphCommit[],
  commitDetailsByHash: new Map<string, CommitDetails>(),
  pendingDetailsResolvers: new Map<string, (value: CommitDetails) => void>(),
  holdDetailsHashes: new Set<string>(),
  resetCommit: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  pushAppToast: vi.fn(),
  setAppToastActivity: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../lib/secureOpenUrl", () => ({
  openUrl: vi.fn(async () => undefined),
}));

vi.mock("../lib/clipboard", () => ({
  writeClipboardText: vi.fn(async () => undefined),
}));

vi.mock("../lib/appToast", () => ({
  pushAppToast: (...args: unknown[]) => mockState.pushAppToast(...args),
  setAppToastActivity: (...args: unknown[]) => mockState.setAppToastActivity(...args),
}));

vi.mock("../lib/pullRequestApi", () => ({
  detectPrProvider: vi.fn(async () => ({
    provider: "github",
    owner: "Oerum",
    repo: "OTerm",
    remoteName: "origin",
    cliAvailable: true,
    authenticated: true,
  })),
  gitRemoteBrowserUrl: vi.fn(async () => "https://github.com/Oerum/OTerm"),
}));

vi.mock("../lib/gitApi", () => ({
  fetchGitRepo: vi.fn(async () => undefined),
  listGitBranches: vi.fn(async () => ({ current: "main", local: ["main"], remote: [] })),
  listGitWorktrees: vi.fn(async () => []),
  pullGitRepo: vi.fn(async () => undefined),
  pushGitRepo: vi.fn(async () => undefined),
  removeGitWorktree: vi.fn(async () => undefined),
}));

vi.mock("../lib/branchManagerApi", () => ({
  cherryPickCommit: vi.fn(async () => undefined),
  switchDetached: vi.fn(async () => undefined),
  compareCommits: vi.fn(async () => ({ base: "", target: "", content: "" })),
  createBranch: vi.fn(async () => undefined),
  createTag: vi.fn(async () => undefined),
  deleteBranch: vi.fn(async () => undefined),
  getCommitDetails: vi.fn((_repoRoot: string, hash: string) => {
    if (mockState.holdDetailsHashes.has(hash)) {
      return new Promise<CommitDetails>((resolve) => {
        mockState.pendingDetailsResolvers.set(hash, resolve);
      });
    }
    const details = mockState.commitDetailsByHash.get(hash);
    if (!details) return Promise.reject(new Error(`Missing details for ${hash}`));
    return Promise.resolve(details);
  }),
  getCommitGraph: vi.fn(async (): Promise<CommitGraphPage> => ({
    commits: mockState.graphCommits,
    hasMore: false,
    nextSkip: mockState.graphCommits.length,
  })),
  hasOriginRemote: vi.fn(async () => true),
  listBranchRefs: vi.fn(async () => mockState.branches),
  listIncomingOutgoing: vi.fn(async () => ({ incoming: [], outgoing: [] })),
  listTagRefs: vi.fn(async () => mockState.tags),
  mergeBranch: vi.fn(async () => undefined),
  pushTag: vi.fn(async () => undefined),
  resetCommit: (...args: unknown[]) => mockState.resetCommit(...args),
  revertCommit: vi.fn(async () => undefined),
  squashCommits: vi.fn(async () => undefined),
}));

vi.mock("./GitDiffViewer.vue", () => ({
  default: defineComponent({
    name: "GitDiffViewer",
    render() {
      return h("div", { class: "git-diff-viewer-stub" });
    },
  }),
}));

import BranchManagerView from "./BranchManagerView.vue";

async function flush() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function makeCommit(hash: string, shortHash: string, subject: string): GraphCommit {
  return {
    hash,
    shortHash,
    parents: [],
    subject,
    author: "Oerum",
    date: "2026-12-09",
    decorations: "",
  };
}

function makeDetails(hash: string, shortHash: string, subject: string): CommitDetails {
  return {
    hash,
    shortHash,
    subject,
    body: "",
    author: "Oerum",
    authorEmail: "oerum@example.com",
    date: "2026-12-09",
    parents: [],
    diff: "",
  };
}

function mountBranchManager(initialRepoRoot = "/repo") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const repoRoot = ref(initialRepoRoot);
  const app = createApp({
    render: () =>
      h(BranchManagerView, {
        repoRoot: repoRoot.value,
        switchBranch: vi.fn(async () => undefined),
      }),
  });
  app.mount(container);
  return {
    container,
    repoRoot,
    unmount: () => {
      app.unmount();
      container.remove();
    },
  };
}

function findButton(label: string): HTMLButtonElement {
  const btn = Array.from(document.body.querySelectorAll("button")).find(
    (el) => el.textContent?.replace(/\s+/g, " ").trim() === label,
  );
  if (!btn) {
    throw new Error(`Button "${label}" not found`);
  }
  return btn;
}

function findCommitRow(subject: string): HTMLButtonElement {
  const row = Array.from(document.body.querySelectorAll("button")).find((el) =>
    el.textContent?.includes(subject),
  );
  if (!row) {
    throw new Error(`Commit row "${subject}" not found`);
  }
  return row;
}

describe("BranchManagerView reset confirmation and targeting", () => {
  const commitA = makeCommit("1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "1111111", "Head commit");
  const commitB = makeCommit("2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "2222222", "Older commit");

  beforeEach(() => {
    document.body.innerHTML = "";
    mockState.branches = [
      {
        name: "main",
        shortHash: commitA.shortHash,
        isRemote: false,
        isCurrent: true,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        remoteName: "origin",
      },
    ];
    mockState.tags = [];
    mockState.graphCommits = [commitA, commitB];
    mockState.commitDetailsByHash = new Map([
      [commitA.hash, makeDetails(commitA.hash, commitA.shortHash, commitA.subject)],
      [commitB.hash, makeDetails(commitB.hash, commitB.shortHash, commitB.subject)],
    ]);
    mockState.pendingDetailsResolvers.clear();
    mockState.holdDetailsHashes.clear();
    mockState.resetCommit.mockClear();
    mockState.pushAppToast.mockClear();
    mockState.setAppToastActivity.mockClear();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("requires confirmation before running a hard reset from the details reset menu", async () => {
    const { unmount } = mountBranchManager();
    try {
      await flush();

      findButton("Reset").click();
      await flush();

      findButton("Delete Changes (--hard)").click();
      await flush();

      expect(mockState.resetCommit).not.toHaveBeenCalled();

      const alertDialog = document.body.querySelector('[role="alertdialog"]');
      expect(alertDialog).not.toBeNull();
      expect(alertDialog?.textContent).toContain(commitA.shortHash);

      findButton("Cancel").click();
      await flush();
      expect(mockState.resetCommit).not.toHaveBeenCalled();

      findButton("Reset").click();
      await flush();
      findButton("Delete Changes (--hard)").click();
      await flush();

      findButton("Delete changes (--hard)").click();
      await flush();

      await vi.waitFor(() => {
        expect(mockState.resetCommit).toHaveBeenCalledTimes(1);
        expect(mockState.resetCommit).toHaveBeenCalledWith("/repo", commitA.hash, "hard");
        expect(mockState.setAppToastActivity).toHaveBeenCalledWith("Resetting branch…");
        expect(mockState.pushAppToast).toHaveBeenCalledWith(
          expect.stringContaining(commitA.shortHash),
          "success",
        );
      });
    } finally {
      unmount();
    }
  });

  it("runs mixed reset directly without confirmation and reports success", async () => {
    const { unmount } = mountBranchManager();
    try {
      await flush();

      findButton("Reset").click();
      await flush();
      findButton("Keep Changes (--mixed)").click();
      await flush();

      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
      await vi.waitFor(() => {
        expect(mockState.resetCommit).toHaveBeenCalledTimes(1);
        expect(mockState.resetCommit).toHaveBeenCalledWith("/repo", commitA.hash, "mixed");
        expect(mockState.pushAppToast).toHaveBeenCalledWith(
          expect.stringContaining(commitA.shortHash),
          "success",
        );
      });
    } finally {
      unmount();
    }
  });

  it("targets the right-clicked commit hash for hard reset from commit context menu while details load", async () => {
    const { unmount } = mountBranchManager();
    try {
      await flush();

      mockState.holdDetailsHashes.add(commitB.hash);

      findCommitRow(commitB.subject).dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 160,
        }),
      );
      await flush();

      findButton("Reset (--hard)").click();
      await flush();

      expect(mockState.resetCommit).not.toHaveBeenCalled();

      const alertDialog = document.body.querySelector('[role="alertdialog"]');
      expect(alertDialog).not.toBeNull();
      expect(alertDialog?.textContent).toContain(commitB.shortHash);

      findButton("Delete changes (--hard)").click();

      await vi.waitFor(() => {
        expect(mockState.resetCommit).toHaveBeenCalledTimes(1);
        expect(mockState.resetCommit).toHaveBeenCalledWith("/repo", commitB.hash, "hard");
      });
      mockState.pendingDetailsResolvers.get(commitB.hash)?.(
        makeDetails(commitB.hash, commitB.shortHash, commitB.subject),
      );
    } finally {
      unmount();
    }
  });

  it("targets the right-clicked commit hash for mixed reset from commit context menu while details load", async () => {
    const { unmount } = mountBranchManager();
    try {
      await flush();

      mockState.holdDetailsHashes.add(commitB.hash);

      findCommitRow(commitB.subject).dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 160,
        }),
      );
      await flush();

      findButton("Reset (--mixed)").click();

      await vi.waitFor(() => {
        expect(mockState.resetCommit).toHaveBeenCalledTimes(1);
        expect(mockState.resetCommit).toHaveBeenCalledWith("/repo", commitB.hash, "mixed");
      });

      mockState.holdDetailsHashes.delete(commitB.hash);
      mockState.pendingDetailsResolvers.get(commitB.hash)?.(
        makeDetails(commitB.hash, commitB.shortHash, commitB.subject),
      );

      await vi.waitFor(() => {
        expect(mockState.pushAppToast).toHaveBeenCalledWith(
          expect.stringContaining(commitB.shortHash),
          "success",
        );
      });
    } finally {
      unmount();
    }
  });

  it("cancels a pending hard-reset confirmation when repoRoot changes", async () => {
    const { repoRoot, unmount } = mountBranchManager("/repo-a");
    try {
      await flush();

      findButton("Reset").click();
      await flush();
      findButton("Delete Changes (--hard)").click();
      await flush();

      expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

      repoRoot.value = "/repo-b";
      await flush();

      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
      expect(mockState.resetCommit).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
