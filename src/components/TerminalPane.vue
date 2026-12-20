<script setup lang="ts">
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openUrl } from "../lib/secureOpenUrl";
import { formatTerminalDroppedPaths } from "../lib/shellQuote";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { captureTerminalOutput } from "../lib/terminalSyncApi";
import { sendTerminalAgentPrompt } from "../lib/terminalAgentSend";
import { getAgentComposerDraft } from "../lib/agentComposerDrafts";
import { sameSourceControlAgentTarget, type SourceControlAgentTarget } from "../lib/sourceControlAgent";
import { TERMINAL_FONT_FAMILY, TERMINAL_FONT_SIZE } from "../lib/terminalFont";
import { resolveTerminalTheme } from "../lib/terminalThemes";
import { TerminalBlockRenderer } from "../lib/terminalBlockRenderer";
import {
  applyTerminalThemeCssVars,
  useTerminalAppearanceSettings,
} from "../lib/terminalAppearanceSettings";
import {
  commandHasAgentPromptArg,
  detectCliAgent,
  isAgentExitCommand,
  readAgyLaunchLiteral,
  type CliAgentId,
} from "../lib/terminalAgentMode";
import {
  agentLaunchPromptClearSuppressUntil,
  applyAgentExitHandshakeFromOutput,
  createArmedExitMarkerTracker,
  resolveCleanExitForTurnTracker,
  type AgentExitDisposition,
} from "../lib/terminalAgentExitHandshake";
import { fetchTerminalAutocompleteSuggestion } from "../lib/terminalAutocompleteApi";
import {
  useTerminalAutocompleteSettings,
} from "../lib/terminalAutocompleteSettings";
import {
  applyTerminalInputDraft,
  getTerminalSubmitBoundaries,
  mayEditAgentDraft,
  isRecordableCommand,
  normalizeSubmittedCommand,
  type TerminalDraftCursorState,
  type TerminalDraftOpaqueEvent,
} from "../lib/terminalInputDraft";
import {
  createGenerationInputQueue,
  type GenerationInputSlot,
} from "../lib/terminalInputQueue";
import {
  inspectOpaqueAgentComposerDetail,
  inspectOpaqueAgentComposerInput,
  resolveTerminalAutocompleteInput,
  resolveTerminalDraftInput,
  readTerminalCurrentInput,
  waitForObservedCodexPayloadEcho,
  type OpaqueAgentComposerInputKind,
} from "../lib/terminalCurrentInput";
import {
  appendPromptScanBuffer,
  isPlausiblePromptCwd,
  looksLikeTuiTransition,
} from "../lib/terminalPrompt";
import {
  findTerminalLinkAtMouseEvent,
  isHttpUrl,
  pathMatchToLinkRange,
  scanLineForTerminalLinks,
} from "../lib/terminalPaths";
import {
  resolveTerminalLinkCtrlClickAction,
  shouldEnableTerminalPathInteractions,
} from "../lib/terminalLinkInteraction";
import { isDictationShortcut } from "../lib/appKeyboardShortcuts";
import { isActionKeybind } from "../lib/keybindSettings";
import {
  getCtrlBackspaceWordDeletePayload,
  getCtrlDEofPayload,
  getMultilineEnterPayload,
  resolveCtrlDTerminalPayload,
  shouldForwardPtyKeyOverride,
} from "../lib/terminalMultilineEnter";
import { parseSshConnectError } from "../lib/sshSftpApi";
import {
  clearPendingSshTerminalLaunch,
  peekPendingSshTerminalLaunch,
} from "../lib/sshTerminalLaunch";
import {
  attachSshTerminalOutput,
  sshTerminalKill,
  sshTerminalResize,
  sshTerminalSpawn,
  sshTerminalWrite,
} from "../lib/sshTerminalApi";
import { acceptTerminalSpawn, createTerminalSessionLifecycle } from "../lib/terminalSessionLifecycle";
import { pushAppToast } from "../lib/appToast";
import {
  clipboardHasPasteableImage,
  readNativeClipboardImagePath,
  readClipboardText,
  saveGeminiClipboardImage,
  writeClipboardText,
} from "../lib/clipboard";
import {
  isMediaAttachmentPath,
  readClipboardImagePaths,
} from "../lib/agentComposerAttachments";
import {
  insertAgentPromptText,
  sanitizeComposerText,
  submitAgentComposerText,
  submitTerminalComposerText,
} from "../lib/agentComposerSubmit";
import {
  attachTerminalOutput,
  killTerminal,
  queryTerminalActiveAgent,
  resizeTerminal,
  spawnTerminal,
  writeTerminal,
} from "../lib/terminalApi";
import {
  createExplicitSignalCoalescer,
  isPaneTrulyVisible,
  shouldMarkUnseenFromActionableAgent,
  shouldMarkUnseenFromExplicitSignal,
  shouldMarkUnseenFromOutput,
  shouldMarkUnseenFromPrompt,
  type TerminalNotificationPayload,
} from "../lib/terminalNotification";
import {
  clearAgentLifecycleDedupe,
  notifyAgentEnded,
  shouldTreatAgentPollClearAsCrash,
} from "../lib/agentLifecycle";
import {
  planShellCommandExitMarker,
  planTypedEnterExitMarker,
  processAgentExitMarkerChunk,
} from "../lib/terminalAgentExitMarker";
import {
  parseDetectedCliAgentId,
  reconcileActiveAgentId,
} from "../lib/terminalAgentReconcile";
import { shouldShowScrollToBottom } from "../lib/terminalScroll";
import type { AgentStatusUpdate } from "../lib/agentStatus";
import {
  classifyLiveBottomWidget,
  classifyTerminalInputSubmit,
  createAgentTurnTracker,
  type AgySubmissionCommit,
  type AgentProviderEvent,
  type AgentTurnTransition,
} from "../lib/agentTurnTracker";
import { prepareLiveScreenAnalysis } from "../lib/agentBottomWidgetClassifier";
import {
  createOsc99Assembler,
  parseOsc777Payload,
  parseOsc9Payload,
} from "../lib/terminalOscParser";
import {
  captureXtermLiveBottomScreen,
  captureXtermViewport,
  type ViewportCaptureResult,
} from "../lib/terminalScreenCapture";
import {
  isValidPtySize,
  isWindowsConPtySession,
  MOUNT_CONTAINER_WAIT_MAX_FRAMES,
  PTY_LAYOUT_WAIT_MAX_FRAMES,
  shouldBlockBootstrap,
  shouldForwardPtyResize,
} from "../lib/terminalResize";
import {
  areTerminalEventListenersReady,
  shouldBootstrapTerminalAfterListenerSetup,
} from "../lib/terminalBootstrap";
import type { TerminalMcpControlKey } from "../lib/terminalMcpApi";
import type { TerminalMcpPaneWriteInput } from "../lib/terminalMcpBridge";
import type { TerminalExitEvent, TerminalOutputEvent } from "../types/terminal";
import {
  isTerminalAutocompleteConfigured,
  type TerminalCommandExchange,
} from "../types/terminalAutocomplete";
import "@xterm/xterm/css/xterm.css";
import AgentComposer from "./AgentComposer.vue";
import TerminalPathContextMenu from "./TerminalPathContextMenu.vue";
import type { IDisposable } from "@xterm/xterm";

const { settings: autocompleteSettings } = useTerminalAutocompleteSettings();
const { state: appearanceState } = useTerminalAppearanceSettings();

const props = defineProps<{
  paneId: string;
  sessionId: string | null;
  shellId: string;
  initialCwd: string;
  initialCols?: number;
  initialRows?: number;
  active: boolean;
  tabActive: boolean;
  windowFocused?: boolean;
  windowVisible?: boolean;
  activeAgentId?: CliAgentId | null;
  themeId?: string | null;
  sshEndpointId?: string | null;
  sourceControlAgentTarget?: SourceControlAgentTarget | null;
}>();

const isSshSession = computed(() => Boolean(props.sshEndpointId));

async function writeSession(sessionId: string, data: string) {
  if (!sessionLifecycle.canSend(sessionId, bootstrapGeneration)) return;
  cancelPromptKick();
  if (isSshSession.value) return sshTerminalWrite(sessionId, data);
  return writeTerminal(sessionId, data);
}

async function resizeSession(sessionId: string, cols: number, rows: number) {
  if (isSshSession.value) return sshTerminalResize(sessionId, cols, rows);
  return resizeTerminal(sessionId, cols, rows);
}

async function killBackendSession(sessionId: string) {
  if (isSshSession.value) return sshTerminalKill(sessionId);
  return killTerminal(sessionId);
}

function resolveSessionIdToKill(): string | null {
  return (
    backendSessionId.value ??
    localSessionId.value ??
    bootstrappingSessionId ??
    props.sessionId
  );
}

const intentionallyKilledSessions = new Set<string>();

async function killBootstrapSession(sessionId: string) {
  intentionallyKilledSessions.add(sessionId);
  try {
    await killBackendSession(sessionId);
  } catch {
    intentionallyKilledSessions.delete(sessionId);
  }
}

const SESSION_KILL_TIMEOUT_MS = 3000;

async function killBackendSessionIfPresent(sessionId: string | null) {
  if (!sessionId) return;
  await Promise.race([
    (async () => {
      try {
        await killBackendSession(sessionId);
      } catch {
        // Session may already be gone.
      }
      if (backendSessionId.value === sessionId) {
        backendSessionId.value = null;
      }
    })(),
    new Promise<void>((resolve) => window.setTimeout(resolve, SESSION_KILL_TIMEOUT_MS)),
  ]);
}

let lastSyncedPtySize: { sessionId: string; cols: number; rows: number } | null = null;

function clearShortcutPasteGesture() {
  consumeTerminalPaste = false;
  (forwardTerminalInput as typeof forwardTerminalInput & {
    _shortcutPasteGesture?: { token: number; generation: number; sessionId: string | null } | null;
  })._shortcutPasteGesture = null;
}

function bindSessionId(sessionId: string, syncedSize?: { cols: number; rows: number }) {
  localSessionId.value = sessionId;
  backendSessionId.value = sessionId;
  bootstrappingSessionId = null;
  bootstrapAwaitingLayout = false;
  launchError.value = null;
  sessionEndedLocally.value = false;
  hasReceivedTerminalOutput = false;
  lastSyncedPtySize = syncedSize ? { sessionId, ...syncedSize } : null;
  clearShortcutPasteGesture();
  clearDraftState();
  const draftHost = rememberDraftInput as DraftInputHost;
  draftHost._pendingBufferTransition = null;
  draftHost._altReturnAmbiguous = null;
  draftHost._altReturnVerifySeq = (draftHost._altReturnVerifySeq ?? 0) + 1;
  clearPendingAgentExitMarker();
  clearAgentExitTracking();
  osc99Assembler.reset();
  explicitSignalCoalescer.cancelAll();
  applyTurnTransition(turnTracker.onSessionStart());
  if (activeAgentId.value) {
    applyTurnTransition(turnTracker.onAgentChanged(activeAgentId.value));
  }
  sessionLifecycle.begin(sessionId, bootstrapGeneration);
}

function activeOutputSessionId(): string | null {
  return localSessionId.value ?? bootstrappingSessionId;
}

/** Single PTY output sink. Prompt detection, live bottom widget inspection, and
 * decorations read the xterm buffer inside its parse callback — never raw PTY tails. */
let syncBatchBuffer = "";
let syncBatchTimeoutId: number | undefined = undefined;

function writeTerminalOutput(output: string) {
  if (!terminal) return;
  blockRenderer?.appendOutput(output);
  handleOutputNotification();

  // Terminal/GUI bi-directional sync
  const root = paneCwd.value || props.initialCwd;
  if (root) {
    syncBatchBuffer += output;
    if (syncBatchTimeoutId === undefined) {
      syncBatchTimeoutId = window.setTimeout(() => {
        if (syncBatchBuffer) {
          captureTerminalOutput(root, syncBatchBuffer).catch(err => console.error("Sync error", err));
          syncBatchBuffer = "";
        }
        syncBatchTimeoutId = undefined;
      }, 50);
    }
  }

  terminal.write(output, () => {
    if (disposed || !terminal) return;
    trackCwd(output);
    turnTracker.onParsedOutput();
    scheduleLiveScreenInspect();
    schedulePathDecorations();
    updateScrollToBottomVisibility();
  });
}

async function attachSessionOutput(sessionId: string, generation: number): Promise<boolean> {
  const ready = await sessionLifecycle.attach(sessionId, generation,
    isSshSession.value ? attachSshTerminalOutput : attachTerminalOutput);
  if (disposed || generation !== bootstrapGeneration || localSessionId.value !== sessionId) {
    await killBootstrapSession(sessionId);
    return false;
  }
  if (ready) maybeSendSshStartupSnippet();
  return ready;
}

function maybeSendSshStartupSnippet() {
  const id = localSessionId.value;
  if (!id || !sshStartupSnippetPending || !sessionLifecycle.canSendStartup(id, bootstrapGeneration)) return;
  const snippet = sshStartupSnippetPending;
  sshStartupSnippetPending = null;
  void writeSession(id, `${snippet}\r`).catch((error) => pushAppToast(String(error), "error"));
}

