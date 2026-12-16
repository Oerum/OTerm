<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch,
  provide,
  type ComponentPublicInstance,
} from "vue";
import CommandPalette from "./components/CommandPalette.vue";
import SidebarRail from "./components/SidebarRail.vue";
import SourceControlPanel from "./components/SourceControlPanel.vue";
import StatusBar from "./components/StatusBar.vue";
import TerminalPane from "./components/TerminalPane.vue";
import ConfirmDialog from "./components/ConfirmDialog.vue";
import TitleBar from "./components/TitleBar.vue";
import TooltipLayer from "./components/TooltipLayer.vue";
import AppToastLayer from "./components/AppToastLayer.vue";
import ToolsPanel from "./components/ToolsPanel.vue";
import { pushAppToast } from "./lib/appToast";
import { clearAgentComposerDraft } from "./lib/agentComposerDrafts";
import {
  resolveSourceControlAgentTarget,
  sameSourceControlAgentTarget,
  type SourceControlAgentRequest,
} from "./lib/sourceControlAgent";

import { defineLazyView } from "./lib/lazyView";

const PushDefaultBranchDialog = defineLazyView(
  () => import("./components/PushDefaultBranchDialog.vue"),
  "Push Default Branch Dialog",
  () => handlePushDefaultBranchDecision('cancel'),
);
const SshSecretPrompt = defineLazyView(
  () => import("./components/ssh/SshSecretPrompt.vue"),
  "SSH Secret Prompt",
  () => cancelSshSecret(),
);
const BranchManagerView = defineLazyView(
  () => import("./components/BranchManagerView.vue"),
  "Branch Manager",
  () => dismissFailedToolWindow('branchManager'),
);
const WorktreeManagerView = defineLazyView(
  () => import("./components/WorktreeManagerView.vue"),
  "Worktree Manager",
  () => dismissFailedToolWindow('worktreeManager'),
);
const DockerManagerView = defineLazyView(
  () => import("./components/DockerManagerView.vue"),
  "Docker Manager",
  () => dismissFailedToolWindow('docker'),
);
const ProcessManagerView = defineLazyView(
  () => import("./components/ProcessManagerView.vue"),
  "Process Manager",
  () => dismissFailedToolWindow('process'),
);
const SshSftpManagerView = defineLazyView(
  () => import("./components/SshSftpManagerView.vue"),
  "SSH / SFTP Manager",
  () => dismissFailedToolWindow('sshSftp'),
);
const CreatePullRequestDialog = defineLazyView(
  () => import("./components/CreatePullRequestDialog.vue"),
  "Create Pull Request Dialog",
  () => closeCreatePrDialog(),
);
const PullRequestsView = defineLazyView(
  () => import("./components/PullRequestsView.vue"),
  "Pull Requests",
  () => dismissFailedToolWindow('pullRequests'),
);
const IssuesView = defineLazyView(
  () => import("./components/IssuesView.vue"),
  "Issues",
  () => dismissFailedToolWindow('issues'),
);
const RebaseBuilder = defineLazyView(
  () => import("./components/RebaseBuilder.vue"),
  "Rebase Builder",
  () => dismissFailedToolWindow('rebase'),
);
const MergeConflictViewer = defineLazyView(
  () => import("./components/MergeConflictViewer.vue"),
  "Merge Conflict Viewer",
  () => dismissFailedToolWindow('merge'),
);
const StashManager = defineLazyView(
  () => import("./components/StashManager.vue"),
  "Stash Manager",
  () => dismissFailedToolWindow('stash'),
);
const AiPreflight = defineLazyView(
  () => import("./components/AiPreflight.vue"),
  "AI Preflight",
  () => dismissFailedToolWindow('aiPreflight'),
);
const SettingsView = defineLazyView(
  () => import("./components/SettingsView.vue"),
  "Settings",
  () => dismissFailedToolWindow('settings'),
);
const AgentsView = defineLazyView(
  () => import("./components/AgentsView.vue"),
  "Agent Launcher",
  () => { agentsViewOpen.value = false; },
);
const AgentWorktreeLaunchDialog = defineLazyView(
  () => import("./components/AgentWorktreeLaunchDialog.vue"),
  "Agent Worktree Launch Dialog",
  () => closeWorktreeDialog(),
);

import {
  buildAgentLaunchCommand,
  getCliAgentDefinition,
  needsCodexNoDaemonProbe,
  resolveAgentLaunchCommand,
  type AgentLaunchRequest,
} from "./lib/terminalAgentMode";
import { useActiveBranchPr } from "./composables/useActiveBranchPr";
import { useCreatePullRequestForm } from "./composables/useCreatePullRequestForm";
import { useCommandPalette } from "./composables/useCommandPalette";
import { useResizablePanel } from "./composables/useResizablePanel";
import { useSourceControl } from "./composables/useSourceControl";
import { useTerminalHistory } from "./composables/useTerminalHistory";
import { useWorkspace } from "./composables/useWorkspace";
import { useWorkspacePersistence } from "./composables/useWorkspacePersistence";
import { isActionKeybind } from "./lib/keybindSettings";
import { sanitizeTerminalLogText } from "./lib/terminalPrompt";
import {
  nextSourceControlPresentation,
  type SourceControlPresentation,
} from "./lib/sourceControlMode";
import {
  closeToolWindow,
  isFeatureTabKind,
  openToolWindow,
  type ToolWindowId,
  type ToolWindowState,
} from "./lib/toolWindow";
import {
  buildCommandPaletteItems,
  type CommandPaletteItem,
  type SettingsSectionId,
} from "./lib/commandPaletteItems";
import { buildTerminalEntries, shellLabelFor } from "./lib/sidebarEntries";
import type {
  ClosedTerminalSession,
  SaveProfileDraft,
  WorkspacePane,
  WorkspaceTerminalTab,
} from "./types/terminal";
import { toMcpTerminalStatus, type AgentStatusUpdate } from "./lib/agentStatus";
import { parseTerminalAgentProviderEvent } from "./lib/agentTurnTracker";
import {
  createNotificationDispatchGuard,
  isPaneTrulyVisible,
  type TerminalNotificationPayload,
} from "./lib/terminalNotification";
import {
  collectUnambiguousGroupIds,
  inheritTabGroupMembership,
  resolveReopenGroupMembership,
  resolveTabGroupScope,
} from "./lib/terminalGroupScope";
import {
  isTerminalMcpControlDesired,
  isTerminalMcpDesired,
  registerTerminalMcpAllowControlSync,
  registerTerminalMcpSync,
  reportTerminalMcpOperationalState,
  useTerminalMcpSettings,
} from "./lib/terminalMcpSettings";
import {
  buildSafeMcpTerminalTitle,
  createTerminalMcpBridge,
  MCP_CONTROL_ERRORS,
  type TerminalMcpCreateHandlerContext,
  type TerminalMcpMoveHandlerContext,
} from "./lib/terminalMcpBridge";
import {
  queryCodexMcpLaunch,
  spawnTerminalMcpBackend,
  type TerminalMcpCreateResult,
  type TerminalMcpMoveResult,
  type TerminalMcpSpawnResult,
} from "./lib/terminalMcpApi";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { isTerminalTab } from "./types/terminal";
import {
  DEFAULT_SHELL_SETTING_KEY,
  loadDefaultShellId,
  saveDefaultShellId,
} from "./lib/shellSettings";
import { getSetting, setSetting } from "./lib/settingsStore";
import { loadPersistedTerminalWorkspace } from "./lib/workspaceStore";
import type { DockerContainer } from "./types/docker";
import { quoteForShell } from "./lib/shellQuote";
import { buildTerminalCdCommand } from "./lib/terminalCdCommand";
import {
  endpointDisplayLabel,
  type SshConnectError,
  type SshEndpoint,
} from "./types/sshSftp";
import { loadSshSftpLibrary, saveSshSftpLibrary } from "./lib/sshSftpStore";
import {
  buildSshConnectRequest,
  resolveConnectSecrets,
  networkHopIntegratedConnectError,
  usesNativeSshTerminal,
  type SshSecretKind,
} from "./lib/sshConnectSecrets";
import {
  clearPendingSshTerminalLaunch,
  setPendingSshTerminalLaunch,
} from "./lib/sshTerminalLaunch";
import { sshTerminalKill, sshTerminalKillAll, sshTerminalWrite } from "./lib/sshTerminalApi";
import { buildTerminalLaunchCommand, terminalTabTitle } from "./lib/sshOpenSshArgs";
import { saveHostPassword, saveIdentityPassphrase } from "./lib/sshCredentialStore";
import { getLaunchInitialCwd } from "./lib/launchApi";
import {
  getDefaultShellId,
  killAllTerminals,
  killTerminal,
  listShells,
  listenTerminalAgentChanged,
  listenTerminalProcessChanged,
  writeTerminal,
} from "./lib/terminalApi";
import type { CliAgentId } from "./lib/terminalAgentMode";
import {
  consumeAppShortcut,
  isCommandPaletteShortcut,
  isTabCycleShortcut,
} from "./lib/appKeyboardShortcuts";
import {
  canOfferCreatePrLocally,
  defaultCreatePrTitle,
  hasOpenPrForHead,
  initCreatePrBranches,
  isGithubPrCapable,
} from "./lib/createPrFlow";
import { detectPrProvider, listPullRequests } from "./lib/pullRequestApi";
import { shouldSuppressReadyNotification } from "./lib/agentLifecycle";
import {
  buildTerminalNotificationContent,
  sendTerminalSystemNotification,
} from "./lib/systemNotification";
import { findNextCyclableTabId } from "./lib/terminalGroups";
import { formatGitOperationError } from "./lib/formatGitError";
import { writeClipboardText } from "./lib/clipboard";
import { listGitWorktrees, createGitWorktree } from "./lib/gitApi";
import { createGitRefreshQueue } from "./lib/gitRefreshQueue";
import { listBranchRefs } from "./lib/branchManagerApi";
import {
  defaultWorktreeBasePath,
  resolveWorktreeTargetPath,
  suggestWorktreeName,
  ensureOtermInGitignore,
  UNGROUPED_WORKTREE_BASE_KEY,
  type AgentWorktreeLaunchConfirm,
} from "./lib/agentWorktreeLaunch";
import type { BranchRefInfo } from "./types/branchManager";
import { resolveActiveWorktree, resolveGitMutationRoot, switchGitBranch } from "./lib/switchGitBranch";
import type { GitWorktreeInfo } from "./types/git";

import { getVersion } from "@tauri-apps/api/app";
import { runStartupUpdateCheck } from "./lib/appUpdater";

const appVersion = ref("0.1.1");

const systemDefaultShellId = ref("cmd");
const defaultShellId = ref("");
const closedSessions = ref<ClosedTerminalSession[]>([]);
const pendingTerminalCommands = new Map<string, string>();

const sshSecretOpen = ref(false);
const sshSecretTitle = ref("");
const sshSecretLabel = ref("");
const sshSecretValue = ref("");
const sshSecretSave = ref(false);
const sshSecretShowSave = ref(false);
const sshSecretSaveLabel = ref("Save in OS credential store");
const sshSecretKind = ref<SshSecretKind>("password");
const sshSecretEndpointId = ref<string | null>(null);
let sshSecretResolve: ((value: string) => void) | null = null;
let sshSecretReject: ((reason?: unknown) => void) | null = null;

const sshConfirmOpen = ref(false);
const sshConfirmTitle = ref("");
const sshConfirmMessage = ref("");
const sshConfirmLabel = ref("Confirm");
let sshConfirmResolve: ((value: boolean) => void) | null = null;

const deleteGroupConfirmOpen = ref(false);
const deleteGroupConfirmGroupId = ref<string | null>(null);
const deleteGroupConfirmTitle = ref("");
const deleteGroupConfirmMessage = ref("");

const windowFocused = ref(typeof document !== "undefined" ? document.hasFocus() : true);
const windowVisible = ref(
  typeof document !== "undefined" ? document.visibilityState !== "hidden" : true,
);
const gitPollingEnabled = computed(() => windowVisible.value && windowFocused.value);
const notificationGuard = createNotificationDispatchGuard();
const { enabled: terminalMcpEnabled } = useTerminalMcpSettings();

const pushDefaultBranchDialogOpen = ref(false);
const pushDefaultBranchBranchName = ref("");
let pushDefaultBranchResolve: ((action: "createBranch" | "pushAnyway" | "cancel") => void) | null = null;

const terminalPaneThemes = ref<Record<string, string | null>>({});
const canReopenClosed = computed(() => closedSessions.value.length > 0);
const activeAgentComposerOpen = ref(false);
const terminalPaneRefs = new Map<string, InstanceType<typeof TerminalPane>>();
provide("getTerminalPreview", (paneId: string) => {
  const pane = terminalPaneRefs.get(paneId);
  return pane ? pane.getTerminalPreviewText() : null;
});
const closingTabIds = new Set<string>();

const SESSION_KILL_TIMEOUT_MS = 2500;

async function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  await Promise.race([
    promise,
    new Promise<void>((resolve) => window.setTimeout(resolve, ms)),
  ]);
}

async function killPaneSession(pane: WorkspacePane) {
  clearPendingSshTerminalLaunch(pane.id);
  const paneRef = terminalPaneRefs.get(pane.id);
  if (paneRef?.killSession) {
    await withTimeout(paneRef.killSession(), SESSION_KILL_TIMEOUT_MS);
  }
  const sessionId =
    pane.bootstrappingSessionId ??
    pane.sessionId ??
    paneRef?.getBackendSessionId?.() ??
    null;
  if (!sessionId) return;
  await withTimeout(
    (async () => {
      try {
        if (pane.sshEndpointId) {
          await sshTerminalKill(sessionId);
        } else {
          await killTerminal(sessionId);
        }
      } catch {
        // Session may already have been killed by the pane or backend exit handler.
      }
    })(),
    SESSION_KILL_TIMEOUT_MS,
  );
}

async function killAllTerminalSessionsForClose() {
  await mcpBridge.runWithMutationBarrier(async () => {
    const panes = tabs.value.flatMap((tab) =>
      isTerminalTab(tab) ? tab.panes : [],
    );
    await Promise.all(panes.map((pane) => killPaneSession(pane)));
    await withTimeout(
      (async () => {
        try {
          await Promise.all([killAllTerminals(), sshTerminalKillAll()]);
        } catch {
          // Backend may already have torn down sessions.
        }
      })(),
      SESSION_KILL_TIMEOUT_MS,
    );
  });
  mcpBridge.dispose();
}

function bindTerminalPaneRef(paneId: string) {
  return (instance: Element | ComponentPublicInstance | null) => {
    if (instance && "toggleAgentComposer" in instance) {
      terminalPaneRefs.set(paneId, instance as InstanceType<typeof TerminalPane>);
      return;
    }
    terminalPaneRefs.delete(paneId);
  };
}

