import { computed, ref, shallowRef, watch, onUnmounted, type Ref } from "vue";
import {
  switchGitBranchApi,
  commitGitChanges,
  fetchGitRepo,
  getGitLog,
  getSourceControlStatus,
  listGitBranches,
  pullGitRepo,
  pushGitRepo,
  revertTrackedGitPaths,
  revertUntrackedGitPaths,
  revertGitHunk,
  stageGitHunk,
  unstageGitHunk,
  stageGitPaths,
  syncGitRepo,
  unstageGitPaths,
} from "../lib/gitApi";
import { createGitRefreshQueue } from "../lib/gitRefreshQueue";
import type { GitBranchList, GitCommitEntry, GitOperation, GitSourceControlStatus } from "../types/git";
import { GIT_OPERATION_LABELS } from "../types/git";

const emptyStatus = (): GitSourceControlStatus => ({
  isRepo: false,
  repoRoot: null,
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  changedFiles: 0,
  additions: 0,
  deletions: 0,
  staged: [],
  changes: [],
  untracked: [],
});

const emptyBranches = (): GitBranchList => ({
  current: null,
  local: [],
  remote: [],
});

export function useSourceControl(cwd: Ref<string | undefined>, pollingEnabled: Readonly<Ref<boolean>>) {
  // ⚡ Bolt Optimization: Use shallowRef for Git status and branches as they are completely reassigned, preventing deep reactivity overhead on large git diffs or branch lists
  const status = shallowRef<GitSourceControlStatus>(emptyStatus());
  const branches = shallowRef<GitBranchList>(emptyBranches());
  // ⚡ Bolt Optimization: Use shallowRef for large arrays of commits to prevent deep reactivity overhead
  const history = shallowRef<GitCommitEntry[]>([]);
  const loadedCwd = ref<string | undefined>(undefined);
  const activeCheckout = ref<string>();
  const operations = shallowRef<{ kind: GitOperation; scope: string }[]>([]);
  const operation = computed(() => (
    operations.value.find(({ kind, scope }) => kind !== "refresh" && scope === activeCheckout.value)?.kind
    ?? operations.value.find(({ kind, scope }) => kind === "refresh" && scope === cwd.value)?.kind
    ?? null
  ));
  const loading = computed(() => operation.value !== null);
  let refreshTimer: number | undefined;
  let generation = 0;
  let disposed = false;
  const checkouts = new Map<string, string>();
  const mutations = new Map<string, Set<Promise<void>>>();
  const lastMutation = new Map<string, number>();
  const waiting = new Map<string, { full: boolean; explicit: boolean; dispatching: boolean; result: Promise<void> }>();
  let mutationRevision = 0;

  const operationLabel = computed(() =>
    operation.value ? GIT_OPERATION_LABELS[operation.value] : null,
  );

  const graphRefreshToken = ref(0);

  function clearData(path?: string) {
    status.value = emptyStatus();
    branches.value = emptyBranches();
    history.value = [];
    loadedCwd.value = path;
  }

  const refreshes = createGitRefreshQueue(async ({ full, explicit, scope: path }) => {
    if (!path || path === "~" || cwd.value !== path || (!explicit && !pollingEnabled.value)) return;
    const knownCheckout = checkouts.get(path);
    if (knownCheckout && mutations.has(knownCheckout)) {
      void waitForMutation(path, knownCheckout, full, explicit);
      return;
    }

    const current = generation;
    const readingAt = mutationRevision;
    const isCurrent = () => current === generation && !disposed;
    try {
      const next = await getSourceControlStatus(path);
      if (!isCurrent()) return;
      const checkout = next.worktreeId ?? next.repoRoot;
      if (checkout && next.repoRoot) {
        checkouts.set(path, checkout);
        checkouts.set(next.repoRoot, checkout);
        activeCheckout.value = checkout;
        if (mutations.has(checkout)) {
          void waitForMutation(path, checkout, full, explicit);
          return;
        }
        if ((lastMutation.get(checkout) ?? 0) > readingAt) {
          void waitForMutation(path, checkout, full, explicit);
          return;
        }
      } else {
        activeCheckout.value = undefined;
      }
      status.value = next;
      loadedCwd.value = path;
      if (next.isRepo && next.repoRoot) {
        const [nextBranches, nextHistory] = await Promise.all([
          listGitBranches(next.repoRoot).catch(emptyBranches),
          full ? getGitLog(next.repoRoot) : null,
        ]);
        if (!isCurrent() || (checkout && (lastMutation.get(checkout) ?? 0) > readingAt)) return;
        branches.value = nextBranches;
        if (nextHistory) history.value = nextHistory;
        graphRefreshToken.value += 1;
      } else {
        branches.value = emptyBranches();
        history.value = [];
      }
    } catch {
      if (isCurrent()) clearData(path);
    }
  });

  function waitForMutation(path: string, checkout: string, full: boolean, explicit: boolean) {
    const existing = waiting.get(path);
    if (existing && !existing.dispatching) {
      existing.full ||= full;
      existing.explicit ||= explicit;
      return existing.result;
    }
    const resume = async () => {
      let active = mutations.get(checkout);
      while (active) {
        await Promise.allSettled(active);
        active = mutations.get(checkout);
      }
      try {
        if (!disposed && cwd.value === path) {
          entry.dispatching = true;
          await refreshes.refresh(entry.full, entry.explicit, path);
          const next = waiting.get(path);
          if (next !== entry) await next?.result;
        }
      } finally {
        if (waiting.get(path) === entry) waiting.delete(path);
      }
    };
    const entry = { full, explicit, dispatching: false, result: Promise.resolve().then(resume) };
    waiting.set(path, entry);
    return entry.result;
  }

  function requestRefresh(path: string, full: boolean, explicit: boolean) {
    const checkout = checkouts.get(path);
    if (checkout && (waiting.get(path)?.dispatching === false || mutations.has(checkout))) {
      return waitForMutation(path, checkout, full, explicit);
    }
    return refreshes.refresh(full, explicit, path).then(() => waiting.get(path)?.result);
  }

  async function withBusy<T>(op: GitOperation, scope: string, work: () => Promise<T>): Promise<T> {
    const entry = { kind: op, scope };
    operations.value = [...operations.value, entry];
    try {
      return await work();
    } finally {
      operations.value = operations.value.filter((operation) => operation !== entry);
    }
  }

  async function refreshNow(explicit: boolean) {
    window.clearTimeout(refreshTimer);
    refreshTimer = undefined;
    const path = cwd.value;
    if (!path || path === "~") return;
    if (explicit) await withBusy("refresh", path, () => requestRefresh(path, true, true));
    else await requestRefresh(path, true, false);
  }

  async function runAction(op: GitOperation, root: string, action: () => Promise<void>, includeHistory = false) {
    const checkout = checkouts.get(root) ?? root;
    await withBusy(op, checkout, async () => {
      lastMutation.set(checkout, ++mutationRevision);
      const mutation = Promise.resolve().then(action);
      const active = mutations.get(checkout) ?? new Set();
      active.add(mutation);
      mutations.set(checkout, active);
      try {
        await mutation;
      } finally {
        active.delete(mutation);
        if (!active.size) mutations.delete(checkout);
        lastMutation.set(checkout, ++mutationRevision);
        const path = cwd.value;
        if (path && activeCheckout.value === checkout) {
          await requestRefresh(path, includeHistory, true);
        }
      }
    });
  }

  async function stage(paths: string[]) {
    const root = status.value.repoRoot;
    if (!root || paths.length === 0) return;
    await runAction("stage", root, () => stageGitPaths(root, paths));
  }

  async function unstage(paths: string[]) {
    const root = status.value.repoRoot;
    if (!root || paths.length === 0) return;
    await runAction("unstage", root, () => unstageGitPaths(root, paths));
  }

  async function revert(paths: string[], untracked: boolean) {
    const root = status.value.repoRoot;
    if (!root || paths.length === 0) return;
    await runAction("revert", root, () =>
      untracked ? revertUntrackedGitPaths(root, paths) : revertTrackedGitPaths(root, paths),
    );
  }

  async function revertAll() {
    const root = status.value.repoRoot;
    const tracked = Array.from(
      new Set([...status.value.changes, ...status.value.staged].map((e) => e.path)),
    );
    const untracked = status.value.untracked.map((e) => e.path);
    if (!root || (tracked.length === 0 && untracked.length === 0)) return;

    await runAction("revert", root, async () => {
      if (tracked.length) await revertTrackedGitPaths(root, tracked);
      if (untracked.length) await revertUntrackedGitPaths(root, untracked);
    });
  }

  async function revertHunk(path: string, hunkPatch: string, staged: boolean) {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("revert-hunk", root, () => revertGitHunk(root, path, hunkPatch, staged));
  }

  async function stageHunk(path: string, hunkPatch: string) {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("stage-hunk", root, () => stageGitHunk(root, path, hunkPatch));
  }

  async function unstageHunk(path: string, hunkPatch: string) {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("unstage-hunk", root, () => unstageGitHunk(root, path, hunkPatch));
  }

  async function commit(message: string) {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("commit", root, () => commitGitChanges(root, message), true);
  }

  async function fetch() {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("fetch", root, () => fetchGitRepo(root));
  }

  async function pull() {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("pull", root, () => pullGitRepo(root), true);
  }

  async function push(rootOverride?: string) {
    const root = rootOverride ?? status.value.repoRoot;
    if (!root) return;
    await runAction("push", root, () => pushGitRepo(root), true);
  }

  async function sync(rootOverride?: string) {
    const root = rootOverride ?? status.value.repoRoot;
    if (!root) return;
    await runAction("sync", root, () => syncGitRepo(root), true);
  }

  async function switchBranch(branch: string, isRemote: boolean) {
    const root = status.value.repoRoot;
    if (!root) return;
    await runAction("switch", root, () => switchGitBranchApi(root, branch, isRemote), true);
  }

  watch(
    cwd,
    (path) => {
      generation += 1;
      activeCheckout.value = path ? checkouts.get(path) : undefined;
      clearData(!path || path === "~" ? path : undefined);
      window.clearTimeout(refreshTimer);
      refreshTimer = undefined;
      if (!path || path === "~" || !pollingEnabled.value) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        if (pollingEnabled.value) void requestRefresh(path, true, false);
      }, 250);
    },
    { immediate: true, flush: "sync" },
  );

  const pollingInterval = window.setInterval(() => {
    const path = cwd.value;
    if (path && path !== "~" && pollingEnabled.value && !operation.value && refreshTimer === undefined && !refreshes.busy()) {
      void requestRefresh(path, true, false);
    }
  }, 10000);

  onUnmounted(() => {
    disposed = true;
    refreshes.dispose();
    window.clearTimeout(refreshTimer);
    window.clearInterval(pollingInterval);
  });

  return {
    status,
    branches,
    history,
    loadedCwd,
    graphRefreshToken,
    loading,
    operation,
    operationLabel,
    busy: loading,
    refresh: (explicit = true) => refreshNow(explicit),
    stage,
    unstage,
    revert,
    revertAll,
    revertHunk,
    stageHunk,
    unstageHunk,
    commit,
    fetch,
    pull,
    push,
    sync,
    switchBranch,
  };
}