async function spawnTerminalWithTimeout(
  shellId: string,
  cols: number,
  rows: number,
  cwd?: string,
): Promise<string> {
  let timeoutId: number | undefined;
  let timedOut = false;
  const generation = bootstrapGeneration;
  try {
    return await Promise.race([
      acceptTerminalSpawn(
        spawnTerminal(shellId, cols, rows, cwd),
        () => !timedOut && !disposed && generation === bootstrapGeneration,
        killBootstrapSession,
      ),
      new Promise<string>((_, reject) => {
        timeoutId = window.setTimeout(() => {
          timedOut = true;
          reject(new Error("Shell spawn timed out"));
        }, SPAWN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
    }
  }
}

function notifySessionBootstrapping(sessionId: string) {
  bootstrappingSessionId = sessionId;
  emit("sessionBootstrapping", props.paneId, sessionId);
}

const emit = defineEmits<{
  sessionCreated: [paneId: string, sessionId: string];
  sessionLaunchFailed: [paneId: string, message: string];
  sessionBootstrapping: [paneId: string, sessionId: string];
  sessionEnded: [paneId: string];
  sessionReleased: [paneId: string];
  cwdChanged: [paneId: string, cwd: string];
  promptReady: [paneId: string];
  commandSubmitted: [command: string];
  agentModeChanged: [paneId: string, agentId: CliAgentId | null];
  agentStatusChanged: [paneId: string, update: AgentStatusUpdate];
  oscTitleChanged: [paneId: string, title: string | null];
  notificationReceived: [paneId: string, payload: TerminalNotificationPayload];
  focusPane: [];
  composerOpenChanged: [paneId: string, open: boolean];
}>();

const containerRef = ref<HTMLElement | null>(null);
const isDraggingOverThisPane = ref(false);
let unlistenDragDrop: (() => void) | null = null;

const localSessionId = ref<string | null>(null);
const backendSessionId = ref<string | null>(null);
const sessionEndedLocally = ref(false);
const launchError = ref<string | null>(null);
const pendingInput = ref("");
const draftInput = ref("");
const lastNonEmptyDraft = ref("");
const exchanges = ref<TerminalCommandExchange[]>([]);
const suggestion = ref<string | null>(null);
const suggestionLoading = ref(false);
const paneCwd = ref("");
const activeAgentId = ref<CliAgentId | null>(props.activeAgentId ?? null);
const agentExitConfirmPending = ref(false);
const promptClearSuppressUntil = ref(0);
const awaitingOutputSinceFocus = ref(false);
const tuiModeActive = ref(false);
const pathMenuOpen = ref(false);
const pathMenuX = ref(0);
const pathMenuY = ref(0);
const pathMenuPath = ref<string | null>(null);
const pathMenuIsUrl = ref(false);
const pathMenuHasSelection = ref(false);
const pathCopiedVisible = ref(false);
const agentComposerRef = ref<InstanceType<typeof AgentComposer> | null>(null);
const agentComposerOpen = ref(false);
const bootstrapComplete = ref(false);
/** Explicit shell exit code status from corroborated armed OTermAgentExit marker. */
const agentExitDisposition = ref<AgentExitDisposition>("unknown");
/** True briefly after an exit was already processed locally so prop echo does not double-toast a crash. */
const agentExitHandledLocally = ref(false);
const armedExitMarkers = createArmedExitMarkerTracker();
const showScrollToBottom = ref(false);
const localOscTitle = ref<string | null>(null);
const turnTracker = createAgentTurnTracker();
const osc99Assembler = createOsc99Assembler();
const LIVE_SCREEN_INSPECT_DEBOUNCE_MS = 80;
const LIVE_SCREEN_INSPECT_MAX_WAIT_MS = 250;
const EXIT_MARKER_CORROBORATE_DELAY_MS = 120;
const explicitSignalCoalescer = createExplicitSignalCoalescer({
  hasActiveAgent: () => !disposed && Boolean(activeAgentId.value),
  inspectLiveScreen: () => runLiveScreenInspect(),
  emitGenericExplicit: () => {
    if (disposed) return;
    emitNotificationIfNeeded(shouldMarkUnseenFromExplicitSignal, {
      kind: "explicit",
    });
  },
  debounceMs: LIVE_SCREEN_INSPECT_DEBOUNCE_MS,
  maxWaitMs: LIVE_SCREEN_INSPECT_MAX_WAIT_MS,
});
let exitMarkerCorroborateTimer: number | undefined;
let oscHandlerDisposables: IDisposable[] = [];
let agentExitTrackingTimer: number | undefined;
let agentResyncTimer: number | undefined;
let agentResyncRequestId = 0;
let agentExitMarkerCarry = "";

type OpaqueDraftTracker = {
  generation: number;
  sessionId: string | null;
  historyReplaced: boolean;
  freshDraft: string;
  freshCursor: TerminalDraftCursorState;
};

type AlternateReturnAmbiguity = {
  sessionId: string | null;
  generation: number;
  agentId: CliAgentId;
  incarnation: number;
};

type AgentDraftObservation = AlternateReturnAmbiguity & {
  terminal: Terminal;
  bufferRevision: number;
  acknowledgedMutation: number;
  bufferType: "normal" | "alternate";
};

type PendingExplorerCaret = AgentDraftObservation & {
  relativeCaret: number;
  bodyLength: number;
};

type AgentDraftEditOrigin = AgentDraftObservation & {
  relativeCaret?: number;
  renderedOwnedDraft: boolean;
  priorWasEmpty: boolean;
  mayReplace: boolean;
  deletionOnly: boolean;
  blocksEmptySettlement?: true;
  renderedBodyLength?: number;
  lines: readonly string[];
};

type StagedBufferTransition = {
  sawAlternate: boolean;
  finalType: "normal" | "alternate";
};

type DraftInputHost = typeof rememberDraftInput & {
  _cursorState?: TerminalDraftCursorState;
  _opaqueTracker?: OpaqueDraftTracker | null;
  _mutationSeq?: number;
  _draftEditOrigin?: AgentDraftEditOrigin;
  _pendingExplorerCaret?: PendingExplorerCaret;
  _altReturnAmbiguous?: AlternateReturnAmbiguity | null;
  _altReturnVerifySeq?: number;
  _pendingBufferTransition?: StagedBufferTransition | null;
};

function clearDraftState(invalidateInput = true, keepAcknowledgedEmptyState = false) {
  draftInput.value = "";
  lastNonEmptyDraft.value = "";
  pendingInput.value = "";
  const stateHost = rememberDraftInput as DraftInputHost;
  stateHost._cursorState = { cursor: 0, navigated: false, opaque: false };
  stateHost._opaqueTracker = null;
  stateHost._draftEditOrigin = undefined;
  stateHost._pendingExplorerCaret = undefined;
  if (invalidateInput) stateHost._mutationSeq = (stateHost._mutationSeq ?? 0) + 1;
  if (!keepAcknowledgedEmptyState) turnTracker.clearAcknowledgedDraft?.();
  blockRenderer?.notifyDraftInputChanged("");
}

function cancelExplicitSignalCoalesce() {
  explicitSignalCoalescer.cancelExplicitSignal();
}

function clearAgentExitTracking() {
  agentExitDisposition.value = "unknown";
  agentExitHandledLocally.value = false;
  window.clearTimeout(agentExitTrackingTimer);
}

function scheduleAgentExitTrackingClear() {
  window.clearTimeout(agentExitTrackingTimer);
  agentExitTrackingTimer = window.setTimeout(() => {
    agentExitDisposition.value = "unknown";
    agentExitHandledLocally.value = false;
  }, 3000);
}

function markAgentExitHandledLocally() {
  agentExitHandledLocally.value = true;
  scheduleAgentExitTrackingClear();
}

function clearPendingAgentExitMarker() {
  armedExitMarkers.clear();
  window.clearTimeout(exitMarkerCorroborateTimer);
  exitMarkerCorroborateTimer = undefined;
  agentExitMarkerCarry = "";
}

function updateScrollToBottomVisibility() {
  if (!terminal) {
    showScrollToBottom.value = false;
    return;
  }
  const buffer = terminal.buffer.active;
  showScrollToBottom.value = shouldShowScrollToBottom(
    buffer.viewportY,
    buffer.baseY,
  );
}

function scrollTerminalToBottom() {
  terminal?.scrollToBottom();
  terminal?.focus();
  updateScrollToBottomVisibility();
}

function applyCorroboratedExitMarker(
  corroborated: {
    agentId: CliAgentId;
    exitCode: number | null;
    disposition: AgentExitDisposition;
  },
  opts?: { clearAgentNow?: boolean; emitChange?: boolean },
): boolean {
  if (corroborated.disposition === "explicit_zero") {
    agentExitDisposition.value = "explicit_zero";
    markAgentExitHandledLocally();
    if (opts?.clearAgentNow) {
      setActiveAgent(null, opts.emitChange ?? true, { cleanExit: true });
      agentExitConfirmPending.value = false;
      promptClearSuppressUntil.value = 0;
    }
    return true;
  }

  if (corroborated.disposition === "explicit_nonzero") {
    agentExitDisposition.value = "explicit_nonzero";
    markAgentExitHandledLocally();
    notifyAgentEnded(props.paneId, corroborated.agentId, "crash", {
      exitCode: corroborated.exitCode,
    });
    applyTurnTransition(turnTracker.onCrash());
    if (opts?.clearAgentNow) {
      setActiveAgent(null, opts.emitChange ?? true, { cleanExit: false });
      agentExitConfirmPending.value = false;
      promptClearSuppressUntil.value = 0;
    }
    return false;
  }

  agentExitDisposition.value = "unknown";
  if (opts?.clearAgentNow) {
    markAgentExitHandledLocally();
    setActiveAgent(null, opts.emitChange ?? true, { cleanExit: false });
    agentExitConfirmPending.value = false;
    promptClearSuppressUntil.value = 0;
  }
  return false;
}

function scheduleExitMarkerProcessCorroboration(sessionId: string, generation: number) {
  window.clearTimeout(exitMarkerCorroborateTimer);
  exitMarkerCorroborateTimer = window.setTimeout(() => {
    exitMarkerCorroborateTimer = undefined;
    if (
      disposed ||
      isSshSession.value ||
      localSessionId.value !== sessionId ||
      bootstrapGeneration !== generation ||
      !activeAgentId.value
    ) {
      return;
    }
    const pending = armedExitMarkers.getPending(sessionId, generation);
    if (!pending) return;
    const expectedAgentId = pending.agentId;
    const expectedRoleIncarnation =
      pending.roleIncarnation ?? terminalInputQueue.roleIncarnation();
    const expectedObservationId = pending.observationId;
    if (
      activeAgentId.value !== expectedAgentId ||
      terminalInputQueue.roleIncarnation() !== expectedRoleIncarnation
    ) {
      return;
    }

    void queryTerminalActiveAgent(sessionId)
      .then((detected) => {
        if (
          disposed ||
          localSessionId.value !== sessionId ||
          bootstrapGeneration !== generation ||
          activeAgentId.value !== expectedAgentId ||
          terminalInputQueue.roleIncarnation() !== expectedRoleIncarnation
        ) {
          return;
        }
        const currentPending = armedExitMarkers.getPending(sessionId, generation);
        if (
          !currentPending ||
          currentPending.observationId !== expectedObservationId ||
          currentPending.agentId !== expectedAgentId ||
          (currentPending.roleIncarnation !== undefined &&
            currentPending.roleIncarnation !== expectedRoleIncarnation)
        ) {
          return;
        }
        const detectedId = parseDetectedCliAgentId(detected);
        if (detectedId !== null) {
          // Agent process is still running — discard ONLY this exact uncorroborated observation.
          armedExitMarkers.discardPending({
            sessionId,
            generation,
            agentId: expectedAgentId,
            roleIncarnation: expectedRoleIncarnation,
            observationId: expectedObservationId,
          });
          return;
        }
        const corroborated = armedExitMarkers.corroborateExit({
          sessionId,
          generation,
          agentId: expectedAgentId,
          roleIncarnation: expectedRoleIncarnation,
          observationId: expectedObservationId,
        });
        if (corroborated) {
          applyCorroboratedExitMarker(corroborated, { clearAgentNow: true, emitChange: true });
        }
      })
      .catch(() => {
        // Leave corroboration to return-to-shell prompt or process-monitor exit event.
      });
  }, EXIT_MARKER_CORROBORATE_DELAY_MS);
}

function handleAgentExitMarker(exitCode: number | null) {
  const sessionId = localSessionId.value;
  const generation = bootstrapGeneration;
  // Require an armed marker for this exact launch, live session, and generation;
  // unexpected, stale, or unrelated fixed markers are ignored.
  const observed = armedExitMarkers.observeMarker({
    exitCode,
    sessionId,
    generation,
    activeAgentId: activeAgentId.value,
    roleIncarnation: terminalInputQueue.roleIncarnation(),
  });
  if (!observed || !sessionId) return;
  scheduleExitMarkerProcessCorroboration(sessionId, generation);
}

function prepareTerminalOutput(data: string): string {
  const parsed = processAgentExitMarkerChunk(agentExitMarkerCarry, data);
  agentExitMarkerCarry = parsed.carry;
  for (const marker of parsed.markers) {
    handleAgentExitMarker(marker.exitCode);
  }
  return parsed.stripped;
}

function planAugmentedEnterPayload(
  data: string,
  commandLine: string,
  preWriteAgentId: CliAgentId | null,
  cursorAtEol = true,
): { payload: string; armedAgentId: CliAgentId | null; launchedAgentId: CliAgentId | null } {
  const normalized = normalizeSubmittedCommand(commandLine);
  const base = planTypedEnterExitMarker({
    data,
    commandLine: normalized,
    shellId: props.shellId,
    preWriteAgentId,
    isSshSession: isSshSession.value,
    cursorAtEol,
  });
  const launchedAgentId =
    base.armedAgentId ??
    (preWriteAgentId === null && /[\r\n]/.test(data)
      ? planShellCommandExitMarker({
          command: normalized,
          shellId: props.shellId,
          preWriteAgentId: null,
          isSshSession: false,
        }).launchedAgentId
      : null);
  return { ...base, launchedAgentId };
}

function armExitMarkerForLaunch(
  agentId: CliAgentId,
  sessionId: string | null,
  generation: number,
  roleIncarnation?: number,
) {
  if (!sessionId || isSshSession.value) return;
  armedExitMarkers.arm({ agentId, sessionId, generation, roleIncarnation });
  clearAgentExitTracking();
}

function tryAcknowledgeIntendedEarlyAgentLaunch(params: {
  launchedAgentId: CliAgentId | null;
  originRoleIncarnation: number;
  commandText: string;
  armedExitAgentId: CliAgentId | null;
  sessionId: string | null;
  generation: number;
  agySubmission?: AgySubmissionCommit;
}): boolean {
  const {
    launchedAgentId,
    originRoleIncarnation,
    commandText,
    armedExitAgentId,
    sessionId,
    generation,
    agySubmission,
  } = params;
  if (
    launchedAgentId === null ||
    activeAgentId.value !== launchedAgentId ||
    terminalInputQueue.roleIncarnation() !== originRoleIncarnation + 1
  ) {
    return false;
  }
  if (commandText && commandHasAgentPromptArg(commandText)) {
    applyTurnTransition(turnTracker.acknowledgeInitialPromptLaunch(
      launchedAgentId, agySubmission && { ...agySubmission, roleIncarnation: originRoleIncarnation + 1 },
    ));
    if (agySubmission?.token) scheduleLiveScreenInspect();
  }
  if (armedExitAgentId !== null) {
    armExitMarkerForLaunch(armedExitAgentId, sessionId, generation, originRoleIncarnation + 1);
  }
  return true;
}

function isSlashAgentCommand(command: string): boolean {
  return /^\/[a-z0-9_-]+(?:\s|$)/i.test(command.trim());
}

function notificationContext() {
  return {
    paneActive: props.active,
    tabActive: props.tabActive,
    terminalSurfaceVisible: true,
    windowFocused: props.windowFocused ?? true,
    windowVisible: props.windowVisible ?? true,
    activeAgentId: activeAgentId.value,
    awaitingOutputSinceFocus: awaitingOutputSinceFocus.value,
  };
}

function applyTurnTransition(transition: AgentTurnTransition) {
  if (transition.changed) {
    emit("agentStatusChanged", props.paneId, {
      status: transition.snapshot.status,
      reason: transition.snapshot.reason,
      confirmedCompletion: transition.snapshot.confirmedCompletion,
      occurrenceId: transition.snapshot.occurrenceId,
    });
  }
  if (transition.actionableNotification) {
    cancelExplicitSignalCoalesce();
    if (shouldMarkUnseenFromActionableAgent(notificationContext())) {
      emit("notificationReceived", props.paneId, {
        kind: transition.actionableNotification.kind,
        occurrenceId: transition.actionableNotification.occurrenceId,
        completedAgentId: transition.actionableNotification.agentId,
      });
    }
  }
}

function runLiveScreenInspect() {
  if (disposed || !terminal || (!activeAgentId.value && !turnTracker.hasStagedAgySubmission())) return;
  const screen = captureXtermLiveBottomScreen(terminal);
  applyTurnTransition(turnTracker.onScreenSnapshot(screen));
}

function scheduleLiveScreenInspect() {
  explicitSignalCoalescer.scheduleScreenInspect();
}

function scheduleExplicitSignalNotification() {
  if (disposed) return;
  explicitSignalCoalescer.scheduleExplicitSignal();
}

function resetAgentStatusTracking() {
  localOscTitle.value = null;
  osc99Assembler.reset();
  explicitSignalCoalescer.cancelAll();
  applyTurnTransition(turnTracker.onSessionEnd());
}

function emitNotificationIfNeeded(
  check: (ctx: ReturnType<typeof notificationContext>) => boolean,
  payload: TerminalNotificationPayload,
) {
  if (check(notificationContext())) {
    emit("notificationReceived", props.paneId, payload);
  }
}

function markAgentLaunchState() {
  clearAgentExitTracking();
  agentExitConfirmPending.value = false;
  promptClearSuppressUntil.value = agentLaunchPromptClearSuppressUntil();
}

function setActiveAgent(
  agentId: CliAgentId | null,
  emitChange = true,
  opts?: { cleanExit?: boolean; hasInitialPromptArg?: boolean; agySubmission?: AgySubmissionCommit },
) {
  if (agentId && activeAgentId.value === agentId) {
    markAgentLaunchState();
    return;
  }
  if (activeAgentId.value === agentId) return;
  activeAgentId.value = agentId;
  terminalInputQueue.advanceRoleIncarnation();
  const draftHost = rememberDraftInput as DraftInputHost;
  draftHost._altReturnAmbiguous = null;
  draftHost._altReturnVerifySeq = (draftHost._altReturnVerifySeq ?? 0) + 1;
  clearDraftState();
  if (!agentId) {
    if (
      typeof tuiModeActive !== "undefined" &&
      (!terminal || terminal.buffer.active.type !== "alternate")
    ) {
      tuiModeActive.value = false;
      blockRenderer?.setAlternateBuffer(false);
    }
    agentComposerOpen.value = false;
    explicitSignalCoalescer.cancelAll();
    armedExitMarkers.clear();
    window.clearTimeout(exitMarkerCorroborateTimer);
    exitMarkerCorroborateTimer = undefined;
  } else {
    markAgentLaunchState();
  }
  if (emitChange) emit("agentModeChanged", props.paneId, agentId);
  applyTurnTransition(turnTracker.onAgentChanged(agentId, opts));
  if (agentId) {
    scheduleLiveScreenInspect();
  }
}

async function syncActiveAgentFromProcess() {
  if (!localSessionId.value || activeAgentId.value || isSshSession.value) return;

  const sessionId = localSessionId.value;
  const requestId = ++agentResyncRequestId;
  try {
    const detected = await queryTerminalActiveAgent(sessionId);
    if (requestId !== agentResyncRequestId || sessionId !== localSessionId.value) return;

    const detectedId = parseDetectedCliAgentId(detected);
    const nextId = reconcileActiveAgentId(activeAgentId.value, detectedId);
    if (nextId) {
      setActiveAgent(nextId);
    }
  } catch {
    // Process query is best-effort reconciliation.
  }
}

function scheduleAgentResyncAfterClear() {
  window.clearTimeout(agentResyncTimer);
  agentResyncTimer = window.setTimeout(() => {
    void syncActiveAgentFromProcess();
  }, 300);
}

function isComposerToggleShortcut(event: KeyboardEvent): boolean {
  return event.type === "keydown" && isActionKeybind(event, "composer-toggle");
}

function openAgentComposer() {
  if (!bootstrapComplete.value || !isReady.value || !localSessionId.value) return;
  agentComposerOpen.value = true;
}

function closeAgentComposer() {
  agentComposerOpen.value = false;
}

function toggleAgentComposer() {
  if (agentComposerOpen.value) {
    closeAgentComposer();
  } else {
    openAgentComposer();
  }
}

function commitActiveAgentTextSubmit(
  trimmed: string,
  submitKind: "composer" | "programmatic",
  preWriteStatus: ReturnType<typeof turnTracker.snapshot>["status"],
  agySubmission?: AgySubmissionCommit,
) {
  if (!trimmed) return;
  clearDraftState();
  if (isAgentExitCommand(trimmed)) {
    clearPendingAgentExitMarker();
    agentExitDisposition.value = "unknown";
    markAgentExitHandledLocally();
    setActiveAgent(null, true, { cleanExit: false });
    agentExitConfirmPending.value = false;
    promptClearSuppressUntil.value = 0;
    return;
  }
  if (preWriteStatus === "needs_approval" || preWriteStatus === "needs_input") {
    applyTurnTransition(turnTracker.onRealSubmit(submitKind, { isWaitResponse: true }));
    return;
  }
  if (isSlashAgentCommand(trimmed)) {
    applyTurnTransition(turnTracker.onSlashCommand(agySubmission));
  } else {
    applyTurnTransition(
      turnTracker.onRealSubmit(submitKind, {
        agySubmission,
        midTurnText: preWriteStatus === "working" ? trimmed : undefined,
      }),
    );
  }
  if (agySubmission?.token) scheduleLiveScreenInspect();
}

function stageAgyWrite(
  agent: CliAgentId | null,
  sessionId: string | null,
  generation: number,
  roleIncarnation: number,
  kind: "prompt" | "slash" | "launch",
  literalCommand?: string,
  prepared?: ReturnType<typeof prepareLiveScreenAnalysis> | null,
  clippedDraftProof?: ReturnType<typeof turnTracker.readClippedAgyExpectedDraft>,
  pendingBytes?: string,
  standalone?: { completeEmptyField?: boolean },
  firstPendingEdit = false,
): AgySubmissionCommit | undefined {
  if ((agent !== "agy" && agent !== "gemini") || !sessionId) return undefined;
  const context = { sessionId, generation, roleIncarnation };
  const projection = pendingBytes && pendingBytes !== "\r" && pendingBytes !== "\r\n"
    ? inspectLiveAgentWriteSurface(agent, false, null, true) : null;
  prepared = projection?.preparedForSubmission ?? prepared;
  const screen = prepared?.screen ?? (terminal ? captureXtermLiveBottomScreen(terminal) : null);
  const token = screen ? turnTracker.stageAgySubmission(screen, agent, context, {
    kind, literalPrompt: literalCommand ? readAgyLaunchLiteral(literalCommand) : undefined, prepared: prepared ?? undefined,
    clippedDraftProof,
    standaloneEnter: standalone !== undefined,
    confirmEmptyField: standalone ? candidate => candidate === prepared && standalone.completeEmptyField !== undefined
      ? standalone.completeEmptyField
      : Boolean(terminal && inspectOpaqueAgentComposerDetail(terminal, candidate, { expectedText: null }).hasCompleteEmptyField)
      : undefined,
    pendingInput: projection && pendingBytes ? {
      bytes: pendingBytes,
      startingBody: projection.hasConfirmedEditableField && !projection.hasBlockingModal
        ? projection.liveDetail?.verifiedEditableBody ?? null : null,
      firstEditOnEmpty: firstPendingEdit && projection.preparedScreen === projection.preparedForSubmission &&
        !projection.hasBlockingModal && !projection.hasAlternateReturnAmbiguity &&
        projection.liveDetail?.hasCompleteEmptyField === true && projection.liveDetail.verifiedEditableBody?.text === "" &&
        projection.liveDetail.verifiedEditableBody.caretOffset === 0,
    } : undefined,
  }) : null;
  return { ...context, token };
}

function inspectLiveAgentWriteSurface(
  agentId: CliAgentId | null,
  includeExactFreeTextKey = false,
  expectedFieldText?: string | null,
  captureEditableBody = false,
) {
  const trackerSnapshot = turnTracker.snapshot();
  const trackerStatus = trackerSnapshot.status;
  const trackerOccurrenceId = trackerSnapshot.occurrenceId;
  const trackerWaitFingerprint = trackerSnapshot.waitFingerprint;
  const ackState =
    agentId && activeAgentId.value === agentId
      ? (turnTracker.getAcknowledgedDraftState?.(localSessionId.value, bootstrapGeneration) ?? null)
      : null;
  const draftHost = rememberDraftInput as DraftInputHost;
  const origin = draftHost._draftEditOrigin;
  const editOrigin = origin && terminal === origin.terminal &&
    origin.bufferRevision === (draftHost._altReturnVerifySeq ?? 0) &&
    origin.sessionId === localSessionId.value && origin.generation === bootstrapGeneration &&
    origin.agentId === agentId && origin.incarnation === terminalInputQueue.roleIncarnation()
    ? origin : null;
  const acknowledgedDraftLines = ackState?.screenMatchLost ? null : ackState?.lines ?? null;
  const screen = terminal ? captureXtermLiveBottomScreen(terminal) : null;
  const preparedForSubmission = screen && (agentId && activeAgentId.value === agentId
    ? turnTracker.prepareAcknowledgedScreen(screen, agentId, {
      sessionId: localSessionId.value, generation: bootstrapGeneration, roleIncarnation: terminalInputQueue.roleIncarnation(),
    })
    : prepareLiveScreenAnalysis(screen));
  let preparedScreen = preparedForSubmission;
  if (
    preparedScreen && editOrigin && ackState?.uncertainEdit &&
    !preparedScreen.analysis.matchedAcknowledgedDraft &&
    (editOrigin.lines.length !== acknowledgedDraftLines?.length ||
      editOrigin.lines.some((line, index) => line !== acknowledgedDraftLines?.[index]))
  ) {
    const previousShape = prepareLiveScreenAnalysis(preparedScreen.screen, {
      acknowledgedDraftLines: editOrigin.lines,
      agyDraft: agentId === "agy" || agentId === "gemini",
    });
    if (previousShape.analysis.matchedAcknowledgedDraft) preparedScreen = previousShape;
  }
  const widget =
    agentId && preparedScreen
      ? classifyLiveBottomWidget(
          agentId,
          preparedScreen.screen,
          preparedScreen,
          includeExactFreeTextKey ? { includeExactFreeTextKey: true } : undefined,
        )
      : null;
  const exactFreeTextKey =
    includeExactFreeTextKey &&
    widget?.status === "needs_input" &&
    widget.isFreeTextQuestion === true &&
    typeof widget.exactFreeTextKey === "string" &&
    preparedScreen &&
    preparedScreen.analysis.menu === null &&
    !preparedScreen.analysis.hasAmbiguousClippedMenu
      ? widget.exactFreeTextKey
      : null;
  const freeTextFingerprint =
    exactFreeTextKey !== null && widget?.fingerprint ? widget.fingerprint : null;
  const isFreeTextField = includeExactFreeTextKey && exactFreeTextKey !== null;
  const liveDetail = terminal
    ? inspectOpaqueAgentComposerDetail(terminal, preparedScreen ?? undefined, {
        expectedText: expectedFieldText ?? null,
        allowFreeTextQuestionField: isFreeTextField,
        captureEditableBody: captureEditableBody || editOrigin !== null,
        priorEditedDraftLines: editOrigin?.lines,
        deletionOnlyDraftLines: editOrigin?.deletionOnly ? editOrigin.lines : undefined,
        acknowledgedDraftAtCaret: captureEditableBody ? ackState : null,
      })
    : null;
  const altAmbiguous = draftHost._altReturnAmbiguous;
  const hasAlternateReturnAmbiguity = Boolean(
    agentId &&
      altAmbiguous &&
      altAmbiguous.sessionId === localSessionId.value &&
      altAmbiguous.generation === bootstrapGeneration &&
      altAmbiguous.agentId === agentId &&
      altAmbiguous.incarnation === terminalInputQueue.roleIncarnation(),
  );
  const observed = preparedScreen?.screen;
  const editedBody = liveDetail?.verifiedEditableBody;
  const sameBuffer = editOrigin && observed?.bufferType === editOrigin.bufferType;
  const changedOwnedBody = sameBuffer && editOrigin.renderedOwnedDraft && editedBody &&
    (editOrigin.renderedBodyLength === undefined
      ? editOrigin.lines.join("\n") !== editedBody.text
      : editOrigin.renderedBodyLength !== editedBody.text.length);
  const changedEditedField = Boolean(sameBuffer && (changedOwnedBody ||
    (editOrigin.renderedOwnedDraft && editOrigin.relativeCaret !== undefined && editedBody &&
      editOrigin.relativeCaret !== editedBody.caretOffset) ||
    (editOrigin.priorWasEmpty && liveDetail?.fieldMatch === "foreign_occupied" && editedBody?.text.trim())));
  const sessionId = localSessionId.value;
  const clippedDraftProof = expectedFieldText && observed && sessionId && !hasAlternateReturnAmbiguity && !isFreeTextField &&
    (agentId === "agy" || agentId === "gemini")
    ? turnTracker.readClippedAgyExpectedDraft(observed, {
      sessionId, generation: bootstrapGeneration, roleIncarnation: terminalInputQueue.roleIncarnation(),
    }, expectedFieldText)
    : null;
  const verifiedClippedDraft = clippedDraftProof !== null;
  const hasBlockingModal =
    trackerStatus === "needs_approval" ||
    trackerStatus === "needs_input" ||
    (verifiedClippedDraft && trackerStatus === "blocked") ||
    (!verifiedClippedDraft && (
      widget?.status === "needs_approval" ||
      widget?.status === "needs_input" ||
      Boolean(preparedScreen?.analysis.hasAmbiguousClippedMenu) ||
      Boolean(liveDetail?.isPicker || liveDetail?.ambiguousChooser)
    ));
  const hasConfirmedEmptyEdit = !hasAlternateReturnAmbiguity && !hasBlockingModal &&
    changedOwnedBody && !editOrigin.blocksEmptySettlement &&
    editOrigin.acknowledgedMutation === (draftHost._mutationSeq ?? 0) &&
    liveDetail?.hasCompleteEmptyField === true;
  const cursorState = draftHost._cursorState;
  const hasOwnedText = !cursorState?.opaque && Boolean(ackState &&
    (ackState.lines.length > 1 || ackState.lines[0]?.length));
  const staleOwnedField = hasOwnedText && ackState?.screenMatchLost &&
    liveDetail?.fieldMatch === "foreign_occupied" && editedBody &&
    ackState.lines.join("\n") !== editedBody.text;
  const hasUncertainAcknowledgedDraft = Boolean(
    expectedFieldText == null && (hasOwnedText || ackState?.uncertainEdit || editOrigin) &&
      liveDetail?.fieldMatch === "empty" && !hasConfirmedEmptyEdit,
  );
  const fieldMatch =
    hasAlternateReturnAmbiguity || hasUncertainAcknowledgedDraft || staleOwnedField
      ? "unverified"
      : (liveDetail?.fieldMatch ?? "unverified");
  const hasConfirmedEditableField = Boolean(
    !hasAlternateReturnAmbiguity &&
      liveDetail &&
      !liveDetail.isPicker &&
      !liveDetail.ambiguousChooser &&
      fieldMatch !== "unverified" &&
      (liveDetail.kind === "empty" ||
        liveDetail.kind === "prompt" ||
        liveDetail.kind === "slash" ||
        liveDetail.kind === "exit"),
  );
  const hasConfirmedEmptyField = Boolean(
    !hasAlternateReturnAmbiguity &&
      liveDetail &&
      !liveDetail.isPicker &&
      !liveDetail.ambiguousChooser &&
      fieldMatch === "empty",
  );
  const hasConfirmedExactExpectedField = verifiedClippedDraft || Boolean(
    !hasAlternateReturnAmbiguity &&
      liveDetail &&
      !liveDetail.isPicker &&
      !liveDetail.ambiguousChooser &&
      fieldMatch === "exact_expected",
  );
  const hasConfirmedExpectedOrEmptyField = verifiedClippedDraft || Boolean(
    !hasAlternateReturnAmbiguity &&
      liveDetail &&
      !liveDetail.isPicker &&
      !liveDetail.ambiguousChooser &&
      (fieldMatch === "empty" || fieldMatch === "exact_expected"),
  );
  const hasConfirmedFreeTextEmptyField =
    !hasAlternateReturnAmbiguity && isFreeTextField && fieldMatch === "empty";
  const hasConfirmedFreeTextExactExpectedField =
    !hasAlternateReturnAmbiguity && isFreeTextField && fieldMatch === "exact_expected";
  const hasConfirmedFreeTextExpectedOrEmptyField =
    !hasAlternateReturnAmbiguity &&
    isFreeTextField &&
    (fieldMatch === "empty" || fieldMatch === "exact_expected");
  const rawTracker = draftHost._opaqueTracker;
  const validTracker =
    rawTracker &&
    rawTracker.generation === bootstrapGeneration &&
    rawTracker.sessionId === localSessionId.value
      ? rawTracker
      : null;
  const hasForeignLocalDraft =
    (typeof pendingBootstrapInput !== "undefined" && pendingBootstrapInput.length > 0) ||
    (!hasConfirmedEmptyEdit && (hasOwnedText ||
      Boolean(validTracker?.freshDraft.length &&
        (!ackState?.exactCaret || ackState.uncertainEdit || ackState.lines.some((line) => line.length > 0))))) ||
    hasUncertainAcknowledgedDraft;
  return {
    trackerStatus,
    trackerOccurrenceId,
    trackerWaitFingerprint,
    preparedScreen,
    preparedForSubmission,
    clippedDraftProof,
    widget,
    liveDetail,
    fieldMatch,
    exactFreeTextKey,
    freeTextFingerprint,
    hasAlternateReturnAmbiguity,
    editOrigin,
    hasConfirmedEmptyEdit,
    changedEditedField,
    hasBlockingModal,
    hasConfirmedEditableField,
    hasConfirmedEmptyField,
    hasConfirmedExactExpectedField,
    hasConfirmedExpectedOrEmptyField,
    hasConfirmedFreeTextEmptyField,
    hasConfirmedFreeTextExactExpectedField,
    hasConfirmedFreeTextExpectedOrEmptyField,
    hasForeignLocalDraft,
  };
}

async function submitFromAgentComposer(text: string): Promise<void> {
  const trimmed = sanitizeComposerText(text).trim();
  const sessionId = localSessionId.value;
  const generation = bootstrapGeneration;
  if (!trimmed || !isInputGenerationCurrent(sessionId, generation, true)) {
    throw new Error("Terminal session is not ready.");
  }

  // Capture explicit manual free-text question intent and local draft revision BEFORE awaiting the
  // input queue so only a positively identified free-text question already visible at user submit
  // may be answered, and any unrelated physical key or draft mutation queued ahead holds the write.
  const draftHost = rememberDraftInput as DraftInputHost;
  let expectedMutationSeq = draftHost._mutationSeq ?? 0;
  const initialAgentId = activeAgentId.value;
  const initialSurface = initialAgentId ? inspectLiveAgentWriteSurface(initialAgentId, true) : null;
  const initialExactFreeTextKey =
    initialSurface &&
    initialSurface.trackerStatus !== "needs_approval" &&
    initialSurface.trackerStatus !== "blocked"
      ? initialSurface.exactFreeTextKey
      : null;
  const initialFreeTextFingerprint =
    initialExactFreeTextKey !== null ? (initialSurface?.freeTextFingerprint ?? null) : null;
  const initialOccurrenceId = initialSurface?.trackerOccurrenceId ?? 0;
  let boundOccurrenceId: number | null =
    initialExactFreeTextKey !== null &&
    initialSurface?.trackerStatus === "needs_input" &&
    initialSurface.trackerWaitFingerprint === initialFreeTextFingerprint
      ? initialOccurrenceId
      : null;

  const slot = terminalInputQueue.reserve(sessionId, generation);
  const originRoleIncarnation = slot.originRoleIncarnation;
  let agySubmission: AgySubmissionCommit | undefined;
  try {
    if (!(await waitForInputSlot(slot, true))) {
      throw new Error("Terminal session is not ready.");
    }
    if (
      activeAgentId.value !== initialAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      throw new Error("Could not send to the agent. The active agent or terminal changed.");
    }

    const preWriteAgentId = initialAgentId;
    const preWriteStatus = turnTracker.snapshot().status;

    if (preWriteAgentId) {
      const allowedExactFreeTextKey = initialExactFreeTextKey;
      const allowedFreeTextFingerprint = initialFreeTextFingerprint;
      const requireObservedEcho = preWriteAgentId === "codex";
      let writeAttempted = false;
      let writeTerminal: typeof terminal | undefined;
      let ownPayloadWritten = false;

      const checkFreeTextOccurrence = (
        surface: ReturnType<typeof inspectLiveAgentWriteSurface>,
      ): boolean => {
        if (boundOccurrenceId !== null) {
          return (
            surface.trackerStatus === "needs_input" &&
            surface.trackerOccurrenceId === boundOccurrenceId
          );
        }
        if (surface.trackerStatus === "needs_input") {
          if (
            surface.trackerOccurrenceId !== initialOccurrenceId + 1 ||
            surface.trackerWaitFingerprint !== allowedFreeTextFingerprint
          ) {
            return false;
          }
          boundOccurrenceId = surface.trackerOccurrenceId;
          return true;
        }
        return surface.trackerOccurrenceId === initialOccurrenceId;
      };

      try {
        await submitAgentComposerText(sessionId!, preWriteAgentId, trimmed, async (targetSessionId, data) => {
          if (
            targetSessionId !== sessionId ||
            !isInputGenerationCurrent(sessionId, generation, true) ||
            (writeAttempted && terminal !== writeTerminal) ||
            activeAgentId.value !== preWriteAgentId ||
            terminalInputQueue.roleIncarnation() !== originRoleIncarnation
          ) {
            throw new Error("The active agent or terminal changed.");
          }
          const surface = inspectLiveAgentWriteSurface(
            preWriteAgentId,
            allowedExactFreeTextKey !== null,
            ownPayloadWritten ? trimmed : null,
          );
          if (!ownPayloadWritten) {
            if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq || surface.hasForeignLocalDraft) {
              throw new Error("Finish the current terminal input before sending.");
            }
          } else if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq) {
            throw new Error("Finish the current terminal input before sending.");
          }

          if (allowedExactFreeTextKey !== null) {
            const fieldAuthorized = !ownPayloadWritten
              ? surface.hasConfirmedFreeTextEmptyField
              : requireObservedEcho
                ? surface.hasConfirmedFreeTextExactExpectedField
                : surface.hasConfirmedFreeTextExpectedOrEmptyField;
            if (
              surface.trackerStatus === "needs_approval" ||
              surface.trackerStatus === "blocked" ||
              surface.exactFreeTextKey !== allowedExactFreeTextKey ||
              !surface.preparedScreen ||
              surface.preparedScreen.analysis.editableSpan === null ||
              !fieldAuthorized ||
              !checkFreeTextOccurrence(surface)
            ) {
              throw new Error("Finish the current terminal prompt before sending.");
            }
          } else {
            if (surface.hasBlockingModal) {
              throw new Error("Finish the current terminal prompt before sending.");
            }
            const fieldAuthorized = !ownPayloadWritten
              ? surface.hasConfirmedEmptyField
              : requireObservedEcho
                ? surface.hasConfirmedExactExpectedField
                : surface.hasConfirmedExpectedOrEmptyField;
            if (!fieldAuthorized) {
              throw new Error("Finish the current terminal prompt before sending.");
            }
          }
          writeAttempted = true;
          writeTerminal = terminal;
          if (data.endsWith("\r") && allowedExactFreeTextKey === null &&
              preWriteStatus !== "needs_approval" && preWriteStatus !== "needs_input") {
            agySubmission = stageAgyWrite(preWriteAgentId, sessionId, generation, originRoleIncarnation,
              isSlashAgentCommand(trimmed) ? "slash" : "prompt", undefined, surface.preparedForSubmission, surface.clippedDraftProof,
              undefined, data === "\r" ? { completeEmptyField: surface.liveDetail?.hasCompleteEmptyField === true } : undefined);
          }
          const draftScreen = surface.preparedForSubmission?.screen;
          const agyProof = !ownPayloadWritten && !data.endsWith("\r") && allowedExactFreeTextKey === null && draftScreen &&
            surface.preparedScreen === surface.preparedForSubmission && surface.hasConfirmedEmptyField && surface.liveDetail?.hasCompleteEmptyField
            ? turnTracker.prepareAgyDraftInput(preWriteAgentId, { sessionId, generation, roleIncarnation: originRoleIncarnation },
              { screen: draftScreen, completeEmpty: true }) : undefined;
          await writeSession(targetSessionId, data);
          if (terminal !== writeTerminal) throw new Error("The active agent or terminal changed.");
          if (!ownPayloadWritten && !data.endsWith("\r")) {
            if (!isInputGenerationCurrent(sessionId, generation, true) ||
              activeAgentId.value !== preWriteAgentId || terminalInputQueue.roleIncarnation() !== originRoleIncarnation) {
              throw new Error("The active agent or terminal changed.");
            }
            clearDraftState(false, Boolean(agyProof));
            rememberDraftInput(data, data, false, agyProof);
            expectedMutationSeq = draftHost._mutationSeq ?? 0;
            ownPayloadWritten = true;
            if (requireObservedEcho) {
              await waitForObservedCodexPayloadEcho(terminal, () => {
                if (
                  !isInputGenerationCurrent(sessionId, generation, true) ||
                  terminal !== writeTerminal ||
                  activeAgentId.value !== preWriteAgentId ||
                  terminalInputQueue.roleIncarnation() !== originRoleIncarnation
                ) {
                  return { state: "abort", reason: "The active agent or terminal changed." };
                }
                if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq) {
                  return {
                    state: "abort",
                    reason: "Finish the current terminal input before sending.",
                  };
                }
                const observed = inspectLiveAgentWriteSurface(
                  preWriteAgentId,
                  allowedExactFreeTextKey !== null,
                  trimmed,
                );
                if (allowedExactFreeTextKey !== null) {
                  if (
                    observed.trackerStatus === "needs_approval" ||
                    observed.trackerStatus === "blocked" ||
                    observed.widget?.status === "needs_approval" ||
                    (observed.widget?.status === "needs_input" &&
                      !observed.widget.isFreeTextQuestion) ||
                    Boolean(observed.preparedScreen?.analysis.hasAmbiguousClippedMenu) ||
                    Boolean(observed.liveDetail?.isPicker || observed.liveDetail?.ambiguousChooser) ||
                    (observed.exactFreeTextKey !== null &&
                      observed.exactFreeTextKey !== allowedExactFreeTextKey) ||
                    !checkFreeTextOccurrence(observed)
                  ) {
                    return {
                      state: "abort",
                      reason: "Finish the current terminal prompt before sending.",
                    };
                  }
                  if (
                    observed.exactFreeTextKey === allowedExactFreeTextKey &&
                    observed.preparedScreen &&
                    observed.preparedScreen.analysis.editableSpan !== null &&
                    observed.hasConfirmedFreeTextExactExpectedField
                  ) {
                    return { state: "ready" };
                  }
                } else {
                  if (observed.hasBlockingModal) {
                    return {
                      state: "abort",
                      reason: "Finish the current terminal prompt before sending.",
                    };
                  }
                  if (observed.hasConfirmedExactExpectedField) {
                    return { state: "ready" };
                  }
                }
                if (
                  observed.fieldMatch === "foreign_occupied" &&
                  !observed.liveDetail?.isPartialExpectedPrefix
                ) {
                  return {
                    state: "abort",
                    reason: "Finish the current terminal prompt before sending.",
                  };
                }
                return { state: "wait" };
              });
            }
          }
        });
      } catch (error) {
        if (writeAttempted && terminal === writeTerminal && isInputGenerationCurrent(sessionId, generation) &&
            activeAgentId.value === preWriteAgentId && terminalInputQueue.roleIncarnation() === originRoleIncarnation) {
          turnTracker.retireAgyDraftReceipt();
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          writeAttempted
            ? `Input may already be present or sent. Inspect that terminal before retrying. ${detail}`
            : `Could not send to the agent. ${detail}`,
        );
      }
      if (
        !isInputGenerationCurrent(sessionId, generation) ||
        terminal !== writeTerminal ||
        activeAgentId.value !== preWriteAgentId ||
        terminalInputQueue.roleIncarnation() !== originRoleIncarnation
      ) {
        return;
      }
      const commitStatus = allowedExactFreeTextKey !== null ? "needs_input" : preWriteStatus;
      commitActiveAgentTextSubmit(trimmed, "composer", commitStatus, agySubmission);
      return;
    }

    const planned = planShellCommandExitMarker({
      command: trimmed,
      shellId: props.shellId,
      preWriteAgentId: null,
      isSshSession: isSshSession.value,
    });

    await submitTerminalComposerText(sessionId!, planned.commandToWrite, async (targetSessionId, data) => {
      if (
        targetSessionId !== sessionId ||
        !isInputGenerationCurrent(sessionId, generation, true) ||
        activeAgentId.value !== null ||
        terminalInputQueue.roleIncarnation() !== originRoleIncarnation
      ) {
        throw new Error("The active agent or terminal changed.");
      }
      if (data.endsWith("\r")) {
        agySubmission = stageAgyWrite(planned.launchedAgentId, sessionId, generation, originRoleIncarnation, "launch", trimmed);
      }
      await writeSession(targetSessionId, data);
    });
    if (!isInputGenerationCurrent(sessionId, generation)) {
      return;
    }
    if (
      activeAgentId.value !== null ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      tryAcknowledgeIntendedEarlyAgentLaunch({
        launchedAgentId: planned.launchedAgentId,
        originRoleIncarnation,
        commandText: trimmed,
        armedExitAgentId: planned.armedExitMarker ? planned.launchedAgentId : null,
        sessionId,
        generation,
        agySubmission,
      });
      return;
    }

    clearDraftState();
    if (planned.launchedAgentId) {
      setActiveAgent(planned.launchedAgentId, true, {
        hasInitialPromptArg: commandHasAgentPromptArg(trimmed),
        agySubmission: agySubmission && { ...agySubmission, roleIncarnation: originRoleIncarnation + 1 },
      });
      if (planned.armedExitMarker) {
        armExitMarkerForLaunch(
          planned.launchedAgentId,
          sessionId!,
          generation,
          originRoleIncarnation + 1,
        );
      }
    } else {
      awaitingOutputSinceFocus.value = true;
    }
  } finally {
    if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
    slot.release();
  }
}

function onAgentComposerSubmitted(_text: string) {
  closeAgentComposer();
  terminal?.focus();
}

watch(agentComposerOpen, (open) => {
  if (props.active) {
    emit("composerOpenChanged", props.paneId, open);
  }
});

watch(
  () => props.active,
  (active) => {
    if (active) {
      emit("composerOpenChanged", props.paneId, agentComposerOpen.value);
    }
  },
);

watch(
  () => props.activeAgentId,
  (agentId, previous) => {
    const previousAgentId = previous ?? null;
    const nextAgentId = agentId ?? null;
    let cleanExit = resolveCleanExitForTurnTracker(agentExitDisposition.value);

    if (previousAgentId && !nextAgentId) {
      window.clearTimeout(exitMarkerCorroborateTimer);
      exitMarkerCorroborateTimer = undefined;
      const corroborated = armedExitMarkers.corroborateExit({
        sessionId: localSessionId.value,
        generation: bootstrapGeneration,
        agentId: previousAgentId,
        roleIncarnation:
          typeof terminalInputQueue !== "undefined"
            ? terminalInputQueue.roleIncarnation()
            : undefined,
      });
      if (corroborated) {
        cleanExit = applyCorroboratedExitMarker(corroborated, {
          clearAgentNow: false,
          emitChange: false,
        });
        if (corroborated.disposition === "explicit_nonzero") {
          setActiveAgent(null, false, { cleanExit: false });
          schedulePathDecorations();
          return;
        }
      }
    }

    if (
      shouldTreatAgentPollClearAsCrash({
        previousAgentId,
        nextAgentId,
        sessionAlive: Boolean(localSessionId.value),
        cleanExitPending: agentExitHandledLocally.value,
      })
    ) {
      clearAgentExitTracking();
      notifyAgentEnded(props.paneId, previousAgentId, "crash");
      applyTurnTransition(turnTracker.onCrash());
      setActiveAgent(nextAgentId, false, { cleanExit: false });
    } else {
      if (!nextAgentId) {
        agentExitDisposition.value = "unknown";
      }
      setActiveAgent(nextAgentId, false, { cleanExit });
    }
    schedulePathDecorations();
  },
);

watch(activeAgentId, () => {
  schedulePathDecorations();
});

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let unlistenOutput: UnlistenFn | null = null;
let unlistenExit: UnlistenFn | null = null;
let eventListenersSetup: Promise<void> | null = null;
let resizeTimer: number | undefined;
let suggestionTimer: number | undefined;
let suggestionRequestId = 0;
let suggestionOccurrenceId = 0;
let capturingResponse = false;
let sshStartupSnippetPending: string | null = null;
let lastSubmittedCommand = "";
let responseBuffer = "";
let promptScanBuffer = "";
let outputNotifyTimer: number | undefined;
const OUTPUT_NOTIFY_DEBOUNCE_MS = 400;
let linkProviderDisposable: IDisposable | null = null;
let pathDecorationDisposables: IDisposable[] = [];
let blockRenderer: TerminalBlockRenderer | null = null;
let pathRefreshDisposables: IDisposable[] = [];
let pathDecorationTimer: number | undefined;
let pathCopiedTimer: number | undefined;
let terminalContextMenuHandler: ((event: MouseEvent) => void) | null = null;
let sessionBootstrap: Promise<void> | null = null;
let disposed = false;
const sessionLifecycle = createTerminalSessionLifecycle(
  (id, generation) => !disposed && generation === bootstrapGeneration && localSessionId.value === id,
  (done) => terminal?.write("", done),
);
const terminalInputQueue = createGenerationInputQueue();

function isInputGenerationCurrent(
  originSessionId: string | null,
  originGeneration: number,
  requireCanSend = false,
): boolean {
  if (
    disposed ||
    sessionLifecycle.isEnding() ||
    bootstrapGeneration !== originGeneration ||
    (originSessionId !== null && localSessionId.value !== originSessionId)
  ) {
    return false;
  }
  if (requireCanSend) {
    return Boolean(originSessionId && sessionLifecycle.canSend(originSessionId, originGeneration));
  }
  return true;
}

async function waitForInputSlot(
  slot: GenerationInputSlot,
  requireCanSend = false,
): Promise<boolean> {
  await slot.previous;
  if (!isInputGenerationCurrent(slot.originSessionId, slot.originGeneration, requireCanSend)) {
    return false;
  }
  if (typeof pendingInputFlush !== "undefined" && pendingInputFlush) {
    await pendingInputFlush;
    if (!isInputGenerationCurrent(slot.originSessionId, slot.originGeneration, requireCanSend)) {
      return false;
    }
  }
  if (
    localSessionId.value !== null &&
    sessionLifecycle.canSend(localSessionId.value, slot.originGeneration) &&
    typeof pendingBootstrapInput !== "undefined" &&
    pendingBootstrapInput.length > 0
  ) {
    if (typeof flushPendingBootstrapInput === "function") {
      await flushPendingBootstrapInput();
      if (!isInputGenerationCurrent(slot.originSessionId, slot.originGeneration, requireCanSend)) {
        return false;
      }
    }
    if (pendingBootstrapInput.length > 0) {
      return false;
    }
  }
  return true;
}
let restoredSessionId: string | null = null;
let pendingInputFlush: Promise<void> | null = null;
let bootstrapGeneration = 0;
let bootstrappingSessionId: string | null = null;
let sshExitFallbackTimer: number | undefined;
const pendingBootstrapInput: Array<{
  payload: string;
  generation?: number;
  expectedRole?: {
    agentId: CliAgentId | null;
    incarnation: number;
  };
  prepareDispatch?: (
    sessionId: string,
    generation: number,
  ) => {
    payload: string;
    intendedLaunchAgentId: CliAgentId | null;
  };
  onCommitted?: (
    sessionId: string,
    generation: number,
    meta?: { earlyIntendedLaunch?: boolean },
  ) => void;
  onDispatchSettled?: () => void;
}> = [];
const PROMPT_KICK_DELAY_MS = 400;
const SPAWN_TIMEOUT_MS = 9000;
let promptKickTimer: number | undefined;
let hasReceivedTerminalOutput = false;
let bootstrapAwaitingLayout = false;

function pathsInteractiveEnabled(): boolean {
  return shouldEnableTerminalPathInteractions(tuiModeActive.value);
}

function closePathMenu() {
  pathMenuOpen.value = false;
  pathMenuPath.value = null;
  pathMenuIsUrl.value = false;
}

function showPathCopiedToast() {
  pathCopiedVisible.value = true;
  window.clearTimeout(pathCopiedTimer);
  pathCopiedTimer = window.setTimeout(() => {
    pathCopiedVisible.value = false;
  }, 1600);
}

async function copyPathFromMenu() {
  const path = pathMenuPath.value;
  if (!path) return;
  try {
    await writeClipboardText(path);
    showPathCopiedToast();
  } catch {
    // Clipboard may be unavailable.
  }
  closePathMenu();
}

async function appendPathFromMenu() {
  const path = pathMenuPath.value;
  if (!path) return;
  await appendToPrompt(path);
  closePathMenu();
}

async function openUrlFromMenu() {
  const url = pathMenuPath.value;
  if (!url || !isHttpUrl(url)) return;
  try {
    await openUrl(url);
  } catch {
    // Opener may be unavailable.
  }
  closePathMenu();
}

async function appendToPrompt(
  text: string,
  options?: { requirePathInteractions?: boolean },
): Promise<boolean> {
  const requirePathInteractions = options?.requirePathInteractions ?? true;
  const initialAgentId = activeAgentId.value;
  const sanitizedText = text.replace(/[\x00-\x1f\x7f\x80-\x9f]/g, "");
  if (!sanitizedText) return false;
  if ((requirePathInteractions || !initialAgentId) && !pathsInteractiveEnabled()) {
    return false;
  }
  const originSessionId = localSessionId.value;
  const originGeneration = bootstrapGeneration;
  if (!isInputGenerationCurrent(originSessionId, originGeneration, true)) {
    return false;
  }

  const slot = terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  try {
    if (
      !(await waitForInputSlot(slot, true)) ||
      activeAgentId.value !== initialAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation ||
      ((requirePathInteractions || !initialAgentId) && !pathsInteractiveEnabled())
    ) {
      return false;
    }

    const preWriteAgentId = initialAgentId;
    let currentDraft: string;
    let caretPos: number;
    if (preWriteAgentId) {
      const surface = inspectLiveAgentWriteSurface(preWriteAgentId, false, null, true);
      if (
        surface.hasBlockingModal ||
        !surface.hasConfirmedEditableField ||
        !surface.liveDetail?.verifiedEditableBody
      ) {
        return false;
      }
      currentDraft = surface.liveDetail.verifiedEditableBody.text;
      caretPos = surface.liveDetail.verifiedEditableBody.caretOffset;
      const paddingCounts = surface.liveDetail.boxTrailingPaddingCounts;
      const stateHost = rememberDraftInput as DraftInputHost;
      const currentAck = turnTracker.getAcknowledgedDraftState?.(originSessionId, originGeneration);
      const observedCaret = stateHost._pendingExplorerCaret;
      const mutation = stateHost._mutationSeq ?? 0;
      const previousPaint = observedCaret && observedCaret.terminal === terminal &&
        observedCaret.bufferRevision === (stateHost._altReturnVerifySeq ?? 0) &&
        observedCaret.acknowledgedMutation === mutation &&
        observedCaret.bufferType === surface.preparedScreen?.screen.bufferType &&
        observedCaret.sessionId === originSessionId && observedCaret.generation === originGeneration &&
        observedCaret.agentId === preWriteAgentId && observedCaret.incarnation === originRoleIncarnation
        ? observedCaret : null;
      if (paddingCounts) {
        const liveLines = currentDraft.split("\n");
        let lineStart = 0;
        let liveCaretLineIdx = liveLines.length - 1;
        let liveCaretCol = liveLines[liveCaretLineIdx]!.length;
        for (let idx = 0; idx < liveLines.length; idx += 1) {
          const lineLen = liveLines[idx]!.length;
          if (caretPos <= lineStart + lineLen) {
            liveCaretLineIdx = idx;
            liveCaretCol = Math.max(0, caretPos - lineStart);
            break;
          }
          lineStart += lineLen + 1;
        }
        const matchesCellPadding = (ackLines: readonly string[]): boolean =>
          liveLines.length === ackLines.length &&
          liveLines.length === paddingCounts.length &&
          liveLines.every((liveLine, idx) => {
            const ackLine = ackLines[idx]!;
            if (ackLine === liveLine) return true;
            if (!ackLine.startsWith(liveLine)) return false;
            const extra = ackLine.slice(liveLine.length);
            return extra.length <= paddingCounts[idx]! && /^ +$/.test(extra);
          });
        const computeReconstructedCaret = (ackLines: readonly string[]): number => {
          let offset = liveCaretCol;
          for (let idx = 0; idx < liveCaretLineIdx; idx += 1) {
            offset += ackLines[idx]!.length + 1;
          }
          return offset;
        };

        let reconciled = false;
        if (
          !stateHost._cursorState?.opaque &&
          stateHost._cursorState &&
          draftInput.value !== currentDraft
        ) {
          const ackLines = draftInput.value.split("\n");
          if (matchesCellPadding(ackLines)) {
            const reconstructedCaretPos = computeReconstructedCaret(ackLines);
            if (stateHost._cursorState.cursor === reconstructedCaretPos) {
              currentDraft = draftInput.value;
              caretPos = reconstructedCaretPos;
              reconciled = true;
            }
          }
        }
        if (!reconciled) {
          const ackState = currentAck;
          if (
            ackState &&
            ackState.exactCaret &&
            ackState.paddingTrusted &&
            ackState.cursorLine === liveCaretLineIdx &&
            matchesCellPadding(ackState.lines)
          ) {
            const ackDraft = ackState.lines.join("\n");
            if (ackDraft !== currentDraft) {
              currentDraft = ackDraft;
              caretPos = computeReconstructedCaret(ackState.lines);
            }
          }
        }
      }
      if (currentAck && !stateHost._cursorState?.opaque && !surface.hasConfirmedEmptyEdit) {
        const paintedCaretChanged = previousPaint &&
          (previousPaint.relativeCaret !== caretPos || previousPaint.bodyLength !== currentDraft.length);
        if (currentAck.exactCaret && !currentAck.uncertainEdit) {
          if (currentAck.lines.join("\n") !== currentDraft) return false;
          if (previousPaint && !paintedCaretChanged) {
            caretPos = currentAck.cursorCol;
            for (let index = 0; index < currentAck.cursorLine; index += 1) {
              caretPos += currentAck.lines[index]!.length + 1;
            }
          }
        } else if (!paintedCaretChanged &&
          (!surface.changedEditedField || surface.editOrigin?.acknowledgedMutation !== mutation)) {
          return false;
        }
      }
    } else {
      const resolvedDraft = getActiveDraft();
      currentDraft =
        draftInput.value.length > 0 && draftInput.value.trim() === resolvedDraft
          ? draftInput.value
          : resolvedDraft;
      const stateHost = rememberDraftInput as DraftInputHost;
      caretPos =
        currentDraft === draftInput.value && stateHost._cursorState
          ? Math.max(0, Math.min(currentDraft.length, stateHost._cursorState.cursor))
          : currentDraft.length;
    }
    const beforeCaret = currentDraft.slice(0, caretPos);
    const prefix = beforeCaret.length > 0 && !/\s$/.test(beforeCaret) ? " " : "";
    const payload = prefix + sanitizedText;
    const writeTerminal = terminal;
    const isSameWriteScope = () => terminal === writeTerminal &&
      isInputGenerationCurrent(originSessionId, originGeneration) &&
      activeAgentId.value === initialAgentId && terminalInputQueue.roleIncarnation() === originRoleIncarnation;

    try {
      await writeSession(originSessionId!, payload);
    } catch {
      if (isSameWriteScope()) turnTracker.retireAgyDraftReceipt();
      return false;
    }
    if (!isSameWriteScope()) return false;

    commitDirectPromptInsertion(currentDraft, payload, caretPos);
    clearSuggestion();
    terminal?.focus();
    return true;
  } finally {
    slot.release();
  }
}

function getTerminalCellHeight(): number {
  if (!terminal) return 17;
  const core = (terminal as unknown as {
    _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } };
  })._core;
  return core?._renderService?.dimensions?.css?.cell?.height ?? 17;
}