function syncActiveAgentComposerOpen() {
  const paneId = activePaneId.value;
  if (!paneId) {
    activeAgentComposerOpen.value = false;
    return;
  }
  activeAgentComposerOpen.value =
    terminalPaneRefs.get(paneId)?.isAgentComposerOpen() ?? false;
}

function onComposerOpenChanged(paneId: string, open: boolean) {
  if (paneId !== activePaneId.value) return;
  activeAgentComposerOpen.value = open;
}

function toggleActiveAgentComposer() {
  const paneId = activePaneId.value;
  if (!paneId) return;
  terminalPaneRefs.get(paneId)?.toggleAgentComposer();
}

const terminalSidebarOpen = ref(true);
const toolsOpen = ref(false);
const agentsViewOpen = ref(false);
const agentLaunchPending = ref(false);
const agentLaunchPendingPaneId = ref<string | null>(null);
const agentLaunchError = ref<string | null>(null);
const sourceControlPresentation = ref<SourceControlPresentation>("hidden");
const sourceControlOpen = computed(() => sourceControlPresentation.value !== "hidden");
const sourceControlShellRef = ref<HTMLElement | null>(null);
const toolWindow = ref<ToolWindowState>({ openId: null, repoRoot: null });
const toolWindowOpen = computed(() => toolWindow.value.openId !== null);
const toolWindowRepoRoot = computed(() => toolWindow.value.repoRoot);
const gitRefreshToken = ref(0);
const gitExplicitRefreshToken = ref(0);

const createPrBannerVisible = ref(false);
const {
  createPrOpen,
  createPrTitle,
  createPrBody,
  createPrBase,
  createPrHead,
  createPrDraft,
  createPrBusy,
  createPrError,
  closeCreatePrDialog,
  executeSubmitCreatePr,
} = useCreatePullRequestForm();

const {
  widthPx: sourceControlWidth,
  fileListWidthPx: sourceControlFileListWidth,
  resizing: sourceControlResizing,
  onResizeHandlePointerDown,
  onFileListResizePointerDown,
} = useResizablePanel();

const SIDEBAR_WIDTH_KEY = "oterm:sidebar-width";
const DEFAULT_SIDEBAR_WIDTH = 224;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 480;

const sidebarWidthPx = ref(DEFAULT_SIDEBAR_WIDTH);
const sidebarResizing = ref(false);

const sidebarOffset = computed(() => {
  return terminalSidebarOpen.value ? sidebarWidthPx.value + 1 : 0;
});

function loadSidebarWidth(): number {
  const raw = getSetting(SIDEBAR_WIDTH_KEY);
  if (!raw) return DEFAULT_SIDEBAR_WIDTH;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, parsed));
}

function onSidebarResizePointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  sidebarResizing.value = true;

  const startX = event.clientX;
  const startWidth = sidebarWidthPx.value;

  function onPointerMove(moveEvent: PointerEvent) {
    const next = Math.max(
      MIN_SIDEBAR_WIDTH,
      Math.min(MAX_SIDEBAR_WIDTH, startWidth + (moveEvent.clientX - startX))
    );
    if (next !== sidebarWidthPx.value) {
      sidebarWidthPx.value = next;
      window.dispatchEvent(new Event("resize"));
    }
  }

  function onPointerUp() {
    sidebarResizing.value = false;
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerup", onPointerUp);
    void setSetting(SIDEBAR_WIDTH_KEY, String(sidebarWidthPx.value));
    window.dispatchEvent(new Event("resize"));
  }

  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerup", onPointerUp);
}

const {
  shells,
  tabs,
  terminalGroups,
  collapsedGroupIds,
  activeTabId,
  activePaneId,
  activePane,
  activeTerminalTab,
  createTab,
  createTerminalTab,
  closeTab: removeTab,
  splitTab,
  removePane,
  updateTabSplitLayout,
  splitActiveTabHorizontal,
  splitActiveTabVertical,
  selectTab,
  selectPane,
  setPaneSession,
  setPaneBootstrappingSession,
  clearPaneBootstrappingSession,
  clearPaneSession,
  setPaneSshEndpoint,
  setPaneCwd,
  setPaneAgent,
  setPaneProcess,
  setPaneOscTitle,
  setPaneUnseenNotification,
  setPaneAgentStatus,
  markPaneAgentStatusSeen,
  setTabTitle,
  setTabColor,
  createGroup,
  renameGroup,
  deleteGroup,
  setGroupColor,
  setGroupWorktreeBasePath,
  toggleGroupCollapsed,
  moveTabToGroup,
  moveTab,
  reorderTerminalTab,
  reorderTerminalTabWithinScope,
  getTerminalTabPositionWithinScope,
  serializeTerminalWorkspace,
  hydrateTerminalWorkspace,
} = useWorkspace(() => defaultShellId.value);

const paneInitialSizes = new Map<string, { cols: number; rows: number }>();
const pendingMcpPaneReady = new Map<string, (ok: boolean) => void>();

function settleMcpPaneReady(paneId: string, ok: boolean) {
  const resolve = pendingMcpPaneReady.get(paneId);
  if (!resolve) return;
  pendingMcpPaneReady.delete(paneId);
  resolve(ok);
}

function waitForMcpPaneReady(paneId: string, timeoutMs = 6000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      pendingMcpPaneReady.delete(paneId);
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    pendingMcpPaneReady.set(paneId, finish);
  });
}

function resolveMcpSpawnSize(
  callerSize: { cols: number; rows: number } | null,
  split: "horizontal" | "vertical" | null,
): { cols: number; rows: number } {
  const baseCols = callerSize && callerSize.cols >= 2 ? callerSize.cols : 120;
  const baseRows = callerSize && callerSize.rows >= 2 ? callerSize.rows : 30;
  if (split === "horizontal") {
    return { cols: Math.max(20, Math.floor(baseCols / 2)), rows: baseRows };
  }
  if (split === "vertical") {
    return { cols: baseCols, rows: Math.max(8, Math.floor(baseRows / 2)) };
  }
  return { cols: baseCols, rows: baseRows };
}

async function createMcpTerminal(
  ctx: TerminalMcpCreateHandlerContext,
): Promise<TerminalMcpCreateResult | null> {
  const shellId = ctx.create.shell ?? resolveDefaultShellId();
  const { cols, rows } = resolveMcpSpawnSize(ctx.callerSize, ctx.create.split);

  let spawned: TerminalMcpSpawnResult;
  try {
    spawned = await spawnTerminalMcpBackend({
      epoch: ctx.epoch,
      requestId: ctx.requestId,
      revision: ctx.revision,
      shellId,
      cols,
      rows,
      cwd: ctx.create.cwd,
      callerCwd: ctx.callerPane.cwd || null,
    });
  } catch (err) {
    const msg = typeof err === "string" ? err : err instanceof Error ? err.message : "";
    if (msg === MCP_CONTROL_ERRORS.UNKNOWN_SHELL) {
      return { error: MCP_CONTROL_ERRORS.UNKNOWN_SHELL };
    }
    if (msg === MCP_CONTROL_ERRORS.INVALID_CWD) {
      return { error: MCP_CONTROL_ERRORS.INVALID_CWD };
    }
    if (msg === "Terminal unavailable") {
      return null;
    }
    return { error: MCP_CONTROL_ERRORS.CREATE_FAILED };
  }

  if (!ctx.canCommit()) {
    await killTerminal(spawned.sessionId).catch(() => {});
    return null;
  }

  let createdTab: WorkspaceTerminalTab;
  let createdPane: WorkspacePane;
  let isSplit = false;

  if (ctx.create.split) {
    const splitPane = splitTab(ctx.callerTab.id, ctx.create.split, {
      shellId: spawned.shellId,
      cwd: spawned.cwd,
      customTitle: ctx.create.title,
      initialSessionId: spawned.sessionId,
      activate: ctx.create.focus,
    });
    if (!splitPane) {
      await killTerminal(spawned.sessionId).catch(() => {});
      return { error: MCP_CONTROL_ERRORS.TAB_ALREADY_SPLIT };
    }
    createdTab = ctx.callerTab;
    createdPane = splitPane;
    isSplit = true;
  } else {
    const groupId = ctx.callerScope.kind === "group" ? ctx.callerScope.groupId : null;
    const groupScope = ctx.callerScope.kind === "group" ? "group" : "ungrouped";
    createdTab = createTerminalTab({
      shellId: spawned.shellId,
      cwd: spawned.cwd,
      groupId,
      groupScope,
      title: ctx.create.title,
      initialSessionId: spawned.sessionId,
      activate: ctx.create.focus,
    });
    const firstPane = createdTab.panes[0];
    if (!firstPane) {
      removeTab(createdTab.id);
      await killTerminal(spawned.sessionId).catch(() => {});
      return { error: MCP_CONTROL_ERRORS.CREATE_FAILED };
    }
    createdPane = firstPane;
  }

  let rolledBack = false;
  const rollback = async () => {
    if (rolledBack) return;
    rolledBack = true;
    paneInitialSizes.delete(createdPane.id);
    settleMcpPaneReady(createdPane.id, false);
    if (isSplit) {
      const removed = removePane(createdTab.id, createdPane.id);
      if (!removed) {
        const liveTab = tabs.value.find(
          (t) =>
            isTerminalTab(t) &&
            t.id === createdTab.id &&
            t.panes.some((p) => p.id === createdPane.id),
        );
        if (liveTab && isTerminalTab(liveTab) && liveTab.panes.length === 1) {
          removeTab(liveTab.id);
          unmountTerminalTab(liveTab.id);
        }
      }
    } else {
      removeTab(createdTab.id);
      unmountTerminalTab(createdTab.id);
    }
    await killTerminal(spawned.sessionId).catch(() => {});
  };
  ctx.registerRollback(rollback);

  paneInitialSizes.set(createdPane.id, { cols, rows });
  const readyPromise = waitForMcpPaneReady(createdPane.id);
  ensureTerminalMounted(createdTab.id);
  if (ctx.create.focus) {
    agentsViewOpen.value = false;
    dismissToolWindow();
  }

  const ready = await readyPromise;
  const paneRef = terminalPaneRefs.get(createdPane.id);
  if (!ready || !paneRef || paneRef.getLiveSessionId() !== spawned.sessionId) {
    await rollback();
    return { error: MCP_CONTROL_ERRORS.CREATE_FAILED };
  }
  if (!ctx.canFinalize(createdTab.id, spawned.sessionId)) {
    await rollback();
    return null;
  }

  if (ctx.create.command) {
    let delivered = false;
    try {
      delivered = await paneRef.runProgrammaticCommand(
        ctx.create.command,
        "launcher",
        () => ctx.canFinalize(createdTab.id, spawned.sessionId),
      );
    } catch {
      delivered = false;
    }
    if (!ctx.canFinalize(createdTab.id, spawned.sessionId)) {
      await rollback();
      return null;
    }
    if (!delivered || paneRef.getLiveSessionId() !== spawned.sessionId) {
      await rollback();
      return { error: MCP_CONTROL_ERRORS.CREATE_FAILED };
    }
  }

  if (!ctx.canFinalize(createdTab.id, spawned.sessionId)) {
    await rollback();
    return null;
  }

  const paneIndex = Math.max(
    0,
    createdTab.panes.findIndex((pane) => pane.id === createdPane.id),
  );
  return {
    handle: spawned.sessionId,
    title: buildSafeMcpTerminalTitle(createdTab, createdPane, paneIndex, shells.value),
    agent: createdPane.activeAgentId ?? null,
    status: toMcpTerminalStatus(createdPane),
    isSelf: false,
    shell: spawned.shellId,
  };
}

function moveMcpTerminal(
  ctx: TerminalMcpMoveHandlerContext,
): TerminalMcpMoveResult | null {
  let position: number | null = null;
  if (ctx.move.position !== null) {
    position = reorderTerminalTabWithinScope(ctx.targetTab.id, {
      kind: "position",
      position: ctx.move.position,
    });
    if (position === null) return null;
  } else if (ctx.move.direction !== null) {
    position = reorderTerminalTabWithinScope(ctx.targetTab.id, {
      kind: "direction",
      direction: ctx.move.direction,
    });
    if (position === null) return null;
  } else if (ctx.move.before !== null) {
    if (!ctx.anchorTab) return null;
    position = reorderTerminalTabWithinScope(ctx.targetTab.id, {
      kind: "before",
      anchorTabId: ctx.anchorTab.id,
    });
    if (position === null) return null;
  } else if (ctx.move.after !== null) {
    if (!ctx.anchorTab) return null;
    position = reorderTerminalTabWithinScope(ctx.targetTab.id, {
      kind: "after",
      anchorTabId: ctx.anchorTab.id,
    });
    if (position === null) return null;
  }

  if (ctx.move.split !== null || ctx.move.swapPanes) {
    const updated = updateTabSplitLayout(ctx.targetTab.id, {
      split: ctx.move.split ?? undefined,
      swapPanes: ctx.move.swapPanes,
    });
    if (!updated) {
      return { error: MCP_CONTROL_ERRORS.NOT_SPLIT_TAB };
    }
    void nextTick(() => {
      void refitTerminals();
    });
  }

  if (position === null) {
    position = getTerminalTabPositionWithinScope(ctx.targetTab.id);
    if (position === null) return null;
  }

  const paneIndex = Math.max(
    0,
    ctx.targetTab.panes.findIndex((pane) => pane.id === ctx.targetPane.id),
  );
  return {
    handle: ctx.targetSessionId,
    title: buildSafeMcpTerminalTitle(ctx.targetTab, ctx.targetPane, paneIndex, shells.value),
    agent: ctx.targetPane.activeAgentId ?? null,
    status: toMcpTerminalStatus(ctx.targetPane),
    isSelf: ctx.targetSessionId === ctx.callerSessionId,
    position,
    split: ctx.targetTab.split,
  };
}

watch(
  () => tabs.value.flatMap((tab) => isTerminalTab(tab) ? tab.panes.map((pane) => pane.id) : []),
  (paneIds, previous) => {
    const current = new Set(paneIds);
    for (const paneId of previous) {
      if (!current.has(paneId)) {
        clearAgentComposerDraft(paneId);
        notificationGuard.clearPane(paneId);
        paneInitialSizes.delete(paneId);
        settleMcpPaneReady(paneId, false);
      }
    }
  },
);

const mountedTerminalTabIds = ref(new Set<string>());

