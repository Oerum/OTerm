import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, ref } from "vue";
import { testNode, testRenderer } from "../lib/componentTestRenderer";
import { getGitLog, getSourceControlStatus, listGitBranches, stageGitPaths } from "../lib/gitApi";
import type { GitCommitEntry, GitSourceControlStatus } from "../types/git";
import { useSourceControl } from "./useSourceControl";

vi.mock("../lib/gitApi", async (original) => ({
  ...await original<typeof import("../lib/gitApi")>(),
  getSourceControlStatus: vi.fn(),
  listGitBranches: vi.fn(),
  getGitLog: vi.fn(),
  stageGitPaths: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function gitStatus(repoRoot: string, changedFiles = 0): GitSourceControlStatus {
  return {
    isRepo: true, repoRoot, branch: repoRoot.slice(1), upstream: null,
    changedFiles, ahead: 0, behind: 0, additions: 0, deletions: 0,
    staged: [], changes: [], untracked: [],
  };
}

describe("source control refresh", () => {
  let unmount: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.mocked(getSourceControlStatus).mockReset().mockImplementation(async (path) => gitStatus(path!));
    vi.mocked(listGitBranches).mockReset().mockImplementation(async (root) => ({ current: root, local: [], remote: [] }));
    vi.mocked(getGitLog).mockReset().mockResolvedValue([]);
    vi.mocked(stageGitPaths).mockReset().mockResolvedValue();
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mount() {
    const cwd = ref<string | undefined>("/a");
    const enabled = ref(true);
    let panel!: ReturnType<typeof useSourceControl>;
    const app = testRenderer.createApp(defineComponent(() => {
      panel = useSourceControl(cwd, enabled);
      return () => null;
    }));
    app.mount(testNode("root"));
    unmount = app.unmount;
    return { cwd, enabled, panel };
  }

  it("drops overlapping poll ticks and discards results for a previous CWD", async () => {
    const old = deferred<GitSourceControlStatus>();
    vi.mocked(getSourceControlStatus).mockReturnValueOnce(old.promise);
    const { cwd, panel } = mount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"]]);

    cwd.value = "/b";
    await vi.advanceTimersByTimeAsync(250);
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"]]);
    old.resolve(gitStatus("/a", 12));
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"], ["/b"]]);
    expect(vi.mocked(listGitBranches).mock.calls).toEqual([["/b"]]);
    expect(panel.loadedCwd.value).toBe("/b");
    expect(panel.status.value.changedFiles).toBe(0);
  });

  it("keeps one fresh trailing read after a mutation and skips hidden polling", async () => {
    const { enabled, panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    const olderStatus = deferred<GitSourceControlStatus>();
    vi.mocked(getSourceControlStatus).mockReturnValueOnce(olderStatus.promise);
    await vi.advanceTimersByTimeAsync(9750);
    enabled.value = false;

    const stage = deferred<void>();
    vi.mocked(stageGitPaths).mockReturnValueOnce(stage.promise);
    const mutation = panel.stage(["tracked"]);
    const manual = panel.refresh();
    expect(panel.operation.value).toBe("stage");
    stage.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(2);

    olderStatus.resolve(gitStatus("/a", 7));
    await Promise.all([mutation, manual]);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(3);
    expect(panel.status.value.changedFiles).toBe(0);
    expect(panel.busy.value).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(3);
    enabled.value = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(4);
  });

  it("clears old scope immediately and discards late branch and history data", async () => {
    const oldLog = deferred<GitCommitEntry[]>();
    vi.mocked(getGitLog).mockReturnValueOnce(oldLog.promise);
    const { cwd, panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    expect(panel.status.value.repoRoot).toBe("/a");
    expect(getGitLog).toHaveBeenCalledTimes(1);

    cwd.value = "~";
    expect(panel.status.value.repoRoot).toBeNull();
    oldLog.resolve([{ hash: "123", shortHash: "123", subject: "obsolete", author: "a", date: "2026-01-01" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.branches.value.current).toBeNull();
    expect(panel.history.value).toEqual([]);
    expect(panel.loadedCwd.value).toBe("~");
  });

  it("loads another checkout while its previous checkout is mutating", async () => {
    const { cwd, panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    const stage = deferred<void>();
    vi.mocked(stageGitPaths).mockReturnValueOnce(stage.promise);
    const mutation = panel.stage(["tracked"]);
    const manual = panel.refresh();
    expect(panel.operation.value).toBe("stage");
    cwd.value = "/linked";
    await vi.advanceTimersByTimeAsync(250);
    expect(panel.operation.value).toBeNull();
    expect(panel.status.value.repoRoot).toBe("/linked");
    stage.resolve(undefined);
    await Promise.all([mutation, manual]);
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"], ["/linked"]]);
  });

  it("runs one post-mutation refresh and retains history requested by an explicit refresh", async () => {
    const { panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    const stage = deferred<void>();
    vi.mocked(stageGitPaths).mockReturnValueOnce(stage.promise);
    const mutation = panel.stage(["tracked"]);
    const manual = panel.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(1);
    stage.resolve(undefined);
    await Promise.all([mutation, manual]);
    expect(getSourceControlStatus).toHaveBeenCalledTimes(2);
    expect(getGitLog).toHaveBeenCalledTimes(2);
  });

  it("defers publishing an alias checkout until the matching mutation settles", async () => {
    vi.mocked(getSourceControlStatus).mockImplementation(async (path) => ({
      ...gitStatus(path!), worktreeId: "same-checkout",
    }));
    const { cwd, panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    const stage = deferred<void>();
    vi.mocked(stageGitPaths).mockReturnValueOnce(stage.promise);
    const mutation = panel.stage(["tracked"]);
    cwd.value = "/alias";
    await vi.advanceTimersByTimeAsync(250);
    expect(panel.loadedCwd.value).toBeUndefined();
    expect(panel.operation.value).toBe("stage");
    stage.resolve(undefined);
    await mutation;
    expect(panel.loadedCwd.value).toBe("/alias");
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"], ["/alias"], ["/alias"]]);
  });

  it("rechecks blur when a queued CWD refresh starts and preserves a manual refresh", async () => {
    const old = deferred<GitSourceControlStatus>();
    vi.mocked(getSourceControlStatus).mockReturnValueOnce(old.promise);
    const { cwd, enabled, panel } = mount();
    await vi.advanceTimersByTimeAsync(250);
    cwd.value = "/b";
    await vi.advanceTimersByTimeAsync(250);
    enabled.value = false;
    old.resolve(gitStatus("/a"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"]]);
    await panel.refresh();
    expect(vi.mocked(getSourceControlStatus).mock.calls).toEqual([["/a"], ["/b"]]);
    expect(panel.loadedCwd.value).toBe("/b");
  });
});