function clearPathDecorations() {
  for (const disposable of pathDecorationDisposables) {
    disposable.dispose();
  }
  pathDecorationDisposables = [];
}

function isPromptPathLine(text: string): boolean {
  return /^(?:PS\s+)?[A-Za-z]:\\[^>\r\n]*>\s*/.test(text);
}

function refreshPathDecorations() {
  if (!terminal || !pathsInteractiveEnabled()) {
    clearPathDecorations();
    return;
  }

  clearPathDecorations();
  const buffer = terminal.buffer.active;
  const cursorLine = buffer.baseY + buffer.cursorY;
  const viewportStart = Math.max(0, buffer.viewportY - 1);
  const viewportEnd = Math.min(buffer.length - 1, buffer.viewportY + terminal.rows + 1);
  const cellHeight = getTerminalCellHeight();

  for (let lineIndex = viewportStart; lineIndex <= viewportEnd; lineIndex++) {
    const line = buffer.getLine(lineIndex);
    if (!line) continue;
    const text = line.translateToString(false);
    if (isPromptPathLine(text)) continue;
    const paths = scanLineForTerminalLinks(text);
    if (paths.length === 0) continue;

    for (const path of paths) {
      const marker = terminal.registerMarker(lineIndex - cursorLine);
      if (!marker || marker.isDisposed) continue;

      const decoration = terminal.registerDecoration({
        marker,
        x: path.start,
        width: Math.max(path.end - path.start, 1),
        height: 1,
        layer: "top",
        backgroundColor: "rgba(0,0,0,0.01)",
      });
      if (!decoration) {
        marker.dispose();
        continue;
      }

      const renderDisposable = decoration.onRender((element) => {
        element.classList.add("terminal-path-underline");
        element.style.pointerEvents = "none";
        element.style.height = "2px";
        element.style.marginTop = `${cellHeight - 2}px`;
        element.style.background = "rgba(0, 212, 170, 0.75)";
        element.style.border = "none";
      });

      pathDecorationDisposables.push({
        dispose: () => {
          renderDisposable.dispose();
          decoration.dispose();
          marker.dispose();
        },
      });
    }
  }
}

function schedulePathDecorations() {
  window.clearTimeout(pathDecorationTimer);
  pathDecorationTimer = window.setTimeout(() => {
    refreshPathDecorations();
  }, 120);
}

function registerPathLinkProvider() {
  if (!terminal) return;
  linkProviderDisposable?.dispose();
  linkProviderDisposable = terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      if (!pathsInteractiveEnabled()) {
        callback(undefined);
        return;
      }
      const line = terminal?.buffer.active.getLine(bufferLineNumber - 1);
      if (!line) {
        callback(undefined);
        return;
      }
      const text = line.translateToString(false);
      const paths = scanLineForTerminalLinks(text);
      callback(
        paths.map((path) => ({
          text: path.text,
          range: pathMatchToLinkRange(path, bufferLineNumber),
          decorations: { underline: true, pointerCursor: true },
          activate(event, linkText) {
            const action = resolveTerminalLinkCtrlClickAction(event, linkText);
            if (action === "open-url") {
              event.preventDefault();
              void openUrl(linkText);
              return;
            }
            if (action === "append-to-prompt") {
              event.preventDefault();
              void appendToPrompt(linkText);
            }
          },
        })),
      );
    },
  });
}

function onTerminalContextMenu(event: MouseEvent) {
  if (!terminal || !pathsInteractiveEnabled()) return;
  const hit = findTerminalLinkAtMouseEvent(terminal, event);
  event.preventDefault();
  pathMenuX.value = event.clientX;
  pathMenuY.value = event.clientY;
  pathMenuHasSelection.value = terminal.hasSelection();
  if (hit) {
    pathMenuPath.value = hit.text;
    pathMenuIsUrl.value = isHttpUrl(hit.text);
  } else {
    pathMenuPath.value = null;
    pathMenuIsUrl.value = false;
  }
  pathMenuOpen.value = true;
}

async function copySelectedText() {
  if (!terminal) return;
  const selection = terminal.getSelection();
  if (selection) {
    try {
      await writeClipboardText(selection);
    } catch {
      // Clipboard may be unavailable.
    }
  }
  closePathMenu();
}