const mcpBridge = createTerminalMcpBridge({
  isEnabled: () => isTerminalMcpDesired(),
  isControlAllowed: () => isTerminalMcpControlDesired(),
  getWorkspace: () => ({
    tabs: tabs.value,
    groups: terminalGroups.value,
    shells: shells.value,
    mountedTabIds: mountedTerminalTabIds.value,
  }),
  getMountedPane: (paneId) => {
    const paneRef = terminalPaneRefs.get(paneId);
    if (!paneRef) return null;
    return {
      getLiveSessionId: () => paneRef.getLiveSessionId(),
      readViewportScreen: () => paneRef.readMcpViewportScreen(),
      getSize: () => paneRef.getTerminalSize(),
      writeInput: (expectedSessionId, input, canWrite) =>
        paneRef.writeMcpInput(expectedSessionId, input, canWrite),
    };
  },
  createTerminal: createMcpTerminal,
  moveTerminal: moveMcpTerminal,
  onOperationalStateChange: (state, error) => {
    reportTerminalMcpOperationalState(state, error);
  },
});

registerTerminalMcpSync((enabled) => mcpBridge.syncEnabled(enabled));
registerTerminalMcpAllowControlSync((allowControl) => mcpBridge.syncAllowControl(allowControl));
provide("runTerminalMcpMutationBarrier", mcpBridge.runWithMutationBarrier);

const mcpTopologySignature = computed(() => {
  const groupSig = terminalGroups.value.map((g) => g.id).join(",");
  const tabSig = tabs.value
    .filter(isTerminalTab)
    .map((tab) => {
      const mounted = mountedTerminalTabIds.value.has(tab.id) ? "1" : "0";
      const panes = tab.panes
        .map(
          (p) =>
            `${p.id}:${p.sessionId ?? ""}:${p.activeAgentId ?? ""}:${p.sshEndpointId ?? ""}`,
        )
        .join(";");
      return `${tab.id}|${tab.groupId ?? ""}|${tab.groupScope ?? ""}|${mounted}|${panes}`;
    })
    .join("||");
  return `${groupSig}###${tabSig}`;
});

watch(
  mcpTopologySignature,
  () => {
    mcpBridge.invalidateTopology();
  },
  { flush: "sync" },
);

function ensureTerminalMounted(tabId: string) {
  if (mountedTerminalTabIds.value.has(tabId)) return;
  mountedTerminalTabIds.value = new Set([...mountedTerminalTabIds.value, tabId]);
}

function unmountTerminalTab(tabId: string) {
  if (!mountedTerminalTabIds.value.has(tabId)) return;
  const next = new Set(mountedTerminalTabIds.value);
  next.delete(tabId);
  mountedTerminalTabIds.value = next;
}

watch(
  activeTabId,
  (tabId) => {
    if (!tabId) return;
    const tab = tabs.value.find((item) => item.id === tabId);
    if (tab && isTerminalTab(tab)) ensureTerminalMounted(tabId);
  },
  { immediate: true },
);

useWorkspacePersistence(
  serializeTerminalWorkspace,
  {
    beforeDestroy: killAllTerminalSessionsForClose,
  },
);

watch(activePaneId, () => {
  syncActiveAgentComposerOpen();
});

const history = useTerminalHistory();
const { addEntry } = history;

const activeWorkspaceTab = computed(
  () => tabs.value.find((tab) => tab.id === activeTabId.value) ?? null,
);

const activeCwd = computed(() => {
  const tab = activeWorkspaceTab.value;
  if (tab && "repoRoot" in tab) {
    return tab.repoRoot;
  }
  return activePane.value?.cwd;
});
const sourceControlScopeKey = computed(() => {
  const tab = activeWorkspaceTab.value;
  if (tab && "repoRoot" in tab) {
    return `tab:${tab.id}`;
  }
  if (activePaneId.value) {
    return `pane:${activePaneId.value}`;
  }
  return null;
});
const {
  status: sourceControlStatus,
  branches: gitBranches,
  history: gitHistory,
  loadedCwd: sourceControlLoadedCwd,
  graphRefreshToken: gitGraphRefreshToken,
  loading: sourceControlLoading,
  operation: sourceControlOperation,
  operationLabel: sourceControlOperationLabel,
  busy: sourceControlBusy,
  refresh: refreshSourceControl,
  stage: stageGitPaths,
  unstage: unstageGitPaths,
  revert: revertGitPaths,
  revertAll: revertAllGitChanges,
  revertHunk: revertGitHunk,
  stageHunk: stageGitHunk,
  unstageHunk: unstageGitHunk,
  commit: commitGitChanges,
  fetch: fetchGitRepo,
  pull: pullGitRepo,
  push: pushGitRepo,
  sync: syncGitRepo,
} = useSourceControl(activeCwd, gitPollingEnabled);

const agentHandoffBusy = ref(false);
const sourceControlAgentTarget = computed(() => resolveSourceControlAgentTarget({
  tab: activeWorkspaceTab.value,
  pane: activePane.value,
  visible: !agentsViewOpen.value && !toolWindowOpen.value,
  activeCwd: activeCwd.value,
  loadedCwd: sourceControlLoadedCwd.value,
  scopeKey: sourceControlScopeKey.value,
  isRepo: sourceControlStatus.value.isRepo,
  repoRoot: sourceControlStatus.value.repoRoot,
}));
const sourceControlAgentName = computed(() => sourceControlAgentTarget.value
  ? getCliAgentDefinition(sourceControlAgentTarget.value.agentId).displayName : null);

async function onSourceControlAgentRequest(request: SourceControlAgentRequest) {
  if (agentHandoffBusy.value) return;
  const current = sourceControlAgentTarget.value;
  if (!current || sourceControlLoading.value || sourceControlBusy.value ||
    request.scopeKey !== current.scopeKey || request.repoRoot !== current.repoRoot || !request.prompt.trim()) {
    pushAppToast("Could not send. Source Control or the active agent changed.", "error");
    return;
  }
  const expected = { ...current };
  agentHandoffBusy.value = true;
  try {
    const pane = terminalPaneRefs.get(expected.paneId);
    if (!pane) throw new Error("Could not send. The active agent terminal is unavailable.");
    await pane.sendAgentPrompt(request.prompt, expected);
    if (sameSourceControlAgentTarget(expected, sourceControlAgentTarget.value)) {
      sourceControlPanelRef.value?.closeDiffPane();
      pane.focusTerminal();
    }
    pushAppToast(`Sent to ${getCliAgentDefinition(expected.agentId).displayName} in terminal.`, "success");
  } catch (error) {
    pushAppToast(error instanceof Error ? error.message : "Could not send to the agent.", "error");
  } finally {
    agentHandoffBusy.value = false;
  }
}

const gitBadgeStatus = computed(() => ({
  isRepo: sourceControlStatus.value.isRepo,
  branch: sourceControlStatus.value.branch,
  upstream: sourceControlStatus.value.upstream,
  ahead: sourceControlStatus.value.ahead,
  behind: sourceControlStatus.value.behind,
  changedFiles: sourceControlStatus.value.changedFiles,
  additions: sourceControlStatus.value.additions,
  deletions: sourceControlStatus.value.deletions,
}));

const activePaneGit = computed(() => {
  if (sourceControlLoadedCwd.value !== activeCwd.value) {
    return undefined;
  }
  return {
    paneId: activePaneId.value ?? "",
    branch: sourceControlStatus.value.branch,
    isRepo: sourceControlStatus.value.isRepo,
    changedFiles: sourceControlStatus.value.changedFiles,
    additions: sourceControlStatus.value.additions,
    deletions: sourceControlStatus.value.deletions,
    repoRoot: sourceControlStatus.value.repoRoot ?? null,
  };
});

let promptGitRefreshTimer: number | undefined;
const sourceControlPanelRef = ref<InstanceType<typeof SourceControlPanel> | null>(null);
const gitBranchSwitchBusy = ref(false);
// ⚡ Bolt Optimization: Use shallowRef for completely reassigned arrays to prevent deep reactivity overhead
const gitWorktrees = shallowRef<GitWorktreeInfo[]>([]);
const worktreeDialogOpen = ref(false);
const worktreeRepoRoot = ref<string | null>(null);
const worktreeDialogBusy = ref(false);
const worktreeDialogError = ref<string | null>(null);
// ⚡ Bolt Optimization: Use shallowRef for completely reassigned branch list to prevent deep reactivity overhead
const worktreeBranchRefs = shallowRef<BranchRefInfo[]>([]);
let worktreeDialogSuppressUntil = 0;

const worktreeListRoot = computed(() => sourceControlStatus.value.repoRoot);
let worktreeListGeneration = 0;
const worktreeListRefresh = createGitRefreshQueue(async () => {
  const root = worktreeListRoot.value;
  const generation = worktreeListGeneration;
  if (!root || !gitPollingEnabled.value) return;
  const list = await listGitWorktrees(root).catch(() => []);
  if (worktreeListGeneration === generation) gitWorktrees.value = list;
});

const worktreeLauncherCwd = computed(() => {
  const tab = activeWorkspaceTab.value;
  const pane = activePane.value;
  const cwd = activeCwd.value;
  const isLocalTerminal = pane && !pane.sshEndpointId;
  const isGitManagerTab = tab && "repoRoot" in tab;
  return (isLocalTerminal || isGitManagerTab) && cwd && cwd !== "~" ? cwd : null;
});
const worktreeLauncherAvailable = computed(() => Boolean(
  worktreeLauncherCwd.value && worktreeLauncherCwd.value === sourceControlLoadedCwd.value &&
  sourceControlStatus.value.isRepo && sourceControlStatus.value.isWorktree === false &&
  sourceControlStatus.value.repoRoot,
));

watch([worktreeListRoot, gitPollingEnabled], ([root, enabled], [previousRoot]) => {
  worktreeListGeneration += 1;
  if (root !== previousRoot) gitWorktrees.value = [];
  if (root && enabled) void worktreeListRefresh.refresh();
}, { immediate: true, flush: "sync" });

const gitWorktreeHint = computed(() => {
  const wt = resolveActiveWorktree(activeCwd.value, gitWorktrees.value);
  if (!wt || wt.isMain) return null;
  return { path: wt.path, branch: wt.branch };
});

async function refreshGitViews(explicit = true) {
  await refreshSourceControl(explicit);
  if (explicit) bumpGitBadges();
  else if (gitPollingEnabled.value) gitRefreshToken.value += 1;
}

watch(gitPollingEnabled, (enabled) => {
  if (enabled) void refreshGitViews(false);
});

function bumpGitBadges() {
  gitExplicitRefreshToken.value += 1;
  gitRefreshToken.value += 1;
}

async function runGitAction(action: () => Promise<void>) {
  await action();
  bumpGitBadges();
}

function notifyGitError(err: unknown) {
  const message = formatGitOperationError(err);
  pushAppToast(message, "error");
  sourceControlPanelRef.value?.showPanelFeedback(message, true);
}

function notifyGitInfo(message: string) {
  pushAppToast(message, "info");
  sourceControlPanelRef.value?.showPanelFeedback(message, false);
}

async function runGitActionWithFeedback(action: () => Promise<void>) {
  try {
    await runGitAction(action);
  } catch (err) {
    notifyGitError(err);
    throw err;
  }
}

function dismissCreatePrBanner() {
  createPrBannerVisible.value = false;
}

function prepareCreatePrForm() {
  const status = sourceControlStatus.value;
  const { base, head } = initCreatePrBranches(gitBranches.value, status.upstream);
  createPrHead.value = head;
  createPrBase.value = base;
  createPrTitle.value = defaultCreatePrTitle(gitHistory.value, head);
  createPrBody.value = "";
  createPrDraft.value = false;
  createPrError.value = null;
}

function openCreatePrDialog() {
  prepareCreatePrForm();
  createPrBannerVisible.value = false;
  createPrOpen.value = true;
}

async function submitCreatePr() {
  const root = gitRepoRoot.value;
  if (!root) return;
  await executeSubmitCreatePr(root, async () => {
    dismissCreatePrBanner();
    openPullRequests();
    bumpGitBadges();
  });
}

async function maybeOfferCreatePrAfterPush() {
  const root = gitRepoRoot.value;
  const status = sourceControlStatus.value;
  if (!root || !canOfferCreatePrLocally(status)) return;

  try {
    const provider = await detectPrProvider(root);
    if (!isGithubPrCapable(provider)) return;

    if (provider.authOk) {
      try {
        const openPrs = await listPullRequests(root, false);
        if (hasOpenPrForHead(openPrs, status.branch!)) return;
      } catch {
        // Listing PRs failed — still offer; create may surface the real error.
      }
    }

    prepareCreatePrForm();
    pushAppToast("Branch pushed. Create a PR from Source Control.", "info");
    createPrBannerVisible.value = true;
  } catch {
    // Optional flow — ignore detection failures.
  }
}

async function checkDefaultBranchSafety(branch: string | null): Promise<boolean> {
  const isEnabled = getSetting("oterm.promptDefaultBranchPush") !== "false";
  if (!isEnabled) {
    return true;
  }

  if (branch !== "main" && branch !== "master") {
    return true;
  }

  pushDefaultBranchBranchName.value = branch;
  pushDefaultBranchDialogOpen.value = true;

  const decision = await new Promise<"createBranch" | "pushAnyway" | "cancel">((resolve) => {
    pushDefaultBranchResolve = resolve;
  });

  pushDefaultBranchDialogOpen.value = false;
  pushDefaultBranchResolve = null;

  if (decision === "createBranch") {
    openBranchManager();
    return false;
  }

  return decision === "pushAnyway";
}

function handlePushDefaultBranchDecision(decision: "createBranch" | "pushAnyway" | "cancel") {
  pushDefaultBranchResolve?.(decision);
}

async function onPushGit() {
  const { repoRoot, branch } = sourceControlStatus.value;
  if (!repoRoot) return;
  if (!(await checkDefaultBranchSafety(branch))) {
    return;
  }
  try {
    await runGitActionWithFeedback(() => pushGitRepo(repoRoot));
    setSourceControlPresentation("pushed");
    pushAppToast("Pushed", "success");
    await maybeOfferCreatePrAfterPush();
  } catch {
    // Error shown in source control panel.
  }
}

async function onCommitGit(message: string) {
  try {
    await runGitAction(() => commitGitChanges(message));
    setSourceControlPresentation("committed");
    pushAppToast("Committed", "success");
  } catch (err) {
    notifyGitError(err);
  }
}

async function onSyncGit() {
  const { repoRoot, branch, ahead } = sourceControlStatus.value;
  if (!repoRoot) return;
  if (!(await checkDefaultBranchSafety(branch))) {
    return;
  }
  const hadCommitsToPush = ahead > 0;
  try {
    await runGitActionWithFeedback(() => syncGitRepo(repoRoot));
    if (hadCommitsToPush) await maybeOfferCreatePrAfterPush();
  } catch {
    // Error shown in source control panel.
  }
}

async function runGitHunkAction(action: () => Promise<void>) {
  try {
    await runGitAction(action);
    notifyGitInfo("Change applied");
    sourceControlPanelRef.value?.showHunkFeedback("Change applied");
  } catch (err) {
    const message = formatGitOperationError(err);
    pushAppToast(message, "error");
    sourceControlPanelRef.value?.showHunkFeedback(message, true);
  } finally {
    sourceControlPanelRef.value?.clearHunkOperation();
  }
}