async function pasteText() {
  await handleClipboardPaste(undefined, { fromContextMenu: true });
  closePathMenu();
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

function resolvePaneTheme() {
  return resolveTerminalTheme(props.themeId ?? appearanceState.value.activeThemeId, appearanceState.value.customThemes);
}

function syncPaneTheme() {
  const theme = resolvePaneTheme();
  applyTerminalThemeCssVars(theme);
  if (terminal) {
    terminal.options.theme = theme.xterm;
  }
  blockRenderer?.setTheme(theme);
}

function trimExchanges() {
  const max = autocompleteSettings.value.commandContextCount;
  if (exchanges.value.length > max) {
    exchanges.value = exchanges.value.slice(-max);
  }
}

function finalizeExchange() {
  if (!lastSubmittedCommand) return;
  exchanges.value.push({
    command: lastSubmittedCommand,
    response: stripAnsi(responseBuffer).trim(),
  });
  trimExchanges();
  capturingResponse = false;
  lastSubmittedCommand = "";
  responseBuffer = "";
}

function setSuggestionValue(next: string | null) {
  if (next !== suggestion.value) {
    suggestionOccurrenceId += 1;
  }
  suggestion.value = next;
}

function clearSuggestion() {
  suggestionRequestId += 1;
  suggestionOccurrenceId += 1;
  suggestion.value = null;
  suggestionLoading.value = false;
}

function getActiveDraft(): string {
  return resolveTerminalDraftInput(terminal, draftInput.value);
}

function getAutocompleteDraft(): string {
  return resolveTerminalAutocompleteInput(terminal, draftInput.value);
}

function resolveEnterCommandLine(isEnter: boolean, allowBufferFallback = true): string {
  if (!isEnter) return "";

  const commandLine = getActiveDraft();
  if (normalizeSubmittedCommand(commandLine)) return commandLine;

  if (!allowBufferFallback) return "";

  const fromBuffer = terminal ? readTerminalCurrentInput(terminal).trim() : "";
  if (fromBuffer) return fromBuffer;

  return lastNonEmptyDraft.value.trim();
}

function rememberDraftInput(
  data: string, acknowledgedData: string = data, updateKeyboardDraft = true,
  agyProof?: ReturnType<typeof turnTracker.prepareAgyDraftInput>,
) {
  const stateHost = rememberDraftInput as DraftInputHost;
  stateHost._mutationSeq = (stateHost._mutationSeq ?? 0) + 1;
  stateHost._pendingExplorerCaret = undefined;
  if (!updateKeyboardDraft) {
    turnTracker.onAcknowledgedDraftInput?.(acknowledgedData, {
      sessionId: localSessionId.value,
      generation: bootstrapGeneration,
      agyProof,
    });
    return;
  }
  if (!stateHost._cursorState) {
    stateHost._cursorState = {
      cursor: draftInput.value.length,
      navigated: false,
      opaque: false,
    };
  }
  const opaqueEvent: TerminalDraftOpaqueEvent = {
    lastOpaqueEnd: -1,
    historyReplaced: false,
  };
  draftInput.value = applyTerminalInputDraft(
    draftInput.value,
    data,
    stateHost._cursorState,
    opaqueEvent,
    activeAgentId.value === "codex" && !stateHost._cursorState.opaque,
  );
  if (!stateHost._cursorState.opaque) {
    stateHost._opaqueTracker = null;
  } else {
    let tracker = stateHost._opaqueTracker;
    if (
      !tracker ||
      tracker.generation !== bootstrapGeneration ||
      tracker.sessionId !== localSessionId.value
    ) {
      tracker = {
        generation: bootstrapGeneration,
        sessionId: localSessionId.value,
        historyReplaced: false,
        freshDraft: "",
        freshCursor: { cursor: 0, navigated: false, opaque: false },
      };
      stateHost._opaqueTracker = tracker;
    }
    if (opaqueEvent.historyReplaced) {
      tracker.historyReplaced = true;
    }
    if (opaqueEvent.lastOpaqueEnd !== -1) {
      tracker.freshDraft = "";
      tracker.freshCursor = { cursor: 0, navigated: false, opaque: false };
      const tail = data.slice(opaqueEvent.lastOpaqueEnd);
      if (tail) {
        tracker.freshDraft = applyTerminalInputDraft("", tail, tracker.freshCursor, undefined, activeAgentId.value === "codex");
      }
    } else {
      tracker.freshDraft = applyTerminalInputDraft(
        tracker.freshDraft,
        data,
        tracker.freshCursor,
        undefined,
        activeAgentId.value === "codex",
      );
    }
  }
  if (draftInput.value.trim()) {
    lastNonEmptyDraft.value = draftInput.value;
  } else {
    lastNonEmptyDraft.value = "";
  }
  if (activeAgentId.value) {
    if (data === "\x1b") stateHost._draftEditOrigin = undefined;
    turnTracker.onAcknowledgedDraftInput?.(acknowledgedData, {
      sessionId: localSessionId.value,
      generation: bootstrapGeneration,
      allowUnpositionedDeletionProof: !stateHost._cursorState.opaque,
      agyProof: stateHost._cursorState.opaque ? undefined : agyProof,
    });
  } else {
    stateHost._draftEditOrigin = undefined;
    turnTracker.clearAcknowledgedDraft?.();
  }
  blockRenderer?.notifyDraftInputChanged(draftInput.value);
}

function commitDirectPromptInsertion(
  seedDraft: string,
  payload: string,
  caretPos?: number,
) {
  const stateHost = rememberDraftInput as DraftInputHost;
  const targetCursor =
    caretPos !== undefined
      ? Math.max(0, Math.min(seedDraft.length, caretPos))
      : seedDraft.length;
  if (
    seedDraft !== draftInput.value ||
    (caretPos !== undefined && stateHost._cursorState?.cursor !== targetCursor)
  ) {
    const prev = stateHost._cursorState;
    draftInput.value = seedDraft;
    stateHost._cursorState = {
      cursor: targetCursor,
      navigated: targetCursor < seedDraft.length || Boolean(prev?.navigated),
      opaque: Boolean(prev?.opaque),
    };
  }
  if (activeAgentId.value) {
    stateHost._draftEditOrigin = undefined;
    turnTracker.syncAcknowledgedDraft?.(seedDraft, targetCursor, {
      sessionId: localSessionId.value,
      generation: bootstrapGeneration,
    });
  }
  const sanitized = payload.replace(/\x1b\[20[01]~/g, "");
  rememberDraftInput(`\x1b[200~${sanitized}\x1b[201~`);
}

function canSuggest(): boolean {
  const cfg = autocompleteSettings.value;
  return (
    !isSshSession.value &&
    props.active &&
    cfg.enabled &&
    isTerminalAutocompleteConfigured(cfg) &&
    !activeAgentId.value
  );
}

function scheduleSuggestion() {
  window.clearTimeout(suggestionTimer);
  if (!canSuggest()) {
    clearSuggestion();
    return;
  }

  if (getAutocompleteDraft().trim().length < 2) {
    clearSuggestion();
    return;
  }

  suggestionTimer = window.setTimeout(() => {
    const draft = getAutocompleteDraft().trim();
    if (draft.length < 2) {
      clearSuggestion();
      return;
    }
    void requestSuggestion(draft);
  }, 650);
}

async function requestSuggestion(draft: string) {
  if (!canSuggest()) return;
  const requestId = ++suggestionRequestId;
  suggestionLoading.value = true;
  try {
    const result = await fetchTerminalAutocompleteSuggestion(
      autocompleteSettings.value,
      exchanges.value.slice(-autocompleteSettings.value.commandContextCount),
      draft,
      paneCwd.value,
    );
    if (
      requestId !== suggestionRequestId ||
      !canSuggest() ||
      draft !== getAutocompleteDraft().trim()
    ) {
      return;
    }
    setSuggestionValue(result);
  } catch {
    if (requestId === suggestionRequestId) {
      setSuggestionValue(null);
    }
  } finally {
    if (requestId === suggestionRequestId) suggestionLoading.value = false;
  }
}

async function acceptSuggestion(): Promise<boolean> {
  const selectedSuggestion = suggestion.value;
  if (!selectedSuggestion) return false;
  const initialSuggestionOccurrenceId = suggestionOccurrenceId;
  const originSessionId = localSessionId.value;
  const originGeneration = bootstrapGeneration;
  const initialAgentId = activeAgentId.value;
  if (!isInputGenerationCurrent(originSessionId, originGeneration, true)) {
    return false;
  }
  const draftHost = rememberDraftInput as DraftInputHost;
  const initialMutationSeq = draftHost._mutationSeq ?? 0;
  const initialResolvedDraft = getAutocompleteDraft();
  const initialDraft =
    draftInput.value.length > 0 && draftInput.value.trim() === initialResolvedDraft
      ? draftInput.value
      : initialResolvedDraft;

  const slot = terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  try {
    if (
      !(await waitForInputSlot(slot, true)) ||
      activeAgentId.value !== initialAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation ||
      suggestion.value !== selectedSuggestion ||
      suggestionOccurrenceId !== initialSuggestionOccurrenceId ||
      (draftHost._mutationSeq ?? 0) !== initialMutationSeq ||
      getAutocompleteDraft() !== initialResolvedDraft
    ) {
      return false;
    }

    const preWriteAgentId = initialAgentId;
    if (preWriteAgentId) {
      const surface = inspectLiveAgentWriteSurface(preWriteAgentId);
      if (surface.hasBlockingModal || !surface.hasConfirmedEditableField) {
        return false;
      }
    }

    const toWrite = selectedSuggestion.startsWith(initialDraft)
      ? selectedSuggestion.slice(initialDraft.length)
      : selectedSuggestion.startsWith(initialResolvedDraft)
        ? selectedSuggestion.slice(initialResolvedDraft.length)
        : selectedSuggestion;
    if (!toWrite) return false;
    const writeTerminal = terminal;
    const isSameWriteScope = () => terminal === writeTerminal &&
      isInputGenerationCurrent(originSessionId, originGeneration) &&
      activeAgentId.value === initialAgentId && terminalInputQueue.roleIncarnation() === originRoleIncarnation;

    try {
      await writeSession(originSessionId!, toWrite);
    } catch {
      if (isSameWriteScope()) turnTracker.retireAgyDraftReceipt();
      return false;
    }
    if (!isSameWriteScope()) return false;

    const seedDraft = selectedSuggestion.startsWith(initialDraft)
      ? initialDraft
      : selectedSuggestion.startsWith(initialResolvedDraft)
        ? initialResolvedDraft
        : initialDraft;
    commitDirectPromptInsertion(seedDraft, toWrite);
    clearSuggestion();
    return true;
  } finally {
    slot.release();
  }
}

function isTerminalBufferEmpty(): boolean {
  if (!terminal) return true;
  const buffer = terminal.buffer.active;
  if (buffer.length === 0) return true;
  for (let i = 0; i < buffer.length; i += 1) {
    const line = buffer.getLine(i);
    if (line && line.translateToString(true).trim().length > 0) {
      return false;
    }
  }
  return true;
}

function getTerminalPreviewText(lines = 24): string | null {
  if (!terminal || !bootstrapComplete.value) return null;
  const buffer = terminal.buffer.active;
  
  // Show up to the last `lines` from the bottom of the screen (cursorY)
  // Or just the last N lines of the buffer
  const endLine = buffer.length;
  const startLine = Math.max(0, endLine - lines);
  
  const out = [];
  for (let i = startLine; i < endLine; i++) {
    const line = buffer.getLine(i);
    if (line) out.push(line.translateToString(true));
  }
  return out.join("\n").replace(/\s+$/, "");
}

function cancelPromptKick() {
  window.clearTimeout(promptKickTimer);
  promptKickTimer = undefined;
}

function schedulePromptKick(sessionId: string) {
  cancelPromptKick();
  promptKickTimer = window.setTimeout(() => {
    promptKickTimer = undefined;
    if (!sessionLifecycle.canSend(sessionId, bootstrapGeneration) || !terminal) return;
    if (hasReceivedTerminalOutput || !isTerminalBufferEmpty()) return;
    void writeSession(sessionId, "\r");
  }, PROMPT_KICK_DELAY_MS);
}

function isBootstrapBlocked(): boolean {
  return shouldBlockBootstrap({
    launchError: launchError.value,
    awaitingReady: bootstrapAwaitingLayout,
  });
}

function terminalEventListenersReady(): boolean {
  return areTerminalEventListenersReady({
    outputListenerReady: Boolean(unlistenOutput),
    exitListenerReady: Boolean(unlistenExit),
  });
}

function bootstrapReadyAfterListenerSetup(): boolean {
  return shouldBootstrapTerminalAfterListenerSetup({
    tabActive: props.tabActive,
    outputListenerReady: Boolean(unlistenOutput),
    exitListenerReady: Boolean(unlistenExit),
    hasRestoredSession: Boolean(restoredSessionId),
  });
}

function retryBootstrapAfterListenersReady() {
  void setupTerminalEventListeners().then(() => {
    if (
      disposed ||
      !bootstrapReadyAfterListenerSetup() ||
      localSessionId.value ||
      sessionBootstrap ||
      sessionEndedLocally.value
    ) {
      return;
    }
    void bootstrapSession();
  });
}

function maybeRetryBootstrapWhenReady() {
  if (
    disposed ||
    !props.tabActive ||
    localSessionId.value ||
    sessionBootstrap ||
    sessionEndedLocally.value
  ) {
    return;
  }
  if (isBootstrapBlocked()) return;
  if (!terminalEventListenersReady()) {
    retryBootstrapAfterListenersReady();
    return;
  }

  if (!terminal) {
    if (!containerRef.value) return;
    void mountTerminalWithRetry();
    return;
  }

  if (!fitAddon) return;
  fitAddon.fit();
  if (!isValidPtySize(terminal.cols, terminal.rows)) {
    bootstrapAwaitingLayout = true;
    return;
  }
  bootstrapAwaitingLayout = false;
  launchError.value = null;
  void bootstrapSession();
}

async function ensureSshSession() {
  const generation = bootstrapGeneration;
  const pending = peekPendingSshTerminalLaunch(props.paneId);
  if (!pending || !terminal) {
    throw new Error(
      props.sshEndpointId
        ? "SSH session ended. Reopen this host from the SSH/SFTP manager."
        : "SSH terminal launch configuration is missing.",
    );
  }

  let request = { ...pending.request };
  sshStartupSnippetPending = pending.startupSnippet;
  while (true) {
    if (disposed || generation !== bootstrapGeneration) return;
    try {
      const spawnCols = terminal.cols;
      const spawnRows = terminal.rows;
      const sessionId = await acceptTerminalSpawn(
        sshTerminalSpawn(request, spawnCols, spawnRows, null),
        () => !disposed && generation === bootstrapGeneration,
        killBootstrapSession,
      );
      if (disposed || generation !== bootstrapGeneration) {
        await killBackendSession(sessionId);
        return;
      }
      bindSessionId(sessionId, { cols: spawnCols, rows: spawnRows });
      if (!await attachSessionOutput(sessionId, generation)) return;
      bootstrapComplete.value = true;
      launchError.value = null;
      emit("sessionCreated", props.paneId, sessionId);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hostKeyError = parseSshConnectError(message);
      if (hostKeyError?.code === "HOST_KEY_UNKNOWN") {
        const trusted = await pending.trustHostKey(hostKeyError);
        if (!trusted) throw err;
        request = { ...request, acceptHostKey: true };
        continue;
      }
      throw err;
    }
  }
}

async function flushPendingBootstrapInput() {
  if (pendingInputFlush) return pendingInputFlush;
  const id = localSessionId.value;
  const generation = bootstrapGeneration;
  if (!id || !sessionLifecycle.canSend(id, generation)) return;
  pendingInputFlush = (async () => {
    while (pendingBootstrapInput.length && sessionLifecycle.canSend(id, generation)) {
      const nextItem = pendingBootstrapInput[0]!;
      if (nextItem.generation !== undefined && nextItem.generation !== generation) {
        pendingBootstrapInput.shift();
        continue;
      }
      if (
        nextItem.expectedRole &&
        (activeAgentId.value !== nextItem.expectedRole.agentId ||
          terminalInputQueue.roleIncarnation() !== nextItem.expectedRole.incarnation)
      ) {
        pendingBootstrapInput.shift();
        continue;
      }
      const writeAgentId = activeAgentId.value;
      const writeRoleIncarnation = terminalInputQueue.roleIncarnation();
      const dispatched = nextItem.prepareDispatch?.(id, generation);
      const payloadToWrite = dispatched ? dispatched.payload : nextItem.payload;
      const intendedLaunchAgentId = dispatched?.intendedLaunchAgentId ?? null;
      try {
        await writeSession(id, payloadToWrite);
      } catch {
        nextItem.onDispatchSettled?.();
        break;
      }
      pendingBootstrapInput.shift();
      if (!disposed && localSessionId.value === id && bootstrapGeneration === generation) {
        const sameRole =
          activeAgentId.value === writeAgentId &&
          terminalInputQueue.roleIncarnation() === writeRoleIncarnation &&
          (!nextItem.expectedRole ||
            (activeAgentId.value === nextItem.expectedRole.agentId &&
              terminalInputQueue.roleIncarnation() === nextItem.expectedRole.incarnation));
        const earlyIntendedLaunch =
          !sameRole &&
          writeAgentId === null &&
          intendedLaunchAgentId !== null &&
          activeAgentId.value === intendedLaunchAgentId &&
          terminalInputQueue.roleIncarnation() === writeRoleIncarnation + 1 &&
          (!nextItem.expectedRole ||
            (nextItem.expectedRole.agentId === null &&
              nextItem.expectedRole.incarnation === writeRoleIncarnation));
        try {
          if (sameRole || earlyIntendedLaunch) {
            nextItem.onCommitted?.(id, generation, { earlyIntendedLaunch });
          }
        } finally {
          nextItem.onDispatchSettled?.();
        }
      } else {
        nextItem.onDispatchSettled?.();
      }
    }
  })().finally(() => { pendingInputFlush = null; });
  return pendingInputFlush;
}

async function bootstrapSession() {
  if (
    disposed ||
    sessionEndedLocally.value ||
    (!props.tabActive && !restoredSessionId) ||
    localSessionId.value ||
    isBootstrapBlocked() ||
    !terminal ||
    !fitAddon
  ) {
    return;
  }
  if (!terminalEventListenersReady()) {
    retryBootstrapAfterListenersReady();
    return;
  }
  if (sessionBootstrap) return sessionBootstrap;

  sessionBootstrap = (async () => {
    const generation = bootstrapGeneration;
    try {
      if (disposed || generation !== bootstrapGeneration) return;
      bootstrapComplete.value = false;
      launchError.value = null;
      await nextTick();
      if (props.tabActive) {
        fitAddon!.fit();
      }
      if (restoredSessionId) {
        const sessionId = restoredSessionId;
        restoredSessionId = null;
        bindSessionId(
          sessionId,
          isValidPtySize(props.initialCols ?? 0, props.initialRows ?? 0)
            ? { cols: props.initialCols!, rows: props.initialRows! }
            : undefined,
        );
        if (!await attachSessionOutput(sessionId, generation)) return;
        bootstrapComplete.value = true;
        emit("sessionCreated", props.paneId, sessionId);
        if (!isSshSession.value) {
          schedulePromptKick(sessionId);
        }
      } else if (isSshSession.value) {
        await ensureSshSession();
        if (localSessionId.value && sessionLifecycle.canSend(localSessionId.value, generation)) {
          bootstrapComplete.value = true;
        }
      } else {
        const cwd =
          props.initialCwd && props.initialCwd !== "~" ? props.initialCwd : undefined;
        let layoutWaitFrames = 0;
        while (
          !disposed &&
          generation === bootstrapGeneration &&
          props.tabActive &&
          !localSessionId.value
        ) {
          fitAddon!.fit();
          if (!isValidPtySize(terminal!.cols, terminal!.rows)) {
            layoutWaitFrames += 1;
            if (layoutWaitFrames >= PTY_LAYOUT_WAIT_MAX_FRAMES) {
              bootstrapAwaitingLayout = true;
              launchError.value = "Terminal layout not ready";
              emit("sessionLaunchFailed", props.paneId, launchError.value);
              break;
            }
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            });
            continue;
          }
          layoutWaitFrames = 0;
          bootstrapAwaitingLayout = false;
          const spawnCols = terminal!.cols;
          const spawnRows = terminal!.rows;
          let sessionId: string;
          try {
            sessionId = await spawnTerminalWithTimeout(
              props.shellId,
              spawnCols,
              spawnRows,
              cwd,
            );
          } catch (err) {
            if (disposed || generation !== bootstrapGeneration) break;
            const message = err instanceof Error ? err.message : String(err);
            launchError.value = message;
            emit("sessionLaunchFailed", props.paneId, message);
            if (message.includes("timed out")) {
              bootstrapAwaitingLayout = true;
            }
            break;
          }
          if (disposed || generation !== bootstrapGeneration) {
            bootstrappingSessionId = null;
            await killBootstrapSession(sessionId);
            break;
          }
          notifySessionBootstrapping(sessionId);
          launchError.value = null;
          if (disposed || generation !== bootstrapGeneration) {
            bootstrappingSessionId = null;
            await killBootstrapSession(sessionId);
            break;
          }
          bindSessionId(sessionId, { cols: spawnCols, rows: spawnRows });
          if (!await attachSessionOutput(sessionId, generation)) break;
          bootstrapComplete.value = true;
          emit("sessionCreated", props.paneId, sessionId);
          schedulePromptKick(sessionId);
          break;
        }
      }
      if (bootstrapComplete.value && terminal && fitAddon && props.tabActive) {
        fitAddon.fit();
        void syncPtyResize();
      }
      await flushPendingBootstrapInput();
    } catch (err) {
      if (disposed || generation !== bootstrapGeneration) return;
      pendingBootstrapInput.length = 0;
      const failedSessionId = resolveSessionIdToKill();
      localSessionId.value = null;
      backendSessionId.value = null;
      bootstrappingSessionId = null;
      await killBackendSessionIfPresent(failedSessionId);
      bootstrapComplete.value = false;
      bootstrapAwaitingLayout = false;
      const message = err instanceof Error ? err.message : String(err);
      launchError.value = message;
      emit("sessionLaunchFailed", props.paneId, message);
      terminal?.writeln(`\r\n[launch failed] ${message}`);
      pushAppToast(`Terminal launch failed: ${message}`, "error");
    } finally {
      if (generation === bootstrapGeneration) sessionBootstrap = null;
      const shouldRetry =
        !disposed &&
        (props.tabActive || Boolean(restoredSessionId)) &&
        generation === bootstrapGeneration &&
        !localSessionId.value &&
        !sessionEndedLocally.value &&
        !launchError.value &&
        !isBootstrapBlocked();
      if (shouldRetry) {
        void bootstrapSession();
      }
    }
  })();

  return sessionBootstrap;
}

function handleTerminalBufferChange(bufferType: "normal" | "alternate") {
  const draftHost = rememberDraftInput as DraftInputHost;
  draftHost._draftEditOrigin = undefined;
  draftHost._pendingExplorerCaret = undefined;
  const prevTransition = draftHost._pendingBufferTransition;
  draftHost._pendingBufferTransition = {
    sawAlternate: Boolean(prevTransition?.sawAlternate) || bufferType === "alternate",
    finalType: bufferType,
  };
  draftHost._altReturnVerifySeq = (draftHost._altReturnVerifySeq ?? 0) + 1;
  if (bufferType === "alternate") {
    draftHost._altReturnAmbiguous = null;
  } else if (activeAgentId.value && !isSshSession.value) {
    draftHost._altReturnAmbiguous = {
      sessionId: localSessionId.value,
      generation: bootstrapGeneration,
      agentId: activeAgentId.value,
      incarnation: terminalInputQueue.roleIncarnation(),
    };
  }
}

function trackCwd(data: string) {
  const draftHost = rememberDraftInput as DraftInputHost;
  const stagedTransition = draftHost._pendingBufferTransition ?? null;
  draftHost._pendingBufferTransition = null;

  const enteredAlternateBuffer = Boolean(stagedTransition?.sawAlternate);
  const endedOnAlternateBuffer = stagedTransition?.finalType === "alternate";
  const leftAlternateToNormal = stagedTransition?.finalType === "normal";

  if (enteredAlternateBuffer || looksLikeTuiTransition(data)) {
    tuiModeActive.value = true;
    clearPathDecorations();
    blockRenderer?.setAlternateBuffer(
      endedOnAlternateBuffer ||
        (!leftAlternateToNormal && terminal?.buffer.active.type === "alternate"),
    );
    void syncActiveAgentFromProcess();
  }

  const scan = appendPromptScanBuffer(promptScanBuffer, data);
  promptScanBuffer = scan.buffer;

  const next = applyAgentExitHandshakeFromOutput(
    data,
    {
      activeAgentId: activeAgentId.value,
      agentExitConfirmPending: agentExitConfirmPending.value,
      promptClearSuppressUntil: promptClearSuppressUntil.value,
    },
    scan.trailingPrompt,
  );

  let clearedAgentId: CliAgentId | null = null;
  if (next.activeAgentId !== activeAgentId.value) {
    if (activeAgentId.value && !next.activeAgentId) {
      clearedAgentId = activeAgentId.value;
      window.clearTimeout(exitMarkerCorroborateTimer);
      exitMarkerCorroborateTimer = undefined;
      const corroborated = armedExitMarkers.corroborateExit({
        sessionId: localSessionId.value,
        generation: bootstrapGeneration,
        agentId: clearedAgentId,
        roleIncarnation: terminalInputQueue.roleIncarnation(),
      });
      if (corroborated) {
        applyCorroboratedExitMarker(corroborated, { clearAgentNow: true, emitChange: true });
      } else {
        const cleanExit = resolveCleanExitForTurnTracker(agentExitDisposition.value);
        agentExitDisposition.value = "unknown";
        markAgentExitHandledLocally();
        scheduleAgentResyncAfterClear();
        setActiveAgent(null, true, { cleanExit });
      }
    } else {
      if (next.activeAgentId) {
        clearAgentExitTracking();
      }
      setActiveAgent(next.activeAgentId);
    }
  }
  agentExitConfirmPending.value = next.agentExitConfirmPending;

  // Leaving alternate buffer to normal-buffer paint without a confirmed shell prompt does not
  // certify ongoing local agent ownership. Hold automatic agent-directed writes until one scoped
  // native process check positively confirms the same live agent, or until the role retires.
  if (leftAlternateToNormal && activeAgentId.value && !isSshSession.value) {
    const expectedSessionId = localSessionId.value;
    const expectedGeneration = bootstrapGeneration;
    const expectedAgentId = activeAgentId.value;
    const expectedIncarnation = terminalInputQueue.roleIncarnation();
    const verifySeq = draftHost._altReturnVerifySeq ?? 0;
    draftHost._altReturnAmbiguous = {
      sessionId: expectedSessionId,
      generation: expectedGeneration,
      agentId: expectedAgentId,
      incarnation: expectedIncarnation,
    };
    if (expectedSessionId && typeof queryTerminalActiveAgent === "function") {
      void queryTerminalActiveAgent(expectedSessionId)
        .then((detected) => {
          if (
            disposed ||
            draftHost._altReturnVerifySeq !== verifySeq ||
            localSessionId.value !== expectedSessionId ||
            bootstrapGeneration !== expectedGeneration ||
            activeAgentId.value !== expectedAgentId ||
            terminalInputQueue.roleIncarnation() !== expectedIncarnation
          ) {
            return;
          }
          const detectedId =
            typeof parseDetectedCliAgentId === "function"
              ? parseDetectedCliAgentId(detected)
              : null;
          if (detectedId === expectedAgentId) {
            draftHost._altReturnAmbiguous = null;
          }
        })
        .catch(() => {
          // Keep ambiguous hold active until positively corroborated or retired.
        });
    }
  }

  if (!next.trailingPrompt) return;
  if (next.activeAgentId) return;
  if (!isPlausiblePromptCwd(next.trailingPrompt.cwd)) return;

  tuiModeActive.value = false;
  blockRenderer?.setAlternateBuffer(false);
  blockRenderer?.setPaneCwd(next.trailingPrompt.cwd);
  blockRenderer?.finalizeOnPromptReady();
  paneCwd.value = next.trailingPrompt.cwd;
  finalizeExchange();
  promptScanBuffer = "";
  emit("cwdChanged", props.paneId, next.trailingPrompt.cwd);
  const ctx = notificationContext();
  if (!clearedAgentId && shouldMarkUnseenFromPrompt(ctx, null)) {
    emit("notificationReceived", props.paneId, {
      kind: "ready",
      completedAgentId: null,
    });
    awaitingOutputSinceFocus.value = false;
  }
  emit("promptReady", props.paneId);
  scheduleSuggestion();
}

function handleOutputNotification() {
  // BEL and OSC notifications are handled strictly once via xterm's own parser hooks.
  if (!shouldMarkUnseenFromOutput(notificationContext())) return;

  window.clearTimeout(outputNotifyTimer);
  outputNotifyTimer = window.setTimeout(() => {
    emitNotificationIfNeeded(shouldMarkUnseenFromOutput, { kind: "output" });
    awaitingOutputSinceFocus.value = false;
  }, OUTPUT_NOTIFY_DEBOUNCE_MS);
}

function recordShellCommand(
  data: string,
  preferredLine: string,
  armedAgentId: CliAgentId | null,
  sessionId: string | null,
  generation: number,
  opts?: { earlyIntendedPromotion?: boolean; agySubmission?: AgySubmissionCommit },
): void {
  pendingInput.value += data;
  if (!pendingInput.value.includes("\r") && !pendingInput.value.includes("\n")) {
    return;
  }

  finalizeExchange();

  const pendingBeforeEnter = pendingInput.value.split(/[\r\n]/, 1)[0] ?? "";
  const fromPending = normalizeSubmittedCommand(applyTerminalInputDraft("", pendingBeforeEnter));
  pendingInput.value = "";
  const command =
    normalizeSubmittedCommand(preferredLine) ||
    fromPending ||
    normalizeSubmittedCommand(lastNonEmptyDraft.value);
  if (!opts?.earlyIntendedPromotion) {
    clearDraftState();
  }
  if (!isRecordableCommand(command)) {
    return;
  }

  if (!opts?.earlyIntendedPromotion) {
    const agentId = detectCliAgent(command);
    if (agentId) {
      const nextIncarnation =
        activeAgentId.value === agentId
          ? terminalInputQueue.roleIncarnation()
          : terminalInputQueue.roleIncarnation() + 1;
      const hasInitialPromptArg = commandHasAgentPromptArg(command);
      setActiveAgent(agentId, true, {
        hasInitialPromptArg,
        agySubmission: opts?.agySubmission && { ...opts.agySubmission, roleIncarnation: nextIncarnation },
      });
      if (armedAgentId === agentId) {
        armExitMarkerForLaunch(agentId, sessionId, generation, nextIncarnation);
      }
    } else if (isAgentExitCommand(command) && isSshSession.value && !tuiModeActive.value) {
      window.clearTimeout(sshExitFallbackTimer);
      sshExitFallbackTimer = window.setTimeout(() => {
        if (localSessionId.value) {
          void shutdownSession(true);
        }
      }, 500);
    }
  }

  lastSubmittedCommand = command;
  capturingResponse = true;
  responseBuffer = "";
  awaitingOutputSinceFocus.value = true;
  if (!isSshSession.value) {
    blockRenderer?.noteSubmittedCommand(command);
  }
  clearSuggestion();
  emit("commandSubmitted", command);
}

function prepareAcknowledgedAgentEdit(
  data: string,
  targetAgentId: CliAgentId | null,
  targetSessionId: string | null,
  targetGeneration: number,
) {
  const draftHost = rememberDraftInput as DraftInputHost;
  let applyDraftBase: (() => void) | undefined;
  let beforeEdit: AgentDraftEditOrigin | undefined;
  if (
    !targetAgentId ||
    data === "\x1b" ||
    data === "\x03" ||
    typeof terminal === "undefined" ||
    !terminal ||
    typeof inspectOpaqueAgentComposerDetail !== "function"
  ) {
    return;
  }
  const preAckState = turnTracker.getAcknowledgedDraftState?.(
    targetSessionId,
    targetGeneration,
  );
  const mayEdit = mayEditAgentDraft(data, preAckState, Boolean(draftHost._draftEditOrigin));
  type DraftInputProof = ReturnType<typeof turnTracker.prepareAgyDraftInput>;
  type CommitEdit = (remember: (proof?: DraftInputProof) => void) => void;
  const mayProveAgy = (targetAgentId === "agy" || targetAgentId === "gemini") &&
    !draftHost._cursorState?.opaque && !draftHost._draftEditOrigin && !mayEdit?.mayReplace;
  const scope = { sessionId: targetSessionId, generation: targetGeneration, roleIncarnation: terminalInputQueue.roleIncarnation() };
  let agyProof = mayProveAgy ? turnTracker.prepareAgyDraftInput(targetAgentId, scope) : undefined;
  const startsText = !/[\x00-\x1f\x7f]/.test(data) || data === "\x1b\r" ||
    (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~"));
  const mayStartAgyDraft = mayProveAgy && !agyProof && (!preAckState ||
    (preAckState.exactCaret && !preAckState.uncertainEdit && !preAckState.unretained &&
      !preAckState.screenMatchLost && preAckState.lines.length === 1 && preAckState.lines[0] === ""));
  const startsAgyDraft = mayStartAgyDraft && (startsText || turnTracker.canStartAgyDraftWithChunk(data));
  if (!mayEdit && preAckState?.unretained) return;
  if (!startsAgyDraft && !mayEdit && (!preAckState || (preAckState.exactCaret && !preAckState.uncertainEdit))) {
    const observedTerminal = terminal;
    const bufferRevision = draftHost._altReturnVerifySeq;
    const commit: CommitEdit | undefined = agyProof ? remember => remember(
      observedTerminal === terminal && bufferRevision === draftHost._altReturnVerifySeq ? agyProof : undefined,
    ) : undefined;
    return commit;
  }
  const surface = inspectLiveAgentWriteSurface(targetAgentId, false, null, true);
  const preDetail = surface.liveDetail;
  const frame = surface.preparedScreen?.screen;
  if (surface.hasBlockingModal || surface.hasAlternateReturnAmbiguity || !frame || !preDetail) return;
  const body = preDetail.verifiedEditableBody;
  agyProof = mayProveAgy && surface.preparedScreen === surface.preparedForSubmission
    ? turnTracker.prepareAgyDraftInput(targetAgentId, scope, {
      screen: frame, completeEmpty: preDetail.hasCompleteEmptyField === true, body,
      continueUnseen: true,
    }) : undefined;
  const observedTerminal = terminal;
  const bufferRevision = draftHost._altReturnVerifySeq ?? 0;
  const mutation = draftHost._mutationSeq ?? 0;
  const observation = {
    sessionId: targetSessionId,
    generation: targetGeneration,
    agentId: targetAgentId,
    incarnation: terminalInputQueue.roleIncarnation(),
    terminal: observedTerminal,
    bufferRevision,
    acknowledgedMutation: mutation + 1,
    bufferType: frame.bufferType,
  };
  // Explorer tracks delayed paint separately from edit settlement.
  const beforeMotion = mayEdit?.movesCaretOnly && body &&
    (preAckState?.unretained || preAckState?.lines.join("\n") === body.text)
    ? { ...observation, relativeCaret: body.caretOffset, bodyLength: body.text.length }
    : undefined;
  const stillCurrent = () =>
    terminal === observedTerminal && bufferRevision === (draftHost._altReturnVerifySeq ?? 0);
  const commit: CommitEdit = remember => {
    if (!stillCurrent()) return;
    applyDraftBase?.();
    remember(agyProof);
    if (beforeMotion) draftHost._pendingExplorerCaret = beforeMotion;
    if (!beforeEdit) return;
    const acknowledged = turnTracker.getAcknowledgedDraftState?.(targetSessionId, targetGeneration);
    if (acknowledged && (acknowledged.uncertainEdit || !acknowledged.exactCaret)) {
      draftHost._draftEditOrigin = beforeEdit;
    }
  };
  if (surface.hasConfirmedEmptyEdit) {
    applyDraftBase = () => {
      if (!stillCurrent()) return;
      clearDraftState(false);
      turnTracker.syncAcknowledgedDraft?.("", 0, { sessionId: targetSessionId, generation: targetGeneration });
    };
  }
  if (preAckState && (!preAckState.exactCaret || preAckState.uncertainEdit) && body) {
    if (preDetail.fieldMatch === "empty" && !preAckState.uncertainEdit) {
      const recalled = draftHost._cursorState?.opaque && draftHost._opaqueTracker?.historyReplaced &&
        !draftHost._opaqueTracker.freshDraft;
      if (recalled || (preAckState.lines.length === 1 && !preAckState.lines[0])) {
        applyDraftBase = () => { if (stillCurrent()) turnTracker.clearAcknowledgedDraft?.(); };
      }
      return commit;
    }
    if (preDetail.fieldMatch === "foreign_occupied" && (!surface.editOrigin || surface.changedEditedField) &&
      !preAckState.unretained && turnTracker.canRetainDraftBody(body.text)) {
      applyDraftBase = () => {
        if (!stillCurrent()) return;
        if (surface.editOrigin && draftHost._cursorState && !draftHost._cursorState.opaque) {
          draftInput.value = body.text;
          draftHost._cursorState.cursor = body.caretOffset;
        }
        draftHost._draftEditOrigin = undefined;
        turnTracker.syncAcknowledgedDraft?.(body.text, body.caretOffset, {
          sessionId: targetSessionId,
          generation: targetGeneration,
          trustPadding: false,
        });
      };
    }
  }
  if (!mayEdit?.observesEdit) return commit;
  const unresolved = !applyDraftBase && surface.editOrigin;
  if (unresolved) {
    beforeEdit = unresolved.acknowledgedMutation === mutation
      ? {
          ...unresolved,
          acknowledgedMutation: mutation + 1,
          mayReplace: unresolved.mayReplace || mayEdit.mayReplace,
          deletionOnly: unresolved.deletionOnly && !mayEdit.mayReplace && !mayEdit.mayAddText,
          ...(mayEdit.mayReplace || mayEdit.mayAddText ? { blocksEmptySettlement: true } : {}),
        }
      : unresolved;
    return commit;
  }
  const lines = applyDraftBase && body ? body.text.split("\n") :
    turnTracker.getAcknowledgedDraftLines?.(targetSessionId, targetGeneration) ?? preAckState?.lines ?? [];
  const ownsCompleteBody = !!body && lines.join("\n") === body.text;
  const renderedBodyLength = preAckState?.unretained && body?.text ? body.text.length : undefined;
  const renderedOwnedDraft = Boolean(surface.preparedScreen?.analysis.matchedAcknowledgedDraft ||
    preDetail.hasAcknowledgedDraftAtBlankCaret || ownsCompleteBody || renderedBodyLength !== undefined);
  beforeEdit = {
    ...observation,
    relativeCaret: body?.caretOffset,
    renderedOwnedDraft,
    priorWasEmpty: preDetail.fieldMatch === "empty",
    mayReplace: mayEdit.mayReplace,
    deletionOnly: ownsCompleteBody && !mayEdit.mayReplace && !mayEdit.mayAddText,
    renderedBodyLength,
    lines,
  };
  return commit;
}

async function forwardTerminalInput(
  data: string,
  opts?: {
    isMultilineOverride?: boolean;
    _reservedSlot?: GenerationInputSlot;
    _expectedRole?: {
      agentId: CliAgentId | null;
      incarnation: number;
    };
    _onCommitted?: () => void;
  },
) {
  if (disposed || sessionLifecycle.isEnding()) return;
  const expectedRole = opts?._expectedRole;
  const isExpectedRoleCurrent = () =>
    !expectedRole ||
    (activeAgentId.value === expectedRole.agentId &&
      terminalInputQueue.roleIncarnation() === expectedRole.incarnation);
  if (!isExpectedRoleCurrent()) return;

  // Serialize PTY input writes and draft/turn state commits strictly in dispatch order per session
  // generation so fast typing/paste/direct writes followed immediately by Enter observe prior
  // accepted state, while retired generations never block replacement sessions and callers holding
  // a reserved slot never deadlock on a nested wait.
  const inheritedSlot = opts?._reservedSlot;
  const slot =
    inheritedSlot ?? terminalInputQueue.reserve(localSessionId.value, bootstrapGeneration);
  let agySubmission: AgySubmissionCommit | undefined;

  try {
    if (!(await waitForInputSlot(slot)) || !isExpectedRoleCurrent()) {
      return;
    }

    // Snapshot pre-write shell vs active-agent context and live draft after prior writes commit.
    const preWriteAgentId = activeAgentId.value;
    const preWriteRoleIncarnation = terminalInputQueue.roleIncarnation();
    const preWriteStatus = turnTracker.snapshot().status;
    const preWriteSessionId = localSessionId.value;
    const preWriteGeneration = bootstrapGeneration;
    const preWriteDraft = draftInput.value;
    const draftHost = rememberDraftInput as DraftInputHost;
    const cursorState = draftHost._cursorState;

    const isMultiline = Boolean(opts?.isMultilineOverride);
    const acknowledgedInput = isMultiline && data === "\n" ? "\x1b\r" : data;
    const submitBoundaries = isMultiline ? [] : getTerminalSubmitBoundaries(data);
    const isEnter = submitBoundaries.length > 0;
    const shellEnter = !isMultiline && /[\r\n]/.test(data) && data !== "\x1b\r" && data !== "\n";
    const firstAgentInput = submitBoundaries.length ? data.slice(0, submitBoundaries[0]) : data;

    // Derive submit classification, command line, and launch plan from the live role, draft,
    // cursor, and turn status at actual dispatch time (both on immediate writes and when each
    // queued pre-bootstrap FIFO item dispatches after earlier chunks have committed).
    const resolveDispatchPlan = (
      dispatchAgentId: CliAgentId | null,
      dispatchSessionId: string | null,
      dispatchGeneration: number,
      dispatchStatus: ReturnType<typeof turnTracker.snapshot>["status"],
      dispatchDraft: string,
      dispatchCursorState: TerminalDraftCursorState | undefined,
      input = dispatchAgentId ? firstAgentInput : data,
      useLiveEvidence = true,
      submits = dispatchAgentId ? isEnter : shellEnter,
    ) => {
      const isStandaloneEnter = input === "\r" || input === "\n" || input === "\r\n";
      const rawOpaqueTracker = draftHost._opaqueTracker;
      const validOpaqueTracker =
        rawOpaqueTracker &&
        rawOpaqueTracker.generation === dispatchGeneration &&
        rawOpaqueTracker.sessionId === dispatchSessionId
          ? rawOpaqueTracker
          : null;
      const acknowledged = dispatchAgentId && submits
        ? turnTracker.getAcknowledgedDraftState?.(dispatchSessionId, dispatchGeneration)
        : null;
      const acknowledgedText = acknowledged && !acknowledged.uncertainEdit
        ? acknowledged.lines.join("\n")
        : "";
      const unretainedIntent = acknowledged?.unretained?.intent;
      const compactKind = unretainedIntent === "unknown" ? null : unretainedIntent ?? null;

      // When local draft tracking is opaque (e.g. provider history recall via Up/Down/Ctrl+P/N or
      // Readline bindings), standalone Enter must NEVER trust stale pre-history shadow text.
      // Classify AND route authoritatively from the live editable composer, falling back to verified
      // fresh post-opaque printable text only when viewport echo has not landed yet (or when an
      // unknown editor received non-history Tab completion).
      let resolvedOpaqueKind: OpaqueAgentComposerInputKind | null = null;
      let verifiedSubmitBody: { text: string; caretOffset: number } | undefined;
      let preparedForSubmission: ReturnType<typeof prepareLiveScreenAnalysis> | null = null;
      if (
        dispatchAgentId &&
        submits &&
        useLiveEvidence &&
        !isMultiline &&
        dispatchStatus !== "needs_approval" &&
        dispatchStatus !== "needs_input"
      ) {
        const edit = draftHost._draftEditOrigin;
        const hasCurrentEdit = acknowledged?.uncertainEdit && edit &&
          edit.bufferRevision === (draftHost._altReturnVerifySeq ?? 0) &&
          edit.sessionId === dispatchSessionId && edit.generation === dispatchGeneration &&
          edit.agentId === dispatchAgentId && edit.incarnation === terminalInputQueue.roleIncarnation();
        if (hasCurrentEdit) {
          const surface = inspectLiveAgentWriteSurface(dispatchAgentId, false, null, true);
          preparedForSubmission = surface.preparedForSubmission;
          const detail = surface.liveDetail;
          const hasRetainedBody = surface.preparedScreen?.analysis.matchedAcknowledgedDraft &&
            acknowledged?.exactCaret && acknowledged.lines.some((line) => line.trim());
          if (!isStandaloneEnter) {
            if (surface.hasBlockingModal || surface.hasAlternateReturnAmbiguity) {
              resolvedOpaqueKind = "unknown";
            } else if (surface.hasConfirmedEmptyEdit ||
              (surface.hasConfirmedEditableField && (surface.changedEditedField || hasRetainedBody))) {
              verifiedSubmitBody = detail?.verifiedEditableBody;
            }
          } else if (surface.hasConfirmedEmptyEdit) {
            resolvedOpaqueKind = "empty";
          } else if (!surface.hasBlockingModal && surface.hasConfirmedEditableField && detail &&
            (surface.changedEditedField || hasRetainedBody)) {
            resolvedOpaqueKind = detail.kind;
          } else if (!surface.hasBlockingModal && !surface.hasAlternateReturnAmbiguity &&
            (compactKind || (surface.editOrigin?.renderedOwnedDraft && acknowledged?.preservesTask))) {
            resolvedOpaqueKind = compactKind ?? "prompt";
          } else if (!edit.mayReplace || !dispatchCursorState?.opaque) {
            resolvedOpaqueKind = "unknown";
          }
        }
        // Opaque history/chooser navigation already uses the normal live-editor classification
        // for manual input. An edit observation also gives these callbacks a safe empty recovery.
        if (isStandaloneEnter && resolvedOpaqueKind === null && dispatchCursorState?.opaque) {
          let liveKind: OpaqueAgentComposerInputKind = "unknown";
          if (typeof terminal !== "undefined" && terminal) {
            const screen = captureXtermLiveBottomScreen(terminal);
            preparedForSubmission = turnTracker.prepareAcknowledgedScreen(screen, dispatchAgentId, {
              sessionId: dispatchSessionId, generation: dispatchGeneration, roleIncarnation: terminalInputQueue.roleIncarnation(),
            });
            liveKind = inspectOpaqueAgentComposerInput(terminal, preparedForSubmission);
          }
          const freshPostOpaque = validOpaqueTracker
            ? normalizeSubmittedCommand(validOpaqueTracker.freshDraft)
            : "";
          const freshPostOpaqueKind: OpaqueAgentComposerInputKind | null = freshPostOpaque
            ? isAgentExitCommand(freshPostOpaque)
              ? "exit"
              : isSlashAgentCommand(freshPostOpaque)
                ? "slash"
                : "prompt"
            : null;

          if (liveKind === "prompt" || liveKind === "slash") {
            resolvedOpaqueKind = liveKind;
          } else if (liveKind === "exit") {
            resolvedOpaqueKind = freshPostOpaqueKind === "prompt" ? "prompt" : "exit";
          } else if (freshPostOpaqueKind !== null) {
            resolvedOpaqueKind = freshPostOpaqueKind;
          } else if (liveKind === "empty") {
            resolvedOpaqueKind = "empty";
          } else if (!validOpaqueTracker?.historyReplaced && acknowledgedText.trim()) {
            const nonHistoryCmd = normalizeSubmittedCommand(acknowledgedText.replace(/\n/g, " "));
            resolvedOpaqueKind = isAgentExitCommand(nonHistoryCmd)
              ? "exit"
              : isSlashAgentCommand(nonHistoryCmd)
                ? "slash"
                : "prompt";
          } else {
            resolvedOpaqueKind = "unknown";
          }
        }
      }

      if (dispatchAgentId && submits && resolvedOpaqueKind === null) {
        resolvedOpaqueKind = !isStandaloneEnter && dispatchCursorState?.opaque && !verifiedSubmitBody
          ? "unknown"
          : turnTracker.inspectAcknowledgedSubmission?.(
              input, dispatchSessionId, dispatchGeneration, verifiedSubmitBody,
            ) ?? "unknown";
      }

      // The scoped 2D acknowledgement owns ordinary active-agent input, including a known empty.
      const hasLiveAgentDraftText =
        resolvedOpaqueKind !== null
          ? resolvedOpaqueKind === "prompt" || resolvedOpaqueKind === "slash" || resolvedOpaqueKind === "exit"
          : Boolean(acknowledgedText.trim());
      const inputAction = dispatchAgentId
        ? classifyTerminalInputSubmit(input, {
            currentStatus: dispatchStatus,
            hasDraftText: hasLiveAgentDraftText,
            isMultilineOverride: isMultiline,
            isFreeTextQuestion: useLiveEvidence && dispatchStatus === "needs_input" && /^[1-9]$/.test(input) &&
              inspectLiveAgentWriteSurface(dispatchAgentId).widget?.isFreeTextQuestion === true,
          })
        : "none";
      const resolvedSubmitAction = inputAction === "prompt_submit" &&
        (resolvedOpaqueKind === "empty" || resolvedOpaqueKind === "unknown" ||
          (resolvedOpaqueKind === "exit" && dispatchCursorState?.opaque))
        ? "none"
        : inputAction;

      let resolvedCommandLine = "";
      if (!dispatchAgentId && submits) {
        if (isStandaloneEnter) {
          resolvedCommandLine = resolveEnterCommandLine(true, true);
        } else {
          const lineHead = data.split(/[\r\n]/, 1)[0] ?? "";
          resolvedCommandLine = dispatchDraft
            ? applyTerminalInputDraft(
                dispatchDraft,
                lineHead,
                dispatchCursorState ? { ...dispatchCursorState } : undefined,
              )
            : lineHead || resolveEnterCommandLine(true, true);
        }
      }

      // Only permit optional shell exit-marker augmentation when cursor is proven at EOL
      // (no prior cursor navigation/opaque edits AND no non-ghost text right of xterm cursor).
      let cursorAtEol =
        !dispatchCursorState ||
        (!dispatchCursorState.navigated &&
          !dispatchCursorState.opaque &&
          dispatchCursorState.cursor === dispatchDraft.length);
      if (
        cursorAtEol &&
        dispatchAgentId === null &&
        isStandaloneEnter &&
        typeof terminal !== "undefined" &&
        terminal
      ) {
        const activeBuf = terminal.buffer.active;
        const absY = activeBuf.baseY + activeBuf.cursorY;
        if (activeBuf.getLine(absY + 1)?.isWrapped) {
          cursorAtEol = false;
        } else {
          const row = activeBuf.getLine(absY);
          if (row) {
            for (let x = activeBuf.cursorX; x < row.length; x += 1) {
              const cell = row.getCell(x);
              if (!cell) break;
              const isGhost =
                Boolean(cell.isDim?.()) ||
                Boolean(cell.isItalic?.()) ||
                (Boolean(cell.isFgPalette?.()) &&
                  cell.getFgColor() >= 238 &&
                  cell.getFgColor() <= 252);
              if (isGhost) break;
              if (cell.getChars().trim().length > 0) {
                cursorAtEol = false;
                break;
              }
            }
          }
        }
      }

      // Plan exit-marker augmentation strictly from pre-write shell context BEFORE mutating activeAgentId.
      const resolvedPlanned = isMultiline
        ? { payload: data, armedAgentId: null, launchedAgentId: null }
        : planAugmentedEnterPayload(data, resolvedCommandLine, dispatchAgentId, cursorAtEol);

      return {
        commandLine: resolvedCommandLine,
        planned: resolvedPlanned,
        submitAction: resolvedSubmitAction,
        effectiveOpaqueKind: resolvedOpaqueKind,
        cursorOpaque: Boolean(dispatchCursorState?.opaque),
        submits,
        preparedForSubmission,
      };
    };

    const initialDispatch = resolveDispatchPlan(
      preWriteAgentId,
      preWriteSessionId,
      preWriteGeneration,
      preWriteStatus,
      preWriteDraft,
      cursorState,
    );
    let activeDispatchAgentId = preWriteAgentId;
    let activeDispatchRoleIncarnation = preWriteRoleIncarnation;
    let activeCommandLine = initialDispatch.commandLine;
    let activePlanned = initialDispatch.planned;
    let activeSubmitAction = initialDispatch.submitAction;
    let activeEffectiveOpaqueKind = initialDispatch.effectiveOpaqueKind;
    let activeCursorOpaque = initialDispatch.cursorOpaque;
    let activePreparedScreen = initialDispatch.preparedForSubmission;
    let commitPreparedEdit: ReturnType<typeof prepareAcknowledgedAgentEdit>;
    const stageDispatch = (sessionId: string | null, generation: number) => {
      if (activeDispatchAgentId === null) {
        agySubmission = stageAgyWrite(activePlanned.launchedAgentId, sessionId, generation, activeDispatchRoleIncarnation,
          "launch", normalizeSubmittedCommand(activeCommandLine));
      } else if (activeSubmitAction === "prompt_submit" && activeEffectiveOpaqueKind !== "exit") {
        agySubmission = stageAgyWrite(activeDispatchAgentId, sessionId, generation, activeDispatchRoleIncarnation,
          activeEffectiveOpaqueKind === "slash" ? "slash" : "prompt", undefined, activePreparedScreen, undefined, firstAgentInput,
          !activeCursorOpaque && (firstAgentInput === "\r" || firstAgentInput === "\r\n") ? {} : undefined,
          !activeCursorOpaque);
      }
    };

    const commitInputSegment = (
      committedSessionId: string | null,
      committedGeneration: number,
      input: string,
      dispatch: ReturnType<typeof resolveDispatchPlan>,
      applyStagedDraft: boolean,
    ) => {
      const { submitAction, effectiveOpaqueKind, cursorOpaque } = dispatch;
      if (activeDispatchAgentId === null) {
        rememberDraftInput(data);
        if (lastSubmittedCommand && draftInput.value.trim().length > 0) {
          finalizeExchange();
          promptScanBuffer = "";
        }
        if (!isMultiline) {
          recordShellCommand(
            data,
            activeCommandLine,
            activePlanned.armedAgentId,
            committedSessionId,
            committedGeneration,
            { agySubmission },
          );
        }
        scheduleSuggestion();
        return;
      }

      // Active agent context: never re-run shell CLI launcher detection (prompts mentioning another
      // CLI like "codex failed to start" must not switch providers).
      if (submitAction === "interrupt") {
        clearDraftState();
        applyTurnTransition(turnTracker.onInterrupt());
        scheduleLiveScreenInspect();
        return;
      }

      if (submitAction === "prompt_submit" && effectiveOpaqueKind === "exit" && !cursorOpaque) {
        clearDraftState();
        clearPendingAgentExitMarker();
        agentExitDisposition.value = "unknown";
        markAgentExitHandledLocally();
        setActiveAgent(null, true, { cleanExit: false });
        agentExitConfirmPending.value = false;
        promptClearSuppressUntil.value = 0;
        return;
      }

      if (submitAction === "wait_response") {
        clearDraftState();
        applyTurnTransition(turnTracker.onRealSubmit("keyboard", { isWaitResponse: true }));
        return;
      }

      if (submitAction === "prompt_submit") {
        clearDraftState();
        const evidence = applyStagedDraft ? agySubmission : committedSessionId ? {
          sessionId: committedSessionId, generation: committedGeneration,
          roleIncarnation: activeDispatchRoleIncarnation, token: null,
        } : undefined;
        if (effectiveOpaqueKind === "slash") {
          applyTurnTransition(turnTracker.onSlashCommand(evidence));
        } else {
          applyTurnTransition(turnTracker.onRealSubmit("keyboard", { agySubmission: evidence }));
        }
        if (evidence?.token) scheduleLiveScreenInspect();
        return;
      }

      const acknowledge = (agyProof?: ReturnType<typeof turnTracker.prepareAgyDraftInput>) => {
        if (isMultiline) {
          const multilineAckChunk = input === "\n" ? "\x1b\r" : input;
          if (draftInput.value.trim()) {
            rememberDraftInput(" ", multilineAckChunk, true, agyProof);
          } else {
            draftHost._mutationSeq = (draftHost._mutationSeq ?? 0) + 1;
            turnTracker.onAcknowledgedDraftInput?.(multilineAckChunk, {
              sessionId: committedSessionId,
              generation: committedGeneration,
              agyProof,
            });
          }
        } else {
          rememberDraftInput(input, input, true, agyProof);
        }
      };
      if (applyStagedDraft && commitPreparedEdit) commitPreparedEdit(acknowledge);
      else acknowledge();
      if (dispatch.submits) draftHost._draftEditOrigin = undefined;
    };

    const commitWrittenInput = (sessionId: string | null, generation: number) => {
      const first = activeDispatchAgentId ? firstAgentInput : data;
      commitInputSegment(sessionId, generation, first, {
        ...initialDispatch, submitAction: activeSubmitAction, effectiveOpaqueKind: activeEffectiveOpaqueKind,
        cursorOpaque: activeCursorOpaque,
      }, true);
      if (!activeDispatchAgentId || first.length === data.length) return;

      let start = first.length;
      for (let index = 1; start < data.length; index += 1) {
        if (activeAgentId.value !== activeDispatchAgentId ||
          terminalInputQueue.roleIncarnation() !== activeDispatchRoleIncarnation) return;
        const end = submitBoundaries[index] ?? data.length;
        const input = data.slice(start, end);
        const dispatch = resolveDispatchPlan(
          activeDispatchAgentId, sessionId, generation, turnTracker.snapshot().status,
          draftInput.value, draftHost._cursorState, input, false, index < submitBoundaries.length,
        );
        commitInputSegment(sessionId, generation, input, dispatch, false);
        start = end;
      }
    };

    const commitIntendedEarlyShellLaunch = (
      committedSessionId: string | null,
      committedGeneration: number,
    ): boolean => {
      if (activeDispatchAgentId !== null || isMultiline) {
        return false;
      }
      if (
        expectedRole &&
        (expectedRole.agentId !== null || expectedRole.incarnation !== activeDispatchRoleIncarnation)
      ) {
        return false;
      }
      if (
        !tryAcknowledgeIntendedEarlyAgentLaunch({
          launchedAgentId: activePlanned.launchedAgentId,
          originRoleIncarnation: activeDispatchRoleIncarnation,
          commandText: normalizeSubmittedCommand(activeCommandLine),
          armedExitAgentId: activePlanned.armedAgentId,
          sessionId: committedSessionId,
          generation: committedGeneration,
          agySubmission,
        })
      ) {
        return false;
      }
      recordShellCommand(
        data,
        activeCommandLine,
        activePlanned.armedAgentId,
        committedSessionId,
        committedGeneration,
        { earlyIntendedPromotion: true },
      );
      return true;
    };

    if (preWriteSessionId && sessionLifecycle.canSend(preWriteSessionId, preWriteGeneration)) {
      if (!isEnter) {
        commitPreparedEdit = prepareAcknowledgedAgentEdit(acknowledgedInput, activeDispatchAgentId, preWriteSessionId, preWriteGeneration);
      }
      stageDispatch(preWriteSessionId, preWriteGeneration);
      try {
        await writeSession(preWriteSessionId, activePlanned.payload);
      } catch {
        if (isInputGenerationCurrent(preWriteSessionId, preWriteGeneration) &&
            activeAgentId.value === activeDispatchAgentId && terminalInputQueue.roleIncarnation() === activeDispatchRoleIncarnation) {
          turnTracker.retireAgyDraftReceipt();
        }
        // Preserve current draft/input for retry when the PTY write fails.
        return;
      }
      if (!isInputGenerationCurrent(preWriteSessionId, preWriteGeneration)) {
        return;
      }
      const isSameWriteRole =
        activeAgentId.value === activeDispatchAgentId &&
        terminalInputQueue.roleIncarnation() === activeDispatchRoleIncarnation;
      if (!isSameWriteRole) {
        if (commitIntendedEarlyShellLaunch(preWriteSessionId, preWriteGeneration)) {
          opts?._onCommitted?.();
        }
        return;
      }
      if (!isExpectedRoleCurrent()) {
        return;
      }
      commitWrittenInput(preWriteSessionId, preWriteGeneration);
      opts?._onCommitted?.();
      if ((activeDispatchAgentId ? isEnter : shellEnter) && !isSshSession.value) {
        void syncActiveAgentFromProcess();
      }
      return;
    }
    if (launchError.value && !bootstrapAwaitingLayout) return;

    let flushedCommitted = false;
    pendingBootstrapInput.push({
      payload: activePlanned.payload,
      generation: preWriteGeneration,
      expectedRole,
      prepareDispatch: (flushedSessionId, flushedGeneration) => {
        // Re-derive role, submit semantics, command line, and launch intent at flush dispatch time
        // after any earlier queued chunks in this pre-bootstrap FIFO sequence have committed.
        activeDispatchAgentId = activeAgentId.value;
        activeDispatchRoleIncarnation = terminalInputQueue.roleIncarnation();
        if (!isEnter) {
          commitPreparedEdit = prepareAcknowledgedAgentEdit(acknowledgedInput, activeDispatchAgentId, flushedSessionId, flushedGeneration);
        }
        const latest = resolveDispatchPlan(
          activeDispatchAgentId,
          flushedSessionId,
          flushedGeneration,
          turnTracker.snapshot().status,
          draftInput.value,
          draftHost._cursorState,
        );
        activeCommandLine = latest.commandLine;
        activePlanned = latest.planned;
        activeSubmitAction = latest.submitAction;
        activeEffectiveOpaqueKind = latest.effectiveOpaqueKind;
        activeCursorOpaque = latest.cursorOpaque;
        activePreparedScreen = latest.preparedForSubmission;
        stageDispatch(flushedSessionId, flushedGeneration);
        return {
          payload: activePlanned.payload,
          intendedLaunchAgentId: activePlanned.launchedAgentId,
        };
      },
      onCommitted: (flushedSessionId, flushedGeneration, meta) => {
        if (
          meta?.earlyIntendedLaunch ||
          activeAgentId.value !== activeDispatchAgentId ||
          terminalInputQueue.roleIncarnation() !== activeDispatchRoleIncarnation
        ) {
          if (commitIntendedEarlyShellLaunch(flushedSessionId, flushedGeneration)) {
            opts?._onCommitted?.();
          }
          return;
        }
        commitWrittenInput(flushedSessionId, flushedGeneration);
        flushedCommitted = true;
        opts?._onCommitted?.();
        if ((activeDispatchAgentId ? isEnter : shellEnter) && !isSshSession.value) {
          void syncActiveAgentFromProcess();
        }
      },
      onDispatchSettled: () => {
        if (!flushedCommitted && activeAgentId.value === activeDispatchAgentId &&
            terminalInputQueue.roleIncarnation() === activeDispatchRoleIncarnation) turnTracker.retireAgyDraftReceipt();
        if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
        agySubmission = undefined;
      },
    });
    if (!props.tabActive) return;
    await bootstrapSession();
    if (localSessionId.value) {
      await flushPendingBootstrapInput();
    }
  } finally {
    if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
    if (!inheritedSlot) {
      slot.release();
    }
  }
}

function onWindowKeyCapture(event: KeyboardEvent) {
  if (props.active && isComposerToggleShortcut(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    toggleAgentComposer();
    return;
  }

  if (props.active && agentComposerOpen.value && isDictationShortcut(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    agentComposerRef.value?.toggleDictation();
    return;
  }

  if (!shouldForwardPtyKeyOverride(event, props.active, containerRef.value)) return;

  const ctrlDPayload = getCtrlDEofPayload(event)
    ? resolveCtrlDTerminalPayload(agentExitConfirmPending.value)
    : null;
  const multilinePayload = ctrlDPayload
    ? null
    : getMultilineEnterPayload(event, activeAgentId.value);
  const ptyPayload =
    ctrlDPayload ??
    multilinePayload ??
    getCtrlBackspaceWordDeletePayload(event);
  if (!ptyPayload) return;

  event.preventDefault();
  event.stopImmediatePropagation();
  if (ctrlDPayload) {
    agentExitConfirmPending.value = false;
  }
  void forwardTerminalInput(ptyPayload, {
    isMultilineOverride: Boolean(multilinePayload),
  });
  terminal?.focus();
}

function isAgentComposerEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest(".agent-composer"));
}

function isInputLikeEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable) ||
    target.closest("input, textarea, [contenteditable='true']") !== null
  );
}