function onDiffExpandedChange() {
  void refitTerminals();
}

function onPromptReady(paneId: string) {
  if (paneId !== activePaneId.value) return;
  window.clearTimeout(promptGitRefreshTimer);
  promptGitRefreshTimer = window.setTimeout(() => {
    if (paneId === activePaneId.value && gitPollingEnabled.value) void refreshGitViews(false);
  }, 150);
}

function setSourceControlPresentation(
  event: Parameters<typeof nextSourceControlPresentation>[1],
) {
  sourceControlPresentation.value = nextSourceControlPresentation(
    sourceControlPresentation.value,
    event,
  );
}

function toggleSourceControl() {
  setSourceControlPresentation("toggle");
  void refreshGitViews();
}

function dismissSourceControl(
  event: "escape" | "leave-repo",
) {
  setSourceControlPresentation(event);
}

const projectRoot = computed(() => {
  const cwd = activePane.value?.cwd;
  if (!cwd || cwd === "~") return "~";
  return cwd;
});

const gitRepoRoot = computed(() => sourceControlStatus.value.repoRoot ?? null);
const activeBranch = computed(() => sourceControlStatus.value.branch);

const { activePr, loading: activePrLoading } = useActiveBranchPr(
  gitRepoRoot,
  activeBranch,
  gitRefreshToken,
);
const canOpenGitFeatures = computed(() => Boolean(gitRepoRoot.value));

const settingsSectionTarget = ref<SettingsSectionId | null>(null);

// ponytail: loadSshSftpLibrary() on every computed tick is fine for MVP; upgrade: snapshot on openPalette if profiling hurts.
const paletteItems = computed(() => {
  const terminalEntries = buildTerminalEntries(
    tabs.value,
    shells.value,
    activeTabId.value,
    activePaneId.value,
    new Map(),
  ).map((e) => ({
    tabId: e.tabId,
    paneId: e.paneId,
    title: e.title,
    subtitle: e.subtitle,
    cwd: e.cwd,
  }));

  const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
  const groupCounts = new Map<string, number>();
  let hasUngroupedTabs = false;
  let hasIsolatedTabs = false;
  for (const t of tabs.value) {
    if (isTerminalTab(t)) {
      const scope = resolveTabGroupScope(t, validIds);
      if (scope.kind === "group") {
        groupCounts.set(scope.groupId, (groupCounts.get(scope.groupId) ?? 0) + 1);
      } else if (scope.kind === "ungrouped") {
        hasUngroupedTabs = true;
      } else {
        hasIsolatedTabs = true;
      }
    }
  }

  const library = loadSshSftpLibrary();
  return buildCommandPaletteItems({
    terminalEntries,
    groups: terminalGroups.value
      .filter((g) => validIds.has(g.id))
      .map((g) => ({
        id: g.id,
        name: g.name,
        tabCount: groupCounts.get(g.id) ?? 0,
      })),
    hasUngroupedTabs,
    hasIsolatedTabs,
    sshEndpoints: library.endpoints.map((e) => ({
      id: e.id,
      label: endpointDisplayLabel(e),
      host: e.host,
      username: e.username,
      tags: e.tags,
    })),
    historyCommands: [...history.entries.value].reverse(),
    canOpenGitFeatures: canOpenGitFeatures.value,
    canReopenClosed: canReopenClosed.value,
  });
});

const {
  open: paletteOpen,
  query: paletteQuery,
  activeIndex: paletteActiveIndex,
  filtered: paletteFiltered,
  openPalette,
  closePalette,
  moveActive: movePaletteActive,
  setActiveIndex: setPaletteActiveIndex,
} = useCommandPalette(paletteItems);

async function runPaletteItem(item: CommandPaletteItem) {
  closePalette();
  const a = item.action;
  switch (a.type) {
    case "toggle-sidebar":
      terminalSidebarOpen.value = !terminalSidebarOpen.value;
      return;
    case "toggle-tools":
      toolsOpen.value = !toolsOpen.value;
      return;
    case "toggle-source-control":
      toggleSourceControl();
      return;
    case "toggle-agents":
      agentsViewOpen.value = !agentsViewOpen.value;
      return;
    case "open-ssh-manager":
      openSshSftp();
      return;
    case "open-docker":
      openDockerManager();
      return;
    case "open-process":
      openProcessManager();
      return;
    case "open-settings":
      settingsSectionTarget.value = a.section ?? null;
      openSettings();
      return;
    case "new-terminal":
      onAddTerminal(
        resolveDefaultShellId(),
        a.ungrouped ? null : undefined,
      );
      return;
    case "reopen-terminal":
      reopenClosedSession();
      return;
    case "select-terminal":
      agentsViewOpen.value = false;
      dismissToolWindow();
      selectTerminal(a.tabId, a.paneId);
      return;
    case "select-group": {
      const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
      const terminalTabs = tabs.value.filter(isTerminalTab);
      const target =
        a.scope === "isolated"
          ? terminalTabs.find((t) => resolveTabGroupScope(t, validIds).kind === "unresolved")
          : a.scope === "ungrouped" || a.groupId == null
            ? terminalTabs.find((t) => resolveTabGroupScope(t, validIds).kind === "ungrouped")
            : terminalTabs.find((t) => {
                const scope = resolveTabGroupScope(t, validIds);
                return scope.kind === "group" && scope.groupId === a.groupId;
              });
      if (!target) {
        pushAppToast("No terminals in that group.", "info");
        return;
      }
      agentsViewOpen.value = false;
      selectTerminal(target.id, target.panes[0]?.id ?? "");
      return;
    }
    case "open-ssh-host": {
      const endpoint = loadSshSftpLibrary().endpoints.find((e) => e.id === a.endpointId);
      if (!endpoint) {
        pushAppToast("SSH host no longer exists.", "error");
        return;
      }
      await openSshTerminal(endpoint);
      return;
    }
    case "open-git":
      if (a.surface === "source-control") toggleSourceControl();
      else if (a.surface === "prs") openPullRequests();
      else if (a.surface === "issues") openIssues();
      else if (a.surface === "branches") openBranchManager();
      else if (a.surface === "worktrees") openWorktreeManager();
      else if (a.surface === "stash") openStash();
      else if (a.surface === "rebase") openRebase();
      else if (a.surface === "merge") openMerge();
      return;
    case "launch-agent":
      void launchAgent({ agentId: a.agentId, runtime: "native" });
      return;
    case "run-history":
      if (!activePane.value?.sessionId) {
        pushAppToast("No active terminal.", "warning");
        return;
      }
      await insertHistoryEntry(a.command);
      return;
    case "toggle-composer":
      toggleActiveAgentComposer();
      return;
    case "split-horizontal":
      splitActiveTabHorizontal();
      return;
    case "split-vertical":
      splitActiveTabVertical();
      return;
    case "focus-active-terminal": {
      agentsViewOpen.value = false;
      const paneId = activePaneId.value;
      if (paneId) {
        selectPane(paneId);
        terminalPaneRefs.get(paneId)?.focusTerminal?.();
      }
      return;
    }
    case "block-copy": {
      const paneId = activePaneId.value;
      const pane = paneId ? terminalPaneRefs.get(paneId) : null;
      const copied = pane?.copySelectedBlock?.() ?? null;
      if (!copied) {
        pushAppToast("No command block to copy.", "info");
        return;
      }
      try {
        await writeClipboardText(
          [copied.command, sanitizeTerminalLogText(copied.output)].filter(Boolean).join("\n"),
        );
        pushAppToast("Block copied.", "success");
      } catch {
        pushAppToast("Failed to copy block.", "error");
      }
      return;
    }
    case "block-rerun": {
      const paneId = activePaneId.value;
      const pane = paneId ? terminalPaneRefs.get(paneId) : null;
      const command = pane?.getSelectedOrLastFailedCommand?.() ?? null;
      if (!command) {
        pushAppToast("No command block to rerun.", "info");
        return;
      }
      await insertHistoryEntry(command);
      return;
    }
    case "block-prev-failure": {
      const paneId = activePaneId.value;
      const pane = paneId ? terminalPaneRefs.get(paneId) : null;
      if (!pane?.jumpToLastFailedBlock?.()) {
        pushAppToast("No failed block.", "info");
        return;
      }
      pane.focusTerminal?.();
      return;
    }
  }
}

watch(
  [() => sourceControlStatus.value.isRepo, sourceControlLoadedCwd, activeCwd],
  ([isRepo, loadedCwd, cwd]) => {
    if (!isRepo && loadedCwd === cwd) {
      dismissSourceControl("leave-repo");
    }
  },
  { immediate: true },
);

watch(
  () => activeWorkspaceTab.value?.kind ?? null,
  (kind, previousKind) => {
    // Close SC when leaving the terminal surface — no restore-on-return dock habit.
    if (previousKind === "terminal" && kind !== "terminal") {
      dismissSourceControl("escape");
    }
  },
);

function openPullRequests() {
  const root = gitRepoRoot.value;
  if (!root) return;
  showToolWindow("pullRequests", root);
}

function openBranchManager() {
  const root = gitRepoRoot.value;
  if (!root) return;
  showToolWindow(
    "branchManager",
    resolveGitMutationRoot(root, activeCwd.value, gitWorktrees.value),
  );
}

function openWorktreeManager() {
  const root = gitRepoRoot.value;
  if (!root) return;
  showToolWindow(
    "worktreeManager",
    resolveGitMutationRoot(root, activeCwd.value, gitWorktrees.value),
  );
}

function openWorktreeTerminal(cwd: string) {
  dismissToolWindow();
  const inherited = inheritTabGroupMembership(
    activeTerminalTab.value,
    terminalGroups.value,
  );
  createTab(resolveDefaultShellId(), cwd, inherited.groupId, inherited.groupScope);
}

function openIssues() {
  const root = gitRepoRoot.value;
  if (!root) return;
  showToolWindow("issues", root);
}

function openRebase() {
  const root = sourceControlStatus.value.repoRoot;
  if (!root) return;
  showToolWindow("rebase", root);
}

function openMerge() {
  const root = sourceControlStatus.value.repoRoot;
  if (!root) return;
  showToolWindow("merge", root);
}

function openStash() {
  const root = sourceControlStatus.value.repoRoot;
  if (!root) return;
  showToolWindow("stash", root);
}

function openAiPreflight() {
  const root = sourceControlStatus.value.repoRoot;
  if (!root) return;
  showToolWindow("aiPreflight", root);
}

function openDockerManager() {
  showToolWindow("docker");
}

function openProcessManager() {
  showToolWindow("process");
}

function openSshSftp() {
  showToolWindow("sshSftp");
}

function openSettings() {
  showToolWindow("settings");
}

function findWorkspacePane(paneId: string): WorkspacePane | null {
  for (const tab of tabs.value) {
    if (!isTerminalTab(tab)) continue;
    const pane = tab.panes.find((item) => item.id === paneId);
    if (pane) return pane;
  }
  return null;
}

function askSshSecret(options: {
  kind: SshSecretKind;
  endpoint: SshEndpoint;
  title: string;
  label: string;
  defaultSave: boolean;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    sshSecretKind.value = options.kind;
    sshSecretEndpointId.value = options.endpoint.id;
    sshSecretTitle.value = options.title;
    sshSecretLabel.value = options.label;
    sshSecretValue.value = "";
    sshSecretSave.value = options.defaultSave;
    sshSecretShowSave.value = true;
    sshSecretSaveLabel.value =
      options.kind === "password"
        ? "Save password in OS credential store"
        : "Save passphrase in OS credential store";
    sshSecretResolve = resolve;
    sshSecretReject = reject;
    sshSecretOpen.value = true;
  });
}

function submitSshSecret() {
  const value = sshSecretValue.value;
  const endpointId = sshSecretEndpointId.value;
  sshSecretOpen.value = false;
  sshSecretResolve?.(value);
  sshSecretResolve = null;
  sshSecretReject = null;
  if (endpointId && sshSecretSave.value) {
    if (sshSecretKind.value === "password") {
      void saveHostPassword(endpointId, value).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        pushAppToast(`Could not save password: ${message}`, "error");
      });
      const library = loadSshSftpLibrary();
      const idx = library.endpoints.findIndex((item) => item.id === endpointId);
      if (idx >= 0) {
        library.endpoints[idx] = {
          ...library.endpoints[idx],
          auth: { ...library.endpoints[idx].auth, savePassword: true },
        };
        saveSshSftpLibrary(library);
      }
    } else if (sshSecretKind.value === "passphrase") {
      const library = loadSshSftpLibrary();
      const endpoint = library.endpoints.find((item) => item.id === endpointId);
      if (endpoint?.auth.identityId) {
        void saveIdentityPassphrase(endpoint.auth.identityId, value);
      }
    }
  }
  sshSecretEndpointId.value = null;
}

function cancelSshSecret() {
  sshSecretOpen.value = false;
  sshSecretReject?.(new Error("Cancelled"));
  sshSecretResolve = null;
  sshSecretReject = null;
  sshSecretEndpointId.value = null;
}

function askSshHostKeyTrust(endpoint: SshEndpoint, error: SshConnectError): Promise<boolean> {
  return new Promise((resolve) => {
    sshConfirmTitle.value = "Trust this host?";
    sshConfirmMessage.value = `The server ${endpoint.host}:${endpoint.port} is not in your known_hosts file.\n\n${error.algorithm}\n${error.fingerprint}\n\nOnly continue if you trust this server.`;
    sshConfirmLabel.value = "Trust and connect";
    sshConfirmResolve = resolve;
    sshConfirmOpen.value = true;
  });
}

function resolveSshConfirm(confirmed: boolean) {
  sshConfirmOpen.value = false;
  sshConfirmResolve?.(confirmed);
  sshConfirmResolve = null;
}

function initSshTab(shellId: string, endpoint: SshEndpoint) {
  const tab = createTab(shellId);
  if (!tab || !isTerminalTab(tab)) return null;
  const pane = tab.panes[0];
  if (!pane) return null;

  setTabTitle(tab.id, terminalTabTitle(endpoint));
  terminalPaneThemes.value = {
    ...terminalPaneThemes.value,
    [pane.id]: endpoint.themeId,
  };
  return { tab, pane };
}