let consumeTerminalPaste = false;

type ClipboardPasteOptions = {
  fromShortcut?: boolean;
  fromContextMenu?: boolean;
  geminiAltPaste?: boolean;
  _reservedSlot?: GenerationInputSlot;
  _skipImageCheck?: boolean;
  _originAgentId?: CliAgentId | null;
  _agyClipboardHasImage?: boolean;
};

function shouldUseAgentNativePaste(): boolean {
  return Boolean(
    activeAgentId.value && localSessionId.value && !agentComposerOpen.value,
  );
}

async function pasteClipboardText(
  reservedSlot?: GenerationInputSlot,
  expectedAgentId?: CliAgentId | null,
): Promise<boolean> {
  const originAgentId = expectedAgentId !== undefined ? expectedAgentId : activeAgentId.value;
  const slot = reservedSlot ?? terminalInputQueue.reserve(localSessionId.value, bootstrapGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;

  try {
    const text = await readClipboardText();
    if (!text) return false;
    if (
      !isInputGenerationCurrent(slot.originSessionId, slot.originGeneration) ||
      activeAgentId.value !== originAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      return false;
    }
    let committed = false;
    await forwardTerminalInput(text, {
      _reservedSlot: slot,
      _expectedRole: {
        agentId: originAgentId,
        incarnation: originRoleIncarnation,
      },
      _onCommitted: () => {
        committed = true;
      },
    });
    return committed;
  } catch {
    return false;
  } finally {
    if (!reservedSlot) {
      slot.release();
    }
  }
}

async function insertAcknowledgedAgentText(
  sessionId: string,
  agentId: CliAgentId,
  text: string,
  isStillCurrent: () => boolean,
): Promise<boolean> {
  const sanitized = sanitizeComposerText(text).trim();
  if (!sanitized) return false;
  const draftHost = rememberDraftInput as DraftInputHost;
  const originalTerminal = terminal;
  const originGeneration = bootstrapGeneration;
  const originRoleIncarnation = terminalInputQueue.roleIncarnation();
  const originalRevision = draftHost._altReturnVerifySeq;
  const retireCurrentReceipt = () => {
    if (terminal === originalTerminal && activeAgentId.value === agentId &&
        terminalInputQueue.roleIncarnation() === originRoleIncarnation && isInputGenerationCurrent(sessionId, originGeneration)) {
      turnTracker.retireAgyDraftReceipt();
    }
  };
  const input = `\x1b[200~${sanitized}\x1b[201~`;
  const commit = prepareAcknowledgedAgentEdit(input, agentId, sessionId, originGeneration);
  let matchesTransport = false;
  try {
    await insertAgentPromptText(sessionId, agentId, sanitized, (target, bytes) => {
      matchesTransport = bytes === input || (!/[\x00-\x20\x7f]/.test(bytes) && input === `\x1b[200~${bytes}\x1b[201~`);
      return writeSession(target, bytes);
    });
  } catch (error) {
    retireCurrentReceipt();
    throw error;
  }
  if (!isStillCurrent() || terminal !== originalTerminal || draftHost._altReturnVerifySeq !== originalRevision) {
    retireCurrentReceipt();
    return true;
  }
  if (commit) commit(proof => rememberDraftInput(input, input, true, matchesTransport ? proof : undefined));
  else rememberDraftInput(input);
  return true;
}

async function injectClipboardImagePaths(
  paths: string[],
  reservedSlot?: GenerationInputSlot,
  expectedAgentId?: CliAgentId | null,
): Promise<boolean> {
  if (paths.length === 0) return false;

  if (agentComposerOpen.value) {
    if (!localSessionId.value || !activeAgentId.value) return false;
    agentComposerRef.value?.addAttachmentPaths(paths);
    await agentComposerRef.value?.focusComposer();
    pushAppToast("Image attached", "info");
    return true;
  }

  const originSessionId = reservedSlot ? reservedSlot.originSessionId : localSessionId.value;
  const originGeneration = reservedSlot ? reservedSlot.originGeneration : bootstrapGeneration;
  const originAgentId = expectedAgentId !== undefined ? expectedAgentId : activeAgentId.value;
  if (!originSessionId || !originAgentId) return false;

  const slot = reservedSlot ?? terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  const isStillCurrent = () => {
    const altAmbiguous = (rememberDraftInput as DraftInputHost)._altReturnAmbiguous;
    const hasAltAmbiguity = Boolean(
      altAmbiguous &&
        altAmbiguous.sessionId === originSessionId &&
        altAmbiguous.generation === originGeneration &&
        altAmbiguous.agentId === originAgentId &&
        altAmbiguous.incarnation === originRoleIncarnation,
    );
    return (
      !hasAltAmbiguity &&
      !agentComposerOpen.value &&
      activeAgentId.value === originAgentId &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation &&
      isInputGenerationCurrent(originSessionId, originGeneration, true)
    );
  };

  try {
    if (!(await waitForInputSlot(slot, true)) || !isStillCurrent()) {
      return false;
    }

    let wroteAny = false;
    for (const path of paths) {
      if (!isStillCurrent()) break;
      let inserted = false;
      try {
        inserted = await insertAcknowledgedAgentText(originSessionId, originAgentId, path, isStillCurrent);
      } catch {
        return wroteAny;
      }
      if (inserted) {
        wroteAny = true;
      }
    }
    if (wroteAny && isStillCurrent()) {
      pushAppToast("Image pasted into agent prompt", "info");
      terminal?.focus();
    }
    return wroteAny;
  } finally {
    if (!reservedSlot) {
      slot.release();
    }
  }
}

async function pasteGeminiClipboardImageToPrompt(
  reservedSlot?: GenerationInputSlot,
): Promise<boolean> {
  const originSessionId = reservedSlot ? reservedSlot.originSessionId : localSessionId.value;
  const originGeneration = reservedSlot ? reservedSlot.originGeneration : bootstrapGeneration;
  if (!originSessionId) return false;

  const slot = reservedSlot ?? terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  const isStillCurrent = () => {
    const altAmbiguous = (rememberDraftInput as DraftInputHost)._altReturnAmbiguous;
    const hasAltAmbiguity = Boolean(
      altAmbiguous &&
        altAmbiguous.sessionId === originSessionId &&
        altAmbiguous.generation === originGeneration &&
        altAmbiguous.agentId === "gemini" &&
        altAmbiguous.incarnation === originRoleIncarnation,
    );
    return (
      !hasAltAmbiguity &&
      !agentComposerOpen.value &&
      activeAgentId.value === "gemini" &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation &&
      isInputGenerationCurrent(originSessionId, originGeneration, true)
    );
  };

  try {
    const projectRoot = paneCwd.value.trim() || "~";
    const saved = await saveGeminiClipboardImage(projectRoot);
    if (!isStillCurrent()) return false;
    if (!saved?.promptReference) {
      pushAppToast("Could not read clipboard image", "warning");
      return true;
    }

    if (!(await waitForInputSlot(slot, true)) || !isStillCurrent()) {
      return false;
    }

    let inserted = false;
    try {
      inserted = await insertAcknowledgedAgentText(originSessionId, "gemini", saved.promptReference, isStillCurrent);
    } catch {
      return false;
    }
    if (!inserted) return false;
    if (isStillCurrent()) {
      terminal?.focus();
    }
    return true;
  } finally {
    if (!reservedSlot) {
      slot.release();
    }
  }
}

async function handleAgentNativePaste(options?: ClipboardPasteOptions): Promise<boolean> {
  if (disposed || sessionLifecycle.isEnding() || !shouldUseAgentNativePaste()) {
    return false;
  }

  const inheritedSlot = options?._reservedSlot;
  const originSessionId = inheritedSlot ? inheritedSlot.originSessionId : localSessionId.value;
  const originGeneration = inheritedSlot ? inheritedSlot.originGeneration : bootstrapGeneration;
  const originAgentId =
    options?._originAgentId !== undefined ? options._originAgentId : activeAgentId.value;
  if (!originSessionId || !originAgentId) {
    return false;
  }

  const slot = inheritedSlot ?? terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  const agyClipboardHasImage = options?._agyClipboardHasImage;
  const isStillCurrent = () => {
    const altAmbiguous = (rememberDraftInput as DraftInputHost)._altReturnAmbiguous;
    const hasAltAmbiguity = Boolean(
      altAmbiguous &&
        altAmbiguous.sessionId === originSessionId &&
        altAmbiguous.generation === originGeneration &&
        altAmbiguous.agentId === originAgentId &&
        altAmbiguous.incarnation === originRoleIncarnation,
    );
    return (
      !hasAltAmbiguity &&
      (agyClipboardHasImage === undefined || !isSshSession.value) &&
      shouldUseAgentNativePaste() &&
      activeAgentId.value === originAgentId &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation &&
      isInputGenerationCurrent(originSessionId, originGeneration, true)
    );
  };

  try {
    if (agyClipboardHasImage) {
      if (!(await waitForInputSlot(slot, true)) || !isStillCurrent()) return false;
      turnTracker.retireAgyDraftReceipt();
      // Antigravity reads the current system clipboard when it handles Ctrl+V.
      await writeSession(originSessionId, "\x16");
      if (options?.fromContextMenu && pathMenuOpen.value && props.active && props.tabActive && isStillCurrent()) {
        terminal?.focus();
      }
      return true;
    }

    if (agyClipboardHasImage === undefined && !options?._skipImageCheck) {
      if (
        originAgentId === "gemini" &&
        (options?.geminiAltPaste || (await clipboardHasPasteableImage()))
      ) {
        if (!isStillCurrent()) return false;
        return await pasteGeminiClipboardImageToPrompt(slot);
      }

      if (await clipboardHasPasteableImage()) {
        if (!isStillCurrent()) return false;
        const fallbackPath = await readNativeClipboardImagePath();
        if (!isStillCurrent()) return false;
        if (fallbackPath && isMediaAttachmentPath(fallbackPath)) {
          return await injectClipboardImagePaths([fallbackPath], slot, originAgentId);
        }
        pushAppToast("Could not read clipboard image", "warning");
        return true;
      }
    }

    const text = await readClipboardText();
    const trimmed = sanitizeComposerText(text).trim();
    if (!trimmed) return false;

    if (!(await waitForInputSlot(slot, true)) || !isStillCurrent()) {
      return false;
    }

    return await insertAcknowledgedAgentText(originSessionId, originAgentId, trimmed, isStillCurrent);
  } catch {
    return false;
  } finally {
    if (!inheritedSlot) {
      slot.release();
    }
  }
}

async function handleClipboardPaste(
  event?: ClipboardEvent,
  options?: ClipboardPasteOptions,
): Promise<boolean> {
  if (!props.active || disposed || sessionLifecycle.isEnding()) {
    if (!event && options?.fromShortcut) {
      consumeTerminalPaste = false;
    }
    return false;
  }
  if (event?.target && (isAgentComposerEventTarget(event.target) || isInputLikeEventTarget(event.target))) return false;

  const gestureHost = forwardTerminalInput as typeof forwardTerminalInput & {
    _shortcutPasteGesture?: {
      token: number;
      generation: number;
      sessionId: string | null;
    } | null;
    _shortcutPasteSeq?: number;
  };

  // Capture originating session/generation/agent synchronously before any await.
  const originSessionId = localSessionId.value;
  const originGeneration = bootstrapGeneration;
  const originAgentId = activeAgentId.value;
  const originComposerOpen = agentComposerOpen.value;
  const agentNativePaste = shouldUseAgentNativePaste();
  const agyNativePaste = agentNativePaste && originAgentId === "agy" && !isSshSession.value;

  // Coalesce a single physical Ctrl+V / Alt+V shortcut with its companion browser paste event,
  // while leaving consecutive distinct user paste actions usable across gestures and generations.
  const activeGesture = gestureHost._shortcutPasteGesture;
  const isCompanionBrowserPaste =
    Boolean(event) &&
    consumeTerminalPaste &&
    (!activeGesture ||
      (activeGesture.generation === originGeneration &&
        activeGesture.sessionId === originSessionId));
  if (isCompanionBrowserPaste) {
    event!.preventDefault();
    event!.stopImmediatePropagation();
    consumeTerminalPaste = false;
    gestureHost._shortcutPasteGesture = null;
    return true;
  }

  let ownedGestureToken: number | null = null;
  if (!event && options?.fromShortcut) {
    consumeTerminalPaste = true;
    ownedGestureToken = (gestureHost._shortcutPasteSeq ?? 0) + 1;
    gestureHost._shortcutPasteSeq = ownedGestureToken;
    gestureHost._shortcutPasteGesture = {
      token: ownedGestureToken,
      generation: originGeneration,
      sessionId: originSessionId,
    };
  }

  const shouldConsume =
    ownedGestureToken !== null || agentNativePaste || Boolean(options?.fromShortcut);
  if (shouldConsume && event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // Reserve an ordered per-generation PTY input slot synchronously before the first await for
  // any paste gesture that can write to the PTY (never holding PTY input for composer/browser passthrough).
  const reservedSlot =
    agentNativePaste || (!event && !originComposerOpen)
      ? terminalInputQueue.reserve(originSessionId, originGeneration)
      : undefined;
  const originRoleIncarnation = reservedSlot
    ? reservedSlot.originRoleIncarnation
    : terminalInputQueue.roleIncarnation();

  const isStillCurrent = () =>
    agentComposerOpen.value === originComposerOpen &&
    activeAgentId.value === originAgentId &&
    terminalInputQueue.roleIncarnation() === originRoleIncarnation &&
    isInputGenerationCurrent(originSessionId, originGeneration);

  try {
    if (
      agentNativePaste &&
      options?.geminiAltPaste &&
      originAgentId === "gemini" &&
      originSessionId
    ) {
      return await pasteGeminiClipboardImageToPrompt(reservedSlot);
    }

    const imageOnClipboard = await clipboardHasPasteableImage(event?.clipboardData ?? null);
    if (!isStillCurrent()) return false;

    if (agyNativePaste) {
      return await handleAgentNativePaste({
        ...options,
        _reservedSlot: reservedSlot,
        _originAgentId: originAgentId,
        _agyClipboardHasImage: imageOnClipboard,
      });
    }

    if (
      agentNativePaste &&
      imageOnClipboard &&
      originAgentId === "gemini" &&
      activeAgentId.value === "gemini" &&
      originSessionId
    ) {
      return await pasteGeminiClipboardImageToPrompt(reservedSlot);
    }

    const paths = await readClipboardImagePaths({
      clipboardData: event?.clipboardData ?? null,
      destination: originComposerOpen ? "composer" : "native",
    });
    if (!isStillCurrent()) return false;

    if (paths.length > 0 && activeAgentId.value && localSessionId.value) {
      if (agentNativePaste && originAgentId === "gemini" && activeAgentId.value === "gemini") {
        return await pasteGeminiClipboardImageToPrompt(reservedSlot);
      }
      return await injectClipboardImagePaths(paths, reservedSlot, originAgentId);
    }

    if (agentNativePaste) {
      return await handleAgentNativePaste({
        ...options,
        _reservedSlot: reservedSlot,
        _skipImageCheck: !imageOnClipboard,
        _originAgentId: originAgentId,
      });
    }

    if (event) return false;

    return await pasteClipboardText(reservedSlot, originAgentId);
  } catch {
    return false;
  } finally {
    if (
      ownedGestureToken !== null &&
      gestureHost._shortcutPasteGesture?.token === ownedGestureToken
    ) {
      consumeTerminalPaste = false;
      gestureHost._shortcutPasteGesture = null;
    }
    reservedSlot?.release();
  }
}

function isTerminalPasteShortcut(event: KeyboardEvent): boolean {
  const isMac =
    typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
  return (
    (isMac &&
      event.metaKey &&
      event.key.toLowerCase() === "v" &&
      !event.ctrlKey &&
      !event.altKey) ||
    (!isMac &&
      event.ctrlKey &&
      event.key.toLowerCase() === "v" &&
      !event.metaKey &&
      !event.altKey)
  );
}

function isGeminiImagePasteShortcut(event: KeyboardEvent): boolean {
  return (
    activeAgentId.value === "gemini" &&
    event.altKey &&
    event.key.toLowerCase() === "v" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

async function onWindowPasteCapture(event: ClipboardEvent) {
  if (!props.active) return;
  if (isAgentComposerEventTarget(event.target) || isInputLikeEventTarget(event.target)) return;
  const activeGesture = (forwardTerminalInput as typeof forwardTerminalInput & {
    _shortcutPasteGesture?: { token: number; generation: number; sessionId: string | null } | null;
  })._shortcutPasteGesture;
  const isCurrentShortcutGesture =
    consumeTerminalPaste &&
    (!activeGesture ||
      (activeGesture.generation === bootstrapGeneration &&
        activeGesture.sessionId === localSessionId.value));
  if (isCurrentShortcutGesture || shouldUseAgentNativePaste()) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  await handleClipboardPaste(event);
}

async function syncPtyResize() {
  const sessionId = localSessionId.value;
  if (!terminal || !sessionId) return;
  const cols = terminal.cols;
  const rows = terminal.rows;
  const lastForSession = lastSyncedPtySize?.sessionId === sessionId ? lastSyncedPtySize : null;
  if (
    !shouldForwardPtyResize({
      tabActive: props.tabActive,
      cols,
      rows,
      lastCols: lastForSession?.cols,
      lastRows: lastForSession?.rows,
    })
  ) {
    return;
  }
  lastSyncedPtySize = { sessionId, cols, rows };
  try {
    await resizeSession(sessionId, cols, rows);
  } catch {
    if (lastSyncedPtySize?.sessionId === sessionId) {
      lastSyncedPtySize = null;
    }
  }
}

async function handleResize() {
  if (!props.tabActive) return;
  if (!terminal || !fitAddon) {
    maybeRetryBootstrapWhenReady();
    return;
  }
  fitAddon.fit();
  maybeRetryBootstrapWhenReady();
  if (!localSessionId.value) return;
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    void syncPtyResize();
  }, 100);
}

function onWindowResize() {
  void handleResize();
}

async function mountTerminal() {
  if (!containerRef.value) return;

  const useWindowsConPty = isWindowsConPtySession({ isSshSession: isSshSession.value });
  const initialSize =
    isValidPtySize(props.initialCols ?? 0, props.initialRows ?? 0)
      ? { cols: props.initialCols!, rows: props.initialRows! }
      : {};
  terminal = new Terminal({
    ...initialSize,
    cursorBlink: true,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: TERMINAL_FONT_SIZE,
    fontWeight: "400",
    fontWeightBold: "600",
    lineHeight: 1.45,
    letterSpacing: 0,
    scrollback: 5000,
    reflowCursorLine: true,
    windowsPty: useWindowsConPty ? { backend: "conpty", buildNumber: 22621 } : undefined,
    rescaleOverlappingGlyphs: true,
    allowTransparency: true,
    allowProposedApi: true,
    theme: resolvePaneTheme().xterm,
  });

  if (!isSshSession.value) {
    blockRenderer = new TerminalBlockRenderer(terminal, resolvePaneTheme(), {
      enabled: true,
      shellId: props.shellId,
    });
    blockRenderer.register();
  }
  syncPaneTheme();

  fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(containerRef.value);
  if (useWindowsConPty) {
    (
      terminal as unknown as { _core?: { _enableWindowsWrappingHeuristics?: () => void } }
    )._core?._enableWindowsWrappingHeuristics?.();
  }
  blockRenderer?.installOverlay(containerRef.value);
  if (props.tabActive) {
    fitAddon.fit();
    if (props.active) {
      terminal.focus();
    }
  }
  registerPathLinkProvider();
  pathRefreshDisposables.push(
    terminal.buffer.onBufferChange((buffer) => {
      handleTerminalBufferChange(buffer.type);
    }),
    terminal.onWriteParsed(() => {
      schedulePathDecorations();
      updateScrollToBottomVisibility();
    }),
    terminal.onScroll(() => {
      schedulePathDecorations();
      updateScrollToBottomVisibility();
    }),
    terminal.onResize(() => {
      schedulePathDecorations();
      updateScrollToBottomVisibility();
    }),
  );
  if (terminal.element) {
    terminalContextMenuHandler = onTerminalContextMenu;
    terminal.element.addEventListener("contextmenu", terminalContextMenuHandler);
  }

  // Title changes never force semantic agent status transitions.
  oscHandlerDisposables.push(
    terminal.onTitleChange((title) => {
      const normalized = title.trim() || null;
      localOscTitle.value = normalized;
      emit("oscTitleChanged", props.paneId, normalized);
    }),
    // Actual standalone BEL only (xterm never fires onBell for OSC BEL terminators).
    terminal.onBell(() => {
      scheduleExplicitSignalNotification();
    }),
    terminal.parser.registerOscHandler(9, (data) => {
      const parsed = parseOsc9Payload(data);
      if (!parsed) return false;
      if (parsed.kind === "progress") {
        applyTurnTransition(turnTracker.onOscProgress(parsed.state));
        scheduleLiveScreenInspect();
        return true;
      }
      const { transition, handledAsAgentEvent } = turnTracker.onOscNotification({
        title: "",
        body: parsed.body,
      });
      applyTurnTransition(transition);
      if (!handledAsAgentEvent) {
        scheduleExplicitSignalNotification();
      }
      return true;
    }),
    terminal.parser.registerOscHandler(777, (data) => {
      const parsed = parseOsc777Payload(data);
      if (!parsed) return false;
      const { transition, handledAsAgentEvent } = turnTracker.onOscNotification(parsed);
      applyTurnTransition(transition);
      if (!handledAsAgentEvent) {
        scheduleExplicitSignalNotification();
      }
      return true;
    }),
    terminal.parser.registerOscHandler(99, (data) => {
      const parsed = osc99Assembler.push(data);
      if (!parsed) return true;
      const { transition, handledAsAgentEvent } = turnTracker.onOscNotification(parsed);
      applyTurnTransition(transition);
      if (!handledAsAgentEvent) {
        scheduleExplicitSignalNotification();
      }
      return true;
    }),
  );

  terminal.attachCustomKeyEventHandler((event) => handleCustomTerminalKeyEvent(event));

  terminal.onData(async (data) => {
    await forwardTerminalInput(data);
  });

  resizeObserver = new ResizeObserver(() => {
    void handleResize();
  });
  resizeObserver.observe(containerRef.value);

  await setupTerminalEventListeners();

  if (bootstrapReadyAfterListenerSetup()) {
    void bootstrapSession();
  }
}

function handleTerminalCopyPasteKeys(event: KeyboardEvent): boolean {
  if (!terminal) return false;
  const isMac =
    typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
  const isCopy =
    (isMac && event.metaKey && event.key.toLowerCase() === "c" && !event.ctrlKey && !event.altKey) ||
    (!isMac && event.ctrlKey && event.key.toLowerCase() === "c" && !event.metaKey && !event.altKey);
  if (isCopy && terminal.hasSelection()) {
    if (event.type === "keydown") {
      void writeClipboardText(terminal.getSelection()).catch(() => {});
    }
    event.preventDefault();
    return true;
  }
  if (isGeminiImagePasteShortcut(event)) {
    if (event.type === "keydown") {
      consumeTerminalPaste = true;
      void handleClipboardPaste(undefined, { fromShortcut: true, geminiAltPaste: true });
    }
    event.preventDefault();
    return true;
  }
  if (isTerminalPasteShortcut(event)) {
    if (event.type === "keydown") {
      consumeTerminalPaste = true;
      void handleClipboardPaste(undefined, { fromShortcut: true });
    }
    event.preventDefault();
    return true;
  }
  return false;
}

function handleCustomTerminalKeyEvent(event: KeyboardEvent): boolean {
  if (getCtrlBackspaceWordDeletePayload(event)) {
    event.preventDefault();
    return false;
  }
  const multilineEnterPayload = getMultilineEnterPayload(event, activeAgentId.value);
  if (multilineEnterPayload) {
    if (event.type === "keydown") {
      void forwardTerminalInput(multilineEnterPayload, { isMultilineOverride: true });
    }
    event.preventDefault();
    return false;
  }
  if (handleTerminalCopyPasteKeys(event)) return false;
  if (!suggestion.value || isSshSession.value) return true;
  if (event.key === "Tab" && !event.shiftKey) {
    event.preventDefault();
    void acceptSuggestion();
    return false;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    clearSuggestion();
    return false;
  }
  return true;
}

function onTerminalOutputEvent(event: { payload: TerminalOutputEvent }) {
  if (disposed || event.payload.sessionId !== activeOutputSessionId() || !terminal) return;
  hasReceivedTerminalOutput = true;
  cancelPromptKick();
  sessionLifecycle.noteOutput(event.payload.sessionId, bootstrapGeneration);
  maybeSendSshStartupSnippet();
  if (capturingResponse) responseBuffer += event.payload.data;
  writeTerminalOutput(prepareTerminalOutput(event.payload.data));
}

function onTerminalExitEvent(event: { payload: TerminalExitEvent }) {
  if (disposed) return;
  if (intentionallyKilledSessions.has(event.payload.sessionId)) {
    intentionallyKilledSessions.delete(event.payload.sessionId);
    return;
  }
  const activeSessionId =
    backendSessionId.value ?? localSessionId.value ?? bootstrappingSessionId;
  if (event.payload.sessionId !== activeSessionId || !terminal) return;

  const generation = bootstrapGeneration;
  pendingBootstrapInput.length = 0;
  sshStartupSnippetPending = null;
  cancelPromptKick();
  sessionLifecycle.end(event.payload.sessionId, generation, () => {
    disposed = true;
    sessionEndedLocally.value = true;
    bootstrapGeneration += 1;
    clearShortcutPasteGesture();
    const exitDraftHost = rememberDraftInput as DraftInputHost;
    exitDraftHost._draftEditOrigin = undefined;
    exitDraftHost._pendingBufferTransition = null;
    exitDraftHost._altReturnAmbiguous = null;
    exitDraftHost._altReturnVerifySeq = (exitDraftHost._altReturnVerifySeq ?? 0) + 1;
    pendingBootstrapInput.length = 0;
    window.clearTimeout(sshExitFallbackTimer);
    clearPendingAgentExitMarker();
    const endedAgentId = activeAgentId.value;
    if (endedAgentId) {
      notifyAgentEnded(props.paneId, endedAgentId, "session_ended", {
        exitCode: event.payload.exitCode,
      });
    }
    resetAgentStatusTracking();
    setActiveAgent(null);
    agentExitConfirmPending.value = false;
    promptClearSuppressUntil.value = 0;
    tuiModeActive.value = false;
    clearPathDecorations();
    localSessionId.value = null;
    backendSessionId.value = null;
    bootstrappingSessionId = null;
    bootstrapComplete.value = false;
    void killBackendSessionIfPresent(event.payload.sessionId);
    emit("oscTitleChanged", props.paneId, null);
    emit("sessionEnded", props.paneId);
  });
}

async function bindTerminalEventListeners() {
  const [outputListener, exitListener] = await Promise.all([
    listen<TerminalOutputEvent>("terminal-output", onTerminalOutputEvent),
    listen<TerminalExitEvent>("terminal-exit", onTerminalExitEvent),
  ]);
  if (disposed) {
    outputListener();
    exitListener();
    return;
  }
  unlistenOutput = outputListener;
  unlistenExit = exitListener;
}

async function setupTerminalEventListeners() {
  if (unlistenOutput && unlistenExit) return;
  if (eventListenersSetup) return eventListenersSetup;
  eventListenersSetup = bindTerminalEventListeners().finally(() => {
    eventListenersSetup = null;
  });
  return eventListenersSetup;
}

const SHUTDOWN_BOOTSTRAP_TIMEOUT_MS = 2500;

async function waitForBootstrapAbort() {
  if (!sessionBootstrap) return;
  const bootstrap = sessionBootstrap;
  sessionBootstrap = null;
  await Promise.race([
    bootstrap.catch(() => {}),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, SHUTDOWN_BOOTSTRAP_TIMEOUT_MS);
    }),
  ]);
}