async function openSshTerminal(endpoint: SshEndpoint) {
  dismissToolWindow();
  const library = loadSshSftpLibrary();
  const shellId = resolveDefaultShellId();

  if (!usesNativeSshTerminal(endpoint)) {
    let launchCmd: string;
    try {
      launchCmd = `${buildTerminalLaunchCommand(endpoint, library, shellId)}\r`;
    } catch (err) {
      pushAppToast(err instanceof Error ? err.message : String(err), "error");
      return;
    }
    const res = initSshTab(shellId, endpoint);
    if (!res) return;
    pendingTerminalCommands.set(res.pane.id, launchCmd);
    selectTab(res.tab.id);
    selectPane(res.pane.id);
    return;
  }

  const hopError = networkHopIntegratedConnectError(endpoint, "terminal");
  if (hopError) {
    pushAppToast(hopError, "error");
    return;
  }

  const secrets = await resolveConnectSecrets(endpoint, library, {
    askSecret: askSshSecret,
    toast: (message, kind) => pushAppToast(message, kind),
    agentUnsupported: () => {
      pushAppToast("Integrated SSH terminal does not support SSH agent auth. Use a key file or password.", "error");
    },
  }, undefined, { context: "terminal" });
  if (!secrets) return;

  const res = initSshTab(shellId, endpoint);
  if (!res) return;

  setPaneSshEndpoint(res.pane.id, endpoint.id);
  setPendingSshTerminalLaunch(res.pane.id, {
    request: buildSshConnectRequest(endpoint, library, secrets, false),
    startupSnippet: endpoint.startupSnippet.trim() || null,
    trustHostKey: (error) => askSshHostKeyTrust(endpoint, error),
  });

  selectTab(res.tab.id);
  selectPane(res.pane.id);
}

function openDockerContainerTerminal(
  container: DockerContainer,
  mode: "logs" | "shell",
) {
  dismissToolWindow();
  const shellId = resolveDefaultShellId();
  const tab = createTab(shellId);
  if (!tab || !isTerminalTab(tab)) return;
  const pane = tab.panes[0];
  if (!pane) return;

  const label = container.name || container.id.slice(0, 12);
  setTabTitle(tab.id, mode === "logs" ? `logs: ${label}` : `shell: ${label}`);

  const command =
    mode === "logs"
      ? `docker logs -f --tail 200 ${quoteForShell(container.id, shellId)}`
      : `docker exec -it ${quoteForShell(container.id, shellId)} sh`;
  pendingTerminalCommands.set(pane.id, `${command}\r`);

  selectTab(tab.id);
  selectPane(pane.id);
}

function resolveDefaultShellId() {
  return (
    shells.value.find((shell) => shell.id === defaultShellId.value)?.id ??
    shells.value.find((shell) => shell.id === systemDefaultShellId.value)?.id ??
    shells.value[0]?.id ??
    systemDefaultShellId.value
  );
}

function setDefaultShell(shellId: string) {
  if (!shells.value.some((shell) => shell.id === shellId)) return;
  defaultShellId.value = shellId;
  saveDefaultShellId(shellId);
}

function rememberClosedTab(tab: WorkspaceTerminalTab) {
  const pane = tab.panes[0];
  if (!pane) return;
  closedSessions.value.unshift({
    shellId: pane.shellId,
    cwd: pane.cwd,
    title: tab.title,
    color: tab.color,
    groupId: tab.groupId,
    groupScope: tab.groupScope ?? (tab.groupId ? "group" : "ungrouped"),
  });
  if (closedSessions.value.length > 10) {
    closedSessions.value.length = 10;
  }
}

function reopenClosedSession() {
  if (closedSessions.value.length === 0) return;
  void mcpBridge.runWithMutationBarrier(() => {
    const session = closedSessions.value.shift();
    if (!session) return;
    const membership = resolveReopenGroupMembership(session, terminalGroups.value);
    const tab = createTab(
      session.shellId,
      session.cwd,
      membership.groupId,
      membership.groupScope,
    );
    if (!isTerminalTab(tab)) return;
    setTabTitle(tab.id, session.title);
    setTabColor(tab.id, session.color);
    if (membership.groupMissing) {
      pushAppToast(
        "Original group no longer exists — reopened isolated from Terminal MCP.",
        "warning",
      );
    }
  });
}

async function bootstrap() {
  shells.value = await listShells();
  systemDefaultShellId.value = await getDefaultShellId();

  const saved = getSetting(DEFAULT_SHELL_SETTING_KEY);
  if (!saved) {
    defaultShellId.value = systemDefaultShellId.value;
    saveDefaultShellId(defaultShellId.value);
  } else {
    defaultShellId.value = loadDefaultShellId(systemDefaultShellId.value);
  }

  const resolved = resolveDefaultShellId();
  if (defaultShellId.value !== resolved) {
    defaultShellId.value = resolved;
    saveDefaultShellId(resolved);
  }
  const persisted = loadPersistedTerminalWorkspace();
  if (persisted) {
    const resolveShellId = (shellId: string) =>
      shells.value.some((shell) => shell.id === shellId) ? shellId : resolved;
    await mcpBridge.runWithMutationBarrier(() => {
      const restored = hydrateTerminalWorkspace(persisted, resolveShellId);
      tabs.value = restored.tabs;
      activeTabId.value = restored.activeTabId;
      activePaneId.value = restored.activePaneId;
    });
    return;
  }

  const launchCwd = await getLaunchInitialCwd();
  createTab(resolved, launchCwd ?? undefined);
}

async function closeTab(tabId: string) {
  await closeTabs([tabId]);
}

async function closeTabs(tabIds: string[]) {
  const idsToClose = tabIds.filter((tabId) => {
    if (closingTabIds.has(tabId)) return false;
    closingTabIds.add(tabId);
    return true;
  });
  if (idsToClose.length === 0) return;

  const hasTerminalTab = idsToClose.some((tabId) => {
    const tab = tabs.value.find((item) => item.id === tabId);
    return Boolean(tab && isTerminalTab(tab));
  });

  const runClose = async () => {
    for (const tabId of idsToClose) {
      try {
        const tab = tabs.value.find((item) => item.id === tabId);
        if (!tab) continue;
        const terminalPanes = isTerminalTab(tab) ? [...tab.panes] : [];
        if (isTerminalTab(tab)) {
          rememberClosedTab(tab);
          for (const pane of terminalPanes) {
            clearPendingSshTerminalLaunch(pane.id);
            if (agentLaunchPendingPaneId.value === pane.id) {
              agentLaunchPending.value = false;
              agentLaunchPendingPaneId.value = null;
            }
            pendingTerminalCommands.delete(pane.id);
          }
          if (terminalPanes.length > 0) {
            await Promise.all(terminalPanes.map((pane) => killPaneSession(pane)));
          }
        }
        removeTab(tabId);
        unmountTerminalTab(tabId);
        await nextTick();
      } finally {
        closingTabIds.delete(tabId);
      }
    }
  };

  if (hasTerminalTab) {
    try {
      await mcpBridge.runWithMutationBarrier(runClose);
    } finally {
      for (const tabId of idsToClose) {
        closingTabIds.delete(tabId);
      }
    }
    return;
  }

  await runClose();
}

function closeAllFeatureTabs() {
  const featureIds = tabs.value.filter((tab) => isFeatureTabKind(tab.kind)).map((tab) => tab.id);
  for (const id of featureIds) {
    removeTab(id);
  }
}

function showToolWindow(id: ToolWindowId, repoRoot: string | null = null) {
  agentsViewOpen.value = false;
  closeAllFeatureTabs();
  toolWindow.value = openToolWindow(toolWindow.value, id, repoRoot);
}

function dismissFailedToolWindow(id: ToolWindowId) {
  if (toolWindow.value.openId === id) dismissToolWindow();
}

function dismissToolWindow() {
  toolWindow.value = closeToolWindow();
}

function onSaveProfile(draft: SaveProfileDraft) {
  const base = shells.value.find((shell) => shell.id === draft.shellId);
  if (!base) return;
  shells.value.push({
    id: `profile-${Date.now()}`,
    label: draft.label,
    program: base.program,
    args: [...base.args],
  });
}

function selectTerminal(tabId: string, paneId: string) {
  selectTab(tabId, paneId || undefined);
  if (paneId) {
    selectPane(paneId, isPaneCurrentlyVisible(paneId));
    if (isPaneCurrentlyVisible(paneId)) {
      notificationGuard.clearPane(paneId);
    }
  }
  ensureTerminalMounted(tabId);
}

function focusTerminalPane(paneId: string) {
  const visible = isPaneCurrentlyVisible(paneId);
  selectPane(paneId, visible);
  if (visible) {
    notificationGuard.clearPane(paneId);
  }
}

function onCreateGroup() {
  createGroup("New group");
}

function onRenameGroup(groupId: string, name: string) {
  renameGroup(groupId, name);
}

function onNewGroupAndMove(tabId: string) {
  if (!tabs.value.some((t) => isTerminalTab(t) && t.id === tabId)) return;
  void mcpBridge.runWithMutationBarrier(() => {
    if (!tabs.value.some((t) => isTerminalTab(t) && t.id === tabId)) return;
    const group = createGroup("New group");
    moveTabToGroup(tabId, group.id);
  });
}

function notifyMovedToUngrouped() {
  if (terminalMcpEnabled.value) {
    pushAppToast(
      "Moved to Ungrouped — readable by connected local agents.",
      "warning",
    );
  } else {
    pushAppToast("Moved to Ungrouped.", "info");
  }
}

function tabMembershipChanges(tab: WorkspaceTerminalTab, nextGroupId: string | null): boolean {
  const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
  const current = resolveTabGroupScope(tab, validIds);
  if (nextGroupId === null) {
    return current.kind !== "ungrouped";
  }
  return current.kind !== "group" || current.groupId !== nextGroupId;
}

function onMoveTabToGroup(tabId: string, groupId: string | null) {
  const current = tabs.value.find((t) => isTerminalTab(t) && t.id === tabId);
  if (!current || !isTerminalTab(current)) return;
  if (!tabMembershipChanges(current, groupId)) return;
  void mcpBridge.runWithMutationBarrier(() => {
    const existing = tabs.value.find((t) => isTerminalTab(t) && t.id === tabId);
    if (!existing || !isTerminalTab(existing)) return;
    const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
    const wasGroupedOrIsolated =
      resolveTabGroupScope(existing, validIds).kind !== "ungrouped";
    moveTabToGroup(tabId, groupId);
    if (groupId === null && wasGroupedOrIsolated) {
      notifyMovedToUngrouped();
    }
  });
}

function onRequestDeleteGroup(groupId: string) {
  const group = terminalGroups.value.find((g) => g.id === groupId);
  if (!group) return;
  const affectedCount = tabs.value.filter(
    (tab) => isTerminalTab(tab) && tab.groupId === groupId,
  ).length;
  if (affectedCount === 0) {
    void mcpBridge.runWithMutationBarrier(() => {
      deleteGroup(groupId);
    });
    return;
  }
  deleteGroupConfirmGroupId.value = groupId;
  deleteGroupConfirmTitle.value = `Delete group "${group.name}"?`;
  const terminalWord = affectedCount === 1 ? "terminal" : "terminals";
  const mcpNotice = terminalMcpEnabled.value
    ? "Terminal MCP is enabled: ungrouped screens are publicly readable by connected local agents."
    : "Ungrouped terminals have no group isolation if Terminal MCP is enabled.";
  deleteGroupConfirmMessage.value = `Deleting "${group.name}" moves ${affectedCount} ${terminalWord} to Ungrouped.\n\n${mcpNotice}`;
  deleteGroupConfirmOpen.value = true;
}

function confirmDeleteGroup() {
  const groupId = deleteGroupConfirmGroupId.value;
  deleteGroupConfirmOpen.value = false;
  deleteGroupConfirmGroupId.value = null;
  if (!groupId) return;
  void mcpBridge.runWithMutationBarrier(() => {
    const group = terminalGroups.value.find((g) => g.id === groupId);
    if (!group) return;
    const affectedCount = tabs.value.filter(
      (tab) => isTerminalTab(tab) && tab.groupId === groupId,
    ).length;
    deleteGroup(groupId);
    if (affectedCount > 0) {
      const terminalWord = affectedCount === 1 ? "terminal" : "terminals";
      pushAppToast(
        `Deleted group "${group.name}" — moved ${affectedCount} ${terminalWord} to Ungrouped.`,
        terminalMcpEnabled.value ? "warning" : "info",
      );
    }
  });
}

function cancelDeleteGroup() {
  deleteGroupConfirmOpen.value = false;
  deleteGroupConfirmGroupId.value = null;
}

function onReorderTerminalTab(tabId: string, toTerminalIndex: number, groupId?: string | null) {
  if (groupId !== undefined) {
    const current = tabs.value.find((t) => isTerminalTab(t) && t.id === tabId);
    if (!current || !isTerminalTab(current)) return;
    if (!tabMembershipChanges(current, groupId)) {
      moveTabToGroup(tabId, groupId, toTerminalIndex);
      return;
    }
    void mcpBridge.runWithMutationBarrier(() => {
      const existing = tabs.value.find((t) => isTerminalTab(t) && t.id === tabId);
      if (!existing || !isTerminalTab(existing)) return;
      const { validIds } = collectUnambiguousGroupIds(terminalGroups.value);
      const wasGroupedOrIsolated =
        resolveTabGroupScope(existing, validIds).kind !== "ungrouped";
      moveTabToGroup(tabId, groupId, toTerminalIndex);
      if (groupId === null && wasGroupedOrIsolated) {
        notifyMovedToUngrouped();
      }
    });
    return;
  }
  // Never silently change a tab's group membership (or expose it to Ungrouped) when dropped outside a group section.
  reorderTerminalTab(tabId, toTerminalIndex);
}

function savedWorktreeBasePathForGroup(groupId: string | null | undefined): string | null {
  if (groupId) {
    return terminalGroups.value.find((group) => group.id === groupId)?.worktreeBasePath ?? null;
  }
  return getSetting(UNGROUPED_WORKTREE_BASE_KEY);
}

function defaultWorktreeName(): string {
  const paths = gitWorktrees.value.map((wt) => wt.path);
  const branches = worktreeBranchRefs.value.map((branch) => branch.name);
  return suggestWorktreeName(paths, branches);
}

async function openWorktreeDialog() {
  if (worktreeDialogOpen.value) return;
  if (Date.now() < worktreeDialogSuppressUntil) return;

  const tab = activeWorkspaceTab.value;
  if (!(tab && "repoRoot" in tab)) {
    const pane = activePane.value;
    const cwd = pane?.cwd;
    if (!pane || !cwd || cwd === "~" || pane.sshEndpointId) {
      pushAppToast("Open a local terminal in a git repository first.", "error");
      return;
    }
  }

  if (!worktreeLauncherAvailable.value) {
    pushAppToast("Worktrees are only available from the main repository checkout.", "error");
    return;
  }

  const root = gitRepoRoot.value;
  if (!root) {
    pushAppToast("Could not determine repository root.", "error");
    return;
  }

  worktreeRepoRoot.value = root;
  worktreeDialogError.value = null;
  worktreeDialogOpen.value = true;
  
  worktreeDialogBusy.value = true;
  try {
    worktreeBranchRefs.value = await listBranchRefs(root);
  } catch {
    worktreeBranchRefs.value = [];
  } finally {
    worktreeDialogBusy.value = false;
  }
}