type ShutdownOptions = {
  markEndedLocally?: boolean;
};

async function shutdownSession(
  emitSessionEnded: boolean,
  options: ShutdownOptions = {},
) {
  disposed = true;
  if (options.markEndedLocally ?? emitSessionEnded) {
    sessionEndedLocally.value = true;
  }
  bootstrapGeneration += 1;
  clearShortcutPasteGesture();
  const shutdownDraftHost = rememberDraftInput as DraftInputHost;
  shutdownDraftHost._draftEditOrigin = undefined;
  shutdownDraftHost._pendingBufferTransition = null;
  shutdownDraftHost._altReturnAmbiguous = null;
  shutdownDraftHost._altReturnVerifySeq = (shutdownDraftHost._altReturnVerifySeq ?? 0) + 1;
  window.clearTimeout(sshExitFallbackTimer);
  clearPendingAgentExitMarker();
  if (isSshSession.value) {
    clearPendingSshTerminalLaunch(props.paneId);
    sshStartupSnippetPending = null;
  }
  pendingBootstrapInput.length = 0;
  bootstrapComplete.value = false;
  bootstrappingSessionId = null;
  bootstrapAwaitingLayout = false;
  cancelPromptKick();
  await waitForBootstrapAbort();
  const sessionId = resolveSessionIdToKill();
  localSessionId.value = null;
  backendSessionId.value = null;
  await killBackendSessionIfPresent(sessionId);
  emit("oscTitleChanged", props.paneId, null);
  if (sessionId) {
    emit("sessionReleased", props.paneId);
  }
  if (emitSessionEnded) {
    emit("sessionEnded", props.paneId);
  }
}

function getBackendSessionId(): string | null {
  return resolveSessionIdToKill();
}

function killSession() {
  return shutdownSession(false, { markEndedLocally: true });
}

async function scheduleTerminalFocus() {
  if (!props.active || !props.tabActive) return;
  await nextTick();
  if (!props.active || !props.tabActive) return;
  if (agentComposerVisible.value) {
    await agentComposerRef.value?.focusComposer();
    return;
  }
  terminal?.focus();
}

function focusTerminal() {
  void scheduleTerminalFocus();
}

async function insertText(text: string) {
  if (agentComposerOpen.value && agentComposerRef.value) {
    agentComposerRef.value.insertText(text);
    await agentComposerRef.value.focusComposer();
  } else {
    await appendToPrompt(text, { requirePathInteractions: false });
  }
}

function currentSourceControlAgentTarget(): SourceControlAgentTarget | null {
  const current = props.sourceControlAgentTarget;
  if (disposed || !props.active || !props.tabActive || isSshSession.value ||
    !bootstrapComplete.value || !localSessionId.value || !activeAgentId.value ||
    !sessionLifecycle.canSend(localSessionId.value, bootstrapGeneration) || !current ||
    current.paneId !== props.paneId || current.sessionId !== localSessionId.value ||
    current.agentId !== activeAgentId.value || current.cwd !== (paneCwd.value || props.initialCwd) ||
    current.scopeKey !== `pane:${props.paneId}`) return null;
  return current;
}

async function sendAgentPrompt(text: string, expected: SourceControlAgentTarget): Promise<void> {
  const originSessionId = localSessionId.value;
  const originGeneration = bootstrapGeneration;
  const lock = getAgentComposerDraft(props.paneId);
  const draftHost = rememberDraftInput as DraftInputHost;
  let expectedMutationSeq = draftHost._mutationSeq ?? 0;
  const slot = terminalInputQueue.reserve(originSessionId, originGeneration);
  const originRoleIncarnation = slot.originRoleIncarnation;
  let agySubmission: AgySubmissionCommit | undefined;
  let writeTerminal: typeof terminal | undefined;
  try {
    await waitForInputSlot(slot);

    const trimmedPrompt = sanitizeComposerText(text).trim();
    const preWriteStatus = turnTracker.snapshot().status;
    const requireObservedEcho = expected.agentId === "codex";
    let ownPayloadWritten = false;
    let writeSurface: ReturnType<typeof inspectLiveAgentWriteSurface> | null = null;

    const hasPendingInput = (): boolean => {
      if (typeof pendingBootstrapInput !== "undefined" && pendingBootstrapInput.length > 0) {
        return true;
      }
      // Inspect authoritative live terminal wait widgets (approval/question/picker) and require a
      // positively confirmed editable composer surface before EVERY physical PTY write, sharing ONE
      // fresh rendered snapshot, normalized rows/caret, and menu analysis across status and editor.
      const surface = inspectLiveAgentWriteSurface(
        activeAgentId.value,
        false,
        ownPayloadWritten ? trimmedPrompt : null,
      );
      if (surface.hasBlockingModal) {
        return true;
      }
      if (ownPayloadWritten) {
        if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq) {
          return true;
        }
        // The send helper invokes write synchronously after this last guard for the same CR.
        writeSurface = surface;
        return requireObservedEcho
          ? !surface.hasConfirmedExactExpectedField
          : !surface.hasConfirmedExpectedOrEmptyField;
      }
      if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq || surface.hasForeignLocalDraft) {
        return true;
      }
      writeSurface = surface;
      return !surface.hasConfirmedEmptyField;
    };

    const currentTargetForSend = (): SourceControlAgentTarget | null => {
      if (
        !isInputGenerationCurrent(originSessionId, originGeneration, true) ||
        (writeTerminal !== undefined && terminal !== writeTerminal) ||
        activeAgentId.value !== expected.agentId ||
        terminalInputQueue.roleIncarnation() !== originRoleIncarnation
      ) {
        return null;
      }
      return currentSourceControlAgentTarget();
    };

    await sendTerminalAgentPrompt(text, expected, {
      lock,
      current: currentTargetForSend,
      hasPendingInput,
      composerBusy: () => agentComposerRef.value?.isBusy() ?? false,
      detect: queryTerminalActiveAgent,
      write: async (sessionId, data) => {
        if (data.endsWith("\r")) {
          agySubmission = stageAgyWrite(expected.agentId, sessionId, originGeneration, originRoleIncarnation,
            isSlashAgentCommand(trimmedPrompt) ? "slash" : "prompt", undefined,
            writeSurface?.preparedForSubmission, writeSurface?.clippedDraftProof, undefined,
            data === "\r" ? { completeEmptyField: writeSurface?.liveDetail?.hasCompleteEmptyField === true } : undefined);
        }
        const draftScreen = writeSurface?.preparedForSubmission?.screen;
        const agyProof = !ownPayloadWritten && !data.endsWith("\r") && draftScreen &&
          writeSurface?.preparedScreen === writeSurface?.preparedForSubmission && writeSurface?.hasConfirmedEmptyField &&
          writeSurface.liveDetail?.hasCompleteEmptyField
          ? turnTracker.prepareAgyDraftInput(expected.agentId, { sessionId, generation: originGeneration, roleIncarnation: originRoleIncarnation },
            { screen: draftScreen, completeEmpty: true }) : undefined;
        writeTerminal = terminal;
        writeSurface = null;
        await writeSession(sessionId, data);
        if (terminal !== writeTerminal) throw new Error("The active agent or terminal changed.");
        if (!ownPayloadWritten && !data.endsWith("\r")) {
          if (!sameSourceControlAgentTarget(expected, currentTargetForSend())) {
            throw new Error("The active agent or terminal changed.");
          }
          clearDraftState(false, Boolean(agyProof));
          rememberDraftInput(data, data, false, agyProof);
          expectedMutationSeq = draftHost._mutationSeq ?? 0;
          ownPayloadWritten = true;
          if (requireObservedEcho) {
            await waitForObservedCodexPayloadEcho(terminal, () => {
              if (!sameSourceControlAgentTarget(expected, currentTargetForSend())) {
                return { state: "abort", reason: "The active agent or terminal changed." };
              }
              if (
                (typeof pendingBootstrapInput !== "undefined" &&
                  pendingBootstrapInput.length > 0) ||
                (draftHost._mutationSeq ?? 0) !== expectedMutationSeq
              ) {
                return {
                  state: "abort",
                  reason: "Finish the current terminal input before sending.",
                };
              }
              const observed = inspectLiveAgentWriteSurface("codex", false, trimmedPrompt);
              if (observed.hasBlockingModal) {
                return {
                  state: "abort",
                  reason: "Finish the current terminal input before sending.",
                };
              }
              if (observed.hasConfirmedExactExpectedField) {
                return { state: "ready" };
              }
              if (
                observed.fieldMatch === "foreign_occupied" &&
                !observed.liveDetail?.isPartialExpectedPrefix
              ) {
                return {
                  state: "abort",
                  reason: "Finish the current terminal input before sending.",
                };
              }
              return { state: "wait" };
            });
          }
        }
      },
    });
    if (
      !isInputGenerationCurrent(originSessionId, originGeneration) ||
      terminal !== writeTerminal ||
      activeAgentId.value !== expected.agentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      return;
    }
    commitActiveAgentTextSubmit(trimmedPrompt, "programmatic", preWriteStatus, agySubmission);
    if (sameSourceControlAgentTarget(expected, currentSourceControlAgentTarget())) closeAgentComposer();
  } finally {
    if (writeTerminal !== undefined && terminal === writeTerminal && isInputGenerationCurrent(originSessionId, originGeneration) &&
        activeAgentId.value === expected.agentId && terminalInputQueue.roleIncarnation() === originRoleIncarnation) {
      turnTracker.retireAgyDraftReceipt();
    }
    if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
    slot.release();
  }
}

/**
 * Shared programmatic shell/agent execution path for GUI launcher and command history/reruns.
 * Uses pre-write shell vs active-agent context, arms exit markers for shell agent launches where
 * supported, and commits state only after the PTY write succeeds for the same session generation.
 */
async function runProgrammaticCommand(
  rawCommand: string,
  source: "launcher" | "history" = "launcher",
  canWrite?: () => boolean,
): Promise<boolean> {
  const trimmed = rawCommand.replace(/[\r\n]+$/, "").trim();
  const sessionId = localSessionId.value;
  const generation = bootstrapGeneration;
  if (!trimmed || !isInputGenerationCurrent(sessionId, generation, true)) {
    return false;
  }
  if (canWrite && !canWrite()) {
    return false;
  }

  const initialAgentId = activeAgentId.value;
  const slot = terminalInputQueue.reserve(sessionId, generation);
  const originRoleIncarnation = slot.originRoleIncarnation;
  let agySubmission: AgySubmissionCommit | undefined;
  try {
    if (
      !(await waitForInputSlot(slot, true)) ||
      activeAgentId.value !== initialAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      return false;
    }
    if (canWrite && !canWrite()) {
      return false;
    }

    const preWriteAgentId = initialAgentId;
    const preWriteStatus = turnTracker.snapshot().status;

    if (preWriteAgentId) {
      if (
        !isInputGenerationCurrent(sessionId, generation, true) ||
        activeAgentId.value !== preWriteAgentId ||
        terminalInputQueue.roleIncarnation() !== originRoleIncarnation
      ) {
        return false;
      }
      const surface = inspectLiveAgentWriteSurface(preWriteAgentId);
      if (
        surface.hasBlockingModal ||
        surface.hasForeignLocalDraft ||
        !surface.hasConfirmedEmptyField
      ) {
        if (source !== "launcher") {
          pushAppToast("Finish the current terminal prompt before sending.", "warning");
        }
        return false;
      }
      if (preWriteStatus !== "needs_approval" && preWriteStatus !== "needs_input") {
        agySubmission = stageAgyWrite(preWriteAgentId, sessionId, generation, originRoleIncarnation,
          isSlashAgentCommand(trimmed) ? "slash" : "prompt", undefined, surface.preparedForSubmission);
      }
      try {
        await writeSession(sessionId!, `${trimmed}\r`);
      } catch (err) {
        if (source === "launcher") {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Launch command may already have been sent. Inspect the terminal before retrying. ${detail}`,
          );
        }
        if (source === "history") {
          pushAppToast(
            "Command may already have been sent. Inspect the terminal before retrying.",
            "error",
          );
        }
        return false;
      }
      if (
        !isInputGenerationCurrent(sessionId, generation) ||
        activeAgentId.value !== preWriteAgentId ||
        terminalInputQueue.roleIncarnation() !== originRoleIncarnation
      ) {
        return false;
      }
      commitActiveAgentTextSubmit(trimmed, "programmatic", preWriteStatus, agySubmission);
      return true;
    }

    const planned = planShellCommandExitMarker({
      command: trimmed,
      shellId: props.shellId,
      preWriteAgentId: null,
      isSshSession: isSshSession.value,
    });

    agySubmission = stageAgyWrite(planned.launchedAgentId, sessionId, generation, originRoleIncarnation, "launch", trimmed);
    try {
      await writeSession(sessionId!, `${planned.commandToWrite}\r`);
    } catch (err) {
      if (source === "launcher") {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Launch command may already have been sent. Inspect the terminal before retrying. ${detail}`,
        );
      }
      if (source === "history") {
        pushAppToast(
          "Command may already have been sent. Inspect the terminal before retrying.",
          "error",
        );
      }
      return false;
    }
    if (!isInputGenerationCurrent(sessionId, generation)) {
      return false;
    }
    if (
      activeAgentId.value !== null ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      return tryAcknowledgeIntendedEarlyAgentLaunch({
        launchedAgentId: planned.launchedAgentId,
        originRoleIncarnation,
        commandText: trimmed,
        armedExitAgentId: planned.armedExitMarker ? planned.launchedAgentId : null,
        sessionId,
        generation,
        agySubmission,
      });
    }

    clearDraftState();
    if (planned.launchedAgentId) {
      setActiveAgent(planned.launchedAgentId, true, {
        hasInitialPromptArg: commandHasAgentPromptArg(trimmed),
        agySubmission: agySubmission && { ...agySubmission, roleIncarnation: originRoleIncarnation + 1 },
      });
      if (planned.armedExitMarker) {
        armExitMarkerForLaunch(
          planned.launchedAgentId,
          sessionId!,
          generation,
          originRoleIncarnation + 1,
        );
      }
    } else {
      awaitingOutputSinceFocus.value = true;
    }
    return true;
  } finally {
    if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
    slot.release();
  }
}