async function launchAgent(target: AgentLaunchRequest | CliAgentId) {
  if (agentLaunchPending.value) return;
  agentLaunchError.value = null;

  const request: AgentLaunchRequest =
    typeof target === "string" ? { agentId: target, runtime: "native" } : target;
  // Snapshot originating tab category and cwd synchronously before any async capability probe.
  const originatingMembership = inheritTabGroupMembership(
    activeTerminalTab.value,
    terminalGroups.value,
  );
  const originatingCwd = activePane.value?.cwd;
  const shellId = resolveDefaultShellId();

  let command: string;
  if (needsCodexNoDaemonProbe(request, terminalMcpEnabled.value)) {
    agentLaunchPending.value = true;
    try {
      const resolved = await resolveAgentLaunchCommand(request, {
        terminalMcpEnabled: terminalMcpEnabled.value,
        shellId,
        probeCodexLaunch: queryCodexMcpLaunch,
      });
      if (appUnmounted) return;
      command = terminalMcpEnabled.value
        ? resolved
        : buildAgentLaunchCommand({ ...request, codexLaunch: null, shellId });
    } catch (err) {
      agentLaunchPending.value = false;
      const msg = err instanceof Error ? err.message : "Failed to launch agent";
      agentLaunchError.value = msg;
      pushAppToast(msg, "error");
      return;
    }
  } else {
    try {
      command = buildAgentLaunchCommand({ ...request, codexLaunch: null, shellId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to launch agent";
      agentLaunchError.value = msg;
      pushAppToast(msg, "error");
      return;
    }
  }

  // Re-validate the snapshotted originating membership against current groups (fails closed if deleted mid-probe).
  const finalMembership = inheritTabGroupMembership(
    originatingMembership,
    terminalGroups.value,
  );
  const tab = createTab(
    shellId,
    originatingCwd,
    finalMembership.groupId,
    finalMembership.groupScope,
  );
  const pane = tab.panes[0];
  if (!pane) {
    agentLaunchPending.value = false;
    const msg = "Failed to create terminal pane";
    agentLaunchError.value = msg;
    pushAppToast(msg, "error");
    return;
  }

  agentLaunchPending.value = true;
  agentLaunchPendingPaneId.value = pane.id;

  // Keep default tab title so sidebar shows project/cwd; agent brand is badge + radar subtitle.
  pendingTerminalCommands.set(pane.id, `${command}\r`);

  agentsViewOpen.value = false;
  selectTab(tab.id);
  selectPane(pane.id);
}

function closeWorktreeDialog() {
  worktreeDialogOpen.value = false;
  worktreeRepoRoot.value = null;
  worktreeDialogError.value = null;
  worktreeDialogSuppressUntil = Date.now() + 500;
}

function onAddTerminal(shellId?: string, groupId?: string | null) {
  closeWorktreeDialog();
  if (groupId === undefined) {
    const inherited = inheritTabGroupMembership(
      activeTerminalTab.value,
      terminalGroups.value,
    );
    createTab(shellId, undefined, inherited.groupId, inherited.groupScope);
    return;
  }
  createTab(shellId, undefined, groupId, groupId === null ? "ungrouped" : "group");
}

async function persistWorktreeBasePath(groupId: string | null, basePath: string) {
  const trimmed = basePath.trim();
  if (!trimmed) return;
  if (groupId) {
    setGroupWorktreeBasePath(groupId, trimmed);
    return;
  }
  await setSetting(UNGROUPED_WORKTREE_BASE_KEY, trimmed);
}

function openTerminalInWorktree(
  cwd: string,
  groupId: string | null,
  groupScope?: "group" | "ungrouped" | "unresolved",
) {
  const tab = createTab(resolveDefaultShellId(), cwd, groupId, groupScope);
  selectTab(tab.id);
  selectPane(tab.panes[0]?.id ?? null);
}

async function confirmWorktreeLaunch(payload: AgentWorktreeLaunchConfirm) {
  const root = worktreeRepoRoot.value ?? gitRepoRoot.value;
  if (payload.mode === "new" && !root) {
    worktreeDialogError.value = "Could not resolve repository root.";
    return;
  }

  worktreeDialogBusy.value = true;
  worktreeDialogError.value = null;
  const inherited = inheritTabGroupMembership(
    activeTerminalTab.value,
    terminalGroups.value,
  );
  const groupId = inherited.groupId;

  try {
    let cwd: string | undefined;
    if (payload.mode === "current") {
      cwd = activePane.value?.cwd;
      if (!cwd || cwd === "~") {
        worktreeDialogError.value = "Current terminal has no working directory.";
        return;
      }
    } else {
      const branchName = payload.worktreeName.trim() || defaultWorktreeName();
      const basePath =
        payload.basePath.trim() ||
        defaultWorktreeBasePath(root!, savedWorktreeBasePathForGroup(groupId));
      const targetPath = resolveWorktreeTargetPath(basePath, branchName);
      const worktree = await createGitWorktree(
        root!,
        targetPath,
        branchName,
        payload.startPoint,
      );
      cwd = worktree.path;
      if (basePath.replace(/\\/g, "/").includes("/.oterm")) {
        ensureOtermInGitignore(root!).catch(console.error);
      }
      await persistWorktreeBasePath(groupId, basePath);
      gitWorktrees.value = await listGitWorktrees(root!);
    }

    closeWorktreeDialog();
    openTerminalInWorktree(cwd, inherited.groupId, inherited.groupScope);
  } catch (err) {
    worktreeDialogError.value = formatGitOperationError(err);
  } finally {
    worktreeDialogBusy.value = false;
  }
}

function onSessionBootstrapping(paneId: string, sessionId: string) {
  if (!sessionId) return;
  setPaneBootstrappingSession(paneId, sessionId);
}

async function onSessionCreated(paneId: string, sessionId: string) {
  if (!sessionId) return;
  clearPaneBootstrappingSession(paneId);
  setPaneSession(paneId, sessionId);
  settleMcpPaneReady(paneId, true);
  const pane = findWorkspacePane(paneId);
  if (pane?.sshEndpointId) {
    clearPendingSshTerminalLaunch(paneId);
    return;
  }
  const command = pendingTerminalCommands.get(paneId);
  if (!command) return;
  pendingTerminalCommands.delete(paneId);
  try {
    const paneRef = terminalPaneRefs.get(paneId);
    let delivered = false;
    if (paneRef?.runProgrammaticCommand) {
      delivered = await paneRef.runProgrammaticCommand(command, "launcher");
    } else if (!pane?.activeAgentId) {
      await writeTerminal(sessionId, command);
      paneRef?.noteProgrammaticSubmit(command);
      delivered = true;
    }
    const ownsPendingLaunch = agentLaunchPendingPaneId.value === paneId;
    if (ownsPendingLaunch) {
      agentLaunchPending.value = false;
      agentLaunchPendingPaneId.value = null;
    }
    if (!delivered) {
      const livePane = findWorkspacePane(paneId);
      const retired =
        !livePane ||
        (livePane.sessionId !== undefined && livePane.sessionId !== sessionId);
      if (!retired) {
        const msg = "Failed to send launch command to terminal";
        if (ownsPendingLaunch) {
          agentLaunchError.value = msg;
        }
        pushAppToast(msg, "error");
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to send launch command to terminal";
    if (agentLaunchPendingPaneId.value === paneId) {
      agentLaunchPending.value = false;
      agentLaunchPendingPaneId.value = null;
      agentLaunchError.value = msg;
    }
    pushAppToast(msg, "error");
  }
}

function onSessionLaunchFailed(paneId: string, message: string) {
  const wasPendingMcp = pendingMcpPaneReady.has(paneId);
  settleMcpPaneReady(paneId, false);
  if (wasPendingMcp) return;
  if (agentLaunchPendingPaneId.value === paneId) {
    agentLaunchPending.value = false;
    agentLaunchPendingPaneId.value = null;
    agentLaunchError.value = message;
  }
  pushAppToast(`Session launch failed: ${message}`, "error");
}

function onSessionReleased(paneId: string) {
  settleMcpPaneReady(paneId, false);
  clearPaneBootstrappingSession(paneId);
  clearPaneSession(paneId);
  notificationGuard.clearPane(paneId);
}

function onSessionEnded(paneId: string) {
  const wasPendingMcp = pendingMcpPaneReady.has(paneId);
  settleMcpPaneReady(paneId, false);
  if (wasPendingMcp) return;
  notificationGuard.clearPane(paneId);
  if (agentLaunchPendingPaneId.value === paneId) {
    agentLaunchPending.value = false;
    agentLaunchPendingPaneId.value = null;
    if (!agentLaunchError.value) {
      agentLaunchError.value = "Session ended before agent command could complete";
    }
  }
  const tab = tabs.value.find((t) => isTerminalTab(t) && t.panes.some((p) => p.id === paneId));
  if (!tab || !isTerminalTab(tab)) {
    clearPaneSession(paneId);
    return;
  }
  if (closingTabIds.has(tab.id)) return;
  if (tab.panes.length > 1) {
    void mcpBridge
      .runWithMutationBarrier(() => {
        paneInitialSizes.delete(paneId);
        const liveTab = tabs.value.find(
          (t) => isTerminalTab(t) && t.id === tab.id && t.panes.some((p) => p.id === paneId),
        );
        if (!liveTab || !isTerminalTab(liveTab) || closingTabIds.has(liveTab.id)) {
          return false;
        }
        if (liveTab.panes.length > 1) {
          removePane(liveTab.id, paneId);
          return false;
        }
        return true;
      })
      .then((shouldClose) => {
        if (shouldClose) {
          void closeTab(tab.id);
        }
      });
    return;
  }
  void closeTab(tab.id);
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key === "Escape" && event.target instanceof Element &&
    event.target.closest("[data-review-comment-editor]")) return;
  if (isCommandPaletteShortcut(event)) {
    consumeAppShortcut(event);
    if (paletteOpen.value) closePalette();
    else openPalette();
    return;
  }
  if (isActionKeybind(event, "terminal-new")) {
    consumeAppShortcut(event);
    onAddTerminal(resolveDefaultShellId());
    return;
  }
  if (isActionKeybind(event, "terminal-new-ungrouped")) {
    consumeAppShortcut(event);
    onAddTerminal(resolveDefaultShellId(), null);
    return;
  }
  if (isActionKeybind(event, "terminal-reopen")) {
    consumeAppShortcut(event);
    reopenClosedSession();
    return;
  }
  if (isActionKeybind(event, "history-palette")) {
    consumeAppShortcut(event);
    if (paletteOpen.value) closePalette();
    openPalette({ initialQuery: "$" });
    return;
  }
  if (isActionKeybind(event, "toggle-sidebar")) {
    consumeAppShortcut(event);
    terminalSidebarOpen.value = !terminalSidebarOpen.value;
    return;
  }
  if (isActionKeybind(event, "toggle-tools")) {
    consumeAppShortcut(event);
    toolsOpen.value = !toolsOpen.value;
    return;
  }
  if (isActionKeybind(event, "toggle-source-control")) {
    consumeAppShortcut(event);
    toggleSourceControl();
    return;
  }
  if (isActionKeybind(event, "toggle-agent-ops")) {
    consumeAppShortcut(event);
    agentsViewOpen.value = !agentsViewOpen.value;
    return;
  }
  if (isActionKeybind(event, "split-horizontal")) {
    consumeAppShortcut(event);
    splitActiveTabHorizontal();
    return;
  }
  if (isActionKeybind(event, "close-tab")) {
    consumeAppShortcut(event);
    if (activeTabId.value) void closeTab(activeTabId.value);
    return;
  }
  if (isActionKeybind(event, "reload-window")) {
    consumeAppShortcut(event);
    mcpBridge.dispose();
    location.reload();
    return;
  }
  if (isTabCycleShortcut(event)) {
    const nextTabId = findNextCyclableTabId(
      tabs.value,
      activeTabId.value,
      event.shiftKey ? -1 : 1,
      collapsedGroupIds.value,
    );
    if (!nextTabId) return;
    consumeAppShortcut(event);
    selectTab(nextTabId);
    return;
  }
  if (event.key === "Escape" && paletteOpen.value) {
    consumeAppShortcut(event);
    closePalette();
    return;
  }
  if (event.key === "Escape" && agentsViewOpen.value) {
    consumeAppShortcut(event);
    agentsViewOpen.value = false;
    return;
  }
  if (event.key === "Escape" && toolWindowOpen.value) {
    consumeAppShortcut(event);
    dismissToolWindow();
    return;
  }
  if (event.key === "Escape" && sourceControlOpen.value) {
    const root = sourceControlShellRef.value;
    const active = document.activeElement;
    if (root && active instanceof Node && root.contains(active)) {
      consumeAppShortcut(event);
      if (sourceControlPanelRef.value?.diffExpanded || sourceControlPanelRef.value?.showDiffPane) {
        sourceControlPanelRef.value.closeDiffPane();
      } else {
        dismissSourceControl("escape");
      }
    }
  }
}

function shellLineEnding() {
  return "\r";
}

async function insertHistoryEntry(entry: string) {
  const pane = activePane.value;
  if (!pane?.sessionId) return;
  const paneRef = terminalPaneRefs.get(pane.id);
  if (paneRef?.runProgrammaticCommand) {
    const sent = await paneRef.runProgrammaticCommand(entry, "history");
    if (!sent) return;
    onCommandSubmitted(entry);
    return;
  }
  if (!pane.sshEndpointId && pane.activeAgentId) {
    return;
  }
  const payload = `${entry}${shellLineEnding()}`;
  if (pane.sshEndpointId) {
    await sshTerminalWrite(pane.sessionId, payload);
  } else {
    await writeTerminal(pane.sessionId, payload);
  }
  paneRef?.noteProgrammaticSubmit(entry);
  onCommandSubmitted(entry);
}

function onCommandSubmitted(command: string) {
  addEntry(command);
  void refreshGitViews();
}

function onAgentModeChanged(paneId: string, agentId: CliAgentId | null) {
  setPaneAgent(paneId, agentId);
}

function terminalTabForPane(paneId: string) {
  for (const tab of tabs.value) {
    if (!isTerminalTab(tab)) continue;
    if (tab.panes.some((pane) => pane.id === paneId)) return tab;
  }
  return null;
}

function isPaneCurrentlyVisible(paneId: string | null): boolean {
  if (!paneId) return false;
  const tab = terminalTabForPane(paneId);
  return isPaneTrulyVisible({
    paneActive: paneId === activePaneId.value,
    tabActive: Boolean(tab && tab.id === activeTabId.value),
    terminalSurfaceVisible: !agentsViewOpen.value && !toolWindowOpen.value,
    windowFocused: windowFocused.value,
    windowVisible: windowVisible.value,
  });
}

function markPaneSeenIfVisible(paneId: string | null) {
  if (!paneId || !isPaneCurrentlyVisible(paneId)) return;
  setPaneUnseenNotification(paneId, false);
  markPaneAgentStatusSeen(paneId);
  notificationGuard.clearPane(paneId);
}

watch(
  [activeTabId, activePaneId, agentsViewOpen, toolWindowOpen, windowFocused, windowVisible],
  () => {
    markPaneSeenIfVisible(activePaneId.value);
  },
);

function onAgentStatusChanged(paneId: string, update: AgentStatusUpdate) {
  const visible = isPaneCurrentlyVisible(paneId);
  const seen =
    update.status === "idle" && update.confirmedCompletion ? visible : true;
  setPaneAgentStatus(paneId, update.status, seen, {
    reason: update.reason,
    confirmedCompletion: update.confirmedCompletion,
    occurrenceId: update.occurrenceId,
  });
}

function onOscTitleChanged(paneId: string, title: string | null) {
  setPaneOscTitle(paneId, title);
}

function findTerminalPane(paneId: string) {
  for (const tab of tabs.value) {
    if (!isTerminalTab(tab)) continue;
    const pane = tab.panes.find((entry) => entry.id === paneId);
    if (pane) return pane;
  }
  return null;
}

function findTerminalPaneBySessionId(sessionId: string) {
  for (const tab of tabs.value) {
    if (!isTerminalTab(tab)) continue;
    const pane = tab.panes.find(
      (entry) =>
        entry.sessionId === sessionId || entry.bootstrappingSessionId === sessionId,
    );
    if (pane) return pane;
  }
  return null;
}

function onNotificationReceived(
  paneId: string,
  payload: TerminalNotificationPayload,
) {
  if (isPaneCurrentlyVisible(paneId)) return;

  const pane = findTerminalPane(paneId);
  const alreadyUnseen = pane?.hasUnseenNotification ?? false;
  setPaneUnseenNotification(paneId, true);

  if (!pane) return;
  if (
    shouldSuppressReadyNotification(paneId) &&
    (payload.kind === "ready" || payload.kind === "done" || payload.kind === "output")
  ) {
    return;
  }
  if (!notificationGuard.shouldDispatch({ paneId, alreadyUnseen, payload })) {
    return;
  }

  const shellLabel = shellLabelFor(shells.value, pane.shellId);
  void sendTerminalSystemNotification(
    buildTerminalNotificationContent(pane, shellLabel, payload),
  );
}

function onTerminalAgentChanged(sessionId: string, agentId: CliAgentId | null) {
  const pane = findTerminalPaneBySessionId(sessionId);
  if (pane) setPaneAgent(pane.id, agentId);
}

function onTerminalProcessChanged(
  sessionId: string,
  processName: string | null,
  command: string | null,
) {
  const pane = findTerminalPaneBySessionId(sessionId);
  if (pane) setPaneProcess(pane.id, processName, command);
}

async function openPathInTerminal(
  path: string,
  expectedOrigin?: {
    paneId: string;
    sessionId: string;
    shellId: string;
    sshEndpointId: string | null;
    roleIncarnation?: number;
  },
) {
  const pane = activePane.value;
  if (!pane?.sessionId) return;
  if (
    expectedOrigin &&
    (pane.id !== expectedOrigin.paneId ||
      pane.sessionId !== expectedOrigin.sessionId ||
      pane.shellId !== expectedOrigin.shellId ||
      (pane.sshEndpointId ?? null) !== expectedOrigin.sshEndpointId)
  ) {
    return;
  }
  const paneRef = terminalPaneRefs.get(pane.id);
  if (
    expectedOrigin?.roleIncarnation !== undefined &&
    paneRef?.getRoleIncarnation?.() !== expectedOrigin.roleIncarnation
  ) {
    return;
  }
  if (pane.activeAgentId || paneRef?.isAgentComposerOpen?.()) {
    return;
  }
  const command = buildTerminalCdCommand(path, pane.shellId);
  if (!command) return;
  const payload = `${command}${shellLineEnding()}`;
  if (pane.sshEndpointId) {
    await sshTerminalWrite(pane.sessionId, payload);
  } else {
    await writeTerminal(pane.sessionId, payload);
  }
}

async function onSwitchBranch(
  branch: string,
  isRemote: boolean,
  repoRootOverride?: string,
) {
  if (gitBranchSwitchBusy.value) return;
  const repoRoot = repoRootOverride ?? sourceControlStatus.value.repoRoot;
  if (!repoRoot) return;

  // Capture immutable originating pane/session/shell/endpoint scalars before any async Git work
  // so tab switches, session replacements, or SSH/agent changes never misroute a deferred cd+CR.
  const initialPane = activePane.value;
  const originCwd = initialPane?.cwd;
  const originTarget = initialPane?.sessionId
    ? {
        paneId: initialPane.id,
        sessionId: initialPane.sessionId,
        shellId: initialPane.shellId,
        sshEndpointId: initialPane.sshEndpointId ?? null,
        roleIncarnation: terminalPaneRefs.get(initialPane.id)?.getRoleIncarnation?.(),
      }
    : null;
  const originHadAgentOrComposer = Boolean(
    initialPane &&
      (initialPane.activeAgentId ||
        terminalPaneRefs.get(initialPane.id)?.isAgentComposerOpen?.()),
  );

  gitBranchSwitchBusy.value = true;
  try {
    await runGitAction(async () => {
      await switchGitBranch({
        repoRoot,
        branch,
        isRemote,
        currentBranch: sourceControlStatus.value.branch,
        activeCwd: originCwd,
        cdToPath: async (targetPath: string) => {
          if (!originTarget || originHadAgentOrComposer) return;
          await openPathInTerminal(targetPath, originTarget);
        },
      });
    });
    await refreshGitViews();
  } catch (err) {
    notifyGitError(err);
    throw err;
  } finally {
    gitBranchSwitchBusy.value = false;
  }
}

function cdFromExplorer(path: string, isDir: boolean) {
  const pane = activePane.value;
  if (!pane) return;

  const paneRef = terminalPaneRefs.get(pane.id);
  const isAgentActive = pane.activeAgentId || (paneRef && paneRef.isAgentComposerOpen());

  if (isAgentActive && paneRef) {
    void paneRef.insertText(path);
    return;
  }

  if (isDir) {
    void openPathInTerminal(path);
    return;
  }

  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  parts.pop();
  const parent = parts.join("\\") || path;
  void openPathInTerminal(parent);
}

async function refitTerminals() {
  await nextTick();
  window.dispatchEvent(new Event("resize"));
}

let unlistenTerminalAgentChanged: (() => void) | null = null;
let unlistenTerminalProcessChanged: (() => void) | null = null;
let unlistenWindowFocusChanged: UnlistenFn | null = null;
let unlistenAgentProviderEvent: UnlistenFn | null = null;
let appUnmounted = false;

function onWindowFocus() {
  windowFocused.value = true;
  windowVisible.value =
    typeof document !== "undefined" ? document.visibilityState !== "hidden" : true;
  markPaneSeenIfVisible(activePaneId.value);
}

function onWindowBlur() {
  windowFocused.value = false;
}

function onDocumentVisibilityChange() {
  windowVisible.value = document.visibilityState !== "hidden";
  if (windowVisible.value && windowFocused.value) {
    markPaneSeenIfVisible(activePaneId.value);
  }
}

function onWindowPageHide() {
  mcpBridge.dispose();
}

onMounted(() => {
  appUnmounted = false;
  sidebarWidthPx.value = loadSidebarWidth();
  void bootstrap();
  void mcpBridge.start();
  void getVersion().then((version) => {
    appVersion.value = version;
  }).catch((err) => {
    console.error("Failed to load app version:", err);
  });
  void runStartupUpdateCheck();
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("pagehide", onWindowPageHide);
  document.addEventListener("visibilitychange", onDocumentVisibilityChange);
  if (isTauri()) {
    const currentWin = getCurrentWindow();
    void currentWin.isFocused().then((focused) => {
      if (!appUnmounted) windowFocused.value = focused;
    }).catch(() => {});
    void currentWin.isMinimized().then((minimized) => {
      if (!appUnmounted && minimized) windowVisible.value = false;
    }).catch(() => {});
    void currentWin.onFocusChanged(({ payload: focused }) => {
      if (focused) onWindowFocus();
      else onWindowBlur();
    }).then((unlisten) => {
      if (appUnmounted) unlisten();
      else unlistenWindowFocusChanged = unlisten;
    }).catch(() => {});
    void getCurrentWebviewWindow()
      .listen<unknown>(
        "terminal-agent-provider-event",
        (event) => {
          const payload = parseTerminalAgentProviderEvent(event.payload);
          if (!payload) return;
          const pane = findTerminalPaneBySessionId(payload.sessionId);
          if (!pane) return;
          terminalPaneRefs.get(pane.id)?.applyAgentProviderEvent(payload);
        },
      )
      .then((unlisten) => {
        if (appUnmounted) unlisten();
        else unlistenAgentProviderEvent = unlisten;
      })
      .catch(() => {});
  }
  void listenTerminalAgentChanged((event) => {
    onTerminalAgentChanged(
      event.sessionId,
      event.agentId as CliAgentId | null,
    );
  }).then((unlisten) => {
    if (appUnmounted) unlisten();
    else unlistenTerminalAgentChanged = unlisten;
  });
  void listenTerminalProcessChanged((event) => {
    onTerminalProcessChanged(
      event.sessionId,
      event.processName,
      event.command,
    );
  }).then((unlisten) => {
    if (appUnmounted) unlisten();
    else unlistenTerminalProcessChanged = unlisten;
  });
});

watch(
  [terminalSidebarOpen, toolsOpen, sourceControlOpen, sourceControlWidth, sourceControlResizing],
  () => {
    if (sourceControlResizing.value) return;
    void refitTerminals();
  },
);

onUnmounted(() => {
  worktreeListGeneration += 1;
  worktreeListRefresh.dispose();
  appUnmounted = true;
  registerTerminalMcpSync(null);
  registerTerminalMcpAllowControlSync(null);
  for (const paneId of [...pendingMcpPaneReady.keys()]) {
    settleMcpPaneReady(paneId, false);
  }
  paneInitialSizes.clear();
  mcpBridge.dispose();
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("focus", onWindowFocus);
  window.removeEventListener("blur", onWindowBlur);
  window.removeEventListener("pagehide", onWindowPageHide);
  document.removeEventListener("visibilitychange", onDocumentVisibilityChange);
  window.clearTimeout(promptGitRefreshTimer);
  unlistenWindowFocusChanged?.();
  unlistenAgentProviderEvent?.();
  unlistenTerminalAgentChanged?.();
  unlistenTerminalProcessChanged?.();
});
</script>

<template>
  <div class="oterm-app relative flex h-full flex-col overflow-hidden">
    <TooltipLayer />
    <AppToastLayer />
    <CommandPalette
      :open="paletteOpen"
      :query="paletteQuery"
      :items="paletteFiltered"
      :active-index="paletteActiveIndex"
      @update:query="(v) => (paletteQuery = v)"
      @close="closePalette"
      @select="runPaletteItem"
      @move-active="movePaletteActive"
      @set-active="setPaletteActiveIndex"
    />
    <TitleBar
      :source-control-open="sourceControlOpen"
      :git-status="gitBadgeStatus"
      :git-branches="gitBranches"
      :git-busy="sourceControlBusy || gitBranchSwitchBusy"
      :git-worktree-hint="gitWorktreeHint"
      :can-open-git-features="canOpenGitFeatures"
      :app-version="appVersion"
      :sidebar-width-px="sidebarWidthPx"
      :pane="activePane"
      :shells="shells"
      :tab-title="activeTerminalTab?.title"
      @toggle-tools="toolsOpen = !toolsOpen"
      @toggle-source-control="toggleSourceControl"
      @switch-branch="onSwitchBranch"
      @open-ssh-sftp="openSshSftp"
      @open-docker-manager="openDockerManager"
      @open-process-manager="openProcessManager"
      @open-pull-requests="openPullRequests"
      @open-issues="openIssues"
      @open-branch-manager="openBranchManager"
      @open-settings="openSettings"
    />

    <div class="flex min-h-0 flex-1 overflow-hidden">
      <SidebarRail
        v-if="terminalSidebarOpen && !agentsViewOpen"
        :tabs="tabs"
        :terminal-groups="terminalGroups"
        :collapsed-group-ids="collapsedGroupIds"
        :active-tab-id="activeTabId"
        :active-pane-id="activePaneId"
        :shells="shells"
        :default-shell-id="defaultShellId"
        :can-reopen-closed="canReopenClosed"
        :width-px="sidebarWidthPx"
        @select="selectTerminal"
        @close="closeTab"
        @close-many="closeTabs"
        @add="onAddTerminal"
        @split="splitActiveTabHorizontal"
        @reopen-closed="reopenClosedSession"
        @set-default-shell="setDefaultShell"
        @rename-tab="setTabTitle"
        @move-tab="moveTab"
        @reorder-tab="onReorderTerminalTab"
        @color-change="setTabColor"
        @save-profile="onSaveProfile"
        @create-group="onCreateGroup"
        @rename-group="onRenameGroup"
        @delete-group="onRequestDeleteGroup"
        @group-color-change="setGroupColor"
        @toggle-group-collapsed="toggleGroupCollapsed"
        @move-tab-to-group="onMoveTabToGroup"
        @new-group-and-move="onNewGroupAndMove"
        :git-refresh-token="gitRefreshToken"
        :git-explicit-refresh-token="gitExplicitRefreshToken"
        :git-polling-enabled="gitPollingEnabled"
        :active-pane-git="activePaneGit"
        :worktree-available="worktreeLauncherAvailable"
        :mcp-enabled="terminalMcpEnabled"
        @open-worktree-manager="openWorktreeManager"
      />

      <div
        v-if="terminalSidebarOpen && !agentsViewOpen"
        class="no-drag relative z-20 w-[1px] shrink-0 cursor-col-resize bg-[var(--oterm-border)] hover:bg-[var(--oterm-accent)]/40 transition-colors"
        :class="sidebarResizing ? 'bg-[var(--oterm-accent)]' : ''"
        title="Drag to resize sidebar"
        @pointerdown="onSidebarResizePointerDown"
      >
        <div class="absolute -inset-x-1.5 top-0 bottom-0 z-30 cursor-col-resize" />
      </div>

      <ToolsPanel
        v-if="toolsOpen"
        :root-path="projectRoot"
        @navigate="cdFromExplorer"
      />

      <div
        class="relative flex min-w-0 flex-1 flex-col"
        :class="toolsOpen ? 'border-l border-[var(--oterm-border)]' : ''"
      >
        <main class="relative flex min-h-0 flex-1 flex-col">
          <AgentsView
            v-if="agentsViewOpen"
            :tabs="tabs"
            :active="agentsViewOpen"
            :default-shell-id="resolveDefaultShellId()"
            :launch-pending="agentLaunchPending"
            :launch-error="agentLaunchError"
            @close="agentsViewOpen = false"
            @launch-agent="launchAgent"
            @select-tab="selectTab"
            @select-pane="selectTerminal"
          />
          <div
            v-else-if="toolWindowOpen"
            class="flex min-h-0 flex-1 flex-col bg-[var(--oterm-bg)]"
          >
            <DockerManagerView
              v-if="toolWindow.openId === 'docker'"
              class="flex min-h-0 flex-1"
              :active="true"
              @close="dismissToolWindow"
              @open-container-logs="openDockerContainerTerminal($event, 'logs')"
              @open-container-shell="openDockerContainerTerminal($event, 'shell')"
            />
            <ProcessManagerView
              v-else-if="toolWindow.openId === 'process'"
              class="flex min-h-0 flex-1"
              :active="true"
              @close="dismissToolWindow"
            />
            <SshSftpManagerView
              v-else-if="toolWindow.openId === 'sshSftp'"
              class="flex min-h-0 flex-1"
              @close="dismissToolWindow"
              @open-ssh-terminal="openSshTerminal"
            />
            <SettingsView
              v-else-if="toolWindow.openId === 'settings'"
              v-model:section="settingsSectionTarget"
              class="flex min-h-0 flex-1"
              @close="dismissToolWindow"
            />
            <PullRequestsView
              v-else-if="toolWindow.openId === 'pullRequests' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              @refresh-git="refreshGitViews"
              @close="dismissToolWindow"
            />
            <BranchManagerView
              v-else-if="toolWindow.openId === 'branchManager' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              :switch-branch="onSwitchBranch"
              @refresh-git="refreshGitViews"
              @close="dismissToolWindow"
            />
            <WorktreeManagerView
              v-else-if="toolWindow.openId === 'worktreeManager' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              @close="dismissToolWindow"
              @create-worktree="openWorktreeDialog"
              @open-terminal="openWorktreeTerminal"
            />
            <IssuesView
              v-else-if="toolWindow.openId === 'issues' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              @refresh-git="refreshGitViews"
              @close="dismissToolWindow"
            />
            <RebaseBuilder
              v-else-if="toolWindow.openId === 'rebase' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              @close="dismissToolWindow"
            />
            <MergeConflictViewer
              v-else-if="toolWindow.openId === 'merge' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              @close="dismissToolWindow"
            />
            <StashManager
              v-else-if="toolWindow.openId === 'stash' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              @close="dismissToolWindow"
            />
            <AiPreflight
              v-else-if="toolWindow.openId === 'aiPreflight' && toolWindowRepoRoot"
              class="flex min-h-0 flex-1"
              :repo-root="toolWindowRepoRoot"
              :active="true"
              @close="dismissToolWindow"
            />
          </div>
          <div
            v-show="!agentsViewOpen && !toolWindowOpen"
            class="flex min-h-0 flex-1 flex-col"
          >
            <template v-for="tab in tabs" :key="tab.id">
              <section
                v-if="tab.kind === 'terminal' && mountedTerminalTabIds.has(tab.id)"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1 divide-[var(--oterm-border)]"
                :class="tab.split === 'horizontal' ? 'flex-row divide-x' : 'flex-col divide-y'"
                :data-split="tab.split"
                style="margin-left: -3px;"
              >
                <TerminalPane
                  v-for="pane in tab.panes"
                  :key="pane.id"
                  :ref="bindTerminalPaneRef(pane.id)"
                  :pane-id="pane.id"
                  :session-id="pane.sessionId"
                  :shell-id="pane.shellId"
                  :initial-cwd="pane.cwd"
                  :initial-cols="paneInitialSizes.get(pane.id)?.cols"
                  :initial-rows="paneInitialSizes.get(pane.id)?.rows"
                  :active="pane.id === activePaneId && !agentsViewOpen && !toolWindowOpen"
                  :tab-active="tab.id === activeTabId && !agentsViewOpen && !toolWindowOpen"
                  :window-focused="windowFocused"
                  :window-visible="windowVisible"
                  :active-agent-id="pane.activeAgentId"
                  :source-control-agent-target="sourceControlAgentTarget?.paneId === pane.id ? sourceControlAgentTarget : null"
                  :theme-id="terminalPaneThemes[pane.id] ?? null"
                  :ssh-endpoint-id="pane.sshEndpointId"
                  @session-created="onSessionCreated"
                  @session-launch-failed="onSessionLaunchFailed"
                  @session-bootstrapping="onSessionBootstrapping"
                  @session-ended="onSessionEnded"
                  @session-released="onSessionReleased"
                  @cwd-changed="setPaneCwd"
                  @prompt-ready="onPromptReady"
                  @command-submitted="onCommandSubmitted"
                  @agent-mode-changed="onAgentModeChanged"
                  @agent-status-changed="onAgentStatusChanged"
                  @osc-title-changed="onOscTitleChanged"
                  @notification-received="onNotificationReceived"
                  @composer-open-changed="onComposerOpenChanged"
                  @focus-pane="focusTerminalPane(pane.id)"
                />
              </section>
              <PullRequestsView
                v-else-if="tab.kind === 'pullRequests'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @refresh-git="refreshGitViews"
                @close="closeTab(tab.id)"
              />
              <BranchManagerView
                v-else-if="tab.kind === 'branchManager'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                :switch-branch="onSwitchBranch"
                @refresh-git="refreshGitViews"
                @close="closeTab(tab.id)"
              />
              <WorktreeManagerView
                v-else-if="tab.kind === 'worktreeManager'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
                @create-worktree="openWorktreeDialog"
                @open-terminal="openWorktreeTerminal"
              />
              <IssuesView
                v-else-if="tab.kind === 'issues'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @refresh-git="refreshGitViews"
                @close="closeTab(tab.id)"
              />
              <RebaseBuilder
                v-else-if="tab.kind === 'rebase'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
              />
              <MergeConflictViewer
                v-else-if="tab.kind === 'merge'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
              />
              <StashManager
                v-else-if="tab.kind === 'stash'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
              />
              <AiPreflight
                v-else-if="tab.kind === 'aiPreflight'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :repo-root="tab.repoRoot"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
              />
              <DockerManagerView
                v-else-if="tab.kind === 'docker'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
                @open-container-logs="openDockerContainerTerminal($event, 'logs')"
                @open-container-shell="openDockerContainerTerminal($event, 'shell')"
              />
              <ProcessManagerView
                v-else-if="tab.kind === 'processManager'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                :active="tab.id === activeTabId"
                @close="closeTab(tab.id)"
              />
              <SshSftpManagerView
                v-else-if="tab.kind === 'sshSftp'"
                v-show="tab.id === activeTabId"
                class="flex min-h-0 flex-1"
                @close="closeTab(tab.id)"
                @open-ssh-terminal="openSshTerminal"
              />
              <SettingsView
                v-else-if="tab.kind === 'settings'"
                v-show="tab.id === activeTabId"
                v-model:section="settingsSectionTarget"
                class="flex min-h-0 flex-1"
                @close="closeTab(tab.id)"
              />
            </template>
          </div>
        </main>

        <StatusBar
          :pane="activePane"
          :shells="shells"
          :git-status="gitBadgeStatus"
          :terminal-sidebar-open="terminalSidebarOpen"
          :tools-open="toolsOpen"
          :source-control-open="sourceControlOpen"
          :active-pr="activePr"
          :pr-loading="activePrLoading"
          :agent-composer-open="activeAgentComposerOpen"
          :agents-view-open="agentsViewOpen"
          @toggle-terminal-sidebar="terminalSidebarOpen = !terminalSidebarOpen"
          @toggle-tools="toolsOpen = !toolsOpen"
          @toggle-source-control="toggleSourceControl"
          @toggle-agent-composer="toggleActiveAgentComposer"
          @toggle-agents-view="agentsViewOpen = !agentsViewOpen"
          @open-pull-requests="openPullRequests"
        />
      </div>

      <div
        v-if="sourceControlOpen"
        class="no-drag relative w-[1px] shrink-0 cursor-col-resize bg-[var(--oterm-border)] hover:bg-[var(--oterm-accent)]/40 transition-colors"
        :class="sourceControlResizing ? 'bg-[var(--oterm-accent)]' : ''"
        style="z-index: 35 !important;"
        title="Drag to resize"
        @pointerdown="onResizeHandlePointerDown"
      >
        <div class="absolute -inset-x-1.5 top-0 bottom-0 z-40 cursor-col-resize" />
      </div>

      <div
        v-if="sourceControlOpen"
        ref="sourceControlShellRef"
        class="flex shrink-0 flex-col overflow-hidden"
        :style="{ width: `${sourceControlWidth}px` }"
        tabindex="-1"
      >
        <div
          v-if="createPrBannerVisible"
          class="flex shrink-0 items-start gap-2 border-b border-[var(--oterm-border)] bg-[var(--oterm-accent)]/10 px-3 py-2"
        >
          <p class="min-w-0 flex-1 text-xs leading-relaxed text-[var(--oterm-text)]">
            Branch pushed. Create a pull request for
            <span class="font-medium">{{ createPrHead || sourceControlStatus.branch }}</span>?
          </p>
          <button
            type="button"
            class="shrink-0 rounded px-2 py-0.5 text-xs font-medium text-[var(--oterm-accent)] transition hover:bg-white/5"
            @click="openCreatePrDialog"
          >
            Create PR
          </button>
          <button
            type="button"
            class="shrink-0 rounded p-0.5 text-[var(--oterm-muted)] transition hover:bg-white/5 hover:text-[var(--oterm-text)]"
            title="Dismiss"
            aria-label="Dismiss"
            @click="dismissCreatePrBanner"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor">
              <path d="M3 3l8 8M11 3L3 11" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <div class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <SourceControlPanel
          ref="sourceControlPanelRef"
          :sidebar-offset="sidebarOffset"
          :scope-key="sourceControlScopeKey"
          :agent-name="sourceControlAgentName"
          :agent-handoff-busy="agentHandoffBusy"
          :status="sourceControlStatus"
          :history="gitHistory"
          :loading="sourceControlLoading"
          :busy="sourceControlBusy"
          :operation="sourceControlOperation"
          :operation-label="sourceControlOperationLabel"
          :panel-width="sourceControlWidth"
          :file-list-width="sourceControlFileListWidth"
          :on-file-list-resize-pointer-down="onFileListResizePointerDown"
          :graph-refresh-token="gitGraphRefreshToken"
          @refresh="() => runGitAction(refreshSourceControl)"
          @agent-request="onSourceControlAgentRequest"
          @stage="(paths) => runGitAction(() => stageGitPaths(paths))"
          @unstage="(paths) => runGitAction(() => unstageGitPaths(paths))"
          @revert="(paths, untracked) => runGitAction(() => revertGitPaths(paths, untracked))"
          @revert-all="() => runGitAction(revertAllGitChanges)"
          @commit="onCommitGit"
          @fetch="() => runGitActionWithFeedback(fetchGitRepo)"
          @pull="() => runGitActionWithFeedback(pullGitRepo)"
          @push="onPushGit"
          @sync="onSyncGit"
          @revert-hunk="(path, patch, staged) => runGitHunkAction(() => revertGitHunk(path, patch, staged))"
          @stage-hunk="(path, patch) => runGitHunkAction(() => stageGitHunk(path, patch))"
          @unstage-hunk="(path, patch) => runGitHunkAction(() => unstageGitHunk(path, patch))"
          @diff-expanded-change="onDiffExpandedChange"
          @open-rebase="openRebase"
          @open-merge="openMerge"
          @open-stash="openStash"
          @open-ai-preflight="openAiPreflight"
        />
        </div>
      </div>
    </div>

    <SshSecretPrompt
      v-if="sshSecretOpen"
      :title="sshSecretTitle"
      :label="sshSecretLabel"
      :model-value="sshSecretValue"
      :save-password="sshSecretSave"
      :show-save-password="sshSecretShowSave"
      :save-checkbox-label="sshSecretSaveLabel"
      @update:model-value="sshSecretValue = $event"
      @update:save-password="sshSecretSave = $event"
      @submit="submitSshSecret"
      @cancel="cancelSshSecret"
    />
    <ConfirmDialog
      :open="sshConfirmOpen"
      :title="sshConfirmTitle"
      :message="sshConfirmMessage"
      :confirm-label="sshConfirmLabel"
      @confirm="resolveSshConfirm(true)"
      @cancel="resolveSshConfirm(false)"
    />
    <ConfirmDialog
      :open="deleteGroupConfirmOpen"
      :title="deleteGroupConfirmTitle"
      :message="deleteGroupConfirmMessage"
      confirm-label="Delete group & ungroup"
      dangerous
      @confirm="confirmDeleteGroup"
      @cancel="cancelDeleteGroup"
    />
    <PushDefaultBranchDialog
      v-if="pushDefaultBranchDialogOpen"
      :open="pushDefaultBranchDialogOpen"
      :branch="pushDefaultBranchBranchName"
      @createBranch="handlePushDefaultBranchDecision('createBranch')"
      @pushAnyway="handlePushDefaultBranchDecision('pushAnyway')"
      @cancel="handlePushDefaultBranchDecision('cancel')"
    />
    <CreatePullRequestDialog
      v-if="createPrOpen"
      :open="createPrOpen"
      :branches="gitBranches"
      :title="createPrTitle"
      :body="createPrBody"
      :base="createPrBase"
      :head="createPrHead"
      :draft="createPrDraft"
      :busy="createPrBusy"
      :error="createPrError"
      @update:title="createPrTitle = $event"
      @update:body="createPrBody = $event"
      @update:base="createPrBase = $event"
      @update:head="createPrHead = $event"
      @update:draft="createPrDraft = $event"
      @confirm="submitCreatePr"
      @cancel="closeCreatePrDialog"
    />
    <AgentWorktreeLaunchDialog
      v-if="worktreeDialogOpen"
      :open="worktreeDialogOpen"
      :repo-root="worktreeRepoRoot ?? gitRepoRoot ?? ''"
      :current-branch="sourceControlStatus.branch"
      :branches="worktreeBranchRefs"
      :default-worktree-name="defaultWorktreeName()"
      :saved-base-path="savedWorktreeBasePathForGroup(activeTerminalTab?.groupId)"
      :busy="worktreeDialogBusy"
      :error="worktreeDialogError"
      @confirm="confirmWorktreeLaunch"
      @cancel="closeWorktreeDialog"
    />
  </div>
</template>