function noteProgrammaticSubmit(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (activeAgentId.value) {
    const sessionId = localSessionId.value;
    const noPreWriteEvidence = sessionId ? {
      sessionId, generation: bootstrapGeneration, roleIncarnation: terminalInputQueue.roleIncarnation(), token: null,
    } : undefined;
    commitActiveAgentTextSubmit(trimmed, "programmatic", turnTracker.snapshot().status, noPreWriteEvidence);
    return;
  }
  const launched = detectCliAgent(trimmed);
  if (launched) {
    setActiveAgent(launched, true, {
      hasInitialPromptArg: commandHasAgentPromptArg(trimmed),
    });
  } else {
    awaitingOutputSinceFocus.value = true;
  }
}

function applyAgentProviderEvent(event: AgentProviderEvent) {
  const transition = turnTracker.onProviderEvent(event);
  applyTurnTransition(transition);
  if (event.type === "Stop" && transition.snapshot.turnActive) {
    scheduleLiveScreenInspect();
  }
}

function getLiveSessionId(): string | null {
  if (disposed || !bootstrapComplete.value || sessionEndedLocally.value) return null;
  return localSessionId.value;
}

/**
 * Synchronously capture xterm's currently displayed viewport rows at viewportY.
 * Never mounts, focuses, scrolls, or mutates terminal state.
 */
function readMcpViewportScreen(): ViewportCaptureResult | null {
  if (disposed || !terminal || !getLiveSessionId()) return null;
  return captureXtermViewport(terminal);
}

function copySelectedBlock(): { command: string; output: string } | null {
  return blockRenderer?.copySelectedBlock() ?? null;
}

function jumpToLastFailedBlock(): boolean {
  const failed = blockRenderer?.getLastFailedBlock();
  if (!failed) return false;
  return blockRenderer?.scrollToBlock(failed.id) ?? false;
}

function getSelectedOrLastFailedCommand(): string | null {
  const block =
    blockRenderer?.getSelectedBlock() ??
    blockRenderer?.getLastFailedBlock() ??
    null;
  const command = block?.command?.trim();
  return command || null;
}

const MCP_CONTROL_KEY_BYTES: Record<TerminalMcpControlKey, string> = {
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+z": "\x1a",
  enter: "\r",
  escape: "\x1b",
};

function getTerminalSize(): { cols: number; rows: number } | null {
  if (disposed || !terminal || !isValidPtySize(terminal.cols, terminal.rows)) return null;
  return { cols: terminal.cols, rows: terminal.rows };
}

async function writeMcpInput(
  expectedSessionId: string,
  input: TerminalMcpPaneWriteInput,
  canWrite?: () => boolean,
): Promise<"ok" | "busy" | "aborted" | "failed"> {
  const generation = bootstrapGeneration;
  if (
    disposed ||
    isSshSession.value ||
    !bootstrapComplete.value ||
    localSessionId.value !== expectedSessionId ||
    !isInputGenerationCurrent(expectedSessionId, generation, true)
  ) {
    return "failed";
  }
  if (canWrite && !canWrite()) {
    return "aborted";
  }

  if (input.key !== undefined) {
    const payload = MCP_CONTROL_KEY_BYTES[input.key];
    const slot = terminalInputQueue.reserve(expectedSessionId, generation);
    try {
      if (
        !(await waitForInputSlot(slot, true)) ||
        isSshSession.value ||
        localSessionId.value !== expectedSessionId
      ) {
        return "failed";
      }
      if (canWrite && !canWrite()) {
        return "aborted";
      }
      await writeSession(expectedSessionId, payload);
      clearDraftState();
      if (activeAgentId.value) {
        if (input.key === "ctrl+c") {
          applyTurnTransition(turnTracker.onInterrupt());
        }
        if (
          input.key === "ctrl+c" ||
          input.key === "enter" ||
          input.key === "escape" ||
          input.key === "ctrl+d"
        ) {
          scheduleLiveScreenInspect();
        }
      }
      return "ok";
    } catch {
      return "failed";
    } finally {
      slot.release();
    }
  }

  if (!input.submit) {
    const sanitized = sanitizeComposerText(input.text);
    if (!sanitized) return "failed";
    const slot = terminalInputQueue.reserve(expectedSessionId, generation);
    try {
      if (
        !(await waitForInputSlot(slot, true)) ||
        isSshSession.value ||
        localSessionId.value !== expectedSessionId
      ) {
        return "failed";
      }
      if (canWrite && !canWrite()) {
        return "aborted";
      }
      await writeSession(expectedSessionId, sanitized);
      rememberDraftInput(sanitized, sanitized, false);
      return "ok";
    } catch {
      return "failed";
    } finally {
      slot.release();
    }
  }

  if (!activeAgentId.value) {
    try {
      const delivered = await runProgrammaticCommand(input.text, "launcher", canWrite);
      if (delivered) return "ok";
      return canWrite && !canWrite() ? "aborted" : "failed";
    } catch {
      return canWrite && !canWrite() ? "aborted" : "failed";
    }
  }

  const trimmed = sanitizeComposerText(input.text).trim();
  if (!trimmed) return "failed";
  const initialAgentId = activeAgentId.value;
  const draftHost = rememberDraftInput as DraftInputHost;
  const slot = terminalInputQueue.reserve(expectedSessionId, generation);
  const originRoleIncarnation = slot.originRoleIncarnation;
  let agySubmission: AgySubmissionCommit | undefined;
  let writeTerminal: typeof terminal | undefined;
  let writeAbortOutcome: "busy" | "aborted" | "failed" | null = null;
  try {
    if (
      !(await waitForInputSlot(slot, true)) ||
      isSshSession.value ||
      localSessionId.value !== expectedSessionId ||
      activeAgentId.value !== initialAgentId ||
      terminalInputQueue.roleIncarnation() !== originRoleIncarnation
    ) {
      return "failed";
    }
    if (canWrite && !canWrite()) {
      return "aborted";
    }

    let expectedMutationSeq = draftHost._mutationSeq ?? 0;
    const preWriteStatus = turnTracker.snapshot().status;
    const requireObservedEcho = initialAgentId === "codex";
    let ownPayloadWritten = false;
    let writeSurface: ReturnType<typeof inspectLiveAgentWriteSurface> | null = null;

    const isStillValidTarget = (): boolean =>
      !isSshSession.value &&
      isInputGenerationCurrent(expectedSessionId, generation, true) &&
      (writeTerminal === undefined || terminal === writeTerminal) &&
      activeAgentId.value === initialAgentId &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation;

    const verifyWriteSurface = (): "ok" | "busy" | "aborted" | "failed" => {
      if (!isStillValidTarget()) return "failed";
      if (canWrite && !canWrite()) return "aborted";
      if (
        (typeof pendingBootstrapInput !== "undefined" && pendingBootstrapInput.length > 0) ||
        (agentComposerRef.value?.isBusy() ?? false)
      ) {
        return "busy";
      }
      const surface = inspectLiveAgentWriteSurface(
        initialAgentId,
        false,
        ownPayloadWritten ? trimmed : null,
      );
      if (surface.hasBlockingModal) {
        return "busy";
      }
      if (ownPayloadWritten) {
        if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq) {
          return "busy";
        }
        writeSurface = surface;
        const ok = requireObservedEcho
          ? surface.hasConfirmedExactExpectedField
          : surface.hasConfirmedExpectedOrEmptyField;
        return ok ? "ok" : "busy";
      }
      if ((draftHost._mutationSeq ?? 0) !== expectedMutationSeq || surface.hasForeignLocalDraft) {
        return "busy";
      }
      writeSurface = surface;
      return surface.hasConfirmedEmptyField ? "ok" : "busy";
    };

    const initialCheck = verifyWriteSurface();
    if (initialCheck !== "ok") {
      return initialCheck;
    }

    await submitAgentComposerText(
      expectedSessionId,
      initialAgentId,
      trimmed,
      async (sid, data) => {
        if (sid !== expectedSessionId) {
          writeAbortOutcome = "failed";
          throw new Error("Target terminal changed");
        }
        const preCheck = verifyWriteSurface();
        if (preCheck !== "ok") {
          writeAbortOutcome = preCheck;
          throw new Error("Target terminal changed");
        }
        if (
          data.endsWith("\r") &&
          preWriteStatus !== "needs_approval" &&
          preWriteStatus !== "needs_input"
        ) {
          agySubmission = stageAgyWrite(
            initialAgentId,
            sid,
            generation,
            originRoleIncarnation,
            isSlashAgentCommand(trimmed) ? "slash" : "prompt",
            undefined,
            writeSurface?.preparedForSubmission,
            writeSurface?.clippedDraftProof,
            undefined,
            data === "\r"
              ? { completeEmptyField: writeSurface?.liveDetail?.hasCompleteEmptyField === true }
              : undefined,
          );
        }
        const draftScreen = writeSurface?.preparedForSubmission?.screen;
        const agyProof =
          !ownPayloadWritten &&
          !data.endsWith("\r") &&
          draftScreen &&
          writeSurface?.preparedScreen === writeSurface?.preparedForSubmission &&
          writeSurface?.hasConfirmedEmptyField &&
          writeSurface.liveDetail?.hasCompleteEmptyField
            ? turnTracker.prepareAgyDraftInput(
                initialAgentId,
                { sessionId: sid, generation, roleIncarnation: originRoleIncarnation },
                { screen: draftScreen, completeEmpty: true },
              )
            : undefined;
        writeTerminal = terminal;
        writeSurface = null;
        await writeSession(sid, data);
        if (terminal !== writeTerminal) {
          writeAbortOutcome = "failed";
          throw new Error("Target terminal changed");
        }
        if (!ownPayloadWritten && !data.endsWith("\r")) {
          if (!isStillValidTarget()) {
            writeAbortOutcome = "failed";
            throw new Error("Target terminal changed");
          }
          if (canWrite && !canWrite()) {
            writeAbortOutcome = "aborted";
            throw new Error("Target terminal access revoked");
          }
          clearDraftState(false, Boolean(agyProof));
          rememberDraftInput(data, data, false, agyProof);
          expectedMutationSeq = draftHost._mutationSeq ?? 0;
          ownPayloadWritten = true;
          if (requireObservedEcho) {
            await waitForObservedCodexPayloadEcho(terminal, () => {
              if (!isStillValidTarget()) {
                writeAbortOutcome = "failed";
                return { state: "abort", reason: "Target terminal changed" };
              }
              if (canWrite && !canWrite()) {
                writeAbortOutcome = "aborted";
                return { state: "abort", reason: "Target terminal access revoked" };
              }
              if (
                (typeof pendingBootstrapInput !== "undefined" &&
                  pendingBootstrapInput.length > 0) ||
                (draftHost._mutationSeq ?? 0) !== expectedMutationSeq
              ) {
                writeAbortOutcome = "busy";
                return { state: "abort", reason: "Target terminal busy" };
              }
              const observed = inspectLiveAgentWriteSurface("codex", false, trimmed);
              if (observed.hasBlockingModal) {
                writeAbortOutcome = "busy";
                return { state: "abort", reason: "Target terminal busy" };
              }
              if (observed.hasConfirmedExactExpectedField) {
                return { state: "ready" };
              }
              if (
                observed.fieldMatch === "foreign_occupied" &&
                !observed.liveDetail?.isPartialExpectedPrefix
              ) {
                writeAbortOutcome = "busy";
                return { state: "abort", reason: "Target terminal busy" };
              }
              return { state: "wait" };
            });
          }
        }
      },
    );
    if (
      isInputGenerationCurrent(expectedSessionId, generation) &&
      terminal === writeTerminal &&
      activeAgentId.value === initialAgentId &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation
    ) {
      commitActiveAgentTextSubmit(trimmed, "programmatic", preWriteStatus, agySubmission);
    }
    return "ok";
  } catch {
    return writeAbortOutcome ?? "failed";
  } finally {
    if (
      writeTerminal !== undefined &&
      terminal === writeTerminal &&
      isInputGenerationCurrent(expectedSessionId, generation) &&
      activeAgentId.value === initialAgentId &&
      terminalInputQueue.roleIncarnation() === originRoleIncarnation
    ) {
      turnTracker.retireAgyDraftReceipt();
    }
    if (agySubmission?.token) turnTracker.cancelAgySubmission(agySubmission.token);
    slot.release();
  }
}

defineExpose({
  focusTerminal,
  toggleAgentComposer,
  openAgentComposer,
  closeAgentComposer,
  isAgentComposerOpen: () => agentComposerOpen.value,
  getRoleIncarnation: () => terminalInputQueue.roleIncarnation(),
  getTerminalPreviewText,
  getTerminalSize,
  killSession,
  getBackendSessionId,
  getLiveSessionId,
  readMcpViewportScreen,
  writeMcpInput,
  runProgrammaticCommand,
  noteProgrammaticSubmit,
  applyAgentProviderEvent,
  insertText,
  sendAgentPrompt,
  copySelectedBlock,
  jumpToLastFailedBlock,
  getSelectedOrLastFailedCommand,
});

onMounted(async () => {
  disposed = false;
  localSessionId.value = null;
  backendSessionId.value = null;
  bootstrapComplete.value = false;
  bootstrapAwaitingLayout = false;
  launchError.value = null;
  bootstrappingSessionId = null;
  restoredSessionId = props.sessionId;
  await nextTick();
  window.addEventListener("keydown", onWindowKeyCapture, true);
  window.addEventListener("paste", onWindowPasteCapture, true);
  window.addEventListener("resize", onWindowResize);

  void (async () => {
    try {
      const scaleFactor = await getCurrentWindow().scaleFactor();
      unlistenDragDrop = await getCurrentWebview().onDragDropEvent((event) => {
        if (!props.active || !props.tabActive) {
          isDraggingOverThisPane.value = false;
          return;
        }
        if (event.payload.type === "over") {
          if (!containerRef.value) return;
          const pos = event.payload.position.toLogical(scaleFactor);
          const rect = containerRef.value.getBoundingClientRect();
          const inBounds = rect.width > 0 && rect.height > 0 && pos.x >= rect.left && pos.x <= rect.right && pos.y >= rect.top && pos.y <= rect.bottom;
          isDraggingOverThisPane.value = inBounds;
          return;
        }
        if (event.payload.type === "leave") {
          isDraggingOverThisPane.value = false;
          return;
        }
        if (event.payload.type === "drop") {
          isDraggingOverThisPane.value = false;
          if (!containerRef.value) return;
          const pos = event.payload.position.toLogical(scaleFactor);
          const rect = containerRef.value.getBoundingClientRect();
          const inBounds = rect.width > 0 && rect.height > 0 && pos.x >= rect.left && pos.x <= rect.right && pos.y >= rect.top && pos.y <= rect.bottom;
          if (inBounds && event.payload.paths.length > 0) {
            const textToInsert = formatTerminalDroppedPaths(
              event.payload.paths,
              isSshSession.value ? undefined : props.shellId,
            );
            if (textToInsert) {
              void forwardTerminalInput(textToInsert);
            }
          }
        }
      });
    } catch {
      // Drag-drop is optional outside the Tauri webview.
    }
  })();

  await mountTerminalWithRetry();
});

async function mountTerminalWithRetry(attempt = 0): Promise<boolean> {
  await nextTick();
  if (!containerRef.value) {
    if (attempt < MOUNT_CONTAINER_WAIT_MAX_FRAMES) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      return mountTerminalWithRetry(attempt + 1);
    }
    bootstrapAwaitingLayout = true;
    launchError.value = "Terminal container not ready";
    return false;
  }
  if (terminal) return true;
  bootstrapAwaitingLayout = false;
  launchError.value = null;
  await mountTerminal();
  return true;
}

watch(
  () => [props.active, props.tabActive, props.windowFocused, props.windowVisible] as const,
  ([active, tabActive]) => {
    if (isPaneTrulyVisible(notificationContext())) {
      awaitingOutputSinceFocus.value = false;
      window.clearTimeout(outputNotifyTimer);
      cancelExplicitSignalCoalesce();
    }
    if (active && tabActive) {
      void scheduleTerminalFocus();
      void handleResize();
      scheduleSuggestion();
      if (!localSessionId.value && !sessionEndedLocally.value) {
        maybeRetryBootstrapWhenReady();
      }
    } else if (!active) {
      clearSuggestion();
    }
  },
);

watch(
  () => autocompleteSettings.value,
  () => scheduleSuggestion(),
  { deep: true },
);

watch(
  () => props.tabActive,
  (tabActive) => {
    if (!tabActive || disposed) return;
    if (
      !sessionEndedLocally.value &&
      !localSessionId.value &&
      !isBootstrapBlocked()
    ) {
      maybeRetryBootstrapWhenReady();
    }
    void nextTick(() => {
      requestAnimationFrame(() => {
        if (!disposed && props.tabActive) {
          void handleResize();
        }
      });
    });
  },
);

watch(containerRef, (element) => {
  if (
    element &&
    !terminal &&
    props.tabActive &&
    !disposed &&
    !localSessionId.value &&
    !sessionEndedLocally.value
  ) {
    void mountTerminalWithRetry();
  }
});

const runTerminalMcpMutationBarrier = inject<
  <T>(commit: () => T | Promise<T>) => Promise<T>
>("runTerminalMcpMutationBarrier", async (commit) => await commit());

watch(
  () => props.shellId,
  async (shellId, previous) => {
    if (shellId === previous || !terminal || isSshSession.value) return;
    blockRenderer?.setShellId(shellId);
    launchError.value = null;
    bootstrapAwaitingLayout = false;
    pendingBootstrapInput.length = 0;
    sessionEndedLocally.value = false;
    await runTerminalMcpMutationBarrier(async () => {
      await shutdownSession(false, { markEndedLocally: false });
      disposed = false;
      bootstrapGeneration += 1;
    });
    await bootstrapSession();
  },
);

onBeforeUnmount(async () => {
  disposed = true;
  unlistenDragDrop?.();
  window.removeEventListener("keydown", onWindowKeyCapture, true);
  window.removeEventListener("paste", onWindowPasteCapture, true);
  window.removeEventListener("resize", onWindowResize);
  window.clearTimeout(resizeTimer);
  window.clearTimeout(suggestionTimer);
  window.clearTimeout(outputNotifyTimer);
  explicitSignalCoalescer.cancelAll();
  window.clearTimeout(exitMarkerCorroborateTimer);
  window.clearTimeout(pathDecorationTimer);
  window.clearTimeout(pathCopiedTimer);
  window.clearTimeout(agentExitTrackingTimer);
  window.clearTimeout(agentResyncTimer);
  agentResyncRequestId += 1;
  window.clearTimeout(sshExitFallbackTimer);
  clearAgentLifecycleDedupe(props.paneId);
  osc99Assembler.reset();
  turnTracker.dispose();
  clearSuggestion();
  pendingBootstrapInput.length = 0;
  linkProviderDisposable?.dispose();
  linkProviderDisposable = null;
  for (const disposable of oscHandlerDisposables) {
    disposable.dispose();
  }
  oscHandlerDisposables = [];
  for (const disposable of pathRefreshDisposables) {
    disposable.dispose();
  }
  pathRefreshDisposables = [];
  const unmountDraftHost = rememberDraftInput as DraftInputHost;
  unmountDraftHost._draftEditOrigin = undefined;
  unmountDraftHost._pendingBufferTransition = null;
  unmountDraftHost._altReturnAmbiguous = null;
  clearPathDecorations();
  blockRenderer?.dispose();
  blockRenderer = null;
  await eventListenersSetup?.catch(() => {});
  if (terminal?.element && terminalContextMenuHandler) {
    terminal.element.removeEventListener("contextmenu", terminalContextMenuHandler);
  }
  terminalContextMenuHandler = null;
  resizeObserver?.disconnect();
  unlistenOutput?.();
  unlistenExit?.();
  await shutdownSession(false, { markEndedLocally: false });
  terminal?.dispose();
  terminal = null;
});

const isReady = computed(() => Boolean(localSessionId.value));

const currentTheme = computed(() => resolvePaneTheme());
const terminalBgStyle = computed(() => {
  const bg = currentTheme.value.xterm.background;
  if (!bg || bg === "transparent") {
    return { backgroundColor: "#000000" };
  }
  return { backgroundColor: bg };
});

watch(
  () => [props.themeId, appearanceState.value.activeThemeId, appearanceState.value.customThemes] as const,
  () => {
    syncPaneTheme();
  },
  { deep: true },
);

const agentComposerVisible = computed(() =>
  Boolean(isReady.value && localSessionId.value && agentComposerOpen.value),
);

watch(agentComposerVisible, (visible) => {
  if (terminal) {
    terminal.options.disableStdin = visible;
  }
  void nextTick(() => {
    if (visible) {
      void agentComposerRef.value?.focusComposer();
    } else if (props.active && props.tabActive) {
      terminal?.focus();
    }
    void handleResize();
  });
});

const suggestionVisible = computed(
  () => canSuggest() && Boolean(suggestion.value) && getAutocompleteDraft().trim().length >= 2,
);

const suggestionStripVisible = computed(
  () =>
    suggestionVisible.value ||
    (suggestionLoading.value && canSuggest() && getAutocompleteDraft().trim().length >= 2),
);

watch(suggestionStripVisible, () => {
  void nextTick(() => handleResize());
});
</script>

<template>
  <div
    class="terminal-pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    :class="active ? 'terminal-pane--active' : ''"
    @mousedown="emit('focusPane')"
  >
    <div class="flex-1 min-h-0 w-full px-2 py-1">
      <div
        class="terminal-window-container flex flex-col h-full w-full rounded-lg overflow-hidden p-3"
        :class="[
          active ? 'terminal-window-container--active' : '',
          isDraggingOverThisPane ? '!border-[var(--oterm-accent)]/55 ring-1 ring-[var(--oterm-accent)]/20 bg-white/[0.01]' : ''
        ]"
        :style="terminalBgStyle"
      >
        <div ref="containerRef" class="terminal-output min-h-0 w-full flex-1" />
        <button
          v-if="showScrollToBottom"
          type="button"
          class="absolute bottom-3 right-3 z-10 flex h-7 w-7 items-center justify-center rounded-md glass-panel btn-premium text-[var(--oterm-text)] shadow-lg"
          aria-label="Scroll to bottom"
          @mousedown.stop
          @click="scrollTerminalToBottom"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <line x1="8" y1="2" x2="8" y2="11" />
            <polyline points="4 7 8 11 12 7" />
            <line x1="3" y1="14" x2="13" y2="14" />
          </svg>
        </button>
      </div>
    </div>
    <AgentComposer
      v-if="agentComposerVisible && localSessionId"
      ref="agentComposerRef"
      :pane-id="paneId"
      :agent-id="activeAgentId"
      :session-id="localSessionId"
      :cwd="paneCwd || initialCwd"
      :submit-handler="submitFromAgentComposer"
      @submitted="onAgentComposerSubmitted"
      @close="closeAgentComposer"
      @layout-change="handleResize"
    />
    <div
      v-if="suggestionStripVisible"
      class="flex shrink-0 justify-center px-4 pb-3 pt-1"
    >
      <div
        class="w-[75%] max-w-3xl rounded-xl border border-[var(--oterm-border)] bg-[var(--oterm-elevated)] px-4 py-2.5 text-center shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
      >
        <div v-if="suggestionVisible" class="space-y-1 text-xs">
          <p class="text-[var(--oterm-faint)]">Tab to accept</p>
          <p class="truncate font-mono text-[var(--oterm-text)]">{{ suggestion }}</p>
        </div>
        <p v-else class="text-xs text-[var(--oterm-faint)]">Suggesting…</p>
      </div>
    </div>
    <div
      v-if="!isReady && !sessionEndedLocally"
      class="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-sm"
      :class="launchError ? 'text-[var(--oterm-danger)]' : 'text-[var(--oterm-faint)]'"
    >
      {{ launchError ?? "Starting shell..." }}
    </div>
    <TerminalPathContextMenu
      :open="pathMenuOpen"
      :x="pathMenuX"
      :y="pathMenuY"
      :path="pathMenuPath"
      :is-url="pathMenuIsUrl"
      :has-selection="pathMenuHasSelection"
      @close="closePathMenu"
      @copy="copyPathFromMenu"
      @append="appendPathFromMenu"
      @open="openUrlFromMenu"
      @copy-selection="copySelectedText"
      @paste="pasteText"
    />
    <div
      v-if="pathCopiedVisible"
      class="pointer-events-none absolute bottom-4 left-1/2 z-20 -translate-x-1/2 rounded-lg border border-[var(--oterm-border)] bg-[var(--oterm-elevated)] px-3 py-1.5 text-xs text-[var(--oterm-text)] shadow-lg"
    >
      Path copied
    </div>
  </div>
</template>
