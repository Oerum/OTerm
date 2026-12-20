import { parse } from "@vue/compiler-sfc";
import { Terminal } from "@xterm/xterm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import paneSource from "./TerminalPane.vue?raw";
import {
  insertAgentPromptText,
  sanitizeComposerText,
  submitAgentComposerText,
  submitTerminalComposerText,
} from "../lib/agentComposerSubmit";
import { getAgentComposerDraft } from "../lib/agentComposerDrafts";
import {
  classifyLiveBottomWidget,
  classifyTerminalInputSubmit,
  createAgentTurnTracker,
  type AgentTurnTransition,
} from "../lib/agentTurnTracker";
import { prepareLiveScreenAnalysis } from "../lib/agentBottomWidgetClassifier";
import { captureXtermLiveBottomScreen } from "../lib/terminalScreenCapture";
import { createNotificationDispatchGuard, shouldMarkUnseenFromActionableAgent } from "../lib/terminalNotification";
import { sameSourceControlAgentTarget, type SourceControlAgentTarget } from "../lib/sourceControlAgent";
import {
  planShellCommandExitMarker,
  planTypedEnterExitMarker,
  processAgentExitMarkerChunk,
} from "../lib/terminalAgentExitMarker";
import {
  commandHasAgentPromptArg,
  detectCliAgent,
  isAgentExitCommand,
  readAgyLaunchLiteral,
  type CliAgentId,
} from "../lib/terminalAgentMode";
import { sendTerminalAgentPrompt } from "../lib/terminalAgentSend";
import {
  inspectOpaqueAgentComposerDetail,
  inspectOpaqueAgentComposerInput,
  readTerminalCurrentInput,
  resolveTerminalAutocompleteInput,
  resolveTerminalDraftInput,
  waitForObservedCodexPayloadEcho,
} from "../lib/terminalCurrentInput";
import {
  applyTerminalInputDraft,
  getTerminalSubmitBoundaries,
  mayEditAgentDraft,
  normalizeSubmittedCommand,
} from "../lib/terminalInputDraft";
import {
  agentLaunchPromptClearSuppressUntil,
  applyAgentExitHandshakeFromOutput,
  createArmedExitMarkerTracker,
  resolveCleanExitForTurnTracker,
} from "../lib/terminalAgentExitHandshake";
import {
  parseDetectedCliAgentId,
  reconcileActiveAgentId,
} from "../lib/terminalAgentReconcile";
import {
  appendPromptScanBuffer,
  isPlausiblePromptCwd,
  looksLikeTuiTransition,
} from "../lib/terminalPrompt";
import { createGenerationInputQueue } from "../lib/terminalInputQueue";
import { shouldEnableTerminalPathInteractions } from "../lib/terminalLinkInteraction";

const setupContent = parse(paneSource).descriptor.scriptSetup?.content ?? "";
const setupAst = ts.createSourceFile("TerminalPane.ts", setupContent, ts.ScriptTarget.Latest, true);

const EXTRACTED_FUNCTIONS = [
  "clearDraftState",
  "rememberDraftInput",
  "commitDirectPromptInsertion",
  "isInputGenerationCurrent",
  "waitForInputSlot",
  "isSlashAgentCommand",
  "planAugmentedEnterPayload",
  "commitActiveAgentTextSubmit",
  "stageAgyWrite",
  "runLiveScreenInspect",
  "recordShellCommand",
  "tryAcknowledgeIntendedEarlyAgentLaunch",
  "inspectLiveAgentWriteSurface",
  "submitFromAgentComposer",
  "appendToPrompt",
  "setSuggestionValue",
  "clearSuggestion",
  "acceptSuggestion",
  "prepareAcknowledgedAgentEdit",
  "forwardTerminalInput",
  "shouldUseAgentNativePaste",
  "pasteClipboardText",
  "insertAcknowledgedAgentText",
  "injectClipboardImagePaths",
  "pasteGeminiClipboardImageToPrompt",
  "handleAgentNativePaste",
  "handleClipboardPaste",
  "pathsInteractiveEnabled",
  "onTerminalContextMenu",
  "closePathMenu",
  "pasteText",
  "onWindowPasteCapture",
  "sendAgentPrompt",
  "runProgrammaticCommand",
  "flushPendingBootstrapInput",
] as const;

function compilePaneHandlers(): string {
  const declarations = EXTRACTED_FUNCTIONS.map((name) => {
    const decl = setupAst.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
    if (!decl) {
      throw new Error(`Expected function declaration ${name} in TerminalPane.vue`);
    }
    const text = decl.getText(setupAst);
    return name === "recordShellCommand"
      ? text.replace("function recordShellCommand(", "function recordShellCommandThroughPane(") : text;
  });
  return ts.transpileModule(declarations.join("\n"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
}

const COMPILED_HANDLERS = compilePaneHandlers();

const READY_SCREEN = {
  lines: ["────────────────────", "❯ ", "? for shortcuts"],
  rows: 24,
  cols: 100,
  baseY: 0,
  cursorX: 0,
  cursorY: 2,
  bufferType: "normal" as const,
};
const WORKING_SCREEN = {
  lines: ["• Working (0s • esc to interrupt)"],
  rows: 24,
  cols: 100,
  baseY: 0,
  cursorX: 0,
  cursorY: 0,
  bufferType: "normal" as const,
};
const FINISHED_SCREEN = {
  lines: [
    "› Fixture prompt",
    "• Fixture answer",
    "─ Worked for 2s ─",
    "────────────────────",
    "› ",
    "? for shortcuts",
  ],
  rows: 24,
  cols: 100,
  baseY: 0,
  cursorX: 0,
  cursorY: 5,
  bufferType: "normal" as const,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface PasteHarnessOptions {
  agentId?: CliAgentId | null;
  ssh?: boolean;
  composerOpen?: boolean;
  imagePaths?: string[];
  hasImage?: boolean | Promise<boolean>;
  terminal?: Terminal | null;
  sourceControlTarget?: SourceControlAgentTarget | null;
  currentTargetImpl?: () => SourceControlAgentTarget | null;
  detectImpl?: (sessionId: string) => Promise<string | null | undefined>;
  writeImpl?: (sessionId: string, data: string) => Promise<void>;
  bootstrapImpl?: () => Promise<void>;
  canSendImpl?: () => boolean;
  onCapture?: () => void;
  inspectOnSchedule?: boolean;
  commitShellLaunch?: boolean;
}

interface CompiledPasteExports {
  forwardTerminalInput: (data: string, opts?: { isMultilineOverride?: boolean }) => Promise<void>;
  handleClipboardPaste: (
    event?: unknown,
    options?: { fromShortcut?: boolean; geminiAltPaste?: boolean },
  ) => Promise<boolean>;
  onWindowPasteCapture: (event: unknown) => Promise<void>;
  onTerminalContextMenu: (event: Pick<MouseEvent, "clientX" | "clientY" | "preventDefault">) => void;
  pasteText: () => Promise<void>;
  appendToPrompt: (
    text: string,
    options?: { requirePathInteractions?: boolean },
  ) => Promise<boolean>;
  acceptSuggestion: () => Promise<boolean>;
  clearSuggestion: () => void;
  setSuggestionValue: (next: string | null) => void;
  submitFromAgentComposer: (text: string) => Promise<void>;
  sendAgentPrompt: (text: string, expected: SourceControlAgentTarget) => Promise<void>;
  runProgrammaticCommand: (
    rawCommand: string,
    source?: "launcher" | "history",
  ) => Promise<boolean>;
  flushPendingBootstrapInput: () => Promise<void>;
  getCursorState: () => { cursor: number; navigated: boolean; opaque: boolean } | undefined;
  setGeneration: (next: number) => void;
  setAlternateClipboardAmbiguity: () => void;
  replaceTerminal: (next: Terminal) => void;
  runLiveScreenInspect: () => void;
  recordShellCommandThroughPane: (...args: unknown[]) => void;
}

function createPasteHarness(opts: PasteHarnessOptions = {}) {
  let now = 10_000;
  const tracker = createAgentTurnTracker({ now: () => now });
  const initialAgentId = opts.agentId === undefined ? "codex" : opts.agentId;
  if (initialAgentId !== null) {
    tracker.onAgentChanged(initialAgentId);
    tracker.onScreenSnapshot(READY_SCREEN);
  }

  const terminalInputQueue = createGenerationInputQueue();
  const writes: Array<{ sessionId: string; data: string }> = [];
  const shellRecords: Array<{
    command: string;
    armedAgentId: CliAgentId | null;
    detectedAgentId: CliAgentId | null;
    hasInitialPromptArg: boolean;
  }> = [];
  const agentChanges: Array<{ agentId: CliAgentId | null; hasInitialPromptArg?: boolean }> = [];
  const clipboardQueue: Array<ReturnType<typeof deferred<string>>> = [];
  const composerAttachments: string[][] = [];
  const toasts: Array<{ message: string; variant: string }> = [];
  const localSessionId = { value: "session-a" as string | null };
  const activeAgentId = { value: initialAgentId };
  const isSshSession = { value: Boolean(opts.ssh) };
  const agentComposerOpen = { value: Boolean(opts.composerOpen) };
  const draftInput = { value: "" };
  const lastNonEmptyDraft = { value: "" };
  const suggestion = { value: null as string | null };
  const terminal = opts.terminal ?? null;
  const notifications: string[] = [];
  const pathMenuOpen = { value: false };
  const clipboardHasPasteableImage = vi.fn(async () => opts.hasImage ?? false);
  const readClipboardImagePaths = vi.fn(async () => opts.imagePaths ?? []);
  const readNativeClipboardImagePath = vi.fn(async () => opts.imagePaths?.[0] ?? null);
  const saveGeminiClipboardImage = vi.fn(async () => null);

  const bindings: Record<string, unknown> = {
    disposed: false,
    sessionLifecycle: {
      isEnding: () => false,
      canSend: () => opts.canSendImpl?.() ?? true,
    },
    terminalInputQueue,
    activeAgentId,
    localSessionId,
    bootstrapGeneration: 10,
    turnTracker: tracker,
    blockRenderer: null,
    isSshSession,
    agentComposerOpen,
    agentComposerRef: {
      value: {
        addAttachmentPaths: (paths: string[]) => composerAttachments.push(paths),
        focusComposer: async () => {},
        isBusy: () => false,
      },
    },
    paneCwd: { value: "/repo" },
    draftInput,
    lastNonEmptyDraft,
    pendingInput: { value: "" },
    suggestion,
    suggestionLoading: { value: false },
    suggestionRequestId: 0,
    suggestionOccurrenceId: 0,
    agentExitDisposition: { value: "unknown" },
    agentExitConfirmPending: { value: false },
    promptClearSuppressUntil: { value: 0 },
    awaitingOutputSinceFocus: { value: false },
    lastSubmittedCommand: "",
    capturingResponse: false,
    responseBuffer: "",
    promptScanBuffer: "",
    launchError: { value: null },
    bootstrapAwaitingLayout: false,
    pendingBootstrapInput: [],
    pendingInputFlush: null,
    terminal,
    props: { paneId: "pane-test", shellId: "pwsh", active: true, tabActive: true },
    consumeTerminalPaste: false,
    normalizeSubmittedCommand,
    classifyLiveBottomWidget,
    prepareLiveScreenAnalysis,
    classifyTerminalInputSubmit,
    captureXtermLiveBottomScreen: (term: Terminal) => {
      opts.onCapture?.();
      return captureXtermLiveBottomScreen(term);
    },
    applyTerminalInputDraft,
    getTerminalSubmitBoundaries,
    mayEditAgentDraft,
    inspectOpaqueAgentComposerDetail,
    inspectOpaqueAgentComposerInput,
    waitForObservedCodexPayloadEcho,
    planTypedEnterExitMarker,
    planShellCommandExitMarker,
    commandHasAgentPromptArg,
    readAgyLaunchLiteral,
    detectCliAgent,
    isRecordableCommand: (command: string) => Boolean(command.trim()),
    emit: () => {},
    isAgentExitCommand,
    insertAgentPromptText,
    sanitizeComposerText,
    submitAgentComposerText,
    submitTerminalComposerText,
    sendTerminalAgentPrompt,
    sameSourceControlAgentTarget,
    getAgentComposerDraft,
    shouldEnableTerminalPathInteractions,
    tuiModeActive: { value: false },
    pathMenuOpen,
    pathMenuX: { value: 0 },
    pathMenuY: { value: 0 },
    pathMenuPath: { value: null },
    pathMenuIsUrl: { value: false },
    pathMenuHasSelection: { value: false },
    findTerminalLinkAtMouseEvent: () => null,
    getActiveDraft: () => resolveTerminalDraftInput(terminal, draftInput.value),
    getAutocompleteDraft: () => resolveTerminalAutocompleteInput(terminal, draftInput.value),
    closeAgentComposer: () => {
      agentComposerOpen.value = false;
    },
    currentSourceControlAgentTarget: () =>
      opts.currentTargetImpl ? opts.currentTargetImpl() : (opts.sourceControlTarget ?? null),
    queryTerminalActiveAgent: async (sessionId: string) =>
      opts.detectImpl ? opts.detectImpl(sessionId) : activeAgentId.value,
    clearPendingAgentExitMarker: () => {},
    markAgentExitHandledLocally: () => {},
    armExitMarkerForLaunch: () => {},
    setActiveAgent: (
      nextId: CliAgentId | null,
      _emitChange?: boolean,
      changeOpts?: { hasInitialPromptArg?: boolean },
    ) => {
      if (activeAgentId.value !== nextId) {
        activeAgentId.value = nextId;
        terminalInputQueue.advanceRoleIncarnation();
      }
      agentChanges.push({ agentId: nextId, hasInitialPromptArg: changeOpts?.hasInitialPromptArg });
      tracker.onAgentChanged(nextId, changeOpts);
      if (opts.inspectOnSchedule) exportsObj.runLiveScreenInspect();
    },
    applyTurnTransition: (transition: AgentTurnTransition) => {
      if (transition.actionableNotification) notifications.push(transition.actionableNotification.kind);
    },
    scheduleLiveScreenInspect: () => { if (opts.inspectOnSchedule) exportsObj.runLiveScreenInspect(); },
    syncActiveAgentFromProcess: () => {},
    scheduleSuggestion: () => {},
    finalizeExchange: () => {},
    resolveEnterCommandLine: () => {
      const fromDraft = resolveTerminalDraftInput(terminal, draftInput.value);
      if (normalizeSubmittedCommand(fromDraft)) return fromDraft;
      const fromBuf = terminal ? readTerminalCurrentInput(terminal).trim() : "";
      if (fromBuf) return fromBuf;
      return lastNonEmptyDraft.value.trim();
    },
    recordShellCommand: (
      data: string,
      preferredLine: string,
      armedAgentId: CliAgentId | null,
      ...commit: unknown[]
    ) => {
      if (opts.commitShellLaunch) {
        exportsObj.recordShellCommandThroughPane(data, preferredLine, armedAgentId, ...commit);
        return;
      }
      if (!/[\r\n]/.test(data)) return;
      const command = normalizeSubmittedCommand(preferredLine);
      draftInput.value = "";
      lastNonEmptyDraft.value = "";
      const detectedAgentId = detectCliAgent(command);
      shellRecords.push({
        command,
        armedAgentId,
        detectedAgentId,
        hasInitialPromptArg: commandHasAgentPromptArg(command),
      });
    },
    pushAppToast: (message: string, variant: string) => toasts.push({ message, variant }),
    isAgentComposerEventTarget: () => false,
    isInputLikeEventTarget: () => false,
    isMediaAttachmentPath: () => true,
    clipboardHasPasteableImage,
    readClipboardImagePaths,
    readNativeClipboardImagePath,
    saveGeminiClipboardImage,
    readClipboardText: () => {
      const next = deferred<string>();
      clipboardQueue.push(next);
      return next.promise;
    },
    writeSession: async (sessionId: string, data: string) => {
      if (opts.writeImpl) {
        await opts.writeImpl(sessionId, data);
      }
      writes.push({ sessionId, data });
    },
    bootstrapSession: async () => {
      if (opts.bootstrapImpl) {
        await opts.bootstrapImpl();
      }
    },
  };

  const keys = Object.keys(bindings);
  const values = keys.map((k) => bindings[k]);
  const factory = new Function(
    ...keys,
    `${COMPILED_HANDLERS}
return {
  forwardTerminalInput,
  handleClipboardPaste,
  onWindowPasteCapture,
  onTerminalContextMenu,
  pasteText,
  appendToPrompt,
  acceptSuggestion,
  clearSuggestion,
  setSuggestionValue,
  submitFromAgentComposer,
  sendAgentPrompt,
  runProgrammaticCommand,
  flushPendingBootstrapInput,
  runLiveScreenInspect,
  recordShellCommandThroughPane,
  getCursorState: () => rememberDraftInput._cursorState,
  setGeneration(next) { bootstrapGeneration = next; },
  setAlternateClipboardAmbiguity() {
    rememberDraftInput._altReturnAmbiguous = {
      sessionId: localSessionId.value, generation: bootstrapGeneration,
      agentId: activeAgentId.value, incarnation: terminalInputQueue.roleIncarnation()
    };
  },
  replaceTerminal(next) { terminal = next; },
};`,
  );
  const exportsObj = factory(...values) as CompiledPasteExports;

  function completeReply() {
    tracker.onScreenSnapshot(WORKING_SCREEN);
    now += 900;
    return tracker.onScreenSnapshot(FINISHED_SCREEN).actionableNotification?.kind ?? null;
  }

  return {
    localSessionId,
    activeAgentId,
    isSshSession,
    agentComposerOpen,
    draftInput,
    suggestion,
    tracker,
    writes,
    notifications,
    inspectLive: exportsObj.runLiveScreenInspect,
    shellRecords,
    agentChanges,
    clipboardQueue,
    clipboardHasPasteableImage,
    readClipboardImagePaths,
    readNativeClipboardImagePath,
    saveGeminiClipboardImage,
    composerAttachments,
    toasts,
    pendingBootstrapInput: bindings.pendingBootstrapInput as Array<{
      payload: string;
      generation?: number;
      onCommitted?: (sessionId: string, generation: number) => void;
    }>,
    flushBootstrap: () => exportsObj.flushPendingBootstrapInput(),
    pendingQueueCount: () => terminalInputQueue.pendingCount(),
    getCursorState: () => exportsObj.getCursorState(),
    setAlternateClipboardAmbiguity: exportsObj.setAlternateClipboardAmbiguity,
    replaceTerminal: exportsObj.replaceTerminal,
    retireToSession(nextSessionId: string, nextGeneration: number) {
      localSessionId.value = nextSessionId;
      exportsObj.setGeneration(nextGeneration);
    },
    send: exportsObj.forwardTerminalInput,
    shortcutPaste: () =>
      exportsObj.handleClipboardPaste(undefined, { fromShortcut: true }),
    contextMenuPaste: () => exportsObj.handleClipboardPaste(),
    openContextMenu: exportsObj.onTerminalContextMenu,
    isContextMenuOpen: () => pathMenuOpen.value,
    pasteFromOpenMenu: exportsObj.pasteText,
    browserPaste: (event: {
      target?: unknown;
      clipboardData?: unknown;
      preventDefault: () => void;
      stopImmediatePropagation: () => void;
    }) => exportsObj.onWindowPasteCapture(event),
    appendToPrompt: (text: string, options?: { requirePathInteractions?: boolean }) =>
      exportsObj.appendToPrompt(text, options),
    acceptSuggestion: () => exportsObj.acceptSuggestion(),
    clearSuggestion: () => exportsObj.clearSuggestion(),
    setSuggestionValue: (next: string | null) => exportsObj.setSuggestionValue(next),
    submitFromAgentComposer: (text: string) => exportsObj.submitFromAgentComposer(text),
    sendAgentPrompt: (text: string, expected: SourceControlAgentTarget) =>
      exportsObj.sendAgentPrompt(text, expected),
    runProgrammaticCommand: (raw: string, source?: "launcher" | "history") =>
      exportsObj.runProgrammaticCommand(raw, source),
    setActiveAgent: bindings.setActiveAgent as (
      nextId: CliAgentId | null,
      emitChange?: boolean,
      changeOpts?: { hasInitialPromptArg?: boolean },
    ) => void,
    completeReply,
  };
}

describe("Agy submission evidence at the physical PTY write", () => {
  it.each(["agy", "gemini"] as const)("retires %s's unpainted receipt on real non-idle screens and preserves later choosers", async (agent) => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H", ready = [rail, ">", rail, "? for shortcuts"];
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const screens = [
      { status: "needs_approval", rows: ["Do you want to proceed?", "Permission required to run shell command", rail, ">", rail, "Enter to confirm · Esc to cancel"], caret: 4 },
      { status: "needs_input", rows: ["Waiting for your answer", rail, ">", rail, "Enter to submit · Esc to cancel"], caret: 3 },
      { status: "blocked", rows: ["■ Rate limit exceeded", ...ready], caret: 3 },
      { status: "working", rows: ["⣯ Generating...", rail, ">", rail, "esc to cancel"], caret: 3 },
    ];
    for (const screen of screens) {
      const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 100 });
      const paint = (rows: string[], caret: number, x = 3) => new Promise<void>(complete => {
        term.write(clear + rows.join("\r\n") + `\x1b[${caret};${x}H`, complete);
      });
      const h = createPasteHarness({ agentId: agent, terminal: term });
      try {
        await paint(ready, 2);
        h.inspectLive();
        await h.send("\x1b[200~1. Allow once\n2. Deny\x1b[201~");
        expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
        await paint(screen.rows, screen.caret);
        h.inspectLive();
        expect(h.tracker.snapshot().status).toBe(screen.status);
        expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBe(true);
        expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeUndefined();
        await paint(["Step summary", rail, "> 1. Allow once", "  2. Deny", rail, "Enter to select · Esc to cancel"], 3, 5);
        const chooser = h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(term), agent, scope);
        expect(chooser.analysis.menu).not.toBeNull();
        await paint(ready, 2);
        h.inspectLive();
        expect(h.tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), agent, scope, {
          kind: "prompt", standaloneEnter: true, confirmEmptyField: () => true,
        })).toBeNull();
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("retires %s's receipt after clipboard writes that cannot settle the draft", async (agent) => {
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const rail = "─".repeat(70);
    for (const scenario of ["rejected while opening composer", "accepted while opening composer", "rejected on alternate ambiguity",
      "accepted on alternate ambiguity", "rejected after write readiness changes", "accepted after write readiness changes", "unrelated new session", "unrelated new role"]) {
      const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const replacementScope = scenario === "unrelated new role" ? { ...scope, roleIncarnation: 2 } : { ...scope, sessionId: "session-b", generation: 11 };
      let canSend = true;
      const h = createPasteHarness({ agentId: agent, terminal: term, canSendImpl: () => canSend, writeImpl: async (_session, data) => {
        if (data !== "extra") return;
        if (scenario.startsWith("unrelated")) {
          if (scenario === "unrelated new session") h.retireToSession(replacementScope.sessionId, replacementScope.generation);
          else {
            h.setActiveAgent(agent === "agy" ? "gemini" : "agy");
            h.setActiveAgent(agent);
          }
          h.tracker.clearAcknowledgedDraft();
          const proof = h.tracker.prepareAgyDraftInput(agent, replacementScope, { screen: captureXtermLiveBottomScreen(term), completeEmpty: true });
          h.tracker.onAcknowledgedDraftInput("\x1b[200~Fresh draft\nNew session\x1b[201~", { ...replacementScope, agyProof: proof });
        } else if (scenario.includes("composer")) h.agentComposerOpen.value = true;
        else if (scenario.includes("ambiguity")) h.setAlternateClipboardAmbiguity();
        else canSend = false;
        if (scenario.startsWith("rejected")) throw new Error("Rejected PTY write");
      } });
      try {
        await write("\x1b[2J\x1b[H" + [rail, ">", rail, "? for shortcuts"].join("\r\n") + "\x1b[2;3H");
        h.inspectLive();
        await h.send("\x1b[200~Prior draft\nExpected continuation\x1b[201~");
        expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
        const paste = h.shortcutPaste();
        await tick();
        h.clipboardQueue[0]!.resolve("extra");
        await paste;
        expect(h.writes.some(write => write.data === "extra"), scenario).toBe(!scenario.startsWith("rejected"));
        if (scenario.startsWith("unrelated")) {
          expect(h.tracker.prepareAgyDraftInput(agent, replacementScope)).toBeDefined();
        } else {
          expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation), scenario).toEqual(["Prior draft", "Expected continuation"]);
          expect(h.tracker.prepareAgyDraftInput(agent, scope), scenario).toBeUndefined();
          expect(h.tracker.stageAgySubmission(captureXtermLiveBottomScreen(term), agent, scope, {
            kind: "prompt", standaloneEnter: true, confirmEmptyField: () => true,
          })).toBeNull();
        }
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("settles %s's generated and direct writes against the terminal that dispatched them", async (agent) => {
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const target: SourceControlAgentTarget = { ...scope, scopeKey: "pane:pane-test", paneId: "pane-test", cwd: "/repo", repoRoot: "/repo", agentId: agent };
    const rail = "─".repeat(70), ready = [rail, ">", rail, "? for shortcuts"];
    const draft = "line1\nline2";
    const paste = `\x1b[200~${draft}\x1b[201~`;
    for (const [route, interruption] of [
      ["composer", "readiness"], ["source", "readiness"], ["composer", "replacement"], ["source", "replacement"],
      ["append", "reject"], ["suggestion", "reject"],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 100 });
      const replacement = new Terminal({ allowProposedApi: true, rows: 14, cols: 100 });
      const paint = (terminal: Terminal, rows: string[], y: number, x: number) => new Promise<void>(complete => {
        terminal.write("\x1b[2J\x1b[H" + rows.join("\r\n") + `\x1b[${y};${x}H`, complete);
      });
      let payloadWritten = false;
      let afterPayload = 0;
      let directWriteAttempted = false;
      const h = createPasteHarness({ agentId: agent, terminal: term, sourceControlTarget: target,
        canSendImpl: () => !payloadWritten || interruption !== "readiness" || afterPayload++ === 0,
        writeImpl: async (_session, data) => {
          if (route === "append" || route === "suggestion") {
            if (data === paste) return;
            directWriteAttempted = true;
            throw new Error("Rejected PTY write");
          }
          expect(data).toBe(paste);
          payloadWritten = true;
          if (interruption !== "replacement") return;
          h.replaceTerminal(replacement);
          const proof = h.tracker.prepareAgyDraftInput(agent, scope, { screen: captureXtermLiveBottomScreen(replacement), completeEmpty: true });
          h.tracker.onAcknowledgedDraftInput("\x1b[200~New terminal\nFresh draft\x1b[201~", { ...scope, agyProof: proof });
        },
      });
      try {
        await paint(term, ready, 2, 3);
        await paint(replacement, ready, 2, 3);
        h.inspectLive();
        if (route === "append" || route === "suggestion") {
          await h.send(paste);
          await paint(term, [rail, "> line1", "  line2", rail, "? for shortcuts"], 3, 8);
          expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
          if (route === "append") expect(await h.appendToPrompt("extra", { requirePathInteractions: false })).toBe(false);
          else {
            h.setSuggestionValue(`${draft} extra`);
            expect(await h.acceptSuggestion()).toBe(false);
          }
          expect.soft(directWriteAttempted, route).toBe(true);
        } else {
          await expect(route === "composer" ? h.submitFromAgentComposer(draft) : h.sendAgentPrompt(draft, target)).rejects.toThrow();
          expect(payloadWritten, route).toBe(true);
        }
        if (interruption === "replacement") {
          expect.soft(h.tracker.prepareAgyDraftInput(agent, scope), route).toBeDefined();
          expect.soft(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toEqual(["New terminal", "Fresh draft"]);
        } else expect.soft(h.tracker.prepareAgyDraftInput(agent, scope), route).toBeUndefined();
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        expect(replacement.markers).toHaveLength(0);
        term.dispose();
        replacement.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("stages %s's ACKed multiline input before the first echo", async (agent) => {
    const text = "Inspect the fixture.\n\nReport the current result.";
    const echo = ["> Inspect the fixture.", "", "  Report the current result."];
    const paste = `\x1b[200~${text}\x1b[201~`;
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const target: SourceControlAgentTarget = { ...scope, scopeKey: "pane:pane-test", paneId: "pane-test", cwd: "/repo", repoRoot: "/repo", agentId: agent };
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const frame = (body: string[], working = false, editor = ">") => [
      ...body, rail, editor, rail, working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + `\x1b[${body.length + 2};${editor === ">" ? 3 : editor.length + 1}H`;
    for (const route of ["raw", "composer", "source", "fifo", "native", "sync-only", "occupied before paste", "wrong echo", "sanitized clipboard paste"]) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const staged: boolean[] = [];
      let captures = 0;
      let canSend = route !== "fifo";
      const h = createPasteHarness({ agentId: agent, terminal: term, sourceControlTarget: target, canSendImpl: () => canSend,
        onCapture: () => { captures += 1; }, writeImpl: async (_session, data) => {
        if (data === "\r") staged.push(h.tracker.hasStagedAgySubmission());
        else expect(data).toBe(paste);
      } });
      try {
        await write(clear + frame([], false, route === "occupied before paste" ? "> Foreign draft" : ">"));
        h.inspectLive();
        captures = 0;
        if (route === "composer") await h.submitFromAgentComposer(text);
        else if (route === "source") await h.sendAgentPrompt(text, target);
        else if (route === "fifo") {
          await h.send(paste);
          await h.send("\r");
          expect(h.pendingBootstrapInput).toHaveLength(2);
          canSend = true;
          await h.flushBootstrap();
        }
        else {
          if (route === "sync-only") h.tracker.syncAcknowledgedDraft(text, text.length, scope);
          else if (route === "native" || route === "sanitized clipboard paste") {
            const insertion = h.shortcutPaste();
            await tick();
            h.clipboardQueue[0]!.resolve(route === "native" ? text : text.replace("Report", "\x1b[201~Report"));
            expect(await insertion).toBe(true);
          }
          else await h.send(paste);
          if (route === "occupied before paste") await write(clear + frame([]));
          expect(h.notifications).toEqual([]);
          await h.send("\r");
        }
        const qualified = route !== "sync-only" && route !== "occupied before paste";
        expect(staged, route).toEqual([qualified]);
        if (route === "raw" || route === "fifo") expect(captures, route).toBe(2);
        if (route === "composer" || route === "source") expect(captures, route).toBe(3);
        const rendered = route === "wrong echo" ? [...echo.slice(0, -1), "  Different report."] : echo;
        await write(clear + frame([...rendered, "⣯ Generating..."], true));
        h.inspectLive();
        await write(clear + frame([...rendered, "  The build passed."]));
        h.inspectLive();
        h.inspectLive();
        expect(h.notifications, route).toEqual(qualified && route !== "wrong echo" ? ["done"] : []);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's eligible ACK lineage bounded and retires it on observed changes", async (agent) => {
    const text = "Inspect the fixture.\nReport the current result.";
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const frame = (editor: string) => [rail, editor, rail, "? for shortcuts"].join("\r\n") + `\x1b[2;${editor === ">" ? 3 : editor.length + 1}H`;
    for (const scenario of ["exact chunks", "foreign field", "setter restore", "resize round-trip", "buffer round-trip",
      "parse during payload ACK", "rejected Enter", "pure foreign query", "role change", "matched draft vanished"]) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const staged: boolean[] = [];
      let captures = 0;
      const h = createPasteHarness({ agentId: agent, terminal: term, onCapture: () => { captures += 1; }, writeImpl: async (_session, data) => {
        if (data === "\r") {
          staged.push(h.tracker.hasStagedAgySubmission());
          if (scenario === "rejected Enter" && staged.length === 1) throw new Error("Rejected PTY write");
        } else if (scenario === "parse during payload ACK") h.tracker.onParsedOutput();
      } });
      try {
        await write(clear + frame(">"));
        h.inspectLive();
        captures = 0;
        if (scenario === "exact chunks") {
          for (const char of "Inspect the fixture.") await h.send(char);
          await h.send("\x1b\r");
          for (const char of "Report the current result.") await h.send(char);
          expect(captures).toBe(1);
        } else await h.send(`\x1b[200~${text}\x1b[201~`);
        expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toEqual(text.split("\n"));
        if (scenario === "foreign field" || scenario === "pure foreign query") {
          await write("\x1b[H\x1b[J" + frame("> Occupied by another draft"));
          if (scenario === "foreign field") h.inspectLive();
          else h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(term), agent, scope);
          await write("\x1b[H\x1b[J" + frame(">"));
        } else if (scenario === "setter restore") h.tracker.syncAcknowledgedDraft(text, text.length, scope);
        else if (scenario === "matched draft vanished") {
          await write("\x1b[H\x1b[J" + [rail, "> Inspect the fixture.", "  Report the current result.", rail, "? for shortcuts"].join("\r\n") + "\x1b[3;12H");
          h.inspectLive();
          await write("\x1b[H\x1b[J" + frame(">"));
        }
        else if (scenario === "resize round-trip") {
          term.resize(81, 24);
          term.resize(80, 24);
        } else if (scenario === "buffer round-trip") await write("\x1b[?1049h\x1b[?1049l");
        else if (scenario === "role change") {
          h.setActiveAgent(agent === "agy" ? "gemini" : "agy");
          h.setActiveAgent(agent);
          h.tracker.syncAcknowledgedDraft(text, text.length, scope);
        }
        await h.send("\r");
        if (scenario === "rejected Enter") await h.send("\r");
        const qualifies = scenario === "exact chunks" || scenario === "pure foreign query" || scenario === "rejected Enter";
        expect(staged, scenario).toEqual(scenario === "rejected Enter" ? [true, false] : [qualifies]);
        expect(h.notifications).toEqual([]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("lets a real chooser supersede %s's retired draft between screen polls", async (agent) => {
    const rail = "─".repeat(70), ready = "? for shortcuts", clear = "\x1b[2J\x1b[H";
    const active = ["> first", "● Running (npm test) (ctrl+o to expand)"];
    const authored = ["> 1. Allow once", "  2. Deny"];
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const rateLimit = "■ Rate limit exceeded";
    const frame = (rows: string[], caret: string, footer = ready) => [rail, ...rows, rail, footer].join("\r\n") + `\x1b[${caret}H`;
    const lowerEditor = "\x1b[3;1H\x1b[J";
    for (const scenario of [
      "blocked sampled", "blocked before first erase", "delayed append",
      "retired clear", "retired foreign", "retired blocked", "sampled clear", "live receipt",
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 100, scrollback: 200 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const h = createPasteHarness({ agentId: agent, terminal: term });
      const lost = () => h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost;
      try {
        await write(clear + frame([">"], "2;3"));
        h.inspectLive();
        await h.send("first\r");
        await write(clear + [...active, frame([">"], "4;3")].join("\r\n"));
        h.inspectLive();

        if (scenario === "delayed append") {
          await h.send("\x1b[200~1. Allow once\x1b[201~");
          await write(lowerEditor + frame([authored[0]!], "4;16"));
          h.inspectLive();
          await h.send("\x1b\r2. Deny");
          h.inspectLive();
          expect(lost()).toBeUndefined();
          expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeUndefined();
          await write(lowerEditor + frame(authored, "5;10"));
          h.inspectLive();
        } else {
          await h.send("\x1b[200~1. Allow once\n2. Deny\x1b[201~");
          const blocked = scenario.startsWith("blocked") || scenario === "sampled clear";
          await write(lowerEditor + (blocked ? rateLimit + "\r\n" : "") + frame(authored, blocked ? "6;10" : "5;10"));
          if (scenario !== "blocked before first erase") h.inspectLive();
          if (scenario.startsWith("retired")) h.tracker.retireAgyDraftReceipt();
        }
        expect(lost()).toBeUndefined();

        if (scenario === "blocked before first erase") {
          await write(clear + [...active, frame([">"], "4;3")].join("\r\n"));
        } else if (scenario === "retired foreign") {
          await write(lowerEditor + frame(["> different prompt"], "4;19"));
        } else if (scenario === "retired blocked") {
          await write(lowerEditor + rateLimit + "\r\n" + frame([">"], "5;3"));
        } else {
          await write(lowerEditor + frame([">"], "4;3"));
        }
        if (scenario === "sampled clear") h.inspectLive();

        // The next parser erase must see the outgoing field before the semantic poll sees the chooser.
        await write(clear + frame(["❯ 1. Allow once", authored[1]!], "2;5", "Enter to select · Esc to cancel"));
        expect.soft(lost(), scenario).toBe(true);
        const screen = captureXtermLiveBottomScreen(term);
        const prepared = h.tracker.prepareAcknowledgedScreen(screen, agent, scope);
        expect.soft(prepared.analysis.menu, scenario).not.toBeNull();
        expect.soft(prepared.analysis.matchedAcknowledgedDraft, scenario).toBeFalsy();
        const prior = h.notifications.length;
        h.inspectLive();
        h.inspectLive();
        expect.soft(h.tracker.snapshot().status, scenario).toBe("needs_input");
        expect.soft(h.notifications.slice(prior), scenario).toEqual(["needs_input"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("lets %s recover the exact current draft after delayed edit echo", async (agent) => {
    const rail = "─".repeat(70);
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    for (const [first, edit, last, expected] of [
      ["a", "b", "\x1b\rc", "ab\nc"],
      ["a\nb", "\x1b\r", "c", "a\nb\nc"],
      ["a\nbc", "\x7f", "", "a\nb"],
      ["a\nb", "!", "", "a\nb!"],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const frame = (transcript: string[], editor: string[], working = false) =>
        "\x1b[H\x1b[J" + [...transcript, rail, ...editor, rail, working ? "esc to cancel" : "? for shortcuts"].join("\r\n") +
        `\x1b[${transcript.length + editor.length + 1};${editor[editor.length - 1]!.length + 1}H`;
      const echo = (draft: string) => draft.split("\n").map((line, i) => (i ? "  " : "> ") + line);
      const staged: boolean[] = [];
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === "\r") staged.push(h.tracker.hasStagedAgySubmission());
      } });
      try {
        await write(frame([], ["> "]));
        h.inspectLive();
        await h.send(first.includes("\n") ? `\x1b[200~${first}\x1b[201~` : first);
        await write(frame([], echo(first)));
        h.inspectLive();
        h.inspectLive();
        expect(h.tracker.prepareAgyDraftInput(agent, scope), first).toBeDefined();
        await h.send(edit);
        h.inspectLive();
        expect.soft(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost, edit).toBeUndefined();
        expect(h.tracker.prepareAgyDraftInput(agent, scope), edit).toBeUndefined();
        if (last.startsWith("\x1b\r")) {
          await h.send("\x1b\r");
          await h.send(last.slice(2));
        } else if (last) await h.send(last);
        await write(frame([], echo(expected)));
        h.inspectLive();
        const prepared = h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(term), agent, scope);
        expect.soft(prepared.analysis.matchedAcknowledgedDraft, edit).toBe(true);
        await h.send("\r");
        expect.soft(staged, edit).toEqual([true]);
        await write(frame([...echo(expected), "⣯ Generating..."], ["> "], true));
        h.inspectLive();
        await write(frame([...echo(expected), "  Current answer."], ["> "]));
        h.inspectLive();
        h.inspectLive();
        expect.soft(h.notifications, edit).toEqual(["done"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("requires physical evidence to keep %s's unseen empty-field receipt", async (agent) => {
    const rail = "─".repeat(70);
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    for (const [body, caret, survives] of [
      [[">"], "2;2", true],
      [[">"], "2;3", true],
      [["> "], "2;3", true],
      [[">", ""], "2;3", true],
      [[">"], "2;9", false],
      [[">   "], "2;3", false],
      [["> \x1b[8mconcealed\x1b[0m"], "2;3", false],
      [[">", "\x1b[8mconcealed\x1b[0m"], "2;3", false],
      [[">", " "], "2;3", false],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 100 });
      const frame = (input: readonly string[], cursor: string) => new Promise<void>(complete => {
        term.write("\x1b[H\x1b[J" + [rail, ...input, rail, "? for shortcuts"].join("\r\n") + `\x1b[${cursor}H`, complete);
      });
      const staged: boolean[] = [];
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === "\r") staged.push(h.tracker.hasStagedAgySubmission());
      } });
      try {
        await frame([">"], "2;3");
        h.inspectLive();
        await h.send("\x1b[200~alpha\nbeta\x1b[201~");
        expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
        await frame(body, caret);
        const sample = captureXtermLiveBottomScreen(term);
        h.tracker.prepareAcknowledgedScreen(sample, agent, scope);
        expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
        expect(JSON.stringify(sample)).not.toContain("concealed");
        h.inspectLive();
        expect.soft(Boolean(h.tracker.prepareAgyDraftInput(agent, scope)), [body, caret].join()).toBe(survives);
        await frame([">"], "2;3");
        await h.send("\r");
        expect.soft(staged, [body, caret].join()).toEqual([survives]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("settles 20 receipt-history and exact edit combinations for %s", async (agent) => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const sequences = [
      { start: "Line Ax", steps: ["\x7f", "\x1b\r", "Line B"], lines: ["Line A", "Line B"] },
      { start: "Line A", steps: ["\x1b\r", "Line Bx", "\x7f"], lines: ["Line A", "Line B"] },
      { start: "Lne A", steps: ["\x1b[D".repeat(4), "i", "\x05", "\x1b\r", "Line B"], lines: ["Line A", "Line B"] },
      { start: "Line A 🚀", steps: ["\x7f", "\x1b\r", "Line B"], lines: ["Line A ", "Line B"] },
      { start: "Line Ax", steps: ["\x1b[D", "\x1b[3~", "\x1b\r", "Line B"], lines: ["Line A", "Line B"] },
    ];
    let cases = 0;
    for (const [sequence, { start, steps, lines }] of sequences.entries()) {
      for (const history of ["unseen", "wiped", "retired", "sync-only"] as const) {
        const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
        const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
        const frame = (transcript: string[], editor: string, working = false) => clear +
          [...transcript, rail, editor, rail, working ? "esc to cancel" : "? for shortcuts"].join("\r\n") +
          `\x1b[${transcript.length + 2};${Math.max(3, editor.length + 1)}H`;
        let staged = false;
        const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_id, data) => {
          if (data === "\r") staged = h.tracker.hasStagedAgySubmission();
        } });
        const id = `${sequence}/${history}`, succeeds = history === "unseen";
        try {
          await write(frame([], ">"));
          h.inspectLive();
          if (history === "sync-only") h.tracker.syncAcknowledgedDraft(start, start.length, scope);
          else await h.send(start);
          if (history === "wiped") {
            await write(frame([], `> ${start}`));
            h.inspectLive();
            await write(frame([], ">"));
            h.inspectLive();
          } else if (history === "retired") h.tracker.retireAgyDraftReceipt();
          for (const data of steps) await h.send(data, data === "\x1b\r" ? { isMultilineOverride: true } : undefined);
          const draft = h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation);
          if (succeeds) expect(draft, id).toMatchObject({ lines, exactCaret: true, cursorLine: 1, cursorCol: 6, uncertainEdit: false });
          expect(h.writes.slice(history === "sync-only" ? 0 : 1).map(w => w.data), id).toEqual(steps);
          await h.send("\r");
          expect.soft(staged, id).toBe(succeeds);
          const echo = [`> ${lines[0]}`, `  ${lines[1]}`];
          await write(frame([...echo, "⣯ Generating..."], ">", true));
          h.inspectLive();
          await write(frame([...echo, "  Full answer."], ">"));
          h.inspectLive();
          h.inspectLive();
          expect.soft(h.notifications, id).toEqual(succeeds ? ["done"] : []);
          cases += 1;
        } finally {
          h.tracker.dispose();
          expect(term.markers).toHaveLength(0);
          term.dispose();
        }
      }
    }
    expect(cases).toBe(20);
  });

  it.each(["agy", "gemini"] as const)("authenticates %s's mixed edit and first-submit transport", async (agent) => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const scenes = [
      { label: "shift enter", changes: ["\n", "Line B"], lines: ["", "Line B"], submit: "\r", staged: true },
      { label: "mixed", changes: ["Line A\x1b\rLine B"], lines: ["Line A", "Line B"], submit: "\r", staged: true },
      { label: "mixed motion", changes: ["Lne A" + "\x1b[D".repeat(4) + "i\x05\x1b\rLine B"], lines: ["Line A", "Line B"], submit: "\r", staged: true },
      { label: "first pending edit", changes: ["Line A"], lines: ["Line A", "Line B"], submit: "\x1b\rLine B\r", staged: true },
      { label: "pending edit after Shift+Enter", changes: ["\n"], initialDraft: ["", ""], lines: ["", "Line B"], submit: "Line B\r", staged: true },
      { label: "pending edit after Alt+Enter", changes: ["\x1b\r"], initialDraft: ["", ""], lines: ["", "Line B"], submit: "Line B\r", staged: true },
      { label: "pending edit after space", changes: [" "], initialDraft: [" "], lines: [" Line B"], submit: "Line B\r", staged: true },
      { label: "pending new line after space", changes: [" "], initialDraft: [" "], lines: [" ", "Line B"], submit: "\x1b\rLine B\r", staged: true },
      { label: "sync-only pending", changes: [], lines: ["Line A", "Line B"], submit: "\x1b\rLine B\r", staged: false },
      { label: "later pending edit", changes: ["Line A"], lines: ["Line A", "Line B"], submit: "\r\x1b\rLine B\r", staged: true },
      { label: "rejected first pending edit", changes: ["Line A"], lines: ["Line A", "Line B"], submit: "\x1b\rLine B\r", staged: true, reject: true },
    ];
    for (const { label, changes, initialDraft, lines, submit, staged, reject } of scenes) for (const queued of
      initialDraft || ["shift enter", "mixed", "first pending edit"].includes(label) ? [false, true] : [false]) {
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const frame = (transcript: string[], working = false) => clear +
        [...transcript, rail, ">", rail, working ? "esc to cancel" : "? for shortcuts"].join("\r\n") +
        `\x1b[${transcript.length + 2};3H`;
      const dispatched: string[] = [];
      let stagedOnWrite = false;
      let canSend = !queued;
      const h = createPasteHarness({ agentId: agent, terminal: term, canSendImpl: () => canSend, writeImpl: async (_id, data) => {
        dispatched.push(data);
        if (data === submit) {
          if (submit === "\r") expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation), label)
            .toMatchObject({ lines, exactCaret: true, cursorLine: 1, cursorCol: 6, uncertainEdit: false });
          if (initialDraft) expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation), label)
            .toMatchObject({ lines: initialDraft, exactCaret: true, cursorLine: initialDraft.length - 1,
              cursorCol: initialDraft[initialDraft.length - 1]!.length, uncertainEdit: false });
          stagedOnWrite = h.tracker.hasStagedAgySubmission();
          if (reject) throw new Error("Rejected PTY write");
        }
      } });
      try {
        await write(frame([]));
        h.inspectLive();
        if (label === "sync-only pending") h.tracker.syncAcknowledgedDraft("Line A", 6, scope);
        for (const data of changes) await h.send(data, data === "\n" ? { isMultilineOverride: true } : undefined);
        await h.send(submit);
        if (queued) {
          expect(h.pendingBootstrapInput.map(item => item.payload), label).toEqual([...changes, submit]);
          canSend = true;
          await h.flushBootstrap();
        }
        expect(dispatched, label).toEqual([...changes, submit]);
        expect.soft(stagedOnWrite, label).toBe(staged);
        const echo = lines.map((line, idx) => idx === 0 ? (line ? `> ${line}` : ">") : `  ${line}`);
        await write(frame([...echo, "⣯ Generating..."], true));
        h.inspectLive();
        await write(frame([...echo, "  Full answer."]));
        h.inspectLive();
        h.inspectLive();
        expect.soft(h.notifications, label).toEqual(staged && !reject && label !== "later pending edit" ? ["done"] : []);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's initial blank edits identical across batched and split dispatch", async agent => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    for (const [parts, blanks] of [
      [["\x1b\r", "\x1b\r"], 2], [["\x1b[D", "\x1b\r"], 1],
    ] as const) for (const batched of [false, true]) for (const queued of [false, true]) {
      const start = batched ? [parts.join("")] : parts;
      const submit = " B\r";
      const sent = [...start, "Line", submit];
      const id = JSON.stringify({ parts, batched, queued });
      const blankRows = Array<string>(blanks + 1).fill("");
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const frame = (transcript: string[], working = false) => clear +
        [...transcript, rail, ">", rail, working ? "esc to cancel" : "? for shortcuts"].join("\r\n") +
        `\x1b[${transcript.length + 2};3H`;
      let canSend = !queued;
      let stagedOnWrite = false;
      const h = createPasteHarness({ agentId: agent, terminal: term, canSendImpl: () => canSend, writeImpl: async (_id, data) => {
        if (data === "Line") {
          expect.soft(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation), id)
            .toMatchObject({ lines: blankRows, cursorLine: blanks, cursorCol: 0, exactCaret: true });
          expect.soft(h.tracker.prepareAgyDraftInput(agent, scope), id).toBeDefined();
        } else if (data === submit) {
          expect.soft(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation), id)
            .toMatchObject({ lines: [...blankRows.slice(1), "Line"], cursorLine: blanks, cursorCol: 4, exactCaret: true });
          stagedOnWrite = h.tracker.hasStagedAgySubmission();
        }
      } });
      try {
        await write(frame([]));
        h.inspectLive();
        for (const chunk of sent) await h.send(chunk);
        if (queued) {
          expect(h.pendingBootstrapInput.map(item => item.payload), id).toEqual(sent);
          canSend = true;
          await h.flushBootstrap();
        }
        expect(h.writes.map(w => w.data), id).toEqual(sent);
        expect.soft(stagedOnWrite, id).toBe(true);
        const echo = [">", ...Array<string>(blanks - 1).fill("  "), "  Line B"];
        await write(frame([...echo, "⣯ Generating..."], true));
        h.inspectLive();
        await write(frame([...echo, "  Full answer."]));
        h.inspectLive();
        h.inspectLive();
        expect.soft(h.notifications, id).toEqual(["done"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("protects %s's digit-led live chooser from an equal typeahead draft", async agent => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const prompt = "Inspect this build.", echo = "> " + prompt;
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const hidden = { paneActive: false, tabActive: false, terminalSurfaceVisible: true, windowFocused: false, windowVisible: true };
    for (const [heading, expectedMenu, flat] of [
      ['Select "Daily" 1A:', true], ['Select "Daily" 2_the:', true],
      ['Select "Daily" 2 A:', false], ['Select 2-A "Daily":', false],
      ['Select "Daily" 1A:', true, true],
    ] as const) for (const variant of flat
      ? ["response", "interrupt", "interrupt twice", "response then interrupt", "interrupt then response"]
      : ["bare", "navigation"]) {
      const navigation = variant !== "bare";
      const draft = flat ? ["Daily", "Weekly"] : ["1. Daily", "2. Weekly"];
      const paste = "\x1b[200~" + draft.join("\n") + "\x1b[201~";
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const ready = (body: string[]) => clear + [...body, rail, ">", rail, "? for shortcuts"].join("\r\n") +
        "\x1b[" + (body.length + 2) + ";3H";
      const footer = navigation ? "Enter to select · Esc to cancel" : "esc to cancel          auto · Gemini 4 Neon · xhigh";
      const body = [echo, "⣯ Generating...", heading, rail, (expectedMenu ? "❯ " : "> ") + draft[0], "  " + draft[1], rail, footer];
      const freeText = (answer = "") => clear + ["Waiting for your answer", rail, "> " + answer, rail,
        "Enter to submit · Esc to cancel"].join("\r\n") + "\x1b[3;" + (3 + answer.length) + "H";
      let stagedOnWrite = false;
      const h = createPasteHarness({ agentId: agent, terminal: term, composerOpen: flat, writeImpl: async (_id, data) => {
        if (data === prompt) await write("\x1b[2;1H\x1b[2K" + echo);
        else if (data === "\r") stagedOnWrite = h.tracker.hasStagedAgySubmission();
        else if (data === paste) await write(clear + body.join("\r\n") + "\x1b[5;5H");
        else if (data === "\x1b[200~Danish\x1b[201~") await write(freeText("Danish"));
      } });
      try {
        await write(ready([]));
        h.inspectLive();
        await h.send(prompt);
        h.inspectLive();
        await h.send("\r");
        await h.send(paste);
        expect(stagedOnWrite).toBe(true);
        expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste]);
        expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toEqual(draft);
        const prepared = h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(term), agent, scope);
        expect.soft(Boolean(prepared.analysis.menu), heading).toBe(expectedMenu);
        expect.soft(prepared.analysis.matchedAcknowledgedDraft === true, heading).toBe(!expectedMenu);
        if (navigation) {
          const guard = createNotificationDispatchGuard();
          const alerts: number[] = [];
          for (let pass = 0; pass < 3; pass += 1) {
            if (pass) await write("\x1b[5;5H");
            const before = h.notifications.length;
            h.inspectLive();
            const { occurrenceId } = h.tracker.snapshot();
            if (h.notifications[before] === "needs_input" && shouldMarkUnseenFromActionableAgent(hidden) &&
                guard.shouldDispatch({ paneId: "hidden-pane", alreadyUnseen: alerts.length > 0,
                  payload: { kind: "needs_input", occurrenceId, completedAgentId: agent } })) {
              alerts.push(occurrenceId);
            }
          }
          expect.soft(alerts, heading).toEqual(expectedMenu ? [1] : []);
          expect.soft(h.notifications, heading).toEqual(expectedMenu ? ["needs_input"] : []);
          if (expectedMenu) {
            expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBe(true);
            const raw = classifyLiveBottomWidget(agent, captureXtermLiveBottomScreen(term));
            expect(h.tracker.snapshot().waitFingerprint).toBe(raw?.fingerprint);
            expect(await h.appendToPrompt("Unrelated prompt")).toBe(false);
            expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste]);
          }
        }
        if (flat) {
          const response = agent === "agy" ? "2" : "\r";
          if (variant !== "response") {
            const interrupt = agent === "agy" ? "\x1b" : "\x03";
            const keys = variant === "interrupt twice" ? [interrupt, interrupt]
              : variant === "response then interrupt" ? [response, interrupt]
              : variant === "interrupt then response" ? [interrupt, response] : [interrupt];
            const initial = captureXtermLiveBottomScreen(term);
            let expectedStatus = "needs_input";
            for (const key of keys) {
              if (key === response) expectedStatus = "working";
              await h.send(key);
              const screen = captureXtermLiveBottomScreen(term);
              expect(screen).toEqual(initial);
              h.inspectLive();
              const current = classifyLiveBottomWidget(agent, screen);
              expect.soft(h.tracker.snapshot(), variant).toMatchObject({ status: expectedStatus, occurrenceId: 1,
                waitFingerprint: expectedStatus === "needs_input" ? current?.fingerprint : null });
              expect.soft(h.notifications, variant).toEqual(["needs_input"]);
            }
            expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste, ...keys]);
            continue;
          }
          await h.send(response);
          h.inspectLive();
          expect(h.tracker.snapshot().status).toBe("working");
          expect(h.notifications).toEqual(["needs_input"]);
          await write(freeText());
          h.inspectLive();
          const live = classifyLiveBottomWidget(agent, captureXtermLiveBottomScreen(term));
          expect(live?.isFreeTextQuestion).toBe(true);
          expect(h.tracker.snapshot()).toMatchObject({ status: "needs_input", occurrenceId: 2, waitFingerprint: live?.fingerprint });
          await h.submitFromAgentComposer("Danish");
          expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste, response, "\x1b[200~Danish\x1b[201~", "\r"]);
          expect(h.tracker.snapshot().status).toBe("working");
          expect(h.notifications).toEqual(["needs_input", "needs_input"]);
          continue;
        }
        await write(ready([echo, "  Full answer."]));
        h.inspectLive();
        h.inspectLive();
        if (navigation) {
          expect.soft(h.notifications.includes("needs_input"), heading).toBe(expectedMenu);
          if (expectedMenu) expect.soft(h.notifications.includes("done"), heading).toBe(false);
        } else {
          expect.soft(h.notifications, heading).toEqual(expectedMenu ? [] : ["done"]);
        }
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("uses exact chooser content and real option roles for %s hidden alerts", async agent => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H", prompt = "Inspect this build.";
    const echo = "> " + prompt;
    const paste = "\x1b[200~Prior first line\nPrior second line\x1b[201~";
    const scope = { sessionId: "session-a", generation: 10 };
    const hidden = { paneActive: false, tabActive: false, terminalSurfaceVisible: true, windowFocused: false, windowVisible: true };
    const footer = "Enter to select · Esc to cancel";
    const leftHeader = "│ Select a filter:";
    const edge = (text: string) => text + "\x1b[43G│";
    const boxedRule = "├" + "─".repeat(41) + "┤";
    const numbered = (one: string, two: string) => (moved: boolean) => [
      edge(leftHeader), boxedRule, edge("│ " + (moved ? "  " : "❯") + "1. " + one),
      edge("│ " + (moved ? "❯" : " ") + "2. " + two), boxedRule, footer,
    ];
    const markedHollow = (moved: boolean) => ["Select a filter:", rail,
      (moved ? "○ " : "● ") + "[ ] Daily", (moved ? "● " : "○ ") + "[ ] Weekly", rail, footer];
    const wrapped = (tail: string) => (moved: boolean, stroke: string) => [leftHeader,
      "│ Details".padEnd(100) + tail, moved ? "│   1. Alpha" : "│ ❯1. Alpha",
      stroke + (moved ? " ❯2. Beta" : "   2. Beta"), footer];
    const singleton = (_moved: boolean, label: string) => [edge(leftHeader), boxedRule, edge("│ ❯ " + label), boxedRule, footer];
    for (const [before, after, changed, flat, reverse, navigate, isolatedRail, chooser, caretRow = 5, respond = false] of [
      ["Match /^A$/", "Match /^a$/", true, false],
      ["Open Main.ts", "Open main.ts", true, false],
      ["Match all files", "MATCH  ALL FILES", false, false],
      ["[x] main.ts", "[ ] main.ts", true, true],
      ["Use b'a  b'", "Use b'a b'", true, false, true],
      ['Use custom\'s  "Mode" keys\'', 'Use custom\'s "Mode" keys\'', true, false],
      ["Use cafe\u0301Menu", "Use cafe\u0301menu", true, false],
      ["Don't skip developers' files", "DON'T SKIP DEVELOPERS' FILES", false, false],
      ['Run Env:"prod"', 'Run env:"prod"', true, false],
      ["│ Vertical │", "┃ Vertical ┃", true, true],
      ["││ Vertical │", "││ Vertical │", false, true, false, true],
      ["│ Vertical │", "│ Vertical │", false, true, false, true, true],
      ["actual marked hollow", "actual marked hollow", false, false, false, true, false, markedHollow],
      ["physical precomposed box", "physical precomposed box", false, false, false, true, false, numbered("Alphé", "Bravé")],
      ["physical wide box", "physical wide box", false, false, false, true, false, numbered("Al界", "Br界")],
      ["physical decomposed box", "physical decomposed box", false, false, false, true, false, numbered("Ale\u0301", "Bre\u0301")],
      ["│", "│", false, false, false, true, false, wrapped("│ continuation"), 6],
      ["│", "┃", true, false, false, false, false, wrapped("continuation without a rail"), 6],
      ["English", "ENGLISH", false, false, false, false, false, singleton],
      ["Match all files", "MATCH  ALL FILES", false, false, false, false, false, singleton, 5, true],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const render = (text: string, moved = false) => clear + [echo, "⣯ Generating...", ...(chooser?.(moved, text) ?? ["Select a filter:", rail,
        ...(flat ? [moved ? "  app.config" : "❯ app.config", (isolatedRail ? "│ " : "") + (moved ? "❯ " : "  ") + text, "  README.md"] : ["❯ 1. " + text, "  2. Skip"]),
        rail, footer])].join("\r\n") + "\x1b[" + (caretRow + Number(moved)) + ";5H";
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_id, data) => {
        if (data === prompt) await write("\x1b[2;1H\x1b[2K" + echo);
        else if (data === paste) await write(render(before));
        else if (data === "\x1b[B" || data === "\x1b[A") await write(render(before, data === "\x1b[B"));
      } });
      try {
        await write(clear + [rail, ">", rail, "? for shortcuts"].join("\r\n") + "\x1b[2;3H");
        h.inspectLive();
        await h.send(prompt);
        h.inspectLive();
        await h.send("\r");
        await h.send(paste);
        expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toHaveLength(2);
        const guard = createNotificationDispatchGuard();
        const ids: number[] = [], alerts: number[] = [];
        for (let pass = 0; pass < (reverse || navigate ? 5 : 3); pass += 1) {
          if (pass === 1) {
            if (respond) {
              await h.send("\r");
              expect(h.tracker.snapshot().status, before).toBe("working");
            }
            if (navigate) await h.send("\x1b[B");
            else await write(render(after));
          }
          if (pass === 3) {
            if (navigate) await h.send("\x1b[A");
            else await write(render(before));
          }
          const previous = h.notifications.length;
          const view = captureXtermLiveBottomScreen(term);
          h.inspectLive();
          const snapshot = h.tracker.snapshot();
          expect.soft(snapshot.status, before).toBe(respond && pass > 0 ? "working" : "needs_input");
          if (snapshot.status === "needs_input") {
            expect(snapshot.waitFingerprint, before).toBe(classifyLiveBottomWidget(agent, view)?.fingerprint);
          }
          if (pass === 0) expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBe(true);
          ids.push(snapshot.occurrenceId);
          if (h.notifications[previous] === "needs_input" && shouldMarkUnseenFromActionableAgent(hidden) &&
              guard.shouldDispatch({ paneId: "hidden-pane", alreadyUnseen: alerts.length > 0,
                payload: { kind: "needs_input", occurrenceId: snapshot.occurrenceId, completedAgentId: agent } })) {
            alerts.push(snapshot.occurrenceId);
          }
        }
        expect.soft(ids, before).toEqual(navigate ? [1, 1, 1, 1, 1] : reverse ? [1, 2, 2, 3, 3] : changed ? [1, 2, 2] : [1, 1, 1]);
        expect.soft(alerts, before).toEqual(reverse ? [1, 2, 3] : changed ? [1, 2] : [1]);
        expect(await h.appendToPrompt("Unrelated prompt")).toBe(false);
        expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste, ...(navigate ? ["\x1b[B", "\x1b[A"] : []), ...(respond ? ["\r"] : [])]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("compares %s chooser navigation to the last active or answered observation", async agent => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H", prompt = "Inspect this build.";
    const echo = "> " + prompt;
    const paste = "\x1b[200~Prior first line\nPrior second line\x1b[201~";
    const hidden = { paneActive: false, tabActive: false, terminalSurfaceVisible: true, windowFocused: false, windowVisible: true };
    const footer = "Enter to select · Esc to cancel";
    for (const phase of ["active", "answered", "active without native segmentation"] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const withoutNative = phase === "active without native segmentation";
      const heading = "│" + (withoutNative ? "界" : "\u0338") + " Question 1/2: Pick a separator";
      const frame = (a: string, b: string, active: number) => clear +
        [echo, "⣯ Generating...", heading, a + "1. English", b + "2. German", footer].join("\r\n") +
        "\x1b[" + (4 + active) + ";5H";
      const A = frame("│ ❯", "│   ", 0), B = frame("│   ", "│ ❯", 1), C = frame("│  ❯", "│  ", 0);
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_id, data) => {
        if (data === prompt) await write("\x1b[2;1H\x1b[2K" + echo);
        else if (data === paste) await write(A);
        else if (data === "\x1b[B") await write(B);
        else if (data === "\x1b[A") await write(C);
      } });
      const segmenter = Object.getOwnPropertyDescriptor(Intl, "Segmenter");
      try {
        if (withoutNative) Object.defineProperty(Intl, "Segmenter", { configurable: true, ...segmenter, value: undefined });
        await write(clear + [rail, ">", rail, "? for shortcuts"].join("\r\n") + "\x1b[2;3H");
        h.inspectLive();
        await h.send(prompt);
        h.inspectLive();
        await h.send("\r");
        await h.send(paste);
        const scope = { sessionId: "session-a", generation: 10 };
        expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toHaveLength(2);
        const guard = createNotificationDispatchGuard();
        const ids: number[] = [], alerts: number[] = [], statuses: string[] = [];
        const observe = () => {
          const previous = h.notifications.length;
          h.inspectLive();
          const snapshot = h.tracker.snapshot();
          ids.push(snapshot.occurrenceId);
          statuses.push(snapshot.status);
          if (snapshot.status === "needs_input") {
            const view = captureXtermLiveBottomScreen(term);
            expect(snapshot.waitFingerprint).toBe(classifyLiveBottomWidget(agent, view)?.fingerprint);
          }
          if (h.notifications.length > previous && shouldMarkUnseenFromActionableAgent(hidden) &&
              guard.shouldDispatch({ paneId: "hidden", alreadyUnseen: alerts.length > 0,
                payload: { kind: "needs_input", occurrenceId: snapshot.occurrenceId, completedAgentId: agent } })) {
            expect(h.notifications[previous]).toBe("needs_input");
            alerts.push(snapshot.occurrenceId);
          }
        };
        observe();
        expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBe(true);
        if (phase === "answered") {
          await h.send("\r");
          expect(h.tracker.snapshot().status).toBe("working");
          await write(B);
          observe();
          await write(C);
          observe();
        } else {
          await h.send("\x1b[B");
          observe();
          await h.send("\x1b[A");
          observe();
          await write(A);
          observe();
        }
        observe();
        expect.soft(ids, phase).toEqual(phase === "answered" ? [1, 1, 2, 2] : [1, 1, 1, 2, 2]);
        expect.soft(statuses, phase).toEqual(phase === "answered" ? ["needs_input", "working", "needs_input", "needs_input"] : Array(5).fill("needs_input"));
        expect.soft(alerts, phase).toEqual([1, 2]);
        expect(await h.appendToPrompt("Unrelated prompt")).toBe(false);
        const controlWrites = phase === "answered" ? ["\r"] : ["\x1b[B", "\x1b[A"];
        expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste, ...controlWrites]);
      } finally {
        if (withoutNative && segmenter) Object.defineProperty(Intl, "Segmenter", segmenter);
        else if (withoutNative) Reflect.deleteProperty(Intl, "Segmenter");
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("notifies %s when selection moves a visible hollow slot's literal indent", async agent => {
    const clear = "\x1b[2J\x1b[H", prompt = "Inspect this build.", echo = "> " + prompt;
    const paste = "\x1b[200~Prior first line\nPrior second line\x1b[201~";
    const rail = "─".repeat(70);
    const hidden = { paneActive: false, tabActive: false, terminalSurfaceVisible: true, windowFocused: false, windowVisible: true };
    for (const [before, after, reverse, changed] of [
      [["│ ❯ ", "│  ○ "], ["│ ○  ", "│ ❯ "], false, true],
      [["│ ❯ ", "│ ○  "], ["│ ○ ", "│  ❯  "], true, true],
      [["│ ❯  ", "│  ○ "], ["│ ○ ", "│  ❯  "], false, false],
      [["│ ❯  ", "│  ○ "], ["│ ○ ", "│  ❯  "], true, false],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const arrow = reverse ? "\x1b[A" : "\x1b[B";
      const frame = (prefixes: readonly string[]) => {
        const pair = reverse ? [prefixes[1]!, prefixes[0]!] : prefixes;
        const selected = pair.findIndex(row => row.includes("❯"));
        return clear + [echo, "⣯ Generating...", "Question 1/2: Pick a separator",
          pair[0] + "1. English", pair[1] + "2. German", "Enter to select · Esc to cancel"].join("\r\n") +
          "\x1b[" + (4 + selected) + ";" + (pair[selected]!.indexOf("❯") + 1) + "H";
      };
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_id, data) => {
        if (data === prompt) await write("\x1b[2;1H\x1b[2K" + echo);
        else if (data === paste) await write(frame(before));
        else if (data === arrow) await write(frame(after));
      } });
      try {
        await write(clear + [rail, ">", rail, "? for shortcuts"].join("\r\n") + "\x1b[2;3H");
        h.inspectLive();
        await h.send(prompt);
        h.inspectLive();
        await h.send("\r");
        await h.send(paste);
        expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toHaveLength(2);
        const guard = createNotificationDispatchGuard();
        const ids: number[] = [], alerts: number[] = [];
        const observe = () => {
          const previous = h.notifications.length;
          h.inspectLive();
          const snapshot = h.tracker.snapshot();
          expect(snapshot.status).toBe("needs_input");
          expect(snapshot.waitFingerprint).toBe(classifyLiveBottomWidget(agent, captureXtermLiveBottomScreen(term))?.fingerprint);
          ids.push(snapshot.occurrenceId);
          if (h.notifications.length > previous && shouldMarkUnseenFromActionableAgent(hidden) &&
              guard.shouldDispatch({ paneId: "hidden", alreadyUnseen: alerts.length > 0,
                payload: { kind: "needs_input", occurrenceId: snapshot.occurrenceId, completedAgentId: agent } })) {
            expect(h.notifications[previous]).toBe("needs_input");
            alerts.push(snapshot.occurrenceId);
          }
        };
        observe();
        expect(h.tracker.getAcknowledgedDraftState("session-a", 10)?.screenMatchLost).toBe(true);
        await h.send(arrow);
        observe();
        observe();
        expect.soft(ids, reverse ? "Up" : "Down").toEqual(changed ? [1, 2, 2] : [1, 1, 1]);
        expect.soft(alerts, reverse ? "Up" : "Down").toEqual(changed ? [1, 2] : [1]);
        expect(h.writes.map(w => w.data)).toEqual([prompt, "\r", paste, arrow]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's later physical-write segments unowned", async agent => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const multiline = "Line A\x1b\rLine B\r";
    const echoed = ["> Line A", "  Line B"], foreign = ["> Foreign unrelated prompt.", "  Foreign answer."];
    const reply = [...echoed, "  Full answer."];
    const scenes = [
      { id: "empty CR", payload: "\r" + multiline },
      { id: "empty CR in FIFO", payload: "\r" + multiline, fifo: true },
      { id: "CRLF context paste", payload: "\r\n\x1b[200~Line A\nLine B\x1b[201~\r", paste: true },
      { id: "self-erased", payload: "a\x7f\r" + multiline },
      { id: "kill to start", payload: "\x15\r" + multiline },
      { id: "whitespace first", payload: "  \r" + multiline },
      { id: "history first", payload: "\x1b[A\r" + multiline },
      { id: "two empty then prompt, with tail", payload: "\r\r" + multiline + "Retained tail", tail: "Retained tail" },
      { id: "foreign echo", payload: "\rIntended prompt\r", transcript: foreign },
      { id: "later matching reply", payload: "\r" + multiline, transcript: reply },
      { id: "later slash", payload: "\r/compact\r", transcript: foreign },
      { id: "wait response then prompt", payload: "1\rFollowup\r", wait: true, transcript: foreign },
      { id: "first staged, then prompt", payload: "First\r" + multiline, staged: true },
      { id: "first staged, then slash", payload: "First\r/compact\r", staged: true, transcript: foreign },
      { id: "first, no reply", payload: multiline, staged: true },
      { id: "first, foreign reply", payload: multiline, staged: true, transcript: foreign },
      { id: "first real reply", payload: multiline, staged: true, transcript: reply, done: true },
      { id: "first bracketed CR", payload: "\x1b[200~Line A\rLine B\x1b[201~\r", staged: true, transcript: reply, done: true },
      { id: "fresh separately observed write", payload: "\r" + multiline, follow: true },
      { id: "rejected write", payload: "\r" + multiline, reject: true, transcript: reply },
      { id: "stale ACK", payload: "\r" + multiline, stale: true, transcript: reply },
    ];
    for (const scene of scenes) {
      const { id, payload, fifo, paste, tail, wait, reject, stale, staged, done, follow } = scene;
      const transcript = scene.transcript ?? echoed;
      const term = new Terminal({ allowProposedApi: true, rows: 20, cols: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const frame = (body: string[], working = false) => clear +
        [...body, rail, ">", rail, working ? "esc to cancel" : "? for shortcuts"].join("\r\n") +
        "\x1b[" + (body.length + 2) + ";3H";
      let canSend = !fifo, stagedDuringWrite = false;
      const attempts: string[] = [];
      const h = createPasteHarness({ agentId: agent, terminal: term, composerOpen: paste, canSendImpl: () => canSend,
        writeImpl: async (_id, bytes) => {
          attempts.push(bytes);
          if (bytes !== payload) return;
          stagedDuringWrite = h.tracker.hasStagedAgySubmission();
          if (reject) throw new Error("Rejected PTY write");
          if (stale) h.retireToSession("new-session", 11);
        },
      });
      try {
        await write(frame([]));
        h.inspectLive();
        if (wait) {
          const ids = { agentId: agent, agentInstanceKey: "test-instance", providerSessionKey: "test-session", turnKey: "wait-turn" };
          h.tracker.onProviderEvent({ ...ids, type: "UserPromptSubmit" });
          const permission = h.tracker.onProviderEvent({ ...ids, type: "PermissionRequest", occurrenceKey: "permission" });
          expect(permission.snapshot.status).toBe("needs_approval");
        }
        if (paste) {
          h.openContextMenu({ clientX: 4, clientY: 4, preventDefault: () => {} });
          const pending = h.pasteFromOpenMenu();
          await tick();
          expect(h.clipboardQueue).toHaveLength(1);
          h.clipboardQueue[0]!.resolve(payload);
          await pending;
        } else {
          await h.send(payload);
          if (fifo) {
            expect(h.pendingBootstrapInput.map(item => item.payload), id).toEqual([payload]);
            canSend = true;
            await h.flushBootstrap();
          }
        }
        expect(attempts, id).toEqual([payload]);
        expect(h.writes.map(w => w.data), id).toEqual(reject ? [] : [payload]);
        expect.soft(stagedDuringWrite, id).toBe(Boolean(staged));
        if (tail) expect(h.tracker.getAcknowledgedDraftLines("session-a", 10), id).toEqual([tail]);
        const workEcho = transcript === foreign ? foreign.slice(0, 1) : echoed;
        await write(frame([...workEcho, "⣯ Generating..."], true));
        h.inspectLive();
        await write(frame(transcript));
        h.inspectLive();
        h.inspectLive();
        expect.soft(h.notifications, id).toEqual(done ? ["done"] : []);
        expect.soft(h.tracker.snapshot().confirmedCompletion, id).toBe(Boolean(done));
        if (follow) {
          await write(frame([]));
          h.inspectLive();
          await h.send("Fresh prompt.\r");
          await write(frame(["> Fresh prompt.", "⣯ Generating..."], true));
          h.inspectLive();
          await write(frame(["> Fresh prompt.", "  Fresh answer."]));
          h.inspectLive();
          h.inspectLive();
          expect.soft(h.notifications, id).toEqual(["done"]);
        }
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it("preserves Codex completion after multiple segments in one physical write", async () => {
    const h = createPasteHarness({ agentId: "codex" });
    const input = "First prompt.\rSecond prompt.\r";
    try {
      await h.send(input);
      expect(h.writes.map(w => w.data)).toEqual([input]);
      expect(h.completeReply()).toBe("done");
    } finally { h.tracker.dispose(); }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's receipt render witness monotonic during a pending edit", async (agent) => {
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
    const frame = (editor: string) => clear + [rail, editor, rail, "? for shortcuts"].join("\r\n") +
      `\x1b[2;${Math.max(3, editor.length + 1)}H`;
    const dispatched = deferred<void>(), ack = deferred<void>();
    let staged = false;
    let edit: Promise<void> | undefined;
    const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_id, data) => {
      if (data === "\x7f") {
        dispatched.resolve();
        await ack.promise;
      } else if (data === "\r") staged = h.tracker.hasStagedAgySubmission();
    } });
    try {
      await write(frame(">"));
      h.inspectLive();
      await h.send("Line A 🚀");
      edit = h.send("\x7f");
      await Promise.race([dispatched.promise, edit.then(() => { throw new Error("Edit did not dispatch"); })]);
      await write(frame("> Line A 🚀"));
      h.inspectLive();
      ack.resolve();
      await edit;
      expect(h.tracker.getAcknowledgedDraftLines(scope.sessionId, scope.generation)).toEqual(["Line A "]);
      expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeDefined();
      await write(frame(">"));
      h.inspectLive();
      expect(h.tracker.prepareAgyDraftInput(agent, scope)).toBeUndefined();
      expect(h.tracker.getAcknowledgedDraftState(scope.sessionId, scope.generation)?.screenMatchLost).toBeUndefined();
      await h.send("\x1b\r", { isMultilineOverride: true });
      await h.send("Line B");
      await h.send("\r");
      expect(staged).toBe(false);
    } finally {
      ack.resolve();
      await edit;
      h.tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("binds %s's pre-echo multiline turn only on the matching Enter ACK", async (agent) => {
    const first = "Inspect " + "x".repeat(86);
    const text = `${first}\n\nReport the current result.\n`;
    const echo = ["> " + first, "", "  Report the current result.", ""];
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H";
    for (const phase of ["early", "late"] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const entered = deferred<void>();
      const ack = deferred<void>();
      let inflight: Promise<unknown> | undefined;
      const frame = (body: string[], working = false) => new Promise<void>(complete => term.write(clear + [
        ...body, rail, ">", rail, working ? "esc to cancel" : "? for shortcuts",
      ].join("\r\n") + "\x1b[2A\r\x1b[2C", complete));
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === "\r") {
          entered.resolve();
          await ack.promise;
        }
      } });
      try {
        await frame([]);
        h.inspectLive();
        await h.send(`\x1b[200~${text}\x1b[201~`);
        expect(h.notifications).toEqual([]);
        inflight = h.send("\r");
        await Promise.race([entered.promise, inflight.then(() => { throw new Error("Enter did not dispatch"); })]);
        expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        if (phase === "early") {
          ack.resolve();
          await inflight;
        }
        await frame([...echo, "⣯ Generating..."], true);
        h.inspectLive();
        await frame([...echo, "  The build passed."]);
        h.inspectLive();
        if (phase === "late") {
          expect(h.notifications).toEqual([]);
          expect(h.tracker.hasStagedAgySubmission()).toBe(true);
          ack.resolve();
          await inflight;
        }
        h.inspectLive();
        expect(h.notifications, phase).toEqual(["done"]);
      } finally {
        ack.resolve();
        await inflight;
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s's acknowledged draft editable below a same-row submitted title", async (agent) => {
    const first = ["Document the visible interface.", "Permission required"];
    const echo = ["> " + first[0], "  " + first[1]];
    const next = ["1. Check build", "2. Report results"];
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const paste = (lines: string[]) => `\x1b[200~${lines.join("\n")}\x1b[201~`;
    const clear = "\x1b[2J\x1b[H", rail = "─".repeat(70), spinner = "⣯ Generating...";
    const frame = (body: string[], draft: string[], working = false) => [
      ...body, rail, draft.length ? "> " + draft[0] : ">", ...draft.slice(1).map(text => "  " + text), rail,
      working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + `\x1b[${body.length + 2};5H`;
    for (const repaint of ["in place", "no predecessor", "exact predecessor", "changed predecessor"]) {
      const prior = repaint === "exact predecessor" || repaint === "changed predecessor"
        ? ["> Previous task.", "  The earlier answer."] : [];
      const start = `\x1b[${prior.length + 4};1H\x1b[J`;
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === paste(first)) await write("\x1b[H\x1b[J" + frame(prior, first));
        else if (data === "\r") expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        else if (data === paste(next)) {
          const before = repaint === "in place" ? [] : [...prior, rail, ...echo];
          const screen = frame([...before, spinner], next, true);
          await write((repaint === "in place" ? start : clear) + screen + `\x1b[${prior.length + 6};5H`);
        } else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
      } });
      try {
        await write(clear + frame(prior, []));
        h.inspectLive();
        await h.send(paste(first));
        h.inspectLive();
        await h.send("\r");
        await h.send(paste(next));
        const query = () => h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(term), agent, scope).analysis;
        expect(captureXtermLiveBottomScreen(term).lines.slice(prior.length + 1, prior.length + 3).map(line => line.trimEnd())).toEqual(echo);
        expect(query().menu !== null, repaint).toBe(prior.length > 0);
        if (repaint === "changed predecessor") {
          await write("\x1b[H\x1b[2K> A different previous task.\x1b[8;5H");
        }
        h.inspectLive();
        const qualifies = repaint !== "changed predecessor";
        expect(h.tracker.snapshot().status, repaint).toBe(qualifies ? "working" : "needs_input");
        expect(query().matchedAcknowledgedDraft === true, repaint).toBe(qualifies);
        await write(start + frame(["  The answer is complete."], []));
        h.inspectLive();
        h.inspectLive();
        expect(h.notifications, repaint).toEqual(qualifies ? ["done"] : ["needs_input"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("preserves %s's authored heading across a bound provider repaint", async (agent) => {
    const first = ["Document the visible interface.", "Permission required"];
    const echo = ["> " + first[0], "  " + first[1]];
    const next = ["1. Check build", "2. Report results"];
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const paste = (lines: string[]) => `\x1b[200~${lines.join("\n")}\x1b[201~`;
    const clear = "\x1b[2J\x1b[H", rail = "─".repeat(70), spinner = "⣯ Generating...";
    const frame = (body: string[], draft: string[], working = false) => [
      ...body, rail, draft.length ? "> " + draft[0] : ">", ...draft.slice(1).map(text => "  " + text), rail,
      working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + `\x1b[${body.length + 2};5H`;
    for (const caseName of ["sampled", "direct clear", "external title", "foreign head"]) {
      const repaint = caseName === "foreign head" ? ["> A different prompt.", echo[1]!] : echo;
      const heading = caseName === "external title" ? ["Run this command?"] : [];
      const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80, scrollback: 100 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === paste(first)) await write("\x1b[H\x1b[J" + frame([], first));
        else if (data === "\r") expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        else if (data === paste(next)) await write(clear + frame([...repaint, spinner, ...heading], next, true));
        else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
      } });
      try {
        await write(clear + frame([], []));
        h.inspectLive();
        await h.send(paste(first));
        h.inspectLive();
        await h.send("\r");
        await write(clear + frame([...echo, spinner], [], true));
        h.inspectLive();
        const filler = Array.from({ length: 12 }, (_, i) => `  Progress row ${i}`);
        await write("\x1b[3;1H\x1b[J" + frame([...filler, spinner], [], true));
        h.inspectLive();
        expect(term.buffer.active.baseY).toBeGreaterThan(2);
        await h.send(paste(next));
        const screen = captureXtermLiveBottomScreen(term);
        const prepared = h.tracker.prepareAcknowledgedScreen(screen, agent, scope);
        const qualifies = caseName === "sampled" || caseName === "direct clear";
        expect(prepared.analysis.menu !== null, caseName).toBe(!qualifies);
        expect(prepared.analysis.matchedAcknowledgedDraft === true, caseName).toBe(qualifies);
        if (caseName !== "direct clear") h.inspectLive();
        await write(clear + frame([...echo, "  The answer is complete."], []));
        h.inspectLive();
        h.inspectLive();
        expect(h.notifications, caseName).toEqual(qualifies ? ["done"] : [caseName === "external title" ? "needs_approval" : "needs_input"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("separates %s's submitted heading from a later provider title across ED2", async (agent) => {
    const first = ["Document the visible interface.", "Permission required"];
    const next = ["1. Check build", "2. Report results"];
    const scope = { sessionId: "session-a", generation: 10, roleIncarnation: 0 };
    const paste = (lines: string[]) => `\x1b[200~${lines.join("\n")}\x1b[201~`;
    const rail = "─".repeat(70), clear = "\x1b[2J\x1b[H", inplace = "\x1b[H\x1b[J";
    const frame = (transcript: string[], draft: string[], working = false, selector = ">") => [
      ...transcript, rail, draft.length ? `${selector} ${draft[0]}` : ">",
      ...draft.slice(1).map(text => "  " + text), rail, working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + `\x1b[${transcript.length + 2};5H`;
    for (const kind of ["unbound authored", "bound authored", "wrong tail", "external title"]) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const write = (value: string) => new Promise<void>(complete => term.write(value, complete));
      const echo = ["> " + first[0], "  " + (kind === "wrong tail" ? "Approval required" : first[1])];
      const work = [...echo, "⣯ Generating...", ...(kind === "external title" ? ["Permission required"] : [])];
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === paste(first)) await write(inplace + frame([], first));
        else if (data === "\r") expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        else if (data === paste(next)) {
          const viewport = frame(work, next, true, "❯");
          await write(kind === "bound authored"
            ? `\x1b[${work.length + 1};1H\x1b[J` + viewport.split("\r\n").slice(work.length).join("\r\n")
            : clear + viewport);
        }
        else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
      } });
      try {
        await write(clear + frame([], []));
        h.inspectLive();
        await h.send(paste(first));
        h.inspectLive();
        await h.send("\r");
        if (kind === "bound authored") {
          await write(clear + frame(work, [], true));
          h.inspectLive();
        }
        await h.send(paste(next));
        const screen = captureXtermLiveBottomScreen(term);
        const raw = prepareLiveScreenAnalysis(screen, { acknowledgedDraftLines: next, agyDraft: true });
        const prepared = h.tracker.prepareAcknowledgedScreen(screen, agent, scope);
        expect(raw.analysis.menu?.hasHeader).toBe(true);
        expect(Boolean(prepared.analysis.menu), kind).toBe(!kind.endsWith("authored"));
        for (const stale of [{ ...scope, roleIncarnation: 1 }, { ...scope, generation: 11 }, { ...scope, sessionId: "retired" }]) {
          const unrelated = h.tracker.prepareAcknowledgedScreen(screen, agent, stale);
          expect(unrelated.analysis.matchedAcknowledgedDraft).not.toBe(true);
        }
        expect(h.tracker.prepareAcknowledgedScreen({ ...screen }, agent, scope).analysis.menu).toEqual(raw.analysis.menu);
        if (kind === "unbound authored") {
          const other = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
          try {
            await new Promise<void>(complete => other.write(frame(work, next, true, "❯"), complete));
            expect(h.tracker.prepareAcknowledgedScreen(captureXtermLiveBottomScreen(other), agent, scope).analysis.menu)
              .toEqual(raw.analysis.menu);
          } finally { other.dispose(); }
        }
        expect(h.notifications).toEqual([]);
        await write(clear + frame([...echo, "  The answer is complete."], []));
        h.inspectLive();
        h.inspectLive();
        expect(h.notifications, kind).toEqual(kind.endsWith("authored") ? ["done"] : []);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each(["agy", "gemini"] as const)("keeps %s work above an acknowledged but unsubmitted multiline draft", async (agent) => {
    const cases = [
      { height: 4, activity: "tool", done: true },
      { height: 7, activity: "tool", done: true },
      { height: 5, activity: "spinner", done: true },
      { height: 15, activity: "spinner", done: true },
      { height: 7, activity: "ran only", done: false },
      { height: 7, activity: "still running", done: false },
      { height: 2, activity: "tool", numbered: true, done: true },
      { height: 2, activity: "spinner", numbered: true, done: true },
      { height: 5, activity: "tool", numbered: true, unsampled: true, done: true },
      { height: 5, activity: "spinner", numbered: true, unsampled: true, done: true },
      { height: 2, activity: "spinner", numbered: true, typed: true, unsampled: true, done: true },
      { height: 5, activity: "tool", numbered: true, deferPaste: true, done: false },
      { height: 2, activity: "tool", title: "Run this command? npm test", unsampled: true, done: false },
      { height: 3, activity: "spinner", title: "Select a mode:", done: false },
      { height: 2, activity: "tool", title: "Permission required", flat: true, typed: true, unsampled: true, done: false },
      { height: 4, activity: "spinner", title: "Run this command? npm test", flat: true, done: false },
      { height: 3, activity: "tool", title: "Permission required", deferPaste: true, done: false },
      { height: 4, activity: "tool", title: "Run this command? npm test", unsampled: true, done: false },
      { height: 4, activity: "spinner", title: "Permission required", unsampled: true, done: false },
    ];
    for (const { height, activity, done, numbered, unsampled, typed, deferPaste, title, flat } of cases) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const text = "Inspect the current fixture.";
      const prompt = `> ${text}`;
      const options = height === 2 ? ["Allow once", "Deny"] : ["Allow once", "Allow always", "Deny", "Tell agent what to do"].slice(0, height);
      const draft = title ? options.map((line, i) => flat ? line : `${i + 1}. ${line}`)
        : Array.from({ length: height }, (_, i) => `${numbered ? `${i + 1}. ` : ""}Unsubmitted draft line ${i}.`);
      const paste = `\x1b[200~${draft.join("\n")}\x1b[201~`;
      const body = draft.map((line, i) => (i === 0 ? "> " : "  ") + line);
      const running = "● Running (echo test) (ctrl+o to expand)";
      const ran = "● Ran (echo test) (ctrl+o to expand)";
      const work = activity === "spinner" ? "⣯ Generating..." : activity === "ran only" ? ran : running;
      const rule = "─".repeat(70);
      const clear = "\x1b[2J\x1b[H";
      const write = (value: string) => new Promise<void>((complete) => term.write(value, complete));
      const frame = (rows: string[], working = false, editor = [">"]) => [
        ...rows, rule, ...editor, rule, working ? "esc to cancel" : "? for shortcuts",
      ].join("\r\n") + `\x1b[2A\r\x1b[${Math.max(2, editor[editor.length - 1].length)}C`;
      const outgoing = title ? frame([prompt, work, title], true, ["❯ " + draft[0], ...body.slice(1)]) + "\x1b[5;5H"
        : frame([prompt, work], true, body);
      const pasteRendered = deferred<void>();
      const pasteAck = deferred<void>();
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === text) await write(data);
        else if (data === "\r") expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        else if (data === paste) {
          await write(clear + outgoing);
          if (deferPaste) {
            pasteRendered.resolve();
            await pasteAck.promise;
          }
        } else if (typed && data === draft[0]) await write(clear + frame([prompt, work], true, body.slice(0, 1)));
        else if (typed && data === "\x1b\r") await write("\x1b[H\x1b[J" + frame([prompt, work], true, [body[0], "  "]));
        else if (typed && data === draft[1]) await write("\x1b[H\x1b[J" + outgoing);
        else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
      } });
      let pasteWrite: Promise<void> | undefined;
      try {
        await write(frame([]));
        h.inspectLive();
        await h.send(text);
        h.inspectLive();
        await h.send("\r");
        if (typed) {
          await h.send(draft[0]);
          await h.send("\x1b\r");
          await h.send(draft[1]);
        } else if (deferPaste) {
          pasteWrite = h.send(paste);
          await Promise.race([pasteRendered.promise, pasteWrite.then(() => { throw new Error("Paste did not dispatch"); })]);
        } else await h.send(paste);
        const ack = () => h.tracker.getAcknowledgedDraftLines("session-a", 10);
        expect(ack()).toEqual(deferPaste ? null : draft);
        if (!unsampled && !deferPaste) h.inspectLive();
        if (title && !unsampled && !deferPaste) expect(h.tracker.snapshot().status).toMatch(/^needs_/);
        expect(h.notifications).not.toContain("done");
        const finalTool = activity === "spinner" ? [] : [activity === "still running" ? running : ran];
        await write(clear + frame([prompt, ...finalTool, "  The genuine answer."], false, body));
        h.inspectLive();
        h.inspectLive();
        if (pasteWrite) {
          expect(h.notifications).toEqual([]);
          pasteAck.reject(new Error("Paste rejected"));
          await pasteWrite;
          h.inspectLive();
          expect(ack()).toBeNull();
        }
        const committedInput = typed ? [draft[0], "\x1b\r", draft[1]] : deferPaste ? [] : [paste];
        expect(h.writes.map(row => row.data)).toEqual([text, "\r", ...committedInput]);
        expect(h.notifications.filter(notification => notification === "done"), `${height}: ${activity}, ${title ?? "draft"}`)
          .toEqual(done ? ["done"] : []);
        if (!title || unsampled) expect(h.notifications).toEqual(done ? ["done"] : []);
        if (done) expect(ack()).toEqual(draft);
      } finally {
        pasteAck.resolve();
        await pasteWrite;
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each([["agy", 65], ["gemini", 80]] as const)("keeps a typed %s Enter across a %s-row pristine erase", async (agent, height) => {
    const term = new Terminal({ allowProposedApi: true, rows: height, cols: 80 });
    const text = "Inspect the current fixture.";
    const prompt = `> ${text}`;
    const rule = "─".repeat(70);
    const write = (value: string) => new Promise<void>((done) => term.write(value, done));
    const frame = (rows: string[], working = false) => [
      ...rows, rule, ">", rule, working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n");
    const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
      if (data === text) await write(`\x1b[2;1H\x1b[2K${prompt}`);
      else if (data === "\r") expect(h.tracker.hasStagedAgySubmission()).toBe(true);
      else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
    } });
    try {
      await write(frame([]));
      h.inspectLive();
      await h.send(text);
      h.inspectLive();
      await h.send("\r");
      expect(h.writes.map(({ data }) => data)).toEqual([text, "\r"]);
      await write("\x1b[2J\x1b[H" + frame([prompt, "⣯ Generating..."], true));
      h.inspectLive();
      expect(h.notifications).toEqual([]);
      await write("\x1b[H\x1b[J" + frame([prompt, "  The genuine answer."]));
      h.inspectLive();
      h.inspectLive();
      expect(h.notifications).toEqual(["done"]);
    } finally {
      h.tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each(["agy", "gemini"] as const)("checks %s's older replay history while a second Enter can still reject", async (agent) => {
    for (const mode of ["acquiring", "bound", "unused offer"]) {
      for (const mutate of [false, true]) {
        const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 220 });
        const prior = ["> Earlier task.", "  Earlier answer."];
        const first = "First new task.";
        const second = "Second new task.";
        const rule = "─".repeat(70);
        const write = (value: string) => new Promise<void>((done) => term.write(value, done));
        const frame = (rows: string[], working = false) => [
          ...rows, rule, ">", rule, working ? "esc to cancel" : "? for shortcuts",
        ].join("\r\n");
        const clear = "\x1b[2J\x1b[H";
        const repaint = (rows: string[], working = false) => write("\x1b[3;1H\x1b[J" + frame(rows, working));
        const prefix = (rows: string[]) => write("\x1b[H" + rows.map(row => "\x1b[2K" + row).join("\r\n"));
        const entered = deferred<void>();
        const settle = deferred<void>();
        let presses = 0;
        const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
          if (data === first || data === second) await write(`\x1b[4;1H\x1b[2K> ${data}`);
          else if (data === "\r") {
            expect(h.tracker.hasStagedAgySubmission()).toBe(true);
            if (++presses === 2) {
              entered.resolve();
              await settle.promise;
            }
          } else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
        } });
        try {
          await write(frame(prior));
          h.inspectLive();
          await h.send(first);
          h.inspectLive();
          await h.send("\r");
          if (mode === "bound") {
            await repaint([`> ${first}`, "⣯ Generating..."], true);
            h.inspectLive();
          }
          if (mode === "unused offer") {
            await write(clear + frame(prior));
          } else {
            await write(clear + frame([...prior, mode === "bound" ? `> ${first}` : "⣯ Generating..."], true));
            h.inspectLive();
            await repaint([]);
            h.inspectLive();
          }
          await h.send(second);
          if (mode !== "unused offer") h.inspectLive();
          const writing = h.send("\r");
          await Promise.race([entered.promise, writing.then(() => { throw new Error("Second Enter did not dispatch"); })]);
          if (mutate) {
            await prefix(["> Foreign task.", "  Request cancelled"]);
            h.inspectLive();
            await prefix(prior);
            h.inspectLive();
          }
          expect(h.notifications).toEqual([]);
          settle.reject(new Error("Second Enter rejected"));
          await writing;
          expect(h.tracker.hasStagedAgySubmission()).toBe(false);
          await repaint([`> ${first}`, "⣯ Generating..."], true);
          h.inspectLive();
          await repaint([`> ${first}`, "  The genuine answer."]);
          h.inspectLive();
          h.inspectLive();
          expect(h.notifications, mode).toEqual(mutate && mode !== "unused offer" ? [] : ["done"]);
        } finally {
          settle.resolve();
          h.tracker.dispose();
          expect(term.markers).toHaveLength(0);
          term.dispose();
        }
      }
    }
  });

  it.each(["agy", "gemini"] as const)("accepts %s's qualified empty interval when the next Enter rejects", async (agent) => {
    const cases = [
      { geometry: "adjacent" }, { geometry: "clipped" }, { geometry: "gap" },
      { geometry: "adjacent", draft: ["1. Fix tests", "2. Update docs"] },
      { geometry: "adjacent", draft: ["1. Fix tests", "", "2. Update docs"] },
    ];
    for (const { geometry, draft } of cases) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 220 });
      const first = "Run the current task.";
      const second = draft ? `\x1b[200~${draft.join("\n")}\x1b[201~` : "Run a different task.";
      const prompt = `> ${first}`;
      const running = "● Running (echo test) (ctrl+o to expand)";
      const ran = "● Ran (echo test) (ctrl+o to expand)";
      const rule = "─".repeat(70);
      const clear = "\x1b[2J\x1b[H";
      const write = (value: string) => new Promise<void>((complete) => term.write(value, complete));
      const draftRows = draft?.map((line, i) => i === 0 ? `> ${line}` : line ? `  ${line}` : "");
      const frame = (rows: string[], working = false, editor = [">"]) => [
        ...rows, rule, ...editor, rule, working ? "esc to cancel" : "? for shortcuts",
      ].join("\r\n") + `\x1b[${editor.length + 1}A\r\x1b[${editor.length > 1 ? 5 : 2}C`;
      const toolRows = geometry === "adjacent" ? [] : [running];
      const entered = deferred<void>();
      const settle = deferred<void>();
      let presses = 0;
      const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
        if (data === first) await write(data);
        else if (data === second) await write(draftRows ? "\x1b[2;1H\x1b[J" + frame([], false, draftRows) : data);
        else if (data === "\r") {
          expect(h.tracker.hasStagedAgySubmission()).toBe(true);
          if (++presses === 2) {
            entered.resolve();
            await settle.promise;
          }
        } else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
      } });
      try {
        await write(frame([]));
        h.inspectLive();
        await h.send(first);
        h.inspectLive();
        await h.send("\r");
        await write(clear + frame([prompt, ...toolRows, "⣯ Generating..."], true));
        h.inspectLive();
        if (geometry === "clipped") {
          await write("\x1b[2;1H\x1b[J" + [ran, ...Array.from({ length: 32 }, () => "  Running 1 hook")].join("\r\n"));
          await write("\x1b[H\x1b[J" + frame([]));
        } else await write("\x1b[2;1H\x1b[J" + frame(geometry === "gap" ? [ran] : []));
        h.inspectLive();
        expect(term.buffer.active.baseY > 0).toBe(geometry === "clipped");
        expect(h.tracker.snapshot().status).toBe("working");
        await h.send(second);
        h.inspectLive();
        const writing = h.send("\r");
        await Promise.race([entered.promise, writing.then(() => { throw new Error("Second Enter did not dispatch"); })]);
        await write(clear + frame([prompt, ...(toolRows.length ? [ran] : []), "  The genuine answer."], false, draftRows));
        h.inspectLive();
        expect(h.notifications).toEqual([]);
        settle.reject(new Error("Second Enter rejected"));
        await writing;
        expect(h.tracker.hasStagedAgySubmission()).toBe(false);
        h.inspectLive();
        h.inspectLive();
        expect(h.notifications, `${geometry}: ${draft?.join(" | ") ?? "plain"}`).toEqual(["done"]);
      } finally {
        settle.resolve();
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it.each((["agy", "gemini"] as const).flatMap(agent =>
    (["unclipped", "clipped", "saturated"] as const).flatMap(geometry =>
      [false, true].map(erased => [agent, geometry, erased] as const),
    ),
  ))("checks a real %s viewport erase while the second Enter is pending, %s with erase=%s", async (agent, geometry, erased) => {
    const scrollback = geometry === "saturated" ? 120 : 220;
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback });
    const first = "Run the current task.";
    const prompt = `> ${first}`;
    const second = "Run a different task.";
    const running = "● Running (echo test) (ctrl+o to expand)";
    const ran = "● Ran (echo test) (ctrl+o to expand)";
    const answer = "  The answer after the second Enter.";
    const rule = "─".repeat(70);
    const clear = "\x1b[2J\x1b[H";
    const write = (value: string) => new Promise<void>((done) => term.write(value, done));
    const frame = (rows: string[], working = false) => [
      ...rows, rule, ">", rule, working ? "esc to cancel" : "? for shortcuts",
    ].join("\r\n") + "\x1b[2A\r\x1b[2C";
    const entered = deferred<void>();
    const settle = deferred<void>();
    let presses = 0;
    const h = createPasteHarness({ agentId: agent, terminal: term, writeImpl: async (_session, data) => {
      if (data === first || data === second) await write(data);
      else if (data === "\r") {
        expect(h.tracker.hasStagedAgySubmission()).toBe(true);
        if (++presses === 2) {
          entered.resolve();
          await settle.promise;
        }
      } else throw new Error(`Unexpected PTY write ${JSON.stringify(data)}`);
    } });
    try {
      await write(frame([]));
      h.inspectLive();
      await h.send(first);
      h.inspectLive();
      await h.send("\r");
      await write(clear + frame([prompt, running, "⣯ Generating..."], true));
      h.inspectLive();
      if (geometry === "unclipped") await write(clear + frame([]));
      else {
        const count = geometry === "saturated" ? 138 : 113;
        await write("\x1b[2;1H\x1b[J" + frame([ran, ...Array.from({ length: count }, () => "  Running 1 hook")]));
      }
      h.inspectLive();
      expect(h.tracker.snapshot().status).toBe("working");
      const base = term.buffer.active.baseY;
      if (geometry === "unclipped") expect(base).toBe(0);
      else if (geometry === "saturated") expect(base).toBe(scrollback);
      else {
        expect(base).toBeGreaterThan(0);
        expect(base).toBeLessThan(scrollback);
      }
      await h.send(second);
      h.inspectLive();
      const writing = h.send("\r");
      await Promise.race([entered.promise, writing.then(() => { throw new Error("Second Enter did not dispatch"); })]);
      const reply = frame(geometry === "unclipped" ? [prompt, ran, answer] : [answer]);
      if (!erased) await write("\x1b[H\x1b[J" + reply);
      else if (geometry === "saturated") await write(clear + reply);
      else if (geometry === "clipped") await write("\x1b[20;1H\x1b[J  Transient unframed line" + clear + reply);
      else await write("\x1b[H\x1b[J  Request cancelled" + clear + reply);
      expect(h.tracker.hasStagedAgySubmission()).toBe(true);
      h.inspectLive();
      expect(h.notifications).toEqual([]);
      settle.reject(new Error("Second Enter rejected"));
      await writing;
      expect(h.tracker.hasStagedAgySubmission()).toBe(false);
      h.inspectLive();
      h.inspectLive();
      expect(h.notifications, `${geometry}, erased=${erased}`).toEqual(erased ? [] : ["done"]);
      if (erased) expect(h.tracker.snapshot()).toMatchObject({ status: "working", confirmedCompletion: false });
    } finally {
      settle.resolve();
      h.tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each([
    ["agy", "bracketed", "no answer"], ["gemini", "alt enter", "no answer"],
    ["agy", "alt enter", "answer"], ["gemini", "bracketed", "answer"],
    ["agy", "split", "answer"], ["gemini", "ordinary", "answer"],
    ["agy", "bracketed", "failed ACK"], ["gemini", "alt enter", "stale draft"],
  ] as const)("keeps %s's real raw menu paste authored, %s with %s", async (agent, route, outcome) => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 220, disableStdin: true });
    const entered = deferred<void>();
    const ack = deferred<void>();
    const rule = "─".repeat(70);
    const write = (value: string) => new Promise<void>((done) => term.write(value, done));
    const title = "Check the current fixture.";
    const lines = route === "ordinary" ? [title] : [title, "● Running (authored example) (ctrl+o to expand)",
      "Request cancelled", "~~~", "Finish the current task."];
    const body = lines.map((line, i) => (i === 0 ? "> " : "  ") + line);
    const bracketed = `\x1b[200~${lines.join("\n")}\x1b[201~`;
    const packet = route === "ordinary" ? title : route === "split" ? bracketed
      : (route === "alt enter" ? lines.join("\x1b\r") : bracketed) + "\r";
    const frame = (transcript: string[], working = false, editor = [">"]) => [
      ...transcript, rule, ...editor, rule, (working ? "esc to cancel" : "? for shortcuts").padEnd(49) + "auto · Gemini 4 Neon · xhigh",
    ].join("\r\n") + `\x1b[2A\r\x1b[${Math.max(2, editor[editor.length - 1]!.length)}C`;
    const repaint = (rows: string[], working = false, editor?: string[]) => write("\x1b[2J\x1b[H" + frame(rows, working, editor));
    const h = createPasteHarness({ terminal: term, agentId: agent, composerOpen: true, inspectOnSchedule: true,
      writeImpl: async (_session, data) => {
        if (data.endsWith("\r")) {
          entered.resolve();
          await ack.promise;
        } else {
          await write("\x1b[H\x1b[J" + frame([], false, body));
        }
      },
    });
    try {
      await repaint([]);
      h.inspectLive();
      if (outcome === "stale draft") h.tracker.syncAcknowledgedDraft("Another draft.", 14, { sessionId: "session-a", generation: 10 });
      const preventDefault = vi.fn();
      h.openContextMenu({ clientX: 5, clientY: 5, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(h.isContextMenuOpen()).toBe(true);
      const paste = h.pasteFromOpenMenu();
      await tick();
      expect(h.clipboardQueue).toHaveLength(1);
      h.clipboardQueue[0]!.resolve(packet);
      let inflight = paste;
      if (route === "split" || route === "ordinary") {
        await paste;
        expect(h.isContextMenuOpen()).toBe(false);
        expect(h.tracker.hasStagedAgySubmission()).toBe(false);
        expect(h.writes.map((row) => row.data)).toEqual([packet]);
        h.inspectLive();
        inflight = h.send("\r");
      }
      await Promise.race([entered.promise, inflight.then(() => { throw new Error("The expected submit did not dispatch"); })]);
      expect(h.tracker.hasStagedAgySubmission()).toBe(outcome !== "stale draft");
      await repaint([...body, "⣯ Generating..."], true);
      h.inspectLive();
      await repaint([...body, ...(outcome === "no answer" ? [] : ["  The actual assistant answer."])]);
      h.inspectLive();
      expect(h.notifications).toEqual([]);
      if (outcome === "failed ACK") ack.reject(new Error("fixture write failed"));
      else ack.resolve();
      await inflight;
      expect(h.isContextMenuOpen()).toBe(false);
      if (outcome !== "failed ACK") expect(h.writes.map((row) => row.data)).toEqual(packet.endsWith("\r") ? [packet] : [packet, "\r"]);
      h.inspectLive();
      h.inspectLive();
      expect(h.notifications).toEqual(outcome === "answer" ? ["done"] : []);
      expect(h.tracker.hasStagedAgySubmission()).toBe(false);
    } finally {
      ack.resolve();
      h.tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each([
    ["agy", "keyboard", "numbered", true],
    ["gemini", "source", "numbered", true],
    ["agy", "composer", "numbered", true],
    ["gemini", "keyboard", "numbered", false],
    ["agy", "source", "numbered", false],
    ["gemini", "composer", "numbered", false],
    ["agy", "keyboard", "hard-clipped", true],
    ["gemini", "keyboard", "soft-clipped", true],
    ["agy", "source", "hard-clipped", true],
    ["gemini", "composer", "hard-clipped", false],
    ["agy", "keyboard", "leading blank", true], ["gemini", "keyboard", "leading blank", false],
    ["gemini", "keyboard", "leading blank", true], ["agy", "keyboard", "trailing blank", false],
    ["agy", "keyboard", "trailing blank", true], ["gemini", "keyboard", "trailing blank", true],
    ["agy", "keyboard", "rule and quote", true], ["gemini", "composer", "rule and quote", true],
    ["agy", "source", "rule and quote", true], ["gemini", "keyboard", "rule and quote-clipped", true],
  ] as const)("verifies %s %s authored %s input and reply %s only after Enter ACK", async (agent, route, kind, answered) => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80, scrollback: 220 });
    const ack = deferred<void>();
    const entered = deferred<void>();
    const rule = "─".repeat(70);
    const write = (value: string) => new Promise<void>((done) => term.write(value, done));
    const railHeading = `Header ${"x".repeat(71)}${rule}`;
    const draft = kind === "numbered" ? ["1. First item", "2. Second item", "Press Enter to confirm"]
      : kind === "leading blank" ? ["", "Inspect the fixture.", "The actual next line."]
      : kind === "trailing blank" ? ["Inspect the fixture.", ""]
      : kind === "rule and quote" ? [railHeading, "> Quoted item"]
      : kind === "rule and quote-clipped" ? [
        ...Array.from({ length: 14 }, (_, i) => `Public user text ${i}.`),
        railHeading, "> Quoted item", ...Array.from({ length: 6 }, (_, i) => `Closing user text ${i}.`), "x".repeat(78),
      ]
      : kind === "hard-clipped" ? [
        "Inspect the fixture.", ...Array.from({ length: 16 }, (_, i) => i === 7 ? "" : `Public user text ${i}.`),
        "● Running (authored example) (ctrl+o to expand)", "⣯ Generating...", "Request cancelled.", "~~~", "Final user instruction.",
      ] : ["Explain " + "word ".repeat(360)];
    const rendered = draft.map((line, i) => (i === 0 ? "> " : "  ") + line);
    const prompt = kind === "trailing blank" ? draft.join("\n") : draft.join("\n").trimEnd();
    const clipped = kind.endsWith("clipped");
    const frame = (body: string[], working = false, caret = 2) => [
      ...body, rule, ">", rule,
      (working ? "esc to cancel" : "? for shortcuts").padEnd(49) + "auto · Gemini 4 Neon · xhigh",
    ].join("\r\n") + `\x1b[2A\r\x1b[${caret}C`;
    const target: SourceControlAgentTarget = {
      scopeKey: "pane:pane-test", paneId: "pane-test", sessionId: "session-a", cwd: "/repo", repoRoot: "/repo", agentId: agent,
    };
    const h = createPasteHarness({
      terminal: term, agentId: agent, sourceControlTarget: target, inspectOnSchedule: true,
      writeImpl: async (_session, data) => {
        if (data === "\r") {
          entered.resolve();
          await ack.promise;
          return;
        }
        expect(h.tracker.hasStagedAgySubmission()).toBe(false);
        const editorRows = kind === "rule and quote-clipped"
          ? [...rendered.slice(0, -1), rendered[rendered.length - 1]! + "─".repeat(80)] : [...rendered, rule];
        await write("\x1b[1A\r\x1b[J" + [
          rule, ...editorRows, "? for shortcuts",
        ].join("\r\n") + `\x1b[2A\r\x1b[${kind === "soft-clipped" ? 20 : rendered[rendered.length - 1]!.length}C`);
      },
    });
    try {
      await write(frame([]));
      h.inspectLive();
      const observedReady = term.markers.find((marker) => marker.line === 0)!;
      expect(observedReady).toBeDefined();
      let inflight: Promise<unknown>;
      if (route === "keyboard") {
        await h.send(kind === "soft-clipped" ? draft[0]! : `\x1b[200~${prompt}\x1b[201~`);
        if (kind !== "soft-clipped") h.inspectLive();
        inflight = h.send("\r");
      } else {
        inflight = route === "source" ? h.sendAgentPrompt(prompt, target) : h.submitFromAgentComposer(prompt);
      }
      await Promise.race([entered.promise, inflight.then(() => { throw new Error("The authored Enter did not dispatch"); })]);
      expect(term.buffer.active.baseY > 0).toBe(clipped);
      if (clipped) expect(observedReady.isDisposed).toBe(false);
      expect(h.tracker.hasStagedAgySubmission()).toBe(true);

      if (!clipped) await write("\x1b[2J\x1b[H" + frame([...rendered, "⣯ Generating..."], true));
      else await write("\r\n\x1b[J" + frame(["⣯ Generating..."], true));
      h.inspectLive();
      const answer = answered ? ["  This is the genuine answer."] : [];
      if (!clipped) await write("\x1b[2J\x1b[H" + frame([...rendered, ...answer]));
      else await write("\x1b[2A\r\x1b[J" + frame(answer));
      h.inspectLive();
      expect(h.notifications).toEqual([]);
      ack.resolve();
      await inflight;
      h.inspectLive();
      expect(h.notifications).toEqual(answered ? ["done"] : []);
      expect(h.tracker.snapshot().confirmedCompletion).toBe(answered);
      expect(h.tracker.hasStagedAgySubmission()).toBe(false);
    } finally {
      ack.resolve();
      h.tracker.dispose();
      expect(term.markers).toHaveLength(0);
      term.dispose();
    }
  });

  it.each([
    "keyboard", "bootstrap", "slash", "composer", "history", "source control", "shell launch", "shell composer",
    "early shell promotion", "shell keyboard", "shell bootstrap",
  ] as const)("confirms one completion after a delayed %s acknowledgment", async (route) => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
    const bootstrap = route === "bootstrap" || route === "shell bootstrap";
    const shell = route.startsWith("shell") || route === "early shell promotion";
    const prompt = route === "slash" ? "/compact" : "Echo test.";
    const launch = 'agy -i "Echo test."';
    const ack = deferred<void>();
    const entered = deferred<void>();
    const rule = "─".repeat(70);
    const target: SourceControlAgentTarget = {
      scopeKey: "pane:pane-test", paneId: "pane-test", sessionId: "session-a", cwd: "/repo", repoRoot: "/repo", agentId: "agy",
    };
    const write = (value: string) => new Promise<void>((done) => term.write(value, done));
    const frame = (body: string[], working = false) => write("\x1b[2J\x1b[H" + [
      ...body, rule, ">", rule,
      (working ? "esc to cancel" : "? for shortcuts").padEnd(49) + "auto · Gemini 4 Neon · xhigh",
    ].join("\r\n") + "\x1b[2A\r\x1b[2C");
    let canSend = !bootstrap;
    const h = createPasteHarness({
      terminal: term, agentId: shell ? null : "agy", sourceControlTarget: target,
      canSendImpl: () => canSend, inspectOnSchedule: true, commitShellLaunch: shell,
      writeImpl: async (_session, data) => {
        if (!data.endsWith("\r")) {
          expect(h.tracker.hasStagedAgySubmission()).toBe(false);
          return;
        }
        entered.resolve();
        await ack.promise;
      },
    });
    try {
      if (shell) await write("PS C:\\repo> ");
      else await frame([]);
      h.inspectLive();
      let inflight: Promise<unknown>;
      if (bootstrap) {
        if (shell) {
          await h.send(launch);
          await h.send("\r");
        } else {
          await h.send(`${prompt}\r`);
        }
        expect(h.pendingBootstrapInput).toHaveLength(shell ? 2 : 1);
        canSend = true;
        inflight = h.flushBootstrap();
      } else if (route === "composer" || route === "shell composer") {
        inflight = h.submitFromAgentComposer(shell ? launch : prompt);
      } else if (route === "source control") {
        inflight = h.sendAgentPrompt(prompt, target);
      } else if (route === "shell keyboard") {
        inflight = h.send(`${launch}\r`);
      } else if (route === "history" || shell) {
        inflight = h.runProgrammaticCommand(shell ? launch : prompt, shell ? "launcher" : "history");
      } else {
        inflight = h.send(`${prompt}\r`);
      }
      await Promise.race([entered.promise, inflight.then(() => { throw new Error("The PTY Enter did not dispatch"); })]);
      expect(h.tracker.hasStagedAgySubmission()).toBe(true);
      if (route === "early shell promotion") h.setActiveAgent("agy");
      await frame([`> ${prompt}`, "● Running (echo test) (ctrl+o to expand)", "⣯ Generating..."], true);
      h.inspectLive();
      await frame([`> ${prompt}`, "● Ran (echo test) (ctrl+o to expand)", "  The answer is complete."]);
      h.inspectLive();
      expect(h.notifications).toEqual([]);
      ack.resolve();
      await inflight;
      h.inspectLive();
      expect(h.tracker.snapshot()).toMatchObject({ status: "idle", confirmedCompletion: true });
      expect(h.notifications).toEqual(["done"]);
      expect(h.tracker.hasStagedAgySubmission()).toBe(false);
    } finally {
      ack.resolve();
      h.tracker.dispose();
      term.dispose();
    }
  });

  it.each(["failed CR", "replaced session", "wrong provider"] as const)(
    "discards %s evidence and accepts a fresh identical retry", async (failure) => {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
      const prompt = "Echo the same words.";
      const consumed = deferred<void>();
      const ack = deferred<void>();
      const rule = "─".repeat(70);
      const frame = (rows: string[], working = false) => new Promise<void>((done) => {
        term.write("\x1b[2J\x1b[H" + [
          ...rows, rule, ">", rule, working ? "esc to cancel" : "? for shortcuts",
        ].join("\r\n") + "\x1b[2A\r\x1b[2C", done);
      });
      let firstWrite = true;
      const h = createPasteHarness({
        agentId: "agy", terminal: term, inspectOnSchedule: true,
        writeImpl: async (_session, data) => {
          if (!data.endsWith("\r")) {
            expect(h.tracker.hasStagedAgySubmission()).toBe(false);
            return;
          }
          if (firstWrite) {
            firstWrite = false;
            consumed.resolve();
            await ack.promise;
          }
        },
      });
      try {
        await frame([]);
        h.inspectLive();
        const submit = h.submitFromAgentComposer(prompt);
        const handled = submit.then(() => null, (error: Error) => error.message);
        await Promise.race([consumed.promise, handled.then(() => { throw new Error("The PTY Enter did not dispatch"); })]);
        await frame([`> ${prompt}`, "⣯ Generating..."], true);
        h.inspectLive();
        await frame([`> ${prompt}`, "  Answer from the rejected attempt."]);
        h.inspectLive();
        expect(h.notifications).toEqual([]);
        if (failure === "replaced session") h.retireToSession("session-b", 11);
        if (failure === "wrong provider") h.setActiveAgent("gemini");
        if (failure === "failed CR") ack.reject(new Error("Enter rejected"));
        else ack.resolve();
        if (failure === "failed CR") expect(await handled).toContain("Enter rejected");
        else expect(await handled).toBeNull();
        expect(h.tracker.hasStagedAgySubmission()).toBe(false);
        expect(h.notifications).toEqual([]);

        h.setActiveAgent("agy");
        if (failure === "failed CR") await h.send("\x1b");
        await frame([]);
        h.inspectLive();
        await h.submitFromAgentComposer(prompt);
        await frame([`> ${prompt}`, "⣯ Generating..."], true);
        h.inspectLive();
        await frame([`> ${prompt}`, "  Answer from the acknowledged retry."]);
        h.inspectLive();
        expect(h.notifications).toEqual(["done"]);
      } finally {
        ack.resolve();
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    },
  );
});

describe("TerminalPane local Antigravity clipboard paste", () => {
  it("dispatches one raw Ctrl+V per shortcut, context menu, and browser gesture", async () => {
    const write = vi.fn(async () => {});
    const focus = vi.fn();
    const terminal = { hasSelection: () => false, focus } as unknown as Terminal;
    const h = createPasteHarness({ agentId: "agy", hasImage: true, terminal, writeImpl: write });
    const retireReceipt = vi.spyOn(h.tracker, "retireAgyDraftReceipt");
    const clipboardData = { items: [{ type: "image/png" }] };
    const event = { clipboardData, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    h.draftInput.value = "Existing draft";

    const shortcut = h.shortcutPaste();
    await h.browserPaste(event);
    expect(await shortcut).toBe(true);
    expect(h.writes).toEqual([{ sessionId: "session-a", data: "\x16" }]);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopImmediatePropagation).toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    const menuEvent = { clientX: 4, clientY: 4, preventDefault: vi.fn() };
    h.openContextMenu(menuEvent);
    expect(h.isContextMenuOpen()).toBe(true);
    await h.pasteFromOpenMenu();
    expect(h.isContextMenuOpen()).toBe(false);
    await h.browserPaste(event);
    expect(focus).toHaveBeenCalledOnce();
    expect(h.writes.map(({ data }) => data)).toEqual(["\x16", "\x16", "\x16"]);
    expect(h.clipboardHasPasteableImage.mock.calls).toEqual([[null], [null], [clipboardData]]);
    expect(retireReceipt).toHaveBeenCalledTimes(3);
    for (const [index, order] of write.mock.invocationCallOrder.entries()) {
      expect(retireReceipt.mock.invocationCallOrder[index]).toBeLessThan(order);
    }
    expect(h.readClipboardImagePaths).not.toHaveBeenCalled();
    expect(h.readNativeClipboardImagePath).not.toHaveBeenCalled();
    expect(h.clipboardQueue).toHaveLength(0);
    expect(h.draftInput.value).toBe("Existing draft");
    expect(h.toasts).toEqual([]);
    expect(h.pendingQueueCount()).toBe(0);

    const menuWrite = deferred<void>();
    write.mockImplementationOnce(() => menuWrite.promise);
    h.openContextMenu(menuEvent);
    const staleMenuPaste = h.pasteFromOpenMenu();
    await tick();
    expect(write).toHaveBeenCalledTimes(4);
    h.retireToSession("session-b", 11);
    menuWrite.resolve();
    await staleMenuPaste;
    expect(focus).toHaveBeenCalledOnce();
  });

  it("uses sanitized acknowledged text on a negative image probe without reading image paths", async () => {
    const h = createPasteHarness({ agentId: "agy", hasImage: false, imagePaths: ["/tmp/screenshot.png"] });
    const paste = h.shortcutPaste();
    await tick();
    h.clipboardQueue[0]!.resolve("  alpha\x1b[201~\rbeta\x03\x9b201~gamma  ");

    expect(await paste).toBe(true);
    expect(h.writes).toEqual([{ sessionId: "session-a", data: "\x1b[200~alpha\nbetagamma\x1b[201~" }]);
    expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toEqual(["alpha", "betagamma"]);
    expect(h.clipboardHasPasteableImage).toHaveBeenCalledTimes(1);
    expect(h.readClipboardImagePaths).not.toHaveBeenCalled();
    expect(h.readNativeClipboardImagePath).not.toHaveBeenCalled();
  });

  it.each([false, true])("holds the FIFO slot through image write settlement (rejects: %s)", async (rejects) => {
    const firstWrite = deferred<void>();
    const imageProbe = deferred<boolean>();
    const imageWrite = deferred<void>();
    const write = vi.fn(async (_session: string, data: string) => {
      if (data === "first") await firstWrite.promise;
      if (data === "\x16") await imageWrite.promise;
    });
    const h = createPasteHarness({ agentId: "agy", hasImage: imageProbe.promise, writeImpl: write });

    const first = h.send("first");
    const paste = h.shortcutPaste();
    const enter = h.send("\r");
    await tick();
    expect(write.mock.calls.map(([, data]) => data)).toEqual(["first"]);
    imageProbe.resolve(true);
    await tick();
    expect(write.mock.calls.map(([, data]) => data)).toEqual(["first"]);

    firstWrite.resolve();
    await first;
    await tick();
    expect(write.mock.calls.map(([, data]) => data)).toEqual(["first", "\x16"]);
    if (rejects) imageWrite.reject(new Error("PTY write failed"));
    else imageWrite.resolve();

    expect(await paste).toBe(!rejects);
    await enter;
    expect(write.mock.calls.map(([, data]) => data)).toEqual(["first", "\x16", "\r"]);
    expect(h.clipboardQueue).toHaveLength(0);
    expect(h.readClipboardImagePaths).not.toHaveBeenCalled();
    expect(h.readNativeClipboardImagePath).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([]);
    expect(h.pendingQueueCount()).toBe(0);
  });

  it.each(["generation", "role", "composer", "SSH", "alternate", "canSend"])(
    "drops queued image paste when %s changes before dispatch", async (change) => {
      const firstWrite = deferred<void>();
      let canSend = true;
      const h = createPasteHarness({
        agentId: "agy",
        hasImage: true,
        canSendImpl: () => canSend,
        writeImpl: async () => firstWrite.promise,
      });
      const first = h.send("first");
      const paste = h.shortcutPaste();
      await tick();

      if (change === "generation") h.retireToSession("session-b", 11);
      if (change === "role") {
        h.setActiveAgent("codex");
        h.setActiveAgent("agy");
      }
      if (change === "composer") h.agentComposerOpen.value = true;
      if (change === "SSH") h.isSshSession.value = true;
      if (change === "alternate") h.setAlternateClipboardAmbiguity();
      if (change === "canSend") canSend = false;
      firstWrite.resolve();

      expect(await paste).toBe(false);
      await first;
      expect(h.writes).toEqual([{ sessionId: "session-a", data: "first" }]);
      expect(h.pendingQueueCount()).toBe(0);
    },
  );

  it.each([{ agentId: "agy", ssh: true }, { agentId: "codex" }] as const)(
    "preserves image path insertion for %o", async (options) => {
      const imagePath = "/tmp/screenshot.png";
      const h = createPasteHarness({ ...options, hasImage: true, imagePaths: [imagePath] });
      expect(await h.shortcutPaste()).toBe(true);
      expect(h.readClipboardImagePaths).toHaveBeenCalledWith({ clipboardData: null, destination: "native" });
      expect(h.writes).toEqual([{ sessionId: "session-a", data: imagePath }]);
    },
  );

  it("preserves open composer attachments and Gemini image saving", async () => {
    const composer = createPasteHarness({ agentId: "agy", composerOpen: true, hasImage: true, imagePaths: ["/tmp/screenshot.png"] });
    expect(await composer.shortcutPaste()).toBe(true);
    expect(composer.composerAttachments).toEqual([["/tmp/screenshot.png"]]);
    expect(composer.writes).toEqual([]);
    expect(composer.pendingQueueCount()).toBe(0);

    const gemini = createPasteHarness({ agentId: "gemini", hasImage: true });
    expect(await gemini.shortcutPaste()).toBe(true);
    expect(gemini.saveGeminiClipboardImage).toHaveBeenCalledWith("/repo");
    expect(gemini.writes).toEqual([]);
  });
});

describe("TerminalPane clipboard paste ordering and generation isolation", () => {
  it("orders quick Enter behind pending shortcut paste and completes the submitted turn", async () => {
    const h = createPasteHarness();
    const paste = h.shortcutPaste();
    await tick();
    const enter = h.send("\r");
    await tick();

    expect(h.writes).toEqual([]);
    expect(h.clipboardQueue).toHaveLength(1);
    h.clipboardQueue[0]!.resolve("ordinary pasted prompt");

    const [handled] = await Promise.all([paste, enter]);
    expect(handled).toBe(true);
    expect(h.writes).toEqual([
      { sessionId: "session-a", data: "\x1b[200~ordinary pasted prompt\x1b[201~" },
      { sessionId: "session-a", data: "\r" },
    ]);
    expect(h.tracker.snapshot().status).toBe("working");
    expect(h.draftInput.value).toBe("");
    expect(h.completeReply()).toBe("done");
  });

  it("releases the queue slot cleanly when clipboard read rejects so subsequent Enter proceeds without phantom draft", async () => {
    const h = createPasteHarness();
    const paste = h.shortcutPaste();
    await tick();
    const enter = h.send("\r");
    await tick();

    expect(h.writes).toEqual([]);
    h.clipboardQueue[0]!.reject(new Error("clipboard denied"));

    const [handled] = await Promise.all([paste, enter]);
    expect(handled).toBe(false);
    expect(h.writes).toEqual([{ sessionId: "session-a", data: "\r" }]);
    expect(h.draftInput.value).toBe("");
    expect(h.tracker.snapshot().status).toBe("idle");
  });

  it("releases the queue slot and records no phantom draft when PTY write fails during paste", async () => {
    let failFirst = true;
    const h = createPasteHarness({
      writeImpl: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("pty closed");
        }
      },
    });
    const paste = h.shortcutPaste();
    await tick();
    const enter = h.send("\r");
    await tick();

    h.clipboardQueue[0]!.resolve("failed write prompt");
    const [handled] = await Promise.all([paste, enter]);

    expect(handled).toBe(false);
    expect(h.writes).toEqual([{ sessionId: "session-a", data: "\r" }]);
    expect(h.draftInput.value).toBe("");
    expect(h.tracker.snapshot().status).toBe("idle");
  });

  it("retires old generation paste without blocking replacement generation input or paste", async () => {
    const h = createPasteHarness();
    const oldPaste = h.shortcutPaste();
    await tick();
    expect(h.clipboardQueue).toHaveLength(1);

    // Switch pane to a replacement session & generation while old clipboard read is still pending.
    h.retireToSession("session-b", 11);

    // Replacement generation accepts immediate paste + Enter without waiting on retired generation.
    const newPaste = h.shortcutPaste();
    await tick();
    const newEnter = h.send("\r");
    await tick();
    expect(h.clipboardQueue).toHaveLength(2);
    h.clipboardQueue[1]!.resolve("fresh session prompt");

    const [newHandled] = await Promise.all([newPaste, newEnter]);
    expect(newHandled).toBe(true);
    expect(h.writes).toEqual([
      { sessionId: "session-b", data: "\x1b[200~fresh session prompt\x1b[201~" },
      { sessionId: "session-b", data: "\r" },
    ]);

    // Late clipboard delivery from retired generation must drop completely without touching replacement.
    h.clipboardQueue[0]!.resolve("stale generation text");
    expect(await oldPaste).toBe(false);
    expect(h.writes).toHaveLength(2);
    expect(h.draftInput.value).toBe("");
  });

  it("coalesces a single physical Ctrl+V with its companion browser paste event while keeping consecutive actions usable", async () => {
    const h = createPasteHarness();
    const firstShortcut = h.shortcutPaste();

    // Companion browser paste event for the same physical Ctrl+V gesture must coalesce.
    const companionPrevent = vi.fn();
    const companionStop = vi.fn();
    await h.browserPaste({
      preventDefault: companionPrevent,
      stopImmediatePropagation: companionStop,
    });
    expect(companionPrevent).toHaveBeenCalled();
    expect(companionStop).toHaveBeenCalled();

    // A second distinct Ctrl+V while the first clipboard read is still pending remains usable in order.
    const secondShortcut = h.shortcutPaste();
    await tick();
    expect(h.clipboardQueue).toHaveLength(2);

    // Deliver second clipboard first; queue still preserves strict dispatch order (first then second).
    h.clipboardQueue[1]!.resolve("second paste");
    await tick();
    expect(h.writes).toEqual([]);

    h.clipboardQueue[0]!.resolve("first paste");
    expect(await Promise.all([firstShortcut, secondShortcut])).toEqual([true, true]);
    expect(h.writes).toEqual([
      { sessionId: "session-a", data: "\x1b[200~first paste\x1b[201~" },
      { sessionId: "session-a", data: "\x1b[200~second paste\x1b[201~" },
    ]);

    // A subsequent genuine browser paste event after the shortcut finishes is also handled normally.
    const genuinePrevent = vi.fn();
    const genuineStop = vi.fn();
    const genuineBrowser = h.browserPaste({
      preventDefault: genuinePrevent,
      stopImmediatePropagation: genuineStop,
    });
    await tick();
    expect(h.clipboardQueue).toHaveLength(3);
    h.clipboardQueue[2]!.resolve("third browser paste");
    await genuineBrowser;
    expect(h.writes).toHaveLength(3);
    expect(h.writes[2]).toEqual({
      sessionId: "session-a",
      data: "\x1b[200~third browser paste\x1b[201~",
    });
  });

  it("orders plain shell / SSH shortcut paste before quick Enter without nested-queue deadlock", async () => {
    const h = createPasteHarness({ agentId: null, ssh: true });
    const paste = h.shortcutPaste();
    await tick();
    const enter = h.send("\r");
    await tick();

    expect(h.writes).toEqual([]);
    expect(h.clipboardQueue).toHaveLength(1);
    h.clipboardQueue[0]!.resolve("ls -la");

    const [handled] = await Promise.all([paste, enter]);
    expect(handled).toBe(true);
    expect(h.writes).toEqual([
      { sessionId: "session-a", data: "ls -la" },
      { sessionId: "session-a", data: "\r" },
    ]);
  });

  it("preserves non-agent browser paste passthrough and composer image routing without holding PTY input", async () => {
    // Plain shell browser paste does not preventDefault and does not hold PTY queue.
    const shell = createPasteHarness({ agentId: null });
    const preventDefault = vi.fn();
    const stopImmediatePropagation = vi.fn();
    await shell.browserPaste({ preventDefault, stopImmediatePropagation });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(stopImmediatePropagation).not.toHaveBeenCalled();
    expect(shell.writes).toEqual([]);

    // Open composer routes clipboard images to composer without writing to PTY.
    const composer = createPasteHarness({
      agentId: "codex",
      composerOpen: true,
      imagePaths: ["/tmp/screenshot.png"],
    });
    expect(await composer.shortcutPaste()).toBe(true);
    expect(composer.composerAttachments).toEqual([["/tmp/screenshot.png"]]);
    expect(composer.writes).toEqual([]);
    expect(composer.pendingQueueCount()).toBe(0);
  });

  it("retains the first paste's FIFO tail when a second overlapping shortcut paste resolves empty or rejects (P5 §1)", async () => {
    for (const mode of ["empty", "reject"] as const) {
      const h = createPasteHarness();
      const p1 = h.shortcutPaste();
      const p2 = h.shortcutPaste();
      await tick();
      expect(h.clipboardQueue).toHaveLength(2);

      // Second shortcut settles early (empty or rejected) BEFORE Enter is dispatched.
      if (mode === "empty") {
        h.clipboardQueue[1]!.resolve("   ");
      } else {
        h.clipboardQueue[1]!.reject(new Error("clipboard denied"));
      }
      expect(await p2).toBe(false);
      await tick();

      // Enter dispatched AFTER second shortcut settled must STILL wait behind first paste!
      const enter = h.send("\r");
      await tick();
      expect(h.writes).toEqual([]);
      expect(h.tracker.snapshot().status).toBe("idle");

      h.clipboardQueue[0]!.resolve("first real prompt");
      expect(await p1).toBe(true);
      await enter;
      await tick();

      expect(h.writes).toEqual([
        { sessionId: "session-a", data: "\x1b[200~first real prompt\x1b[201~" },
        { sessionId: "session-a", data: "\r" },
      ]);
      expect(h.tracker.snapshot().status).toBe("working");
      expect(h.completeReply()).toBe("done");
      expect(h.pendingQueueCount()).toBe(0);
    }
  });

  it("orders context-menu paste + shortcut paste + Enter and drops modal-deferred PTY pastes cleanly (P5 §1)", async () => {
    const h = createPasteHarness();
    const ctxPaste = h.contextMenuPaste();
    const shortcut = h.shortcutPaste();
    await tick();
    expect(h.clipboardQueue).toHaveLength(2);

    // Shortcut fails early; Enter still waits behind context-menu paste.
    h.clipboardQueue[1]!.resolve("");
    expect(await shortcut).toBe(false);
    const enter = h.send("\r");
    await tick();
    expect(h.writes).toEqual([]);

    h.clipboardQueue[0]!.resolve("from context menu");
    expect(await ctxPaste).toBe(true);
    await enter;
    await tick();
    expect(h.writes).toEqual([
      { sessionId: "session-a", data: "\x1b[200~from context menu\x1b[201~" },
      { sessionId: "session-a", data: "\r" },
    ]);
    expect(h.pendingQueueCount()).toBe(0);

    // Opening modal composer mid-paste drops the pending PTY paste without leaking bytes or queue tails.
    const modalH = createPasteHarness();
    const pendingPaste = modalH.shortcutPaste();
    await tick();
    modalH.agentComposerOpen.value = true;
    modalH.clipboardQueue[0]!.resolve("should not leak to PTY");
    expect(await pendingPaste).toBe(false);
    await tick();
    expect(modalH.writes).toEqual([]);
    expect(modalH.pendingQueueCount()).toBe(0);
  });

  it("submits genuine Codex Up-arrow recalled prompts while staying idle on blank, placeholder, erased, slash, and exit recalls (P5 §2)", async () => {
    const writeTerm = (t: Terminal, s: string) => new Promise<void>((r) => t.write(s, r));
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      const h = createPasteHarness({ agentId: "codex", terminal: term });

      // 1. Blank/placeholder Up-arrow recall -> stays idle, zero phantom turn.
      await writeTerm(term, "› \x1b[2mAsk Codex to do anything\x1b[0m\r\n? for shortcuts\x1b[1;3H");
      await h.send("\x1b[A");
      await h.send("\r");
      expect(h.tracker.snapshot().status).toBe("idle");

      // 2. Genuine recalled prompt in live editable composer -> arms Working and finishes Done ONCE.
      await writeTerm(
        term,
        "\x1b[2J\x1b[H› First prompt\r\n• First answer\r\n─ Worked for 2s ─\r\n› Respond to this synthetic fixture prompt.\r\n? for shortcuts\x1b[4;44H",
      );
      await h.send("\x1b[A");
      expect(h.draftInput.value).toBe("");
      expect(h.getCursorState()?.opaque).toBe(true);
      await h.send("\r");
      expect(h.tracker.snapshot().status).toBe("working");
      expect(h.completeReply()).toBe("done");

      // 3. Recalled prompt erased back to blank -> stays idle.
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h.send("\x1b[A");
      await h.send("\r");
      expect(h.tracker.snapshot().status).toBe("idle");

      // 4. Recalled slash command -> routed to onSlashCommand (remains idle, not working).
      await writeTerm(term, "\x1b[2J\x1b[H› /help\r\n? for shortcuts\x1b[1;8H");
      await h.send("\x1b[A");
      await h.send("\r");
      expect(h.tracker.snapshot().status).toBe("idle");

      // 5. Recalled exit command -> does NOT arm Working and does NOT prematurely drop agent mode locally.
      await writeTerm(term, "\x1b[2J\x1b[H› /exit\r\n? for shortcuts\x1b[1;8H");
      await h.send("\x1b[A");
      await h.send("\r");
      expect(h.tracker.snapshot().status).toBe("idle");
      expect(h.activeAgentId.value).toBe("codex");
      expect(h.pendingQueueCount()).toBe(0);
    } finally {
      term.dispose();
    }
  });

  it("governs opaque standalone Enter from verified live composer while preserving fresh post-history echo lag, Ctrl+P opacity, and modal/non-opaque controls (P5 §2 refinement)", async () => {
    const writeTerm = (t: Terminal, s: string) => new Promise<void>((r) => t.write(s, r));
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      // 1. Stale ordinary shadow + Up/Ctrl+P recall + Backspace erase to blank -> stays idle (no phantom turn).
      const h1 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h1.send("ordinary older draft");
      await h1.send("\x1b[A");
      await h1.send("\x10");
      await h1.send("\x7f");
      expect(h1.getCursorState()?.opaque).toBe(true);
      await h1.send("\r");
      expect(h1.tracker.snapshot().status).toBe("idle");

      // 2. Ctrl+P ALONE (no Up) recalls and Backspace erases while stale ordinary shadow remains -> opaque=true, stays idle.
      const h2 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h2.send("ordinary older draft");
      await h2.send("\x10");
      await h2.send("\x7f");
      expect(h2.getCursorState()?.opaque).toBe(true);
      await h2.send("\r");
      expect(h2.tracker.snapshot().status).toBe("idle");

      // 3. Stale "/stale" slash shadow + Up/Ctrl+P recalls ordinary "x" -> routes as ordinary prompt (working), NOT slash.
      const h3 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› x\r\n? for shortcuts\x1b[1;4H");
      await h3.send("/stale");
      await h3.send("\x1b[A");
      await h3.send("\x10");
      await h3.send("\r");
      expect(h3.tracker.snapshot().status).toBe("working");
      expect(h3.completeReply()).toBe("done");

      // 4. Stale ordinary shadow + Up/Ctrl+P recalls "exit" -> stays idle AND preserves activeAgentId until process/hook confirms.
      const h4 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› exit\r\n? for shortcuts\x1b[1;7H");
      await h4.send("ordinary older draft");
      await h4.send("\x1b[A");
      await h4.send("\x10");
      await h4.send("\r");
      expect(h4.tracker.snapshot().status).toBe("idle");
      expect(h4.activeAgentId.value).toBe("codex");

      // 5. Stale ordinary shadow + Up recalls "/compact" -> routes to onSlashCommand (idle).
      const h5 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› /compact\r\n? for shortcuts\x1b[1;11H");
      await h5.send("ordinary older draft");
      await h5.send("\x1b[A");
      await h5.send("\r");
      expect(h5.tracker.snapshot().status).toBe("idle");

      // 6. Up on clean history + acknowledged fresh printable text with viewport echo delayed -> submits (working -> done).
      const h6 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h6.send("\x1b[A");
      await h6.send("new fresh printable");
      expect(h6.getCursorState()?.opaque).toBe(true);
      await h6.send("\r");
      expect(h6.tracker.snapshot().status).toBe("working");
      expect(h6.completeReply()).toBe("done");

      // 7. Up + fresh printable text then erased completely (or replaced by Ctrl+P) with blank viewport -> stays idle.
      const h7 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h7.send("\x1b[A");
      await h7.send("abc");
      await h7.send("\x7f\x7f\x7f");
      await h7.send("\r");
      expect(h7.tracker.snapshot().status).toBe("idle");

      await h7.send("\x1b[A");
      await h7.send("abc");
      await h7.send("\x10");
      await h7.send("\r");
      expect(h7.tracker.snapshot().status).toBe("idle");

      // 8. Non-opaque fresh printable text with delayed echo -> submits (working).
      const h8 = createPasteHarness({ agentId: "codex", terminal: term });
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h8.send("new ordinary printable");
      expect(h8.getCursorState()?.opaque).toBe(false);
      await h8.send("\r");
      expect(h8.tracker.snapshot().status).toBe("working");
      expect(h8.completeReply()).toBe("done");

      // 9. Unknown/unmounted editor: stale pre-Up text does NOT phantom-submit; post-Up fresh text and non-history Tab still submit.
      const hUnknown = createPasteHarness({ agentId: "codex", terminal: null });
      await hUnknown.send("stale before up");
      await hUnknown.send("\x1b[A");
      await hUnknown.send("\r");
      expect(hUnknown.tracker.snapshot().status).toBe("idle");

      await hUnknown.send("\x1b[A");
      await hUnknown.send("fresh after up");
      await hUnknown.send("\r");
      expect(hUnknown.tracker.snapshot().status).toBe("working");
      expect(hUnknown.completeReply()).toBe("done");

      const hUnknownTab = createPasteHarness({ agentId: "codex", terminal: null });
      await hUnknownTab.send("typed");
      await hUnknownTab.send("\t");
      await hUnknownTab.send("\r");
      expect(hUnknownTab.tracker.snapshot().status).toBe("working");
      expect(hUnknownTab.completeReply()).toBe("done");

      // 10. Modal needs_approval Enter during an active turn after opaque Up still routes to wait_response -> working.
      const hModal = createPasteHarness({ agentId: "codex", terminal: term });
      hModal.tracker.onRealSubmit("keyboard");
      hModal.tracker.onScreenSnapshot({
        lines: ["Do you want to run this command?", "❯ 1. Yes", "  2. No", "↑/↓ to navigate · enter to select"],
        rows: 24,
        cols: 100,
        baseY: 0,
        cursorX: 0,
        cursorY: 3,
        bufferType: "normal",
      });
      expect(hModal.tracker.snapshot().status).toBe("needs_approval");
      await hModal.send("\x1b[A");
      await hModal.send("\r");
      expect(hModal.tracker.snapshot().status).toBe("working");
      expect(hModal.pendingQueueCount()).toBe(0);
    } finally {
      term.dispose();
    }
  });

  it("serializes appendToPrompt and acceptSuggestion with synchronized cursor, EOL augmentation, rejection, and stale-generation safety (P5 §6)", async () => {
    // 1. appendToPrompt keeps cursor at EOL so shell exit-marker augmentation still arms on Enter.
    const h1 = createPasteHarness({ agentId: null });
    await h1.send("codex");
    expect(await h1.appendToPrompt("src/app.ts")).toBe(true);
    expect(h1.draftInput.value).toBe("codex src/app.ts");
    expect(h1.getCursorState()?.cursor).toBe("codex src/app.ts".length);
    await h1.send("\r");
    expect(h1.shellRecords).toHaveLength(1);
    expect(h1.shellRecords[0]!.command).toBe("codex src/app.ts");
    expect(h1.shellRecords[0]!.armedAgentId).toBe("codex");
    expect(h1.pendingQueueCount()).toBe(0);

    // 2. Adding a provider via appendToPrompt then erasing every character leaves empty draft (no phantom activation).
    const h2 = createPasteHarness({ agentId: null });
    expect(await h2.appendToPrompt("claude")).toBe(true);
    expect(h2.getCursorState()?.cursor).toBe(6);
    await h2.send("\x7f\x7f\x7f\x7f\x7f\x7f");
    expect(h2.draftInput.value).toBe("");
    await h2.send("\r");
    expect(h2.shellRecords[0]!.command).toBe("");
    expect(h2.shellRecords[0]!.detectedAgentId).toBeNull();

    // 3. Mid-line caret append inserts at the actual caret instead of appending to the wrong spot.
    const h3 = createPasteHarness({ agentId: null });
    await h3.send("cat foo");
    await h3.send("\x1b[D\x1b[D\x1b[D");
    expect(await h3.appendToPrompt("src/a.ts")).toBe(true);
    expect(h3.draftInput.value).toBe("cat src/a.tsfoo");
    expect(h3.getCursorState()?.cursor).toBe("cat src/a.ts".length);

    // 4. acceptSuggestion + compound typed suffix + Enter preserves exact argument order and hasInitialPromptArg=false.
    const h4 = createPasteHarness({ agentId: null });
    await h4.send("cod");
    h4.suggestion.value = "codex resume";
    expect(await h4.acceptSuggestion()).toBe(true);
    expect(h4.draftInput.value).toBe("codex resume");
    expect(h4.getCursorState()?.cursor).toBe("codex resume".length);
    await h4.send(" sess-123\r");
    expect(h4.shellRecords[0]).toMatchObject({
      command: "codex resume sess-123",
      detectedAgentId: "codex",
      hasInitialPromptArg: false,
    });
    // Empty suggestion is a safe no-op.
    h4.suggestion.value = null;
    expect(await h4.acceptSuggestion()).toBe(false);

    // 5. Pending keyboard write orders before appendToPrompt, rejected write leaves draft clean, and stale generation drops ACK.
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const h5 = createPasteHarness({
      agentId: null,
      writeImpl: async () => {
        const g = deferred<void>();
        gates.push(g);
        await g.promise;
      },
    });
    const k1 = h5.send("A");
    const k2 = h5.send("B");
    const pAppend = h5.appendToPrompt("path.ts");
    await tick();
    expect(gates).toHaveLength(1);
    gates[0]!.resolve();
    await tick();
    expect(gates).toHaveLength(2);
    gates[1]!.resolve();
    await tick();
    expect(gates).toHaveLength(3);
    gates[2]!.resolve();
    await Promise.all([k1, k2, pAppend]);
    expect(h5.writes.map((w) => w.data)).toEqual(["A", "B", " path.ts"]);
    expect(h5.draftInput.value).toBe("AB path.ts");

    // Rejected append leaves draft unchanged; stale generation drops delayed ACK without touching new generation.
    const failAppend = h5.appendToPrompt("fail.ts");
    await tick();
    gates[3]!.reject(new Error("pty write failed"));
    expect(await failAppend).toBe(false);
    expect(h5.draftInput.value).toBe("AB path.ts");

    const staleAppend = h5.appendToPrompt("old.ts");
    await tick();
    h5.retireToSession("session-b", 11);
    h5.draftInput.value = "z";
    gates[4]!.resolve();
    expect(await staleAppend).toBe(false);
    expect(h5.draftInput.value).toBe("z");
    await tick();
    expect(h5.pendingQueueCount()).toBe(0);
  });

  it("serializes submitFromAgentComposer, sendAgentPrompt, and runProgrammaticCommand behind pending input with zero queue leaks (P5 §6)", async () => {
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    // Pending clipboard paste commits before sendAgentPrompt inspects pendingInput, so sendAgentPrompt refuses to clobber user draft.
    const h1 = createPasteHarness({ agentId: "codex", sourceControlTarget: target });
    const paste = h1.shortcutPaste();
    await tick();
    const reviewSend = h1.sendAgentPrompt("review diff", target);
    await tick();
    h1.clipboardQueue[0]!.resolve("typed user draft");
    expect(await paste).toBe(true);
    await expect(reviewSend).rejects.toThrow(/draft|input/i);
    expect(h1.draftInput.value).toBe("typed user draft");
    await tick();
    expect(h1.pendingQueueCount()).toBe(0);

    // Policy delta (P11 §3 & §5): on an active agent with an unknown/unmounted screen
    // (`terminal: null`) or occupied predecessor draft (`"x"`), programmatic history and Composer
    // submits hold without writing or clobbering `"x"`, while still releasing the queue cleanly.
    const unknownGates: Array<ReturnType<typeof deferred<void>>> = [];
    const hUnknownPolicy = createPasteHarness({
      agentId: "codex",
      terminal: null,
      writeImpl: async () => {
        const g = deferred<void>();
        unknownGates.push(g);
        await g.promise;
      },
    });
    const firstKey = hUnknownPolicy.send("x");
    const progHeld = hUnknownPolicy.runProgrammaticCommand("run programmatic prompt", "history");
    const composerHeld = hUnknownPolicy
      .submitFromAgentComposer("composer prompt")
      .then(() => null, (err) => err as Error);
    await tick();
    expect(unknownGates).toHaveLength(1);
    unknownGates[0]!.resolve();
    await firstKey;
    expect(await progHeld).toBe(false);
    const composerErr = await composerHeld;
    expect(composerErr).toBeInstanceOf(Error);
    expect(composerErr?.message).toMatch(/Finish the current terminal input/i);
    expect(hUnknownPolicy.writes.map((w) => w.data)).toEqual(["x"]);
    expect(hUnknownPolicy.draftInput.value).toBe("x");
    await tick();
    expect(hUnknownPolicy.pendingQueueCount()).toBe(0);

    // Paired editable-field positive: with a confirmed empty live xterm composer,
    // runProgrammaticCommand and submitFromAgentComposer each serialize behind pending writes and
    // release cleanly with zero queue leaks (while a queued predecessor mutation ahead of Composer
    // holds Composer cleanly).
    const writeTerm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));
    const readyTerm = new Terminal({ allowProposedApi: true, cols: 100, rows: 12 });
    try {
      await writeTerm(readyTerm, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      const gates: Array<ReturnType<typeof deferred<void>>> = [];
      const h2 = createPasteHarness({
        agentId: "codex",
        terminal: readyTerm,
        writeImpl: async (_sid, data) => {
          const g = deferred<void>();
          gates.push(g);
          await g.promise;
          if (data === "\x1b[200~composer prompt\x1b[201~") {
            await writeTerm(readyTerm, "\x1b[2J\x1b[H› composer prompt\r\n? for shortcuts\x1b[1;18H");
          }
        },
      });
      const submittedKey = h2.send("x\r");
      const prog = h2.runProgrammaticCommand("run programmatic prompt", "history");
      await tick();
      expect(gates).toHaveLength(1);
      gates[0]!.resolve();
      await tick();
      expect(gates).toHaveLength(2);
      gates[1]!.resolve();
      await submittedKey;
      expect(await prog).toBe(true);

      const composer = h2.submitFromAgentComposer("composer prompt");
      await tick();
      for (let i = 0; i < 20 && h2.writes.length < 4; i += 1) {
        for (let gIdx = 2; gIdx < gates.length; gIdx += 1) {
          gates[gIdx]!.resolve();
        }
        await tick();
      }
      await composer;
      await tick();
      expect(h2.writes[0]!.data).toBe("x\r");
      expect(h2.writes[1]!.data).toBe("run programmatic prompt\r");
      expect(h2.writes[2]!.data).toBe("\x1b[200~composer prompt\x1b[201~");
      expect(h2.writes[3]!.data).toBe("\r");
      expect(h2.pendingQueueCount()).toBe(0);
    } finally {
      readyTerm.dispose();
    }
  });

  it("orders pre-bind clipboard, pending bootstrap flush, and post-bind producers across null -> first sessionId bind while dropping retired/replaced ops (P6 §2)", async () => {
    // 1. Pre-bind shortcut paste -> same-generation first bind -> quick Enter emits exact order [paste, "\r"].
    const h1 = createPasteHarness({ agentId: null });
    h1.localSessionId.value = null;
    const paste1 = h1.shortcutPaste();
    await tick();
    h1.localSessionId.value = "session-b";
    const enter1 = h1.send("\r");
    await tick();
    expect(h1.writes).toEqual([]);
    h1.clipboardQueue[0]!.resolve("ordinary fixture text");
    expect(await paste1).toBe(true);
    await enter1;
    expect(h1.writes).toEqual([
      { sessionId: "session-b", data: "ordinary fixture text" },
      { sessionId: "session-b", data: "\r" },
    ]);
    expect(h1.shellRecords.map((r) => r.command)).toEqual(["ordinary fixture text"]);
    expect(h1.draftInput.value).toBe("");
    await tick();
    expect(h1.pendingQueueCount()).toBe(0);

    // 2. Empty and rejected pre-bind pastes release tail so post-bind appendToPrompt & Enter proceed cleanly.
    const h2 = createPasteHarness({ agentId: null });
    h2.localSessionId.value = null;
    const emptyPaste = h2.shortcutPaste();
    await tick();
    h2.localSessionId.value = "session-b";
    const appendAfterEmpty = h2.appendToPrompt("README.md");
    await tick();
    expect(h2.writes).toEqual([]);
    h2.clipboardQueue[0]!.resolve("");
    expect(await emptyPaste).toBe(false);
    expect(await appendAfterEmpty).toBe(true);
    expect(h2.writes).toEqual([{ sessionId: "session-b", data: "README.md" }]);

    const rejectedPaste = h2.shortcutPaste();
    await tick();
    const enterAfterReject = h2.send("\r");
    await tick();
    h2.clipboardQueue[1]!.reject(new Error("clipboard denied"));
    expect(await rejectedPaste).toBe(false);
    await enterAfterReject;
    expect(h2.writes.map((w) => w.data)).toEqual(["README.md", "\r"]);
    await tick();
    expect(h2.pendingQueueCount()).toBe(0);

    // 3. Pending bootstrap input flushes ahead of post-bind input; failed bootstrap write blocks overtaking.
    const flushGates: Array<ReturnType<typeof deferred<void>>> = [];
    let failNextWrite = false;
    const h3 = createPasteHarness({
      agentId: null,
      writeImpl: async () => {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("bootstrap write failed");
        }
        const g = deferred<void>();
        flushGates.push(g);
        await g.promise;
      },
    });
    h3.localSessionId.value = "session-b";
    h3.pendingBootstrapInput.push({ payload: "boot-cmd", generation: 10 });
    const postBindKey = h3.send("\r");
    await tick();
    expect(flushGates).toHaveLength(1);
    flushGates[0]!.resolve();
    await tick();
    expect(flushGates).toHaveLength(2);
    flushGates[1]!.resolve();
    await postBindKey;
    expect(h3.writes.map((w) => w.data)).toEqual(["boot-cmd", "\r"]);

    // Failed flush leaves queued bootstrap item intact and prevents later Enter from overtaking it.
    h3.pendingBootstrapInput.push({ payload: "failed-boot", generation: 10 });
    failNextWrite = true;
    await h3.send("\r");
    expect(h3.pendingBootstrapInput.map((x) => x.payload)).toEqual(["failed-boot"]);
    expect(h3.writes.map((w) => w.data)).toEqual(["boot-cmd", "\r"]);

    // 4. Genuine retired generation drops pre-bind paste safely without pinning replacement generation.
    const h4 = createPasteHarness({ agentId: null });
    h4.localSessionId.value = null;
    const stalePaste = h4.shortcutPaste();
    await tick();
    h4.retireToSession("session-replacement", 11);
    await h4.send("ok\r");
    expect(h4.writes).toEqual([{ sessionId: "session-replacement", data: "ok\r" }]);
    h4.clipboardQueue[0]!.resolve("stale text");
    expect(await stalePaste).toBe(false);
    expect(h4.writes).toEqual([{ sessionId: "session-replacement", data: "ok\r" }]);
    await tick();
    expect(h4.pendingQueueCount()).toBe(0);
  });

  it("uses authoritative post-queue editor state for Source Control sendAgentPrompt, allows own echo before Enter, and guards occupied/picker/unknown/retired/partial writes (P6 §4)", async () => {
    const writeTerm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    // 1. Opaque erased recall (stale shadow "older draf", live xterm composer confirmed empty) sends paste + CR even when write 1 echoes back into xterm.
    const term1 = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      await writeTerm(term1, "› \r\n? for shortcuts\x1b[1;3H");
      const h1 = createPasteHarness({
        agentId: "codex",
        terminal: term1,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            const payload = data.replace(/\x1b\[20[01]~/g, "");
            await writeTerm(term1, `\x1b[2J\x1b[H› ${payload}\r\n? for shortcuts\x1b[1;${3 + payload.length}H`);
          }
        },
      });
      await h1.send("older draft");
      await h1.send("\x1b[A");
      await h1.send("\x10");
      await h1.send("\x7f");
      expect(h1.draftInput.value).toBe("older draf");
      expect(h1.getCursorState()?.opaque).toBe(true);

      await h1.sendAgentPrompt("Review fixture diff", target);
      expect(h1.writes.slice(-2)).toEqual([
        { sessionId: "session-a", data: "\x1b[200~Review fixture diff\x1b[201~" },
        { sessionId: "session-a", data: "\r" },
      ]);
      expect(h1.draftInput.value).toBe("");
      expect(h1.tracker.snapshot().status).toBe("working");

      // 2. Opaque occupied recall ("1. List services" on xterm with empty shadow) is refused with 0 writes.
      await writeTerm(term1, "\x1b[2J\x1b[H› 1. List services\r\n? for shortcuts\x1b[1;19H");
      await h1.send("\x1b[A");
      const beforeOccupied = h1.writes.length;
      await expect(h1.sendAgentPrompt("Should not merge", target)).rejects.toThrow(/Finish the current terminal input/i);
      expect(h1.writes.length).toBe(beforeOccupied);

      // 3. Opaque fresh post-opaque typing with delayed echo (xterm still empty) is refused with 0 writes.
      await writeTerm(term1, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await h1.send("\x1b[A");
      await h1.send("fresh unflushed");
      const beforeFresh = h1.writes.length;
      await expect(h1.sendAgentPrompt("Should not clobber fresh", target)).rejects.toThrow(/Finish the current terminal input/i);
      expect(h1.writes.length).toBe(beforeFresh);

      // 4. Actual picker / approval modal on screen refuses even when non-opaque draft is empty.
      await writeTerm(
        term1,
        "\x1b[2J\x1b[H› 1. Yes, allow once\r\n  2. No\r\n↑/↓ to navigate · enter to select\x1b[1;21H",
      );
      const hPicker = createPasteHarness({
        agentId: "codex",
        terminal: term1,
        sourceControlTarget: target,
      });
      await expect(hPicker.sendAgentPrompt("Should not hit picker", target)).rejects.toThrow(/Finish the current terminal input/i);
      expect(hPicker.writes).toEqual([]);

      // 5. Unknown/unrecognized opaque editor (scrolled old transcript or missing terminal) refuses conservatively.
      await writeTerm(term1, "\x1b[2J\x1b[H› Old prompt\r\n• Old reply\r\n› \r\n? for shortcuts\x1b[1;13H");
      const hUnknown = createPasteHarness({
        agentId: "codex",
        terminal: term1,
        sourceControlTarget: target,
      });
      await hUnknown.send("\x1b[A");
      const beforeUnknown = hUnknown.writes.length;
      await expect(hUnknown.sendAgentPrompt("Should not hit unknown", target)).rejects.toThrow(/Finish the current terminal input/i);
      expect(hUnknown.writes.length).toBe(beforeUnknown);

      // 6. Unflushed pending bootstrap input refuses without writing.
      const hUnflushed = createPasteHarness({
        agentId: "codex",
        terminal: null,
        sourceControlTarget: target,
        writeImpl: async () => {
          throw new Error("flush failed");
        },
      });
      hUnflushed.pendingBootstrapInput.push({ payload: "typed before bind", generation: 10 });
      await expect(hUnflushed.sendAgentPrompt("Should not bypass unflushed", target)).rejects.toThrow(
        /Finish the current terminal input/i,
      );
      expect(hUnflushed.writes).toEqual([]);

      // 7. Retired session/generation or manual edit between paste and Enter preserves partial-write retry warning and lock release.
      let detectCount = 0;
      const hPartial = createPasteHarness({
        agentId: "codex",
        terminal: term1,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(term1, "\x1b[2J\x1b[H› Partial check\r\n? for shortcuts\x1b[1;16H");
          }
        },
        detectImpl: async () => {
          detectCount += 1;
          if (detectCount === 2) {
            hPartial.retireToSession("session-replaced", 11);
          }
          return "codex";
        },
      });
      await writeTerm(term1, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await expect(hPartial.sendAgentPrompt("Partial check", target)).rejects.toThrow(
        /Input may already be present or sent/i,
      );
      expect(hPartial.writes).toEqual([
        { sessionId: "session-a", data: "\x1b[200~Partial check\x1b[201~" },
      ]);

      // Rejected first write never retries and releases the lock.
      await writeTerm(term1, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      const hFailWrite = createPasteHarness({
        agentId: "codex",
        terminal: term1,
        sourceControlTarget: target,
        writeImpl: async () => {
          throw new Error("IPC disconnected");
        },
      });
      await expect(hFailWrite.sendAgentPrompt("Rejected write", target)).rejects.toThrow(
        /Inspect that terminal before retrying/i,
      );
      expect(getAgentComposerDraft("pane-test").sending).toBe(false);
    } finally {
      term1.dispose();
    }
  });

  it("inspects live terminal wait widgets before every sendAgentPrompt physical write including final Enter while allowing ordinary/numbered own echo and temporary unknown redraws (P8 §2)", async () => {
    const writeTerm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const languageChooser =
      "\x1b[2J\x1b[HQuestion 1/1 Select an option:\r\n❯ 1. English\r\n  2. Danish\r\n↑/↓ to navigate · Enter to select\x1b[2;3H";
    const footerlessChooser =
      "\x1b[2J\x1b[HSelect an option:\r\n❯ 1. English\r\n  2. Danish\x1b[2;13H";
    const boxedFooterlessChooser =
      "\x1b[2J\x1b[H╭────────────────────────╮\r\n│ Select an option:      │\r\n│ ❯ 1. English           │\r\n│   2. Danish            │\r\n╰────────────────────────╯\x1b[3;15H";
    const inertApprovalFixture =
      "\x1b[2J\x1b[HPermission required for synthetic fixture action\r\n❯ 1. Yes\r\n  2. No\r\n↑/↓ to navigate · Enter to select\x1b[2;3H";

    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      // 1. Benign language chooser BEFORE send -> 0 writes, clean refusal.
      await writeTerm(term, languageChooser);
      const hBefore = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
      });
      await expect(hBefore.sendAgentPrompt("Review public fixture", target)).rejects.toThrow(
        /Could not send to the agent\. Finish the current terminal input/i,
      );
      expect(hBefore.writes).toEqual([]);
      expect(getAgentComposerDraft("pane-test").sending).toBe(false);

      // 2. Deferred live widgets arriving BETWEEN Write 1 and Write 2 (\r) before the 80ms coalescer
      //    publishes tracker state (tracker stays "working"): MUST block Write 2 at 1 write with partial-write error!
      for (const [label, widgetFrame] of [
        ["deferred language chooser", languageChooser],
        ["deferred footerless chooser", footerlessChooser],
        ["deferred boxed footerless chooser", boxedFooterlessChooser],
        ["deferred inert approval fixture", inertApprovalFixture],
      ] as const) {
        await writeTerm(term, readyScreen);
        const hMid = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              await writeTerm(term, widgetFrame);
              hMid.tracker.onParsedOutput();
            }
          },
        });
        hMid.tracker.onRealSubmit("keyboard");
        expect(hMid.tracker.snapshot().status).toBe("working");
        await expect(hMid.sendAgentPrompt("Review public fixture", target), label).rejects.toThrow(
          /Input may already be present or sent\. Inspect that terminal before retrying\./i,
        );
        expect(hMid.writes, label).toEqual([
          { sessionId: "session-a", data: "\x1b[200~Review public fixture\x1b[201~" },
        ]);
        expect(hMid.tracker.snapshot().status, `${label} tracker still uncoalesced`).toBe("working");
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
        expect(hMid.pendingQueueCount()).toBe(0);
      }

      // 3. Positive controls: ordinary echo, numbered own echo (even adjacent preceding assistant list),
      //    delayed post-ACK Codex echo, and non-Codex lagging echo on an unchanged ready field all allow Write 2 (\r).
      for (const [label, agentId, promptText, postWrite1Frame, delayMs] of [
        [
          "ordinary echo",
          "codex",
          "Review public fixture",
          "\x1b[2J\x1b[H› Review public fixture\r\n? for shortcuts\x1b[1;24H",
          0,
        ],
        [
          "numbered own echo without shortcuts",
          "codex",
          "1. Review fixture",
          "\x1b[2J\x1b[H› 1. Review fixture\r\n  gpt-5-codex · ~\\workspace\x1b[1;20H",
          0,
        ],
        [
          "numbered own echo adjacent preceding assistant list",
          "codex",
          "2. Review fixture",
          "\x1b[2J\x1b[H• Next steps:\r\n  1. List services\r\n› 2. Review fixture\r\n  gpt-5-codex · ~\\workspace\x1b[3;20H",
          0,
        ],
        [
          "delayed post-ACK Codex echo",
          "codex",
          "Review public fixture",
          "\x1b[2J\x1b[H› Review public fixture\r\n? for shortcuts\x1b[1;24H",
          25,
        ],
        [
          "lagging normal echo on unchanged ready field (non-Codex Claude)",
          "claude",
          "Review public fixture",
          readyScreen,
          0,
        ],
      ] as const) {
        const caseTarget: SourceControlAgentTarget = { ...target, agentId };
        await writeTerm(term, readyScreen);
        const hOk = createPasteHarness({
          agentId,
          terminal: term,
          sourceControlTarget: caseTarget,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              if (delayMs > 0) {
                setTimeout(() => {
                  void writeTerm(term, postWrite1Frame);
                }, delayMs);
              } else {
                await writeTerm(term, postWrite1Frame);
              }
            }
          },
        });
        await hOk.sendAgentPrompt(promptText, caseTarget);
        expect(hOk.writes, label).toEqual([
          { sessionId: "session-a", data: `\x1b[200~${promptText}\x1b[201~` },
          { sessionId: "session-a", data: "\r" },
        ]);
        expect(hOk.tracker.snapshot().status, label).toBe("working");
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
      }

      // Policy delta (P13 Root H): when Codex never echoes the bracketed-paste payload into the
      // visible input field (field remains empty through the observation window), hold Write 2 (\r)
      // instead of sending Enter onto an empty prompt and falsely marking Working.
      {
        await writeTerm(term, readyScreen);
        const hCodexNoEcho = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
        });
        await expect(
          hCodexNoEcho.sendAgentPrompt("Review public fixture", target),
        ).rejects.toThrow(/Input may already be present or sent/i);
        expect(hCodexNoEcho.writes).toEqual([
          { sessionId: "session-a", data: "\x1b[200~Review public fixture\x1b[201~" },
        ]);
        expect(hCodexNoEcho.tracker.snapshot().status).not.toBe("working");
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
        expect(hCodexNoEcho.pendingQueueCount()).toBe(0);
      }

      // Policy delta (P11 §3 & §5): a cleared/unknown screen after Write 1 (formerly permitted
      // under P8 §2) now holds Write 2 (\r) because prior payload acknowledgment never authorizes
      // Enter onto an unverified surface.
      {
        await writeTerm(term, readyScreen);
        const hUnknownAfterWrite1 = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              await writeTerm(term, "\x1b[2J\x1b[H");
            }
          },
        });
        await expect(
          hUnknownAfterWrite1.sendAgentPrompt("Review public fixture", target),
        ).rejects.toThrow(/Input may already be present or sent/i);
        expect(hUnknownAfterWrite1.writes).toEqual([
          { sessionId: "session-a", data: "\x1b[200~Review public fixture\x1b[201~" },
        ]);
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
        expect(hUnknownAfterWrite1.pendingQueueCount()).toBe(0);
      }

      // 4. Chooser appearing AFTER a completed send blocks any follow-up send at 0 writes
      //    even before the coalescer updates tracker state.
      await writeTerm(term, readyScreen);
      const hAfter = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(term, "\x1b[2J\x1b[H› First send\r\n? for shortcuts\x1b[1;13H");
          } else if (data === "\r") {
            await writeTerm(term, languageChooser);
          }
        },
      });
      await hAfter.sendAgentPrompt("First send", target);
      expect(hAfter.writes).toHaveLength(2);
      expect(hAfter.tracker.snapshot().status).toBe("working");
      await expect(hAfter.sendAgentPrompt("Second send", target)).rejects.toThrow(
        /Could not send to the agent\. Finish the current terminal input/i,
      );
      expect(hAfter.writes).toHaveLength(2);
      expect(getAgentComposerDraft("pane-test").sending).toBe(false);
      expect(hAfter.pendingQueueCount()).toBe(0);
    } finally {
      term.dispose();
    }
  });

  it("allows multiline fenced Source Control own echoes quoting dialog/counter copy while blocking tall 14–20 and clipped-header choosers before every write (P9 R6-02 & R6-03)", async () => {
    const writeTerm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const passiveFooter = "  gpt-5-codex · ~\\workspace";

    const term = new Terminal({ allowProposedApi: true, cols: 120, rows: 30 });
    try {
      // 1. Multiline fenced Source Control own echo quoting counter, dialog copy, and instructional menu completes (2 writes).
      for (const [label, bodyLines] of [
        ["quoted counter", ['Fix the "Question 1/1" label.']],
        ["quoted theme dialog", ['Review "Do you want to use this theme? Enter to confirm"']],
        [
          "quoted instructional menu",
          ["Select an option:", "1. English", "2. Danish", "↑/↓ to navigate · Enter to select"],
        ],
      ] as const) {
        const prompt = [
          "Review feedback for repository:",
          "```",
          "/public/repo",
          "```",
          "Comment:",
          "```",
          ...bodyLines,
          "```",
        ].join("\n");
        const echoedLines = prompt.split("\n").map((line, idx) => `${idx === 0 ? "› " : "  "}${line}`);
        const echoedFrame = `\x1b[2J\x1b[H${[...echoedLines, passiveFooter].join("\r\n")}\x1b[${echoedLines.length};${echoedLines[echoedLines.length - 1]!.length + 1}H`;

        await writeTerm(term, readyScreen);
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              await writeTerm(term, echoedFrame);
              h.tracker.onParsedOutput();
            }
          },
        });
        await h.sendAgentPrompt(prompt, target);
        expect(h.writes.map((w) => (w.data === "\r" ? "Enter" : "payload")), label).toEqual([
          "payload",
          "Enter",
        ]);
        expect(h.tracker.snapshot().status, label).toBe("working");
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
      }

      // 2. Tall 14- and 20-option footerless choosers block both before Write 1 (0 writes) and between Write 1 & Write 2 (1 write).
      const renderMenu = (n: number, selected: number) =>
        `\x1b[2J\x1b[H${[
          "Select an option:",
          ...Array.from({ length: n }, (_, i) => `${i + 1 === selected ? "❯ " : "  "}${i + 1}. Language ${i + 1}`),
        ].join("\r\n")}\x1b[${selected + 1};12H`;

      for (const n of [14, 20]) {
        await writeTerm(term, renderMenu(n, n));
        const hBefore = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
        });
        await expect(hBefore.sendAgentPrompt("Review fixture", target), `${n} before`).rejects.toThrow(
          /Could not send to the agent\. Finish the current terminal input/i,
        );
        expect(hBefore.writes, `${n} before`).toEqual([]);

        await writeTerm(term, readyScreen);
        const hBetween = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              await writeTerm(term, renderMenu(n, 1));
              hBetween.tracker.onParsedOutput();
            }
          },
        });
        await expect(hBetween.sendAgentPrompt("Review fixture", target), `${n} between`).rejects.toThrow(
          /Input may already be present or sent\./i,
        );
        expect(hBetween.writes, `${n} between`).toHaveLength(1);
        expect(getAgentComposerDraft("pane-test").sending).toBe(false);
      }
    } finally {
      term.dispose();
    }

    // 3. Clipped-header tall chooser (`baseY > 0`, 20 options in 16-row viewport, selected last)
    //    refuses automated Send both before Write 1 (0 writes) and between Write 1 & Write 2 (1 write).
    const termClipped = new Terminal({ allowProposedApi: true, cols: 100, rows: 16, scrollback: 50 });
    try {
      const clipped20 = [
        "Select an option:",
        ...Array.from({ length: 20 }, (_, i) => `${i + 1 === 20 ? "❯ " : "  "}${i + 1}. Language ${i + 1}`),
      ].join("\r\n");

      await writeTerm(termClipped, `${clipped20}\x1b[16;14H`);
      const hBeforeClip = createPasteHarness({
        agentId: "codex",
        terminal: termClipped,
        sourceControlTarget: target,
      });
      await expect(hBeforeClip.sendAgentPrompt("Review fixture", target)).rejects.toThrow(
        /Could not send to the agent\. Finish the current terminal input/i,
      );
      expect(hBeforeClip.writes).toEqual([]);

      await writeTerm(termClipped, readyScreen);
      const hMidClip = createPasteHarness({
        agentId: "codex",
        terminal: termClipped,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(termClipped, `\x1b[2J\x1b[H${clipped20}\x1b[16;14H`);
            hMidClip.tracker.onParsedOutput();
          }
        },
      });
      await expect(hMidClip.sendAgentPrompt("Review fixture", target)).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hMidClip.writes).toHaveLength(1);
      expect(getAgentComposerDraft("pane-test").sending).toBe(false);
    } finally {
      termClipped.dispose();
    }
  });

  it("shares one fresh rendered snapshot per physical write, elides concealed headings, and distinguishes top-clipped from visible-leading-blank screens (P9 clarification)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";

    // 1. Concealed fg===bg heading echoed above own numbered prompt between Write 1 & Write 2
    //    must be elided consistently so Send completes both writes; a visible heading recomputed
    //    fresh before Write 2 vetoes Enter at 1 write.
    const term = new Terminal({ allowProposedApi: true, cols: 120, rows: 20 });
    try {
      await writeTerm(term, readyScreen);
      const hConcealed = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(
              term,
              "\x1b[2J\x1b[H\x1b[30;40mSelect an option:\x1b[0m\r\n› 1. Review fixture\r\n  2. Follow-up\r\n  gpt-5-codex · ~\\workspace\x1b[2;20H",
            );
            hConcealed.tracker.onParsedOutput();
          }
        },
      });
      await hConcealed.sendAgentPrompt("1. Review fixture\n2. Follow-up", target);
      expect(hConcealed.writes.map((w) => (w.data === "\r" ? "Enter" : "payload"))).toEqual([
        "payload",
        "Enter",
      ]);
      expect(hConcealed.tracker.snapshot().status).toBe("working");

      await writeTerm(term, readyScreen);
      const hFreshVisible = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(
              term,
              "\x1b[2J\x1b[HSelect an option:\r\n❯ 1. Language 1\r\n  2. Language 2\x1b[2;14H",
            );
            hFreshVisible.tracker.onParsedOutput();
          }
        },
      });
      await expect(hFreshVisible.sendAgentPrompt("Review fixture", target)).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hFreshVisible.writes).toHaveLength(1);
    } finally {
      term.dispose();
    }

    // 2. Paired visible-leading-blank vs top-clipped scrolled viewport: keyboard Enter after
    //    history recall remains unaffected on both, while visible leading blank never triggers
    //    a false clipped-menu veto when the prompt is empty or echoed cleanly.
    const termBlank = new Terminal({ allowProposedApi: true, cols: 100, rows: 10, scrollback: 50 });
    try {
      const filler = Array.from({ length: 12 }, (_, i) => `old ${i}`).join("\r\n");
      await writeTerm(
        termBlank,
        `${filler}\x1b[2J\x1b[H\r\n  5. Language 5\r\n  6. Language 6\r\n❯ 7. Language 7\x1b[4;14H`,
      );
      expect(termBlank.buffer.active.baseY).toBeGreaterThan(0);

      const hKeyboard = createPasteHarness({ agentId: "codex", terminal: termBlank });
      await hKeyboard.send("\x1b[A");
      await hKeyboard.send("\r");
      expect(hKeyboard.tracker.snapshot().status).toBe("working");
    } finally {
      termBlank.dispose();
    }
  });

  it("guards AgentComposer, History programmatic command, and Source Control sends across ConPTY-wrapped/top-clipped modals, free-text intent, and queue-wait agent changes (P10 §1-4)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const wrappedLangScreen = `\x1b[2J\x1b[HSelect a language:\r\n${"› 1. English".padEnd(119, " ")}  2. Danish\r\n  Press enter to confirm`;
    const freeTextEmptyScreen =
      "\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› \r\nEnter to submit · Esc to cancel\x1b[2;3H";
    const freeTextEchoedScreen =
      "\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› Danish\r\nEnter to submit · Esc to cancel\x1b[2;9H";
    const differentFreeTextScreen =
      "\x1b[2J\x1b[HQuestion 2/2: Enter your fallback\r\n› \r\nEnter to submit · Esc to cancel\x1b[2;3H";

    const term = new Terminal({ allowProposedApi: true, cols: 119, rows: 14, scrollback: 50 });
    try {
      // 1. AgentComposer blocked BEFORE Write 1 on live ConPTY-wrapped language modal (0 writes).
      await writeTerm(term, wrappedLangScreen);
      const hCompLive = createPasteHarness({ agentId: "codex", terminal: term });
      await expect(hCompLive.submitFromAgentComposer("Review localization")).rejects.toThrow(
        /Could not send to the agent\./i,
      );
      expect(hCompLive.writes).toEqual([]);

      // 2. AgentComposer blocked BETWEEN Write 1 & Write 2 when wrapped modal arrives (1 write, no Enter).
      await writeTerm(term, readyScreen);
      const hCompBetween = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(term, wrappedLangScreen);
          }
        },
      });
      await expect(hCompBetween.submitFromAgentComposer("Review localization")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hCompBetween.writes.map((w) => w.data)).toEqual([
        "\x1b[200~Review localization\x1b[201~",
      ]);

      // 3. AgentComposer answers a visible standalone mid-turn free-text question (invariant fingerprint across echo).
      await writeTerm(term, freeTextEmptyScreen);
      const hFreeText = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(term, freeTextEchoedScreen);
          }
        },
      });
      hFreeText.tracker.onRealSubmit("keyboard");
      hFreeText.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      expect(hFreeText.tracker.snapshot().status).toBe("needs_input");
      await hFreeText.submitFromAgentComposer("Danish");
      expect(hFreeText.writes.map((w) => w.data)).toEqual([
        "\x1b[200~Danish\x1b[201~",
        "\r",
      ]);
      expect(hFreeText.tracker.snapshot().status).toBe("working");

      // 4. Free-text question replaced by a DIFFERENT question between Write 1 & Write 2 vetoes Enter.
      await writeTerm(term, freeTextEmptyScreen);
      const hReplacedQ = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await writeTerm(term, differentFreeTextScreen);
          }
        },
      });
      await expect(hReplacedQ.submitFromAgentComposer("Danish")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hReplacedQ.writes.map((w) => w.data)).toEqual(["\x1b[200~Danish\x1b[201~"]);

      // 5. Free-text question arriving DURING queue wait (not visible at click time) is blocked with 0 writes.
      await writeTerm(term, readyScreen);
      const queueGate = deferred<void>();
      let firstCall = true;
      const hArrivingQ = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async () => {
          if (firstCall) {
            firstCall = false;
            await queueGate.promise;
          }
        },
      });
      const blocker = hArrivingQ.send("x");
      const queuedComposer = hArrivingQ.submitFromAgentComposer("Unintended answer");
      await tick();
      await writeTerm(term, freeTextEmptyScreen);
      queueGate.resolve();
      await blocker;
      await expect(queuedComposer).rejects.toThrow(/Could not send to the agent\./i);
      expect(hArrivingQ.writes.map((w) => w.data)).toEqual(["x"]);

      // 6. Active agent exiting to shell during queue wait blocks AgentComposer instead of running in shell.
      await writeTerm(term, readyScreen);
      const exitGate = deferred<void>();
      let firstExitCall = true;
      const hAgentExit = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async () => {
          if (firstExitCall) {
            firstExitCall = false;
            await exitGate.promise;
          }
        },
      });
      const exitBlocker = hAgentExit.send("x");
      const queuedAgentPrompt = hAgentExit.submitFromAgentComposer("not a shell command");
      await tick();
      hAgentExit.activeAgentId.value = null;
      exitGate.resolve();
      await exitBlocker;
      await expect(queuedAgentPrompt).rejects.toThrow(/active agent or terminal changed/i);
      expect(hAgentExit.writes.map((w) => w.data)).toEqual(["x"]);

      // 7. History runProgrammaticCommand blocked on live modal (0 writes, false, warning toast)
      //    while succeeding on ready active agent and nominal shell.
      await writeTerm(term, wrappedLangScreen);
      const hHistBlocked = createPasteHarness({ agentId: "codex", terminal: term });
      expect(await hHistBlocked.runProgrammaticCommand("public history task", "history")).toBe(false);
      expect(hHistBlocked.writes).toEqual([]);
      expect(hHistBlocked.toasts.some((t) => t.variant === "warning")).toBe(true);

      await writeTerm(term, readyScreen);
      const hHistReady = createPasteHarness({ agentId: "codex", terminal: term });
      expect(await hHistReady.runProgrammaticCommand("public history task", "history")).toBe(true);
      expect(hHistReady.writes.map((w) => w.data)).toEqual(["public history task\r"]);

      // 8. Source Control sendAgentPrompt blocked before & between writes on wrapped modal and
      //    header-only top-clipped 14-option menu (baseY === 1, first visible `1.`).
      await writeTerm(term, wrappedLangScreen);
      const hScWrap = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
      });
      await expect(hScWrap.sendAgentPrompt("source text", target)).rejects.toThrow(
        /Could not send to the agent\./i,
      );
      expect(hScWrap.writes).toEqual([]);

      const clipped14 = [
        "Select a language:",
        ...Array.from({ length: 14 }, (_, i) => `${i === 0 ? "›" : " "} ${i + 1}. Language ${i + 1}`),
      ].join("\r\n");
      term.reset();
      await writeTerm(term, clipped14);
      expect(term.buffer.active.baseY).toBe(1);
      await writeTerm(term, "\x1b[1;14H");
      const hScClip = createPasteHarness({
        agentId: "codex",
        terminal: term,
        sourceControlTarget: target,
      });
      await expect(hScClip.sendAgentPrompt("source text", target)).rejects.toThrow(
        /Could not send to the agent\./i,
      );
      expect(hScClip.writes).toEqual([]);
    } finally {
      term.dispose();
    }
  });

  it("enforces lossless free-text question identity, occurrence stability, safe first publication, and delivery-uncertain history ack-failure feedback (P10 preflight)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const askTimeout = (seconds: number, echo = "") =>
      `\x1b[2J\x1b[HQuestion 1/1: Should the preview timeout be ${seconds}s?\r\n› ${echo}\r\nEnter to submit · Esc to cancel\x1b[2;${3 + echo.length}H`;
    const askText = (promptLine: string, echo = "") =>
      `\x1b[2J\x1b[H${promptLine}\r\n› ${echo}\r\nEnter to submit · Esc to cancel\x1b[2;${3 + echo.length}H`;

    const term = new Terminal({ allowProposedApi: true, cols: 400, rows: 16 });
    try {
      // 1. Safe first publication: initially unpublished free-text question (working / occ=0)
      //    first publishes between Write 1 & Write 2 (needs_input / occ=1) -> completes both writes.
      await writeTerm(term, askTimeout(30));
      const hFirstPub = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Yes\x1b[201~") {
            await writeTerm(term, askTimeout(30, "Yes"));
            hFirstPub.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
          }
        },
      });
      hFirstPub.tracker.onRealSubmit("keyboard");
      expect(hFirstPub.tracker.snapshot()).toMatchObject({ status: "working", occurrenceId: 0 });
      await hFirstPub.submitFromAgentComposer("Yes");
      expect(hFirstPub.writes.map((w) => w.data)).toEqual(["\x1b[200~Yes\x1b[201~", "\r"]);
      expect(hFirstPub.tracker.snapshot().status).toBe("working");

      // 2. Queued duration change (30s -> 60s): vetoed before Write 1 with 0 writes.
      await writeTerm(term, askTimeout(30));
      const hQueuedDur = createPasteHarness({ agentId: "codex", terminal: term, composerOpen: true });
      hQueuedDur.tracker.onRealSubmit("keyboard");
      hQueuedDur.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      const pred = hQueuedDur.shortcutPaste();
      await tick();
      const pendingSend = hQueuedDur.submitFromAgentComposer("Yes");
      await tick();
      await writeTerm(term, askTimeout(60));
      hQueuedDur.clipboardQueue[0]!.resolve("");
      await pred;
      await expect(pendingSend).rejects.toThrow(/Could not send to the agent\./i);
      expect(hQueuedDur.writes).toEqual([]);

      // 3. Between-write duration change (30s -> 60s) and suffix-beyond-240 change: vetoed at 1 write.
      await writeTerm(term, askTimeout(30));
      const hBetweenDur = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Yes\x1b[201~") {
            await writeTerm(term, askTimeout(60));
          }
        },
      });
      hBetweenDur.tracker.onRealSubmit("keyboard");
      hBetweenDur.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      await expect(hBetweenDur.submitFromAgentComposer("Yes")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hBetweenDur.writes.map((w) => w.data)).toEqual(["\x1b[200~Yes\x1b[201~"]);

      const askLongSuffix = (suffix: string, echo = "") =>
        `\x1b[2J\x1b[HQuestion 1/1: Confirm the deployment target\r\nDetails line 1: ${"a".repeat(90)}\r\nDetails line 2: ${"b".repeat(90)}\r\nDetails line 3: ${"c".repeat(60)}\r\nTarget suffix: ${suffix}\r\n› ${echo}\r\nEnter to submit · Esc to cancel\x1b[6;${3 + echo.length}H`;
      await writeTerm(term, askLongSuffix("alpha"));
      const hLongSuffix = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Yes\x1b[201~") {
            await writeTerm(term, askLongSuffix("beta"));
          }
        },
      });
      hLongSuffix.tracker.onRealSubmit("keyboard");
      hLongSuffix.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      await expect(hLongSuffix.submitFromAgentComposer("Yes")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hLongSuffix.writes.map((w) => w.data)).toEqual(["\x1b[200~Yes\x1b[201~"]);

      // 4. Witnessed recurrence A -> Working -> A (occurrenceId 1 -> 2): vetoed before Write 2.
      await writeTerm(term, askTimeout(30));
      const hRecurrence = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Yes\x1b[201~") {
            await writeTerm(term, "\x1b[2J\x1b[H• Working (2s • esc to interrupt)");
            hRecurrence.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
            await writeTerm(term, askTimeout(30));
            hRecurrence.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
          }
        },
      });
      hRecurrence.tracker.onRealSubmit("keyboard");
      hRecurrence.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      expect(hRecurrence.tracker.snapshot().occurrenceId).toBe(1);
      await expect(hRecurrence.submitFromAgentComposer("Yes")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hRecurrence.tracker.snapshot().occurrenceId).toBe(2);
      expect(hRecurrence.writes.map((w) => w.data)).toEqual(["\x1b[200~Yes\x1b[201~"]);

      // 5. Delayed first publish after a different witnessed occurrence (occ 0 -> Q_B occ 1 -> Q_A occ 2): vetoed.
      await writeTerm(term, askTimeout(30));
      const hDelayedOther = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Yes\x1b[201~") {
            await writeTerm(term, askText("Question 1/1: Enter unrelated fallback"));
            hDelayedOther.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
            await writeTerm(term, askTimeout(30, "Yes"));
            hDelayedOther.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
          }
        },
      });
      hDelayedOther.tracker.onRealSubmit("keyboard");
      expect(hDelayedOther.tracker.snapshot()).toMatchObject({ status: "working", occurrenceId: 0 });
      await expect(hDelayedOther.submitFromAgentComposer("Yes")).rejects.toThrow(
        /Input may already be present or sent\./i,
      );
      expect(hDelayedOther.writes.map((w) => w.data)).toEqual(["\x1b[200~Yes\x1b[201~"]);

      // 6. History write attempted with failed acknowledgment emits exactly one delivery-uncertain
      //    error toast without leaking payload, with no retry and returning false (agent and shell).
      await writeTerm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      for (const agentId of ["codex", null] as const) {
        let attempts = 0;
        const hAckFail = createPasteHarness({
          agentId,
          terminal: term,
          writeImpl: async () => {
            attempts += 1;
            throw new Error("Simulated lost write acknowledgment");
          },
        });
        const ok = await hAckFail.runProgrammaticCommand("sensitive-history-payload", "history");
        expect(ok).toBe(false);
        expect(attempts).toBe(1);
        expect(hAckFail.writes).toEqual([]);
        expect(hAckFail.toasts).toHaveLength(1);
        expect(hAckFail.toasts[0]!.variant).toBe("error");
        expect(hAckFail.toasts[0]!.message).toMatch(/may already have been sent/i);
        expect(hAckFail.toasts[0]!.message).not.toContain("sensitive-history-payload");
      }
    } finally {
      term.dispose();
    }
  });

  it("enforces positive editable-field write authority across single-option selects, clipped checkbox/radio, queued predecessor keys, multiline free-text replies, Explorer inserts, and launcher ack errors (P11)", async () => {
    const writeTerm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 14 });
    try {
      // 1. Single-option active selects (`›`, `>`, `▸`, `●`) refuse Composer free-text replies (0 writes).
      for (const glyph of ["›", ">", "▸", "●"] as const) {
        await writeTerm(
          term,
          `\x1b[2J\x1b[HSelect a language:\r\n${glyph} English\r\nEnter to select · Esc to cancel\x1b[2;5H`,
        );
        const hSingle = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
        });
        hSingle.tracker.onRealSubmit("keyboard");
        hSingle.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        await expect(hSingle.submitFromAgentComposer("Danish"), glyph).rejects.toThrow(
          /Finish the current terminal prompt/i,
        );
        expect(hSingle.writes, glyph).toEqual([]);
      }

      // 2. Top-clipped checkbox and radio choosers hold automated Source Control sends (0 before / 1 between).
      for (const [marker, activeMarker] of [
        ["[ ]", "[x]"],
        ["( )", "(●)"],
      ] as const) {
        const clippedLines = [
          "Select a language:",
          ...Array.from({ length: 14 }, (_, i) =>
            `${i === 0 ? "› " : "  "}${i === 0 ? activeMarker : marker} Language ${i + 1}`,
          ),
        ];
        await writeTerm(term, `\x1b[2J\x1b[H${clippedLines.join("\r\n")}\x1b[1;3H`);
        const hClipped = createPasteHarness({
          agentId: "codex",
          terminal: term,
          sourceControlTarget: target,
        });
        await expect(hClipped.sendAgentPrompt("Review diff", target), marker).rejects.toThrow(
          /Could not send to the agent/i,
        );
        expect(hClipped.writes, marker).toEqual([]);
      }

      // 3. Physical key acknowledged before queued Composer free-text reply blocks Composer at 0 writes
      //    and preserves `"X"`, while a key queued behind Composer preserves FIFO ordering.
      const freeTextScreen = (typed = "") =>
        `\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› ${typed}\r\nEnter to submit · Esc to cancel\x1b[2;${3 + typed.length}H`;
      await writeTerm(term, freeTextScreen());
      const keyGate = deferred<void>();
      const keyEntered = deferred<void>();
      const hOlderKey = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "X") {
            keyEntered.resolve();
            await keyGate.promise;
            await writeTerm(term, freeTextScreen("X"));
          }
        },
      });
      hOlderKey.tracker.onRealSubmit("keyboard");
      hOlderKey.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      const keyPromise = hOlderKey.send("X");
      await keyEntered.promise;
      const composerBlocked = hOlderKey.submitFromAgentComposer("Danish");
      keyGate.resolve();
      await keyPromise;
      await expect(composerBlocked).rejects.toThrow(/Finish the current terminal input/i);
      expect(hOlderKey.writes.map((w) => w.data)).toEqual(["X"]);
      expect(hOlderKey.draftInput.value).toBe("X");

      // 4. Multiline (2- and 3-line) Composer free-text replies echo and submit cleanly.
      for (const lines of [
        ["Line one", "Line two"],
        ["Line one", "Line two", "Line three"],
      ] as const) {
        await writeTerm(term, freeTextScreen());
        const answer = lines.join("\n");
        const hMulti = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
          writeImpl: async (_sid, data) => {
            if (data.startsWith("\x1b[200~")) {
              const drawn = lines.map((l, idx) => (idx === 0 ? `› ${l}` : `  ${l}`));
              await writeTerm(
                term,
                `\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n${drawn.join("\r\n")}\r\nEnter to submit · Esc to cancel\x1b[${1 + drawn.length};${drawn[drawn.length - 1]!.length + 1}H`,
              );
            }
          },
        });
        hMulti.tracker.onRealSubmit("keyboard");
        hMulti.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        await hMulti.submitFromAgentComposer(answer);
        expect(hMulti.writes.map((w) => w.data)).toEqual([`\x1b[200~${answer}\x1b[201~`, "\r"]);
        expect(hMulti.tracker.snapshot().status).toBe("working");
      }

      // 5. Explorer appendToPrompt holds on active agent selectors/unknown screens while preserving
      //    ready editor insertion; active-agent history holds on occupied draft.
      await writeTerm(
        term,
        "\x1b[2J\x1b[HSelect a language:\r\n› English\r\n  Danish\r\n↑/↓ to navigate · Enter to select\x1b[2;3H",
      );
      const hSelInsert = createPasteHarness({ agentId: "codex", terminal: term });
      expect(await hSelInsert.appendToPrompt("/public/locale")).toBe(false);
      expect(hSelInsert.writes).toEqual([]);

      await writeTerm(term, readyScreen);
      const hReadyInsert = createPasteHarness({ agentId: "codex", terminal: term });
      expect(await hReadyInsert.appendToPrompt("/public/locale")).toBe(true);
      expect(hReadyInsert.writes).toHaveLength(1);

      await writeTerm(term, readyScreen);
      const hOccupiedHist = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data === "X") {
            await writeTerm(term, "\x1b[2J\x1b[H› X\r\n? for shortcuts\x1b[1;4H");
          }
        },
      });
      await hOccupiedHist.send("X");
      expect(await hOccupiedHist.runProgrammaticCommand("Review locales", "history")).toBe(false);
      expect(hOccupiedHist.writes.map((w) => w.data)).toEqual(["X"]);

      // 6. Mounted launcher PTY write failure throws delivery-uncertain error (distinguished from
      //    quiet `false` on stale generation before any PTY write).
      const hLaunchFail = createPasteHarness({
        agentId: null,
        writeImpl: async () => {
          throw new Error("Simulated PTY write failure");
        },
      });
      await expect(hLaunchFail.runProgrammaticCommand("codex", "launcher")).rejects.toThrow(
        /Launch command may already have been sent/i,
      );

      const hLaunchStale = createPasteHarness({
        agentId: null,
        writeImpl: async () => {
          throw new Error("Should not write for stale generation");
        },
      });
      hLaunchStale.retireToSession("session-b", 11);
      // Pre-write stale generation / retired check returns false cleanly without throwing.
      hLaunchStale.localSessionId.value = null;
      expect(await hLaunchStale.runProgrammaticCommand("codex", "launcher")).toBe(false);
    } finally {
      term.dispose();
    }
  });

  it("enforces same-operation field ownership across late foreign echoes, prefilled free-text answers, soft wraps, hard blanks, and split providers (I20)", async () => {
    const own = "Danish document style";
    const foreign = "French punctuation conventions";
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const drawField = async (t: Terminal, text: string, freeText: boolean) => {
      const header = freeText ? "Question 1/1: Enter your answer\r\n" : "";
      const footer = freeText ? "Enter to submit · Esc to cancel" : "? for shortcuts";
      const lines = text.split("\n");
      const field = `› ${lines[0]}${lines.slice(1).map((line) => `\r\n  ${line}`).join("")}`;
      await writeTerm(t, `\x1b[2J\x1b[H${header}${field}`);
      const { cursorX, cursorY } = t.buffer.active;
      await writeTerm(t, `\r\n${footer}\x1b[${cursorY + 1};${cursorX + 1}H`);
    };

    const runScenario = async (
      mode: "ordinary" | "free-text" | "source-control",
      opts: {
        agentId?: CliAgentId;
        prompt?: string;
        initialText?: string;
        sendUp?: boolean;
        echoAfterPayload?: string | null;
        delayedEchoMs?: number;
        cols?: number;
      },
    ) => {
      const agentId = opts.agentId ?? "codex";
      const prompt = opts.prompt ?? own;
      const freeText = mode === "free-text";
      const payload = `\x1b[200~${prompt}\x1b[201~`;
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: opts.cols ?? 100 });
      const target: SourceControlAgentTarget = {
        paneId: "pane-1",
        sessionId: "session-a",
        agentId,
        cwd: "C:/repo",
        repoRoot: "C:/repo",
        scopeKey: "pane:pane-1",
      };
      try {
        const h = createPasteHarness({
          agentId,
          terminal: term,
          sourceControlTarget: target,
          composerOpen: mode !== "source-control",
          writeImpl: async (_sid, data) => {
            if (data === payload && opts.echoAfterPayload !== undefined && opts.echoAfterPayload !== null) {
              if (opts.delayedEchoMs && opts.delayedEchoMs > 0) {
                const echoText = opts.echoAfterPayload;
                setTimeout(() => {
                  void drawField(term, echoText, freeText);
                }, opts.delayedEchoMs);
              } else {
                await drawField(term, opts.echoAfterPayload, freeText);
              }
            }
          },
        });
        await drawField(term, "", freeText);
        if (freeText) {
          h.tracker.onRealSubmit("keyboard");
          h.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
        }
        if (opts.sendUp) {
          await h.send("\x1b[A");
          expect(h.getCursorState()?.opaque).toBe(true);
        }
        if (opts.initialText) {
          await drawField(term, opts.initialText, freeText);
        }
        let error: string | null = null;
        try {
          if (mode === "source-control") {
            await h.sendAgentPrompt(prompt, target);
          } else {
            await h.submitFromAgentComposer(prompt);
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        return { writes: h.writes.map((w) => w.data), error };
      } finally {
        term.dispose();
      }
    };

    // 1. After acknowledged physical Up, late unrelated foreign echo vetoes final Enter on all 3 routes;
    //    exact own echo (immediate or delayed post-ACK) commits cleanly; permanently empty Codex field
    //    holds final Enter (P13 Root H), while non-Codex lagging empty preserves prior behavior.
    for (const mode of ["ordinary", "free-text", "source-control"] as const) {
      const lateForeign = await runScenario(mode, { sendUp: true, echoAfterPayload: foreign });
      expect(lateForeign.writes, `${mode} late foreign`).toEqual([
        "\x1b[A",
        `\x1b[200~${own}\x1b[201~`,
      ]);
      expect(lateForeign.error).toMatch(/Input may already be present or sent/i);

      const codexNoEcho = await runScenario(mode, { sendUp: true, echoAfterPayload: null });
      expect(codexNoEcho.writes, `${mode} codex permanently empty holds Enter`).toEqual([
        "\x1b[A",
        `\x1b[200~${own}\x1b[201~`,
      ]);
      expect(codexNoEcho.error).toMatch(/Input may already be present or sent/i);

      const codexDelayedEcho = await runScenario(mode, {
        sendUp: true,
        echoAfterPayload: own,
        delayedEchoMs: 25,
      });
      expect(codexDelayedEcho.writes, `${mode} codex delayed post-ACK echo`).toEqual([
        "\x1b[A",
        `\x1b[200~${own}\x1b[201~`,
        "\r",
      ]);
      expect(codexDelayedEcho.error).toBeNull();

      const nonCodexLaggingEmpty = await runScenario(mode, {
        agentId: "claude",
        sendUp: true,
        echoAfterPayload: null,
      });
      expect(nonCodexLaggingEmpty.writes, `${mode} claude lagging empty`).toEqual([
        "\x1b[A",
        `\x1b[200~${own}\x1b[201~`,
        "\r",
      ]);
      expect(nonCodexLaggingEmpty.error).toBeNull();

      const ownExact = await runScenario(mode, { sendUp: true, echoAfterPayload: own });
      expect(ownExact.writes, `${mode} own exact`).toEqual([
        "\x1b[A",
        `\x1b[200~${own}\x1b[201~`,
        "\r",
      ]);
      expect(ownExact.error).toBeNull();

      // 2. Occupied foreign field before Write 1 (including free-text initial write!) holds with 0 writes.
      const prefilled = await runScenario(mode, { initialText: foreign });
      expect(prefilled.writes, `${mode} prefilled before Write 1`).toEqual([]);
      expect(prefilled.error).toMatch(/Could not send to the agent/i);

      // 3. Corrupted interior spaces, partial prefix, and removed hard blank veto final Enter.
      const spacesDiff = await runScenario(mode, {
        prompt: "Review Release  Notes.txt",
        echoAfterPayload: "Review Release Notes.txt",
      });
      expect(spacesDiff.writes).toEqual(["\x1b[200~Review Release  Notes.txt\x1b[201~"]);
      expect(spacesDiff.error).toMatch(/Input may already be present or sent/i);

      const removedBlank = await runScenario(mode, {
        prompt: "Line one\n\nLine three",
        echoAfterPayload: "Line one\nLine three",
      });
      expect(removedBlank.writes).toEqual(["\x1b[200~Line one\n\nLine three\x1b[201~"]);
      expect(removedBlank.error).toMatch(/Input may already be present or sent/i);

      // 4. Genuine soft-wrapped and hard-blank own echoes commit cleanly.
      const exactBlank = await runScenario(mode, {
        prompt: "Line one\n\nLine three",
        echoAfterPayload: "Line one\n\nLine three",
      });
      expect(exactBlank.writes).toEqual(["\x1b[200~Line one\n\nLine three\x1b[201~", "\r"]);
      expect(exactBlank.error).toBeNull();

      const softWrappedPrompt =
        "Review punctuation and greeting choices for the public Danish handbook\nUse formal language";
      const softWrap = await runScenario(mode, {
        prompt: softWrappedPrompt,
        echoAfterPayload: softWrappedPrompt,
        cols: 45,
      });
      expect(softWrap.writes).toEqual([`\x1b[200~${softWrappedPrompt}\x1b[201~`, "\r"]);
      expect(softWrap.error).toBeNull();
    }

    // 5. Split-write coverage across sibling providers (claude, copilot delayed enter, multiline qwen).
    for (const [agentId, prompt] of [
      ["claude", own],
      ["copilot", own],
      ["qwen", "Review the greeting\nUse Danish punctuation"],
    ] as const) {
      const matched = await runScenario("source-control", {
        agentId,
        prompt,
        sendUp: true,
        echoAfterPayload: prompt,
      });
      expect(matched.writes, `${agentId} matched`).toEqual([
        "\x1b[A",
        `\x1b[200~${prompt}\x1b[201~`,
        "\r",
      ]);
      expect(matched.error).toBeNull();

      const mismatched = await runScenario("source-control", {
        agentId,
        prompt,
        sendUp: true,
        echoAfterPayload: foreign,
      });
      expect(mismatched.writes, `${agentId} mismatched`).toEqual([
        "\x1b[A",
        `\x1b[200~${prompt}\x1b[201~`,
      ]);
      expect(mismatched.error).toMatch(/Input may already be present or sent/i);
    }

    // 6. Explicit physical-cell trailing hard-break spaces and whitespace-only initial fields across all 3 routes (I21).
    const markdownHardBreak = "Line one  \nLine two";
    const collapsedHardBreak = "Line one\nLine two";
    for (const mode of ["ordinary", "free-text", "source-control"] as const) {
      const exactHardBreak = await runScenario(mode, {
        prompt: markdownHardBreak,
        echoAfterPayload: markdownHardBreak,
      });
      expect(exactHardBreak.writes, `${mode} markdown hard-break exact`).toEqual([
        `\x1b[200~${markdownHardBreak}\x1b[201~`,
        "\r",
      ]);
      expect(exactHardBreak.error).toBeNull();

      const lostHardBreak = await runScenario(mode, {
        prompt: markdownHardBreak,
        echoAfterPayload: collapsedHardBreak,
      });
      expect(lostHardBreak.writes, `${mode} markdown hard-break lost`).toEqual([
        `\x1b[200~${markdownHardBreak}\x1b[201~`,
      ]);
      expect(lostHardBreak.error).toMatch(/Input may already be present or sent/i);

      for (const initialBlank of ["  ", "\u00a0"]) {
        const occupiedBlank = await runScenario(mode, { initialText: initialBlank });
        expect(occupiedBlank.writes, `${mode} initial whitespace held`).toEqual([]);
        expect(occupiedBlank.error).toMatch(/Could not send to the agent/i);
      }
    }

    // 7. Recalled normal-foreground placeholder phrases and mixed dim+unmuted text at Home hold
    //    after acknowledged physical Up, while uniform SGR-dim and palette-8 placeholders commit (I21).
    for (const sample of [
      { name: "dim-placeholder", paint: "\x1b[2mAsk Claude to review this note\x1b[0m", holds: false },
      { name: "unstyled-ask-claude", paint: "Ask Claude to review this note", holds: true },
      { name: "palette-8-placeholder", paint: "\x1b[90mType a message…\x1b[0m", holds: false },
      { name: "unstyled-type-a-message", paint: "Type a message…", holds: true },
      { name: "uniform-dim-ghost", paint: "\x1b[2mReview the release notes\x1b[0m", holds: false },
      { name: "mixed-dim-then-normal-tail", paint: "\x1b[2mReview \x1b[0mthe release notes", holds: true },
    ]) {
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
      try {
        const h = createPasteHarness({ agentId: "claude", terminal: term, composerOpen: true });
        await drawField(term, "", false);
        await h.send("\x1b[A");
        expect(h.getCursorState()?.opaque).toBe(true);
        await writeTerm(term, `\x1b[2J\x1b[H› ${sample.paint}\r\n? for shortcuts\x1b[1;3H`);
        let err: string | null = null;
        try {
          await h.submitFromAgentComposer(own);
        } catch (e) {
          err = e instanceof Error ? e.message : String(e);
        }
        const expectedWrites = sample.holds
          ? ["\x1b[A"]
          : ["\x1b[A", `\x1b[200~${own}\x1b[201~`, "\r"];
        expect(h.writes.map((w) => w.data), sample.name).toEqual(expectedWrites);
        expect(Boolean(err), sample.name).toBe(sample.holds);
      } finally {
        term.dispose();
      }
    }
  }, 15_000);

  it("enforces role-bound queued Explorer/suggestion insertions, TUI agent insertText vs link gating, boxed/indented free-text submit, 2-line choice-shaped prompts, and single launcher error reporting (P12 E/F/G/H/J/K)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const occupiedScreen = "\x1b[2J\x1b[H› review\r\n? for shortcuts\x1b[1;9H";
    const menuScreen =
      "\x1b[2J\x1b[HQuestion 1/1 Select an option\r\n❯ 1. English\r\n  2. Danish\r\n↑/↓ to navigate · Enter to select\x1b[2;3H";

    // 1. Finding E: Explorer insertText bypasses mouse-link TUI guard ONLY for a verified active
    //    agent editor, while Ctrl+click link appendToPrompt and non-agent TUI shells stay gated.
    const compileTuiInsertHarness = (opts: {
      agentId: CliAgentId | null;
      tuiMode: boolean;
      terminal: Terminal;
    }) => {
      const sourceFile = ts.createSourceFile(
        "TerminalPane.insert.ts",
        setupContent,
        ts.ScriptTarget.ESNext,
        true,
      );
      const wanted = [
        "isInputGenerationCurrent",
        "waitForInputSlot",
        "pathsInteractiveEnabled",
        "inspectLiveAgentWriteSurface",
        "commitDirectPromptInsertion",
        "rememberDraftInput",
        "appendToPrompt",
        "insertText",
      ];
      const decls = new Map<string, string>();
      for (const stmt of sourceFile.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          decls.set(stmt.name.text, setupContent.slice(stmt.getStart(sourceFile), stmt.end));
        }
      }
      const js = ts.transpileModule(wanted.map((n) => decls.get(n)!).join("\n\n"), {
        compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const writes: Array<{ sessionId: string; data: string }> = [];
      const activeAgentId = { value: opts.agentId };
      const tuiModeActive = { value: opts.tuiMode };
      const tracker = createAgentTurnTracker({ now: () => 10_000 });
      if (opts.agentId) tracker.onAgentChanged(opts.agentId);
      const draftInput = { value: "" };
      const lastNonEmptyDraft = { value: "" };
      const bindings: Record<string, unknown> = {
        disposed: false,
        sessionLifecycle: { isEnding: () => false, canSend: () => true },
        terminalInputQueue: createGenerationInputQueue(),
        activeAgentId,
        localSessionId: { value: "session-a" },
        bootstrapGeneration: 10,
        turnTracker: tracker,
        blockRenderer: null,
        tuiModeActive,
        agentComposerOpen: { value: false },
        agentComposerRef: { value: null },
        draftInput,
        lastNonEmptyDraft,
        pendingBootstrapInput: [],
        terminal: opts.terminal,
        props: { paneId: "pane-test", shellId: "pwsh", active: true, tabActive: true },
        shouldEnableTerminalPathInteractions: (tui: boolean) => !tui,
        classifyLiveBottomWidget,
        prepareLiveScreenAnalysis,
        captureXtermLiveBottomScreen,
        applyTerminalInputDraft,
        getTerminalSubmitBoundaries,
        mayEditAgentDraft,
        inspectOpaqueAgentComposerDetail,
        getActiveDraft: () => resolveTerminalDraftInput(opts.terminal, draftInput.value),
        clearSuggestion: () => {},
        flushPendingBootstrapInput: async () => true,
        writeSession: async (sessionId: string, data: string) => {
          writes.push({ sessionId, data });
        },
      };
      const keys = Object.keys(bindings);
      const api = new Function(
        ...keys,
        `${js}\nreturn { insertText, appendToPrompt, pathsInteractiveEnabled };`,
      )(...keys.map((k) => bindings[k])) as {
        insertText: (text: string) => Promise<void>;
        appendToPrompt: (text: string) => Promise<boolean>;
        pathsInteractiveEnabled: () => boolean;
      };
      return { ...api, writes };
    };

    const termTui = new Terminal({ allowProposedApi: true, cols: 100, rows: 18 });
    try {
      await writeTerm(termTui, `\x1b[?1049h${readyScreen}`);
      const hAgentReady = compileTuiInsertHarness({
        agentId: "codex",
        tuiMode: true,
        terminal: termTui,
      });
      expect(hAgentReady.pathsInteractiveEnabled()).toBe(false);
      // Mouse-link click remains blocked in TUI mode:
      expect(await hAgentReady.appendToPrompt("/demo/link.txt")).toBe(false);
      expect(hAgentReady.writes).toEqual([]);
      // Explicit Explorer insertion succeeds without Enter on verified TUI agent composer:
      await hAgentReady.insertText("/demo/public.txt");
      expect(hAgentReady.writes).toHaveLength(1);
      expect(hAgentReady.writes[0]?.sessionId).toBe("session-a");
      expect(hAgentReady.writes[0]?.data).toContain("/demo/public.txt");
      expect(hAgentReady.writes[0]?.data).not.toMatch(/[\r\n]/);

      // Occupied TUI agent composer appends path without Enter:
      await writeTerm(termTui, `\x1b[?1049h${occupiedScreen}`);
      const hAgentOcc = compileTuiInsertHarness({
        agentId: "codex",
        tuiMode: true,
        terminal: termTui,
      });
      await hAgentOcc.insertText("/demo/public.txt");
      expect(hAgentOcc.writes).toHaveLength(1);
      expect(hAgentOcc.writes[0]?.sessionId).toBe("session-a");
      expect(hAgentOcc.writes[0]?.data).toBe(" /demo/public.txt");

      // Live chooser modal blocks Explorer insertion:
      await writeTerm(termTui, `\x1b[?1049h${menuScreen}`);
      const hAgentMenu = compileTuiInsertHarness({
        agentId: "codex",
        tuiMode: true,
        terminal: termTui,
      });
      await hAgentMenu.insertText("/demo/public.txt");
      expect(hAgentMenu.writes).toEqual([]);

      // Non-agent TUI shell (e.g. vim) remains blocked for Explorer insertion:
      await writeTerm(termTui, `\x1b[?1049h${readyScreen}`);
      const hShellTui = compileTuiInsertHarness({
        agentId: null,
        tuiMode: true,
        terminal: termTui,
      });
      await hShellTui.insertText("/demo/public.txt");
      expect(hShellTui.writes).toEqual([]);
    } finally {
      termTui.dispose();
    }

    // 2. Finding F: Queued appendToPrompt and acceptSuggestion cancel when interactive role changes
    //    (agent -> shell, agent -> other agent, shell -> agent, or retired session).
    const termRole = new Terminal({ allowProposedApi: true, cols: 100, rows: 18 });
    try {
      for (const transition of ["same", "to-shell", "to-claude", "retired"] as const) {
        await writeTerm(termRole, readyScreen);
        const h = createPasteHarness({ agentId: "codex", terminal: termRole });
        const earlier = h.shortcutPaste();
        await tick();
        const queuedInsert = h.appendToPrompt("/demo/public.txt", {
          requirePathInteractions: false,
        });
        if (transition === "to-shell") h.activeAgentId.value = null;
        if (transition === "to-claude") h.activeAgentId.value = "claude";
        if (transition === "retired") h.retireToSession("session-b", 11);
        h.clipboardQueue[0]!.resolve("");
        const [, ok] = await Promise.all([earlier, queuedInsert]);
        expect(ok, `appendToPrompt ${transition}`).toBe(transition === "same");
        expect(h.writes.length, `appendToPrompt writes ${transition}`).toBe(
          transition === "same" ? 1 : 0,
        );
      }

      await writeTerm(termRole, readyScreen);
      const hSug = createPasteHarness({ agentId: null, terminal: termRole });
      hSug.suggestion.value = "git status";
      const earlierSug = hSug.shortcutPaste();
      await tick();
      const queuedSug = hSug.acceptSuggestion();
      hSug.activeAgentId.value = "codex";
      hSug.clipboardQueue[0]!.resolve("");
      const [, sugOk] = await Promise.all([earlierSug, queuedSug]);
      expect(sugOk).toBe(false);
      expect(hSug.writes).toEqual([]);
    } finally {
      termRole.dispose();
    }

    // 3. Findings G, H & J: Boxed right-border empty free-text, indented/boxed 2-line free-text
    //    echo, and 2-line numbered/checkbox/radio prompts across Composer, Source Control & Up-recall.
    const termFlow = new Terminal({ allowProposedApi: true, cols: 80, rows: 16 });
    const scTarget: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    try {
      const drawRightBorderedFreeText = async (typed: string) => {
        const innerWidth = 42;
        const boxRow = (s: string) => `│ ${s.padEnd(innerWidth, " ")} │`;
        const parts = typed ? typed.split("\n") : [""];
        const lines = [
          `╭─${"─".repeat(innerWidth)}─╮`,
          boxRow("Question 1/1: Enter your answer"),
          ...parts.map((p, i) => boxRow((i === 0 ? "› " : "  ") + p)),
          boxRow("Enter to submit · Esc to cancel"),
          `╰─${"─".repeat(innerWidth)}─╯`,
        ];
        const lastRow = 2 + parts.length;
        const lastCol = 4 + parts[parts.length - 1]!.length + 1;
        await writeTerm(termFlow, `\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[${lastRow};${lastCol}H`);
      };
      await drawRightBorderedFreeText("");
      const hG = createPasteHarness({
        agentId: "codex",
        terminal: termFlow,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) {
            await drawRightBorderedFreeText("Line one\nLine two");
          }
        },
      });
      hG.tracker.onRealSubmit("keyboard");
      hG.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(termFlow));
      await hG.submitFromAgentComposer("Line one\nLine two");
      expect(hG.writes.map((w) => w.data)).toEqual(["\x1b[200~Line one\nLine two\x1b[201~", "\r"]);

      // 2-line numbered prompt via AgentComposer & Source Control + Up-recall physical Enter:
      const twoLineNumbered = "1. First locale check\n2. Second locale check";
      const drawNumbered = async (text: string) => {
        const parts = text ? text.split("\n") : [""];
        const lines = [
          ...parts.map((p, i) => (i === 0 ? "› " : "  ") + p),
          "? for shortcuts",
        ];
        const cy = parts.length;
        const cx = 2 + parts[parts.length - 1]!.length + 1;
        await writeTerm(termFlow, `\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[${cy};${cx}H`);
      };
      await drawNumbered("");
      const hJSc = createPasteHarness({
        agentId: "codex",
        terminal: termFlow,
        sourceControlTarget: scTarget,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) await drawNumbered(twoLineNumbered);
        },
      });
      await hJSc.sendAgentPrompt(twoLineNumbered, scTarget);
      expect(hJSc.writes.map((w) => w.data)).toEqual([`\x1b[200~${twoLineNumbered}\x1b[201~`, "\r"]);

      await drawNumbered("");
      const hJRecall = createPasteHarness({
        agentId: "codex",
        terminal: termFlow,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[A") await drawNumbered(twoLineNumbered);
        },
      });
      await hJRecall.send("\x1b[A");
      await hJRecall.send("\r");
      expect(hJRecall.tracker.snapshot().status).toBe("working");
      expect(hJRecall.completeReply()).toBe("done");

      // 4. Finding K: Launcher held on active-agent occupied field returns false with 0 duplicate
      //    pane toasts (App.vue surfaces launcher error once), while history still warns once.
      await writeTerm(termFlow, occupiedScreen);
      const hLaunchHeld = createPasteHarness({ agentId: "codex", terminal: termFlow });
      expect(await hLaunchHeld.runProgrammaticCommand("codex", "launcher")).toBe(false);
      expect(hLaunchHeld.toasts).toEqual([]);
      expect(await hLaunchHeld.runProgrammaticCommand("codex", "history")).toBe(false);
      expect(hLaunchHeld.toasts).toHaveLength(1);
    } finally {
      termFlow.dispose();
    }
  });

  it("retains a successful Composer payload when Enter fails and a stale empty frame returns", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const paint = (text: string) => new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[H› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + text.length}H`, resolve));
    const text = "Review public notes";
    const payload = `\x1b[200~${text}\x1b[201~`;
    const submitted: string[] = [];
    let receiver = "";
    let rejectedEnter = false;
    try {
      await paint("");
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_id, data) => {
          if (data === payload) {
            receiver = text;
            await paint(receiver);
          } else if (data === "\r") {
            if (!rejectedEnter) {
              rejectedEnter = true;
              throw new Error("Enter rejected");
            }
            submitted.push(receiver);
          } else {
            throw new Error("Unexpected terminal write");
          }
        },
      });
      await expect(h.submitFromAgentComposer(text)).rejects.toThrow(/may already be present/);
      await paint("");
      expect(await h.runProgrammaticCommand("Review another note", "history")).toBe(false);
      expect(h.writes.map((write) => write.data)).toEqual([payload]);
      await h.send("\r");
      expect(submitted).toEqual([text]);
      expect(h.writes.map((write) => write.data)).toEqual([payload, "\r"]);
      expect(h.tracker.snapshot().status).toBe("working");
    } finally {
      term.dispose();
    }
  });

  it("acknowledges a clipboard paste after a verified erase without requiring new echo", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const paint = (text: string) => new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[H› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + text.length}H`, resolve));
    const text = "Paste public note";
    const payload = `\x1b[200~${text}\x1b[201~`;
    try {
      await paint("");
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_id, data) => {
          if (data === "hello") await paint("hello");
          if (data === "\x17") await paint("");
        },
      });
      await h.send("hello");
      await h.send("\x17");
      const operation = h.shortcutPaste();
      await tick();
      h.clipboardQueue[0]!.resolve(text);
      expect(await operation).toBe(true);
      await h.send("\r");
      expect(h.writes.map((write) => write.data)).toEqual(["hello", "\x17", payload, "\r"]);
      expect(h.tracker.snapshot().status).toBe("working");
    } finally {
      term.dispose();
    }
  });

  it("reconciles an erased field before the next compound physical callback", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const paint = (text: string) => new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[H› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + text.length}H`, resolve));
    try {
      for (const inputs of [["e\u0301\x7f", "\r"], ["Review public notes\r"]]) {
        await paint("");
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          writeImpl: async (_id, data) => {
            if (data === "hello") await paint("hello");
            else if (data === "\x17") await paint("");
            else if (data === "e\u0301\x7f") await paint("e");
          },
        });
        await h.send("hello");
        await h.send("\x17");
        for (const data of inputs) await h.send(data);
        expect(h.writes.map((write) => write.data)).toEqual(["hello", "\x17", ...inputs]);
        expect(h.tracker.snapshot().status).toBe("working");
      }
    } finally {
      term.dispose();
    }
  });

  it("uses the current occupied body for a native paste and the following Enter", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const paint = (text: string) => new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[H› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + text.length}H`, resolve));
    try {
      await paint("");
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_id, data) => {
          if (data === "readme.md") await paint("readme.md");
          if (data === "\x17") await paint("readme.");
        },
      });
      await h.send("readme.md");
      await h.send("\x17");
      const operation = h.shortcutPaste();
      await tick();
      h.clipboardQueue[0]!.resolve("md");
      expect(await operation).toBe(true);
      expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toEqual(["readme.md"]);
      await h.send("\r");
      expect(h.writes.map((write) => write.data)).toEqual(["readme.md", "\x17", "md", "\r"]);
      expect(h.tracker.snapshot().status).toBe("working");
    } finally {
      term.dispose();
    }
  });

  it("only responds to a free-text question after a real Enter", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    try {
      await new Promise<void>((resolve) => term.write(
        "Question 1/1: Enter your answer\r\n› \r\nEnter to submit · Esc to cancel\x1b[2;3H", resolve));
      const h = createPasteHarness({ agentId: "codex", terminal: term });
      h.tracker.onRealSubmit("keyboard");
      h.tracker.onScreenSnapshot(captureXtermLiveBottomScreen(term));
      expect(h.tracker.snapshot().status).toBe("needs_input");
      const literal = "\x1b[200~Public\rnote\x1b[201~";
      await h.send("3");
      await h.send(literal);
      expect(h.tracker.snapshot().status).toBe("needs_input");
      expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toEqual(["3Public", "note"]);
      await h.send("\r");
      expect(h.writes.map((write) => write.data)).toEqual(["3", literal, "\r"]);
      expect(h.tracker.snapshot().status).toBe("working");
    } finally {
      term.dispose();
    }
  });

  it("records every real Enter and retains the tail of one acknowledged PTY write", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const received: string[] = [];
    let tail = "";
    try {
      await new Promise<void>((resolve) =>
        term.write("› \r\n\r\n? for shortcuts\x1b[1;3H", resolve));
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_id, data) => {
          const parts = (tail + data).split("\r");
          tail = parts.pop()!;
          received.push(...parts);
        },
      });
      const submit = vi.spyOn(h.tracker, "onRealSubmit");
      const slash = vi.spyOn(h.tracker, "onSlashCommand");
      const input = "/status\rReview one\rReview two";
      await h.send(input);
      expect(h.writes.map((write) => write.data)).toEqual([input]);
      expect(received).toEqual(["/status", "Review one"]);
      expect(slash).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await h.runProgrammaticCommand("Chosen public task", "history")).toBe(false);
      await h.send("\r");
      expect(h.writes.map((write) => write.data)).toEqual([input, "\r"]);
      expect(received).toEqual(["/status", "Review one", "Review two"]);
      expect(submit).toHaveBeenCalledTimes(2);
    } finally {
      term.dispose();
    }
  });

  it("inserts an Explorer path at the last acknowledged caret while the old caret is still painted", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    try {
      await new Promise<void>((resolve) =>
        term.write("› Review\r\n\r\n? for shortcuts\x1b[1;9H", resolve));
      const h = createPasteHarness({ agentId: "codex", terminal: term });
      await h.send("Review");
      await h.send("\x1b[H");
      expect(await h.appendToPrompt("/public/notes")).toBe(true);
      expect(h.writes.map((write) => write.data)).toEqual(["Review", "\x1b[H", "/public/notes"]);
      expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toEqual(["/public/notesReview"]);
    } finally {
      term.dispose();
    }
  });

  it("holds an Explorer insertion after capped navigation until the current caret paints", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 80, cols: 250 });
    const text = "a".repeat(4097);
    try {
      const h = createPasteHarness({ agentId: "codex", terminal: term });
      await h.send(text);
      const offset = text.length + 2;
      await new Promise<void>((resolve) => term.write(
        `› ${text}\r\n\r\n? for shortcuts\x1b[${Math.floor(offset / 250) + 1};${offset % 250 + 1}H`, resolve));
      await h.send("\x01");
      expect(await h.appendToPrompt("/public/notes")).toBe(false);
      await new Promise<void>((resolve) => term.write("\x1b[1;3H", resolve));
      expect(await h.appendToPrompt("/public/notes")).toBe(true);
      expect(h.writes.map((write) => write.data)).toEqual([text, "\x01", "/public/notes"]);
    } finally {
      term.dispose();
    }
  });

  it("uses a freshly painted Explorer caret when there is no acknowledged local move", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    try {
      const h = createPasteHarness({ agentId: "codex", terminal: term });
      await h.send("Hello  abc");
      await new Promise<void>((resolve) =>
        term.write("› Hello  abc\r\n\r\n? for shortcuts\x1b[1;10H", resolve));
      expect(await h.appendToPrompt("/public/notes")).toBe(true);
      expect(h.writes.map((write) => write.data)).toEqual(["Hello  abc", "/public/notes"]);
      expect(h.tracker.getAcknowledgedDraftLines("session-a", 10)).toEqual(["Hello  /public/notesabc"]);
    } finally {
      term.dispose();
    }
  });

  it("allows History after a caret move, empty recall, and confirmed erase", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
    const typed = "Review current public notes";
    const chosen = "Review selected public notes";
    const paint = (text: string, caret: number) => new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[H› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + caret}H`, resolve));
    try {
      await paint("", 0);
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_id, data) => {
          if (data === typed || data === "x") await paint(data, data.length);
          if (data === "\x1b[H") await paint(typed, 0);
          if (data === "\x1b[A" || data === "\x7f") await paint("", 0);
        },
      });
      for (const data of [typed, "\x1b[H", "\x1b[A", "x", "\x7f"]) await h.send(data);
      expect(await h.runProgrammaticCommand(chosen, "history")).toBe(true);
      expect(h.writes.map((write) => write.data)).toEqual([typed, "\x1b[H", "\x1b[A", "x", "\x7f", chosen + "\r"]);
    } finally {
      term.dispose();
    }
  });

  it.each([
    ["empty", [], "codex", "idle"],
    ["task", ["Review ", "public notes"], "codex", "working"],
    ["exit", ["ex", "it"], null, "unknown"],
  ] as const)("retains bounded %s intent after acknowledged leading whitespace", async (_label, tail, role, status) => {
    const h = createPasteHarness({ agentId: "codex" });
    const leading = " ".repeat(4097);
    await h.send(leading);
    for (const chunk of tail) await h.send(chunk);
    await h.send("\r");
    expect(h.writes.map((write) => write.data)).toEqual([leading, ...tail, "\r"]);
    expect(h.activeAgentId.value).toBe(role);
    expect(h.tracker.snapshot().status).toBe(status);
  });

  it.each([["readme.md", "working"], ["/exitx", "idle"]] as const)(
    "keeps the active role after an unpainted move and deletion in %s",
    async (text, status) => {
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
      try {
        await new Promise<void>((resolve) =>
          term.write(`› ${text}\r\n\r\n? for shortcuts\x1b[1;${3 + text.length}H`, resolve));
        const h = createPasteHarness({ agentId: "codex", terminal: term });
        const inputs = [text, "\x1bb", "\x7f", "\r"];
        for (const data of inputs) await h.send(data);
        expect(h.writes.map((write) => write.data)).toEqual(inputs);
        expect(h.activeAgentId.value).toBe("codex");
        expect(h.tracker.snapshot().status).toBe(status);
      } finally {
        term.dispose();
      }
    },
  );

  it("cancels queued and mid-flight generated writes across observable same-provider retirement and re-promotion in the same PTY while preserving still-live same-role and physical keyboard flows (P12 role incarnation)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const shellRow = "\r\nPS C:\\Demo> ";
    const promptText = "Review public locale notes.";
    const scTarget: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "C:\\Demo",
      repoRoot: "C:\\Demo",
      scopeKey: "pane:pane-test",
    };

    const createRoleLifecycleHarness = (opts: {
      initialAgentId: CliAgentId | null;
      terminal: Terminal;
      composerOpen?: boolean;
      detectImpl?: () => Promise<CliAgentId | null>;
      writeImpl?: (sessionId: string, data: string) => Promise<void>;
    }) => {
      const wanted = [
        "clearDraftState",
        "rememberDraftInput",
        "commitDirectPromptInsertion",
        "markAgentLaunchState",
        "setActiveAgent",
        "syncActiveAgentFromProcess",
        "trackCwd",
        "isInputGenerationCurrent",
        "waitForInputSlot",
        "pathsInteractiveEnabled",
        "isSlashAgentCommand",
        "planAugmentedEnterPayload",
        "commitActiveAgentTextSubmit",
        "tryAcknowledgeIntendedEarlyAgentLaunch",
        "inspectLiveAgentWriteSurface",
        "submitFromAgentComposer",
        "appendToPrompt",
        "insertText",
        "setSuggestionValue",
        "clearSuggestion",
        "acceptSuggestion",
        "prepareAcknowledgedAgentEdit",
        "stageAgyWrite",
        "forwardTerminalInput",
        "shouldUseAgentNativePaste",
        "pasteClipboardText",
        "insertAcknowledgedAgentText",
        "injectClipboardImagePaths",
        "pasteGeminiClipboardImageToPrompt",
        "handleAgentNativePaste",
        "handleClipboardPaste",
        "currentSourceControlAgentTarget",
        "sendAgentPrompt",
        "runProgrammaticCommand",
      ];
      const decls = new Map<string, string>();
      for (const stmt of setupAst.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          decls.set(stmt.name.text, setupContent.slice(stmt.getStart(setupAst), stmt.end));
        }
      }
      const js = ts.transpileModule(wanted.map((n) => decls.get(n)!).join("\n\n"), {
        compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
      }).outputText;

      const terminalInputQueue = createGenerationInputQueue();
      const tracker = createAgentTurnTracker({ now: () => 10_000 });
      if (opts.initialAgentId) tracker.onAgentChanged(opts.initialAgentId);
      const writes: Array<{ sessionId: string; data: string }> = [];
      const clipboardQueue: Array<ReturnType<typeof deferred<string>>> = [];
      const activeAgentId = { value: opts.initialAgentId };
      const localSessionId = { value: "session-a" as string | null };
      const tuiModeActive = { value: false };
      const agentComposerOpen = { value: Boolean(opts.composerOpen) };
      const draftInput = { value: "" };
      const lastNonEmptyDraft = { value: "" };
      const suggestion = { value: null as string | null };

      const bindings: Record<string, unknown> = {
        disposed: false,
        sessionLifecycle: { isEnding: () => false, canSend: () => true },
        terminalInputQueue,
        activeAgentId,
        localSessionId,
        bootstrapGeneration: 10,
        bootstrapComplete: { value: true },
        turnTracker: tracker,
        blockRenderer: null,
        isSshSession: { value: false },
        tuiModeActive,
        agentComposerOpen,
        agentComposerRef: { value: { focusComposer: async () => {}, isBusy: () => false } },
        paneCwd: { value: "C:\\Demo" },
        draftInput,
        lastNonEmptyDraft,
        pendingInput: { value: "" },
        suggestion,
        suggestionLoading: { value: false },
        suggestionRequestId: 0,
        suggestionOccurrenceId: 0,
        agentExitDisposition: { value: "unknown" },
        agentExitConfirmPending: { value: false },
        promptClearSuppressUntil: { value: 0 },
        awaitingOutputSinceFocus: { value: false },
        lastSubmittedCommand: "",
        promptScanBuffer: "",
        launchError: { value: null },
        bootstrapAwaitingLayout: false,
        pendingBootstrapInput: [],
        pendingInputFlush: null,
        agentResyncRequestId: 0,
        exitMarkerCorroborateTimer: undefined,
        terminal: opts.terminal,
        props: {
          paneId: "pane-test",
          shellId: "pwsh",
          active: true,
          tabActive: true,
          sourceControlAgentTarget: scTarget,
        },
        consumeTerminalPaste: false,
        window: { clearTimeout() {} },
        explicitSignalCoalescer: { cancelAll() {} },
        armedExitMarkers: createArmedExitMarkerTracker(),
        agentLaunchPromptClearSuppressUntil,
        applyAgentExitHandshakeFromOutput,
        resolveCleanExitForTurnTracker,
        parseDetectedCliAgentId,
        reconcileActiveAgentId,
        appendPromptScanBuffer,
        isPlausiblePromptCwd,
        looksLikeTuiTransition,
        shouldEnableTerminalPathInteractions: (tui: boolean) => !tui,
        normalizeSubmittedCommand,
        classifyLiveBottomWidget,
        prepareLiveScreenAnalysis,
        classifyTerminalInputSubmit,
        captureXtermLiveBottomScreen,
        applyTerminalInputDraft,
        getTerminalSubmitBoundaries,
        mayEditAgentDraft,
        inspectOpaqueAgentComposerDetail,
        inspectOpaqueAgentComposerInput,
        waitForObservedCodexPayloadEcho,
        planTypedEnterExitMarker,
        planShellCommandExitMarker,
        commandHasAgentPromptArg,
        readAgyLaunchLiteral,
        isAgentExitCommand,
        insertAgentPromptText,
        sanitizeComposerText,
        submitAgentComposerText,
        submitTerminalComposerText,
        sendTerminalAgentPrompt,
        sameSourceControlAgentTarget,
        getAgentComposerDraft,
        getActiveDraft: () => resolveTerminalDraftInput(opts.terminal, draftInput.value),
        getAutocompleteDraft: () => resolveTerminalAutocompleteInput(opts.terminal, draftInput.value),
        closeAgentComposer: () => {
          agentComposerOpen.value = false;
        },
        queryTerminalActiveAgent: async () =>
          opts.detectImpl ? opts.detectImpl() : activeAgentId.value,
        clearAgentExitTracking: () => {},
        clearPendingAgentExitMarker: () => {},
        markAgentExitHandledLocally: () => {},
        scheduleAgentResyncAfterClear: () => {},
        clearPathDecorations: () => {},
        applyTurnTransition: () => {},
        scheduleLiveScreenInspect: () => {},
        scheduleSuggestion: () => {},
        finalizeExchange: () => {},
        emit: () => {},
        notificationContext: () => ({}),
        shouldMarkUnseenFromPrompt: () => false,
        pushAppToast: () => {},
        isAgentComposerEventTarget: () => false,
        isInputLikeEventTarget: () => false,
        isMediaAttachmentPath: () => true,
        clipboardHasPasteableImage: async () => false,
        readClipboardImagePaths: async () => [],
        readNativeClipboardImagePath: async () => null,
        saveGeminiClipboardImage: async () => null,
        readClipboardText: () => {
          const d = deferred<string>();
          clipboardQueue.push(d);
          return d.promise;
        },
        resolveEnterCommandLine: () => resolveTerminalDraftInput(opts.terminal, draftInput.value),
        recordShellCommand: () => {},
        flushPendingBootstrapInput: async () => true,
        writeSession: async (sessionId: string, data: string) => {
          if (opts.writeImpl) await opts.writeImpl(sessionId, data);
          writes.push({ sessionId, data });
        },
      };
      const keys = Object.keys(bindings);
      const api = new Function(
        ...keys,
        `${js}
return {
  setActiveAgent,
  trackCwd,
  insertText,
  acceptSuggestion,
  submitFromAgentComposer,
  sendAgentPrompt,
  runProgrammaticCommand,
  handleClipboardPaste,
  forwardTerminalInput,
};`,
      )(...keys.map((k) => bindings[k])) as {
        setActiveAgent: (id: CliAgentId | null) => void;
        trackCwd: (data: string) => void;
        insertText: (text: string) => Promise<void>;
        acceptSuggestion: () => Promise<boolean>;
        submitFromAgentComposer: (text: string) => Promise<void>;
        sendAgentPrompt: (text: string, expected: SourceControlAgentTarget) => Promise<void>;
        runProgrammaticCommand: (raw: string, source?: "launcher" | "history") => Promise<boolean>;
        handleClipboardPaste: (
          event?: unknown,
          options?: { fromShortcut?: boolean },
        ) => Promise<boolean>;
        forwardTerminalInput: (data: string) => Promise<void>;
      };
      return {
        ...api,
        activeAgentId,
        suggestion,
        writes,
        clipboardQueue,
        roleIncarnation: () => terminalInputQueue.roleIncarnation(),
        tracker,
      };
    };

    const restartSameProvider = async (
      h: ReturnType<typeof createRoleLifecycleHarness>,
      term: Terminal,
      setDetected: (v: CliAgentId | null) => void,
    ) => {
      const beforeInc = h.roleIncarnation();
      setDetected(null);
      h.trackCwd(shellRow);
      await writeTerm(term, shellRow);
      expect(h.activeAgentId.value).toBeNull();
      setDetected("codex");
      const transition = `\x1b[?1049h${readyScreen}`;
      h.trackCwd(transition);
      await writeTerm(term, transition);
      for (let i = 0; i < 6 && h.activeAgentId.value !== "codex"; i += 1) await tick();
      expect(h.activeAgentId.value).toBe("codex");
      expect(h.roleIncarnation()).toBe(beforeInc + 2);
    };

    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 95 });
    try {
      // 1. Queued Explorer insertText, history runProgrammaticCommand, and shortcut paste cancel
      //    after real trackCwd(shell) + syncActiveAgentFromProcess(new codex), while still-live
      //    redundant same-agent sampling never increments roleIncarnation and succeeds.
      for (const mode of ["restart", "same-live"] as const) {
        let detected: CliAgentId | null = "codex";
        await writeTerm(term, readyScreen);
        const h = createRoleLifecycleHarness({
          initialAgentId: "codex",
          terminal: term,
          detectImpl: async () => detected,
        });
        const blocker = h.handleClipboardPaste(undefined, { fromShortcut: true });
        await tick();
        const queuedInsert = h.insertText("/demo/public.txt");
        const queuedHistory = h.runProgrammaticCommand("Summarize docs", "history");
        const queuedPaste = h.handleClipboardPaste(undefined, { fromShortcut: true });
        await tick();
        if (mode === "restart") {
          await restartSameProvider(h, term, (v) => {
            detected = v;
          });
        } else {
          // Repeated same-agent sampling / redundant setActiveAgent("codex") keeps incarnation stable.
          h.setActiveAgent("codex");
          expect(h.roleIncarnation()).toBe(0);
        }
        h.clipboardQueue[0]!.resolve("");
        h.clipboardQueue[1]!.resolve("pasted snippet");
        await Promise.all([blocker, queuedInsert, queuedHistory, queuedPaste]);
        if (mode === "restart") {
          expect(h.writes, "queued restart drops all stale writes").toEqual([]);
        } else {
          expect(h.writes.some((w) => w.data.includes("/demo/public.txt")), "same-live explorer").toBe(true);
          expect(h.writes.some((w) => w.data.includes("pasted snippet")), "same-live paste").toBe(true);
        }
      }

      // 2. Composer and Source Control mid-flight (during Write-1 payload ACK) cancel final Enter
      //    on observable same-provider restart, while still-live same-agent sends [payload, "\r"].
      for (const route of ["composer", "source"] as const) {
        for (const mode of ["restart", "same-live"] as const) {
          let detected: CliAgentId | null = "codex";
          let didTransition = false;
          await writeTerm(term, readyScreen);
          let h!: ReturnType<typeof createRoleLifecycleHarness>;
          h = createRoleLifecycleHarness({
            initialAgentId: "codex",
            terminal: term,
            composerOpen: route === "composer",
            detectImpl: async () => detected,
            writeImpl: async (_sid, data) => {
              if (data === "\r" || didTransition) return;
              didTransition = true;
              await writeTerm(
                term,
                `\x1b[2J\x1b[H› ${promptText}\r\n? for shortcuts\x1b[1;${promptText.length + 3}H`,
              );
              if (mode === "restart") {
                await restartSameProvider(h, term, (v) => {
                  detected = v;
                });
              } else {
                h.setActiveAgent("codex");
              }
            },
          });
          let err: string | null = null;
          try {
            if (route === "composer") {
              await h.submitFromAgentComposer(promptText);
            } else {
              await h.sendAgentPrompt(promptText, scTarget);
            }
          } catch (e) {
            err = e instanceof Error ? e.message : String(e);
          }
          const summary = h.writes.map((w) => (w.data === "\r" ? "Enter" : "payload"));
          expect(summary, `${route}/${mode}`).toEqual(
            mode === "restart" ? ["payload"] : ["payload", "Enter"],
          );
          expect(Boolean(err), `${route}/${mode} err`).toBe(mode === "restart");
          if (mode === "restart") {
            expect(h.tracker.snapshot().status, `${route} post-ACK not armed on replacement`).not.toBe(
              "working",
            );
          }
        }
      }

      // 3. Symmetric shell ABA (shell -> codex -> shell) cancels queued acceptSuggestion and
      //    runProgrammaticCommand, while genuine physical keyboard input still lands.
      await writeTerm(term, readyScreen);
      const hShellAba = createRoleLifecycleHarness({
        initialAgentId: null,
        terminal: term,
      });
      hShellAba.suggestion.value = "git status";
      const blockerShell = hShellAba.handleClipboardPaste(undefined, { fromShortcut: true });
      await tick();
      const queuedSug = hShellAba.acceptSuggestion();
      const queuedCmd = hShellAba.runProgrammaticCommand("echo stale", "history");
      const genuineKey = hShellAba.forwardTerminalInput("k");
      await tick();
      hShellAba.setActiveAgent("codex");
      hShellAba.setActiveAgent(null);
      expect(hShellAba.roleIncarnation()).toBe(2);
      hShellAba.clipboardQueue[0]!.resolve("");
      const [, sugOk, cmdOk] = await Promise.all([
        blockerShell,
        queuedSug,
        queuedCmd,
        genuineKey,
      ]);
      expect(sugOk).toBe(false);
      expect(cmdOk).toBe(false);
      expect(hShellAba.writes).toEqual([{ sessionId: "session-a", data: "k" }]);
    } finally {
      term.dispose();
    }
  });

  it("plain app-originated clipboard paste enforces role incarnation across waitForInputSlot, pendingInputFlush, writeSession, and bootstrap flush while direct keyboard stays unrestricted", async () => {
    // 1. Plain shell paste passes pasteClipboardText's pre-check, then awaits pendingInputFlush
    //    inside forwardTerminalInput's waitForInputSlot; a same-role ABA (null -> codex -> null)
    //    during pendingInputFlush cancels the write with 0 stale bytes and 0 shell records.
    const gate = deferred<void>();
    let gatedFirstWrite = false;
    const hFlushRace = createPasteHarness({
      agentId: null,
      writeImpl: async (_sid, data) => {
        if (!gatedFirstWrite && data === "prior-boot\r") {
          gatedFirstWrite = true;
          await gate.promise;
        }
      },
    });
    hFlushRace.pendingBootstrapInput.push({
      payload: "prior-boot\r",
      generation: 10,
    });
    const flushPromise = hFlushRace.flushBootstrap();
    await tick();

    const pastePromise = hFlushRace.shortcutPaste();
    await tick();
    // Resolve clipboard while pendingInputFlush is still open so pasteClipboardText passes its
    // pre-check and suspends inside forwardTerminalInput -> waitForInputSlot -> pendingInputFlush.
    hFlushRace.clipboardQueue[0]!.resolve("echo stale-after-flush\r");
    await tick();

    // Perform same-role ABA (shell -> codex -> shell) before pendingInputFlush resolves.
    hFlushRace.setActiveAgent("codex");
    hFlushRace.setActiveAgent(null);
    gate.resolve();

    const [pasteCommitted] = await Promise.all([pastePromise, flushPromise]);
    expect(pasteCommitted).toBe(false);
    expect(hFlushRace.writes).toEqual([{ sessionId: "session-a", data: "prior-boot\r" }]);
    expect(hFlushRace.shellRecords).toEqual([]);

    // 2. Role ABA during in-flight writeSession prevents post-write commit/record on replacement.
    let midWriteHarness!: ReturnType<typeof createPasteHarness>;
    midWriteHarness = createPasteHarness({
      agentId: null,
      writeImpl: async () => {
        midWriteHarness.setActiveAgent("codex");
        midWriteHarness.setActiveAgent(null);
      },
    });
    const midWritePaste = midWriteHarness.shortcutPaste();
    await tick();
    midWriteHarness.clipboardQueue[0]!.resolve("echo midflight\r");
    expect(await midWritePaste).toBe(false);
    expect(midWriteHarness.shellRecords).toEqual([]);
    expect(midWriteHarness.draftInput.value).toBe("");

    // 3. Matched live unchanged plain shell paste + unrestricted direct keyboard control.
    const hControl = createPasteHarness({ agentId: null });
    const livePaste = hControl.shortcutPaste();
    await tick();
    hControl.clipboardQueue[0]!.resolve("echo live-shell\r");
    expect(await livePaste).toBe(true);
    expect(hControl.writes).toEqual([{ sessionId: "session-a", data: "echo live-shell\r" }]);
    expect(hControl.shellRecords.map((r) => r.command)).toEqual(["echo live-shell"]);

    // Direct physical keyboard input after a role ABA remains unrestricted.
    hControl.setActiveAgent("codex");
    hControl.setActiveAgent(null);
    await hControl.send("pwd\r");
    expect(hControl.writes[hControl.writes.length - 1]).toEqual({
      sessionId: "session-a",
      data: "pwd\r",
    });
    expect(hControl.shellRecords.map((r) => r.command)).toEqual(["echo live-shell", "pwd"]);

    // 4. Pre-bind end-to-end bootstrap path: unchanged first-bind commits plain shell paste,
    //    whereas a role transition during bootstrap/earlier queued command drops the stale paste.
    let hFirstBind!: ReturnType<typeof createPasteHarness>;
    hFirstBind = createPasteHarness({
      agentId: null,
      bootstrapImpl: async () => {
        hFirstBind.localSessionId.value = "session-a";
      },
    });
    hFirstBind.localSessionId.value = null;
    const preBindOk = hFirstBind.shortcutPaste();
    await tick();
    hFirstBind.clipboardQueue[0]!.resolve("echo bound-ok\r");
    expect(await preBindOk).toBe(true);
    expect(hFirstBind.writes).toEqual([{ sessionId: "session-a", data: "echo bound-ok\r" }]);
    expect(hFirstBind.shellRecords.map((r) => r.command)).toEqual(["echo bound-ok"]);

    let hPreBindShift!: ReturnType<typeof createPasteHarness>;
    hPreBindShift = createPasteHarness({
      agentId: null,
      bootstrapImpl: async () => {
        hPreBindShift.localSessionId.value = "session-a";
        // Same-role ABA (null -> codex -> null) returns activeAgentId to null while advancing roleIncarnation.
        hPreBindShift.setActiveAgent("codex");
        hPreBindShift.setActiveAgent(null);
      },
    });
    hPreBindShift.localSessionId.value = null;
    const preBindStale = hPreBindShift.shortcutPaste();
    await tick();
    hPreBindShift.clipboardQueue[0]!.resolve("echo stale-prebind\r");
    expect(await preBindStale).toBe(false);
    expect(hPreBindShift.writes).toEqual([]);
    expect(hPreBindShift.shellRecords).toEqual([]);
  });

  it("enforces P13 grouped renderer boundaries: Explorer agent field ownership, launch first-promotion, physical late-ACK isolation, alternate-return ambiguity, suggestion snapshot/Escape, and Codex payload consumption (P13 A–H)", async () => {
    const writeTerm = (t: Terminal, data: string) =>
      new Promise<void>((resolve) => t.write(data, resolve));
    const readyScreen = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const scTarget: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "C:\\Demo",
      repoRoot: "C:\\Demo",
      scopeKey: "pane:pane-test",
    };

    const createP13Harness = (opts: {
      initialAgentId: CliAgentId | null;
      terminal: Terminal;
      composerOpen?: boolean;
      tuiMode?: boolean;
      detectImpl?: () => Promise<CliAgentId | null>;
      writeImpl?: (sessionId: string, data: string) => Promise<void>;
      fetchSuggestionImpl?: () => Promise<string | null>;
    }) => {
      const fnNames = [
        "clearDraftState",
        "rememberDraftInput",
        "commitDirectPromptInsertion",
        "markAgentLaunchState",
        "isInputGenerationCurrent",
        "waitForInputSlot",
        "isSlashAgentCommand",
        "planAugmentedEnterPayload",
        "setSuggestionValue",
        "clearSuggestion",
        "requestSuggestion",
        "acceptSuggestion",
        "pathsInteractiveEnabled",
        "appendToPrompt",
        "insertText",
        "setActiveAgent",
        "syncActiveAgentFromProcess",
        "armExitMarkerForLaunch",
        "tryAcknowledgeIntendedEarlyAgentLaunch",
        "handleTerminalBufferChange",
        "trackCwd",
        "inspectLiveAgentWriteSurface",
        "commitActiveAgentTextSubmit",
        "submitFromAgentComposer",
        "sendAgentPrompt",
        "runProgrammaticCommand",
        "recordShellCommand",
        "prepareAcknowledgedAgentEdit",
        "stageAgyWrite",
        "forwardTerminalInput",
      ];
      const decls = new Map<string, string>();
      for (const stmt of setupAst.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          decls.set(stmt.name.text, setupContent.slice(stmt.getStart(setupAst), stmt.end));
        }
      }
      const js = ts.transpileModule(fnNames.map((n) => decls.get(n)!).join("\n\n"), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.None,
        },
      }).outputText;

      const writes: Array<{ sessionId: string; data: string }> = [];
      const activeAgentId = { value: opts.initialAgentId };
      const localSessionId = { value: "session-a" as string | null };
      const tuiModeActive = { value: opts.tuiMode ?? false };
      const agentComposerOpen = { value: opts.composerOpen ?? false };
      const draftInput = { value: "" };
      const lastNonEmptyDraft = { value: "" };
      const suggestion = { value: null as string | null };
      const suggestionLoading = { value: false };
      const terminalInputQueue = createGenerationInputQueue();
      const tracker = createAgentTurnTracker({
        now: () => 1_000,
      });
      if (opts.initialAgentId) tracker.onAgentChanged(opts.initialAgentId);
      const armedExitMarkers = createArmedExitMarkerTracker();
      const sessionLifecycle = {
        canSend: (sid: string, gen: number) => sid === localSessionId.value && gen === 10,
        isEnding: () => false,
      };
      const bindings: Record<string, unknown> = {
        disposed: false,
        sessionLifecycle,
        terminalInputQueue,
        activeAgentId,
        localSessionId,
        bootstrapGeneration: 10,
        bootstrapComplete: { value: true },
        turnTracker: tracker,
        blockRenderer: null,
        isSshSession: { value: false },
        tuiModeActive,
        agentComposerOpen,
        agentComposerRef: { value: { focusComposer: async () => {}, isBusy: () => false } },
        paneCwd: { value: "C:\\Demo" },
        draftInput,
        lastNonEmptyDraft,
        pendingInput: { value: "" },
        suggestion,
        suggestionLoading,
        suggestionRequestId: 0,
        suggestionOccurrenceId: 0,
        suggestionTimer: undefined,
        autocompleteSettings: { value: { enabled: true, commandContextCount: 5 } },
        exchanges: { value: [] },
        agentExitDisposition: { value: "unknown" },
        agentExitConfirmPending: { value: false },
        promptClearSuppressUntil: { value: 0 },
        awaitingOutputSinceFocus: { value: false },
        lastSubmittedCommand: "",
        capturingResponse: false,
        responseBuffer: "",
        promptScanBuffer: "",
        launchError: { value: null },
        bootstrapAwaitingLayout: false,
        pendingBootstrapInput: [],
        pendingInputFlush: null,
        agentResyncRequestId: 0,
        exitMarkerCorroborateTimer: undefined,
        terminal: opts.terminal,
        props: {
          paneId: "pane-test",
          shellId: "pwsh",
          active: true,
          tabActive: true,
          sourceControlAgentTarget: scTarget,
        },
        window: { clearTimeout() {} },
        explicitSignalCoalescer: { cancelAll() {} },
        armedExitMarkers,
        agentLaunchPromptClearSuppressUntil,
        applyAgentExitHandshakeFromOutput,
        resolveCleanExitForTurnTracker,
        parseDetectedCliAgentId,
        reconcileActiveAgentId,
        appendPromptScanBuffer,
        isPlausiblePromptCwd,
        looksLikeTuiTransition,
        shouldEnableTerminalPathInteractions: (tui: boolean) => !tui,
        normalizeSubmittedCommand,
        classifyLiveBottomWidget,
        prepareLiveScreenAnalysis,
        classifyTerminalInputSubmit,
        captureXtermLiveBottomScreen,
        applyTerminalInputDraft,
        getTerminalSubmitBoundaries,
        mayEditAgentDraft,
        inspectOpaqueAgentComposerDetail,
        inspectOpaqueAgentComposerInput,
        waitForObservedCodexPayloadEcho,
        planTypedEnterExitMarker,
        planShellCommandExitMarker,
        commandHasAgentPromptArg,
        readAgyLaunchLiteral,
        isAgentExitCommand,
        isRecordableCommand: (c: string) => Boolean(c.trim()),
        detectCliAgent: (c: string) =>
          /^(codex|claude)\b/i.test(c.trim())
            ? (c.trim().split(/\s+/)[0]!.toLowerCase() as CliAgentId)
            : null,
        insertAgentPromptText,
        sanitizeComposerText,
        submitAgentComposerText,
        submitTerminalComposerText,
        sendTerminalAgentPrompt,
        sameSourceControlAgentTarget,
        currentSourceControlAgentTarget: () =>
          activeAgentId.value && localSessionId.value
            ? { ...scTarget, sessionId: localSessionId.value, agentId: activeAgentId.value }
            : null,
        getAgentComposerDraft,
        getActiveDraft: () => resolveTerminalDraftInput(opts.terminal, draftInput.value),
        getAutocompleteDraft: () => resolveTerminalAutocompleteInput(opts.terminal, draftInput.value),
        canSuggest: () => !activeAgentId.value && !tuiModeActive.value,
        fetchTerminalAutocompleteSuggestion: async () =>
          opts.fetchSuggestionImpl ? opts.fetchSuggestionImpl() : null,
        closeAgentComposer: () => {
          agentComposerOpen.value = false;
        },
        queryTerminalActiveAgent: async () =>
          opts.detectImpl ? opts.detectImpl() : activeAgentId.value,
        clearAgentExitTracking: () => {},
        clearPendingAgentExitMarker: () => {},
        markAgentExitHandledLocally: () => {},
        scheduleAgentResyncAfterClear: () => {},
        clearPathDecorations: () => {},
        applyTurnTransition: () => {},
        scheduleLiveScreenInspect: () => {},
        scheduleSuggestion: () => {},
        finalizeExchange: () => {},
        emit: () => {},
        notificationContext: () => ({}),
        shouldMarkUnseenFromPrompt: () => false,
        pushAppToast: () => {},
        resolveEnterCommandLine: () => resolveTerminalDraftInput(opts.terminal, draftInput.value),
        flushPendingBootstrapInput: async () => true,
        writeSession: async (sessionId: string, data: string) => {
          if (opts.writeImpl) await opts.writeImpl(sessionId, data);
          writes.push({ sessionId, data });
        },
      };
      const keys = Object.keys(bindings);
      const api = new Function(
        ...keys,
        `${js}
return {
  setActiveAgent,
  trackCwd,
  pathsInteractiveEnabled,
  clearSuggestion,
  requestSuggestion,
  acceptSuggestion,
  appendToPrompt,
  insertText,
  submitFromAgentComposer,
  sendAgentPrompt,
  runProgrammaticCommand,
  forwardTerminalInput,
  inspectLiveAgentWriteSurface,
  handleTerminalBufferChange,
};`,
      )(...keys.map((k) => bindings[k])) as {
        setActiveAgent: (id: CliAgentId | null) => void;
        trackCwd: (data: string) => void;
        handleTerminalBufferChange: (bufferType: "normal" | "alternate") => void;
        pathsInteractiveEnabled: () => boolean;
        clearSuggestion: () => void;
        requestSuggestion: () => Promise<void>;
        acceptSuggestion: () => Promise<boolean>;
        appendToPrompt: (text: string, options?: { requirePathInteractions?: boolean }) => Promise<boolean>;
        insertText: (text: string) => Promise<void>;
        submitFromAgentComposer: (text: string) => Promise<void>;
        sendAgentPrompt: (text: string, expected: SourceControlAgentTarget) => Promise<void>;
        runProgrammaticCommand: (raw: string, source?: "launcher" | "history") => Promise<boolean>;
        forwardTerminalInput: (data: string) => Promise<void>;
        inspectLiveAgentWriteSurface: (agentId: CliAgentId | null) => {
          hasConfirmedEmptyField: boolean;
          hasForeignLocalDraft: boolean;
          hasAlternateReturnAmbiguity: boolean;
        };
      };
      const bufferSub = opts.terminal.buffer.onBufferChange((buffer) => {
        api.handleTerminalBufferChange(buffer.type);
      });
      return {
        ...api,
        disposeBufferSub: () => bufferSub.dispose(),
        activeAgentId,
        tuiModeActive,
        draftInput,
        suggestion,
        writes,
        armedExitMarkers,
        tracker,
        roleIncarnation: () => terminalInputQueue.roleIncarnation(),
      };
    };

    const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 90 });
    try {
      // Root A: Explorer insertText on Codex/Claude/boxed agent fields never leaks chrome (`›`, `❯`, `│`),
      // omits leading space on empty fields, inserts at caret, and leaves erased fields non-working.
      for (const [label, agentId, paint, expectedWrite, expectedDraft] of [
        [
          "codex empty",
          "codex",
          "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H",
          "/demo/file.ts",
          "/demo/file.ts",
        ],
        [
          "claude typed",
          "claude",
          "\x1b[2J\x1b[H❯ Review\r\n? for shortcuts\x1b[1;9H",
          " /demo/file.ts",
          "Review /demo/file.ts",
        ],
        [
          "codex mid-caret literal glyph",
          "codex",
          "\x1b[2J\x1b[H› alpha › beta\r\n? for shortcuts\x1b[1;8H",
          " /demo/file.ts",
          "alpha /demo/file.ts › beta",
        ],
      ] as ReadonlyArray<readonly [string, CliAgentId, string, string, string]>) {
        await writeTerm(term, paint);
        const h = createP13Harness({ initialAgentId: agentId, terminal: term, tuiMode: true });
        await h.insertText("/demo/file.ts");
        expect(h.writes.map((w) => w.data), label).toEqual([expectedWrite]);
        expect(h.draftInput.value, label).toBe(expectedDraft);
      }

      // Root B: Intended first promotion during shell launch write ACK settles cleanly and arms exit marker
      // bound to originRoleIncarnation + 1, while wrong-role promotion refuses to settle/arm.
      for (const mode of ["intended", "wrong-role"] as const) {
        await writeTerm(term, "\x1b[2J\x1b[HPS C:\\Demo> ");
        let h!: ReturnType<typeof createP13Harness>;
        h = createP13Harness({
          initialAgentId: null,
          terminal: term,
          writeImpl: async () => {
            h.setActiveAgent(mode === "intended" ? "codex" : "claude");
          },
        });
        const ok = await h.runProgrammaticCommand("codex", "launcher");
        expect(ok, `launch ${mode}`).toBe(mode === "intended");
        if (mode === "intended") {
          expect(h.armedExitMarkers.getArmed()).toMatchObject({
            agentId: "codex",
            roleIncarnation: 1,
          });
        } else {
          expect(h.armedExitMarkers.getArmed()).toBeNull();
        }
      }

      // Root D: Direct physical late ACK across same-provider restart never contaminates replacement draft or status.
      await writeTerm(term, readyScreen);
      let ackGate = deferred<void>();
      let enteredWrite = deferred<void>();
      const hPhys = createP13Harness({
        initialAgentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data === "old physical text") {
            enteredWrite.resolve();
            await ackGate.promise;
          }
        },
      });
      const oldKey = hPhys.forwardTerminalInput("old physical text");
      await enteredWrite.promise;
      hPhys.setActiveAgent(null);
      hPhys.setActiveAgent("codex");
      expect(hPhys.roleIncarnation()).toBe(2);
      ackGate.resolve();
      await oldKey;
      expect(hPhys.draftInput.value).toBe("");
      expect(hPhys.inspectLiveAgentWriteSurface("codex").hasForeignLocalDraft).toBe(false);
      expect(hPhys.inspectLiveAgentWriteSurface("codex").hasConfirmedEmptyField).toBe(true);

      // Root E: Alternate-buffer exit (`\x1b[?1049l`) with unrecognized custom shell holds automatic agent
      // writes while keeping role intact; confirmed same-agent probe clears ambiguity; native retirement restores path interactions.
      let probedAgent: CliAgentId | null = null;
      await writeTerm(term, readyScreen);
      const hAlt = createP13Harness({
        initialAgentId: "codex",
        terminal: term,
        tuiMode: true,
        detectImpl: async () => probedAgent,
      });
      try {
        await writeTerm(term, "\x1b[?1049h");
        hAlt.trackCwd("\x1b[?1049h");
        await writeTerm(term, "\x1b[?1049lcustom-shell % ");
        hAlt.trackCwd("\x1b[?1049lcustom-shell % ");
        await tick();
        expect(hAlt.activeAgentId.value).toBe("codex");
        expect(hAlt.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
        await expect(hAlt.submitFromAgentComposer("blocked while ambiguous")).rejects.toThrow(
          /Could not send to the agent/i,
        );
        expect(hAlt.writes).toEqual([]);

        // Confirmed same-agent subpanel clears ambiguity on probe.
        probedAgent = "codex";
        await writeTerm(term, "\x1b[?1049h");
        hAlt.trackCwd("\x1b[?1049h");
        await writeTerm(term, "\x1b[?1049l");
        hAlt.trackCwd("\x1b[?1049l");
        await tick();
        expect(hAlt.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);

        // Native retirement clears tuiModeActive when on normal buffer so path interactions resume.
        hAlt.setActiveAgent(null);
        expect(hAlt.activeAgentId.value).toBeNull();
        expect(hAlt.pathsInteractiveEnabled()).toBe(true);
      } finally {
        hAlt.disposeBufferSub();
      }

      // Root F: Escape (`clearSuggestion`) invalidates pending suggestion fetch, and `acceptSuggestion`
      // refuses to write a hint replaced while queued.
      await writeTerm(term, "\x1b[2J\x1b[HPS C:\\Demo> git");
      const fetchGate = deferred<string | null>();
      const writeGate = deferred<void>();
      let blockNext = false;
      const hSug = createP13Harness({
        initialAgentId: null,
        terminal: term,
        fetchSuggestionImpl: () => fetchGate.promise,
        writeImpl: async () => {
          if (blockNext) {
            blockNext = false;
            await writeGate.promise;
          }
        },
      });
      hSug.draftInput.value = "git";
      const pendingFetch = hSug.requestSuggestion();
      hSug.clearSuggestion();
      fetchGate.resolve("git status");
      await pendingFetch;
      expect(hSug.suggestion.value).toBeNull();

      hSug.suggestion.value = "git status";
      blockNext = true;
      const priorWrite = hSug.forwardTerminalInput(" ");
      const queuedAccept = hSug.acceptSuggestion();
      await tick();
      hSug.suggestion.value = "git diff";
      writeGate.resolve();
      await priorWrite;
      expect(await queuedAccept).toBe(false);
      expect(hSug.writes.map((w) => w.data)).toEqual([" "]);

      // Root H: Codex Composer & Source Control observe multi-chunk echo (partial prefix -> exact) before Enter,
      // and hold Enter cleanly on timeout without marking Working.
      await writeTerm(term, readyScreen);
      const hCodexEcho = createP13Harness({
        initialAgentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data === "\x1b[200~Review public notes\x1b[201~") {
            setTimeout(() => {
              void writeTerm(term, "\x1b[2J\x1b[H› Review\r\n? for shortcuts\x1b[1;9H").then(() =>
                writeTerm(term, "\x1b[2J\x1b[H› Review public notes\r\n? for shortcuts\x1b[1;22H"),
              );
            }, 20);
          }
        },
      });
      await hCodexEcho.submitFromAgentComposer("Review public notes");
      expect(hCodexEcho.writes.map((w) => w.data)).toEqual([
        "\x1b[200~Review public notes\x1b[201~",
        "\r",
      ]);
      expect(hCodexEcho.tracker.snapshot().status).toBe("working");
    } finally {
      term.dispose();
    }
  }, 15_000);

  it("tracks alternate-buffer transitions via real xterm buffer.onBufferChange across joined, split, byte-fragmented, alias, stale-lookup, and steady-output flows (P13 §4)", async () => {
    // Verify TerminalPane.vue registers exactly one production `terminal.buffer.onBufferChange` listener.
    const bufferRegSites: ts.CallExpression[] = [];
    const visitAst = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(setupAst) === "terminal.buffer.onBufferChange"
      ) {
        bufferRegSites.push(node);
      }
      ts.forEachChild(node, visitAst);
    };
    visitAst(setupAst);
    expect(bufferRegSites).toHaveLength(1);
    const actualBufferRegistrationCall = bufferRegSites[0]!.getText(setupAst);

    const wantedFns = [
      "activeOutputSessionId",
      "prepareTerminalOutput",
      "writeTerminalOutput",
      "onTerminalOutputEvent",
      "clearDraftState",
      "rememberDraftInput",
      "commitDirectPromptInsertion",
      "markAgentLaunchState",
      "setActiveAgent",
      "syncActiveAgentFromProcess",
      "handleTerminalBufferChange",
      "trackCwd",
      "isInputGenerationCurrent",
      "waitForInputSlot",
      "pathsInteractiveEnabled",
      "isSlashAgentCommand",
      "planAugmentedEnterPayload",
      "commitActiveAgentTextSubmit",
      "inspectLiveAgentWriteSurface",
      "submitFromAgentComposer",
      "appendToPrompt",
      "prepareAcknowledgedAgentEdit",
      "stageAgyWrite",
      "forwardTerminalInput",
    ];
    const decls = new Map<string, string>();
    for (const stmt of setupAst.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        decls.set(stmt.name.text, setupContent.slice(stmt.getStart(setupAst), stmt.end));
      }
    }
    const compiledOutputAndBufferJs = ts.transpileModule(
      `let syncBatchBuffer = ""; let syncBatchTimeoutId; let agentExitMarkerCarry = "";\n` +
        wantedFns.map((n) => decls.get(n)!).join("\n\n") +
        `\nfunction installBufferChange() { return ${actualBufferRegistrationCall}; }`,
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.None,
        },
      },
    ).outputText;

    const enter = "\x1b[?1049h";
    const leave = "\x1b[?1049l";
    const field = "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H";
    const shell = "PS C:\\Demo> ";

    const createBufferHarness = (initialAgentId: CliAgentId | null = "codex") => {
      const term = new Terminal({ allowProposedApi: true, rows: 18, cols: 100 });
      const activeAgentId = { value: initialAgentId };
      const localSessionId = { value: "session-a" as string | null };
      const tuiModeActive = { value: false };
      const agentComposerOpen = { value: true };
      const draftInput = { value: "" };
      const lastNonEmptyDraft = { value: "" };
      const terminalInputQueue = createGenerationInputQueue();
      const tracker = createAgentTurnTracker({ now: () => 1_000 });
      if (initialAgentId) tracker.onAgentChanged(initialAgentId);
      const writes: Array<{ sessionId: string; data: string }> = [];
      const lookups: Array<{
        sessionId: string;
        resolve: (v: CliAgentId | null) => void;
        reply: string | null;
      }> = [];
      let pendingParse: ReturnType<typeof deferred<void>> | null = null;
      const origWrite = term.write.bind(term);
      term.write = ((data: string | Uint8Array, cb?: () => void) =>
        origWrite(data, () => {
          try {
            cb?.();
            pendingParse?.resolve();
          } catch (err) {
            pendingParse?.reject(err);
          }
        })) as typeof term.write;

      const bindings: Record<string, unknown> = {
        disposed: false,
        terminal: term,
        localSessionId,
        bootstrappingSessionId: null,
        bootstrapGeneration: 10,
        bootstrapComplete: { value: true },
        activeAgentId,
        tuiModeActive,
        agentComposerOpen,
        agentComposerRef: { value: { focusComposer: async () => {}, isBusy: () => false } },
        draftInput,
        lastNonEmptyDraft,
        pendingInput: { value: "" },
        paneCwd: { value: "C:\\Demo" },
        isSshSession: { value: false },
        hasReceivedTerminalOutput: false,
        capturingResponse: false,
        responseBuffer: "",
        promptScanBuffer: "",
        launchError: { value: null },
        bootstrapAwaitingLayout: false,
        pendingBootstrapInput: [],
        pendingInputFlush: null,
        agentExitDisposition: { value: "unknown" },
        agentExitConfirmPending: { value: false },
        promptClearSuppressUntil: { value: 0 },
        awaitingOutputSinceFocus: { value: false },
        lastSubmittedCommand: "",
        agentResyncRequestId: 0,
        exitMarkerCorroborateTimer: undefined,
        terminalInputQueue,
        turnTracker: tracker,
        blockRenderer: null,
        props: {
          paneId: "pane-test",
          shellId: "pwsh",
          active: true,
          tabActive: true,
          initialCwd: null,
        },
        window: { clearTimeout() {}, setTimeout() {} },
        explicitSignalCoalescer: { cancelAll() {} },
        armedExitMarkers: createArmedExitMarkerTracker(),
        sessionLifecycle: {
          canSend: (sid: string, gen: number) => sid === localSessionId.value && gen === bindings.bootstrapGeneration,
          isEnding: () => false,
          noteOutput: () => {},
        },
        processAgentExitMarkerChunk,
        handleAgentExitMarker: () => {},
        handleOutputNotification: () => {},
        cancelPromptKick: () => {},
        maybeSendSshStartupSnippet: () => {},
        scheduleLiveScreenInspect: () => {},
        schedulePathDecorations: () => {},
        updateScrollToBottomVisibility: () => {},
        clearAgentExitTracking: () => {},
        clearPendingAgentExitMarker: () => {},
        markAgentExitHandledLocally: () => {},
        scheduleAgentResyncAfterClear: () => {},
        clearPathDecorations: () => {},
        applyTurnTransition: () => {},
        scheduleSuggestion: () => {},
        clearSuggestion: () => {},
        finalizeExchange: () => {},
        emit: () => {},
        notificationContext: () => ({}),
        shouldMarkUnseenFromPrompt: () => false,
        pushAppToast: () => {},
        recordShellCommand: () => {},
        flushPendingBootstrapInput: async () => true,
        resolveEnterCommandLine: () => resolveTerminalDraftInput(term, draftInput.value),
        getActiveDraft: () => resolveTerminalDraftInput(term, draftInput.value),
        agentLaunchPromptClearSuppressUntil,
        applyAgentExitHandshakeFromOutput,
        resolveCleanExitForTurnTracker,
        parseDetectedCliAgentId,
        reconcileActiveAgentId,
        appendPromptScanBuffer,
        isPlausiblePromptCwd,
        looksLikeTuiTransition,
        shouldEnableTerminalPathInteractions: (tui: boolean) => !tui,
        normalizeSubmittedCommand,
        classifyLiveBottomWidget,
        prepareLiveScreenAnalysis,
        classifyTerminalInputSubmit,
        captureXtermLiveBottomScreen,
        applyTerminalInputDraft,
        getTerminalSubmitBoundaries,
        mayEditAgentDraft,
        inspectOpaqueAgentComposerDetail,
        inspectOpaqueAgentComposerInput,
        waitForObservedCodexPayloadEcho,
        planTypedEnterExitMarker,
        planShellCommandExitMarker,
        commandHasAgentPromptArg,
        readAgyLaunchLiteral,
        isAgentExitCommand,
        sanitizeComposerText,
        submitAgentComposerText,
        submitTerminalComposerText,
        queryTerminalActiveAgent: async (sessionId: string) =>
          await new Promise<CliAgentId | null>((resolve) => {
            lookups.push({ sessionId, resolve, reply: "pending" });
          }),
        writeSession: async (sessionId: string, data: string) => {
          writes.push({ sessionId, data });
        },
      };
      const keys = Object.keys(bindings);
      const api = new Function(
        ...keys,
        `${compiledOutputAndBufferJs}
return {
  installBufferChange,
  onTerminalOutputEvent,
  setActiveAgent,
  pathsInteractiveEnabled,
  inspectLiveAgentWriteSurface,
  submitFromAgentComposer,
  appendToPrompt,
  forwardTerminalInput,
  setGeneration(next) { bootstrapGeneration = next; },
};`,
      )(...keys.map((k) => bindings[k])) as {
        installBufferChange: () => { dispose: () => void };
        onTerminalOutputEvent: (ev: { payload: { sessionId: string; data: string } }) => void;
        setActiveAgent: (id: CliAgentId | null) => void;
        pathsInteractiveEnabled: () => boolean;
        inspectLiveAgentWriteSurface: (id: CliAgentId | null) => {
          fieldMatch: string;
          hasConfirmedEmptyField: boolean;
          hasAlternateReturnAmbiguity: boolean;
        };
        submitFromAgentComposer: (text: string) => Promise<void>;
        appendToPrompt: (text: string, opts?: { requirePathInteractions?: boolean }) => Promise<boolean>;
        forwardTerminalInput: (data: string) => Promise<void>;
        setGeneration: (next: number) => void;
      };
      const disposable = api.installBufferChange();
      const deliver = async (...chunks: string[]) => {
        for (const data of chunks) {
          pendingParse = deferred<void>();
          api.onTerminalOutputEvent({
            payload: { sessionId: localSessionId.value!, data },
          });
          await pendingParse.promise;
          pendingParse = null;
        }
        await tick();
      };
      const resolveLookup = async (idx: number, reply: CliAgentId | null) => {
        expect(lookups[idx]?.reply).toBe("pending");
        lookups[idx]!.reply = reply;
        lookups[idx]!.resolve(reply);
        await tick();
      };
      const dispose = () => {
        for (const q of lookups) {
          if (q.reply === "pending") q.resolve(null);
        }
        disposable.dispose();
        term.dispose();
      };
      return {
        term,
        activeAgentId,
        localSessionId,
        writes,
        lookups,
        deliver,
        resolveLookup,
        dispose,
        retire(nextSession: string, nextGen: number) {
          localSessionId.value = nextSession;
          bindings.bootstrapGeneration = nextGen;
          api.setGeneration(nextGen);
        },
        ...api,
      };
    };

    // 1. Joined enter->leave in a single PTY chunk holds IMMEDIATELY inside onBufferChange (before
    //    post-parse callback settles) and triggers exactly one native lookup; physical keyboard still
    //    reaches PTY while generated Composer/Explorer writes hold cleanly.
    {
      const h = createBufferHarness("codex");
      try {
        await h.deliver(field);
        const heldDuringBufferChange: boolean[] = [];
        const spy = h.term.buffer.onBufferChange((buf) => {
          if (buf.type === "normal") {
            heldDuringBufferChange.push(h.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity);
          }
        });
        await h.deliver(enter + leave + field);
        spy.dispose();
        expect(heldDuringBufferChange).toEqual([true]);
        expect(h.term.buffer.active.type).toBe("normal");
        expect(h.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
        expect(h.lookups).toHaveLength(1);
        await expect(h.submitFromAgentComposer("blocked")).rejects.toThrow(/Could not send to the agent/i);
        expect(await h.appendToPrompt("/demo/a.ts", { requirePathInteractions: false })).toBe(false);
        expect(h.writes).toEqual([]);
        // Direct physical keyboard remains unrestricted while held.
        await h.forwardTerminalInput("k");
        expect(h.writes).toEqual([{ sessionId: "session-a", data: "k" }]);
        // Confirmed live same-agent resolves hold.
        await h.resolveLookup(0, "codex");
        expect(h.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);
      } finally {
        h.dispose();
      }
    }

    // 2. Joined leave->enter in a single chunk ends on alternate buffer with zero lookups and live authority.
    {
      const h = createBufferHarness("codex");
      try {
        await h.deliver(field, enter, leave + enter + field);
        expect(h.term.buffer.active.type).toBe("alternate");
        expect(h.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);
        expect(h.inspectLiveAgentWriteSurface("codex").hasConfirmedEmptyField).toBe(true);
        expect(h.lookups).toHaveLength(0);
      } finally {
        h.dispose();
      }
    }

    // 3. Split and byte-by-byte fragmented enter & leave (plus ?1047h/?1047l alias) trigger hold + 1 lookup
    //    without redundant lookups on intermediate CSI fragments.
    for (const [label, seq] of [
      ["split-leave", [enter, leave.slice(0, 5), leave.slice(5) + field]],
      ["byte-by-byte-enter-leave", [...enter.split(""), ...leave.split(""), field]],
      ["alt-1047-alias", ["\x1b[?1047h", "\x1b[?1047l" + field]],
    ] as const) {
      const h = createBufferHarness("codex");
      try {
        await h.deliver(field, ...seq);
        expect(h.term.buffer.active.type, label).toBe("normal");
        expect(h.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity, label).toBe(true);
        expect(h.lookups, label).toHaveLength(1);
      } finally {
        h.dispose();
      }
    }

    // 4. Recognized shell exit (including fragmented CSI leave) clears agent, restores path interactions, 0 lookups;
    //    redraw with shell-like tail keeps agent under hold + 1 lookup.
    {
      const hExit = createBufferHarness("codex");
      try {
        await hExit.deliver(field, enter, leave.slice(0, 5), `${leave.slice(5)}\r\n\x1b[2K${shell}`);
        expect(hExit.activeAgentId.value).toBeNull();
        expect(hExit.pathsInteractiveEnabled()).toBe(true);
        expect(hExit.lookups).toHaveLength(0);
      } finally {
        hExit.dispose();
      }

      const hRedraw = createBufferHarness("codex");
      try {
        await hRedraw.deliver(field, enter, `${leave}\x1b[2J\x1b[H${shell}`);
        expect(hRedraw.activeAgentId.value).toBe("codex");
        expect(hRedraw.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
        expect(hRedraw.lookups).toHaveLength(1);
      } finally {
        hRedraw.dispose();
      }
    }

    // 5. Ordinary steady normal output (even containing no-op `\x1b[?1049l` while already on normal buffer)
    //    and ordinary redraws while already held trigger ZERO redundant native lookups.
    {
      const hSteady = createBufferHarness("codex");
      try {
        await hSteady.deliver(field, field, "\x1b[0m", `${leave}${field}`);
        expect(hSteady.term.buffer.active.type).toBe("normal");
        expect(hSteady.inspectLiveAgentWriteSurface("codex").hasConfirmedEmptyField).toBe(true);
        expect(hSteady.lookups).toHaveLength(0);

        await hSteady.deliver(enter, leave + field);
        expect(hSteady.lookups).toHaveLength(1);
        await hSteady.deliver(field, "\x1b[0m", field);
        expect(hSteady.lookups).toHaveLength(1);
        expect(hSteady.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
      } finally {
        hSteady.dispose();
      }
    }

    // 6. Stale lookup resolving after alternate re-entry or after retired generation cannot unlock a newer hold.
    {
      const hReentry = createBufferHarness("codex");
      try {
        await hReentry.deliver(field, enter, leave + field);
        expect(hReentry.lookups).toHaveLength(1);
        await hReentry.deliver(enter + field);
        expect(hReentry.term.buffer.active.type).toBe("alternate");
        expect(hReentry.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);
        await hReentry.resolveLookup(0, "codex");
        await hReentry.deliver(leave + field);
        expect(hReentry.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
        expect(hReentry.lookups).toHaveLength(2);
        await hReentry.resolveLookup(1, "codex");
        expect(hReentry.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);
      } finally {
        hReentry.dispose();
      }

      const hGen = createBufferHarness("codex");
      try {
        await hGen.deliver(field, enter, leave + field);
        hGen.retire("session-b", 11);
        await hGen.deliver(enter, leave + field);
        expect(hGen.lookups).toHaveLength(2);
        await hGen.resolveLookup(0, "codex");
        expect(hGen.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(true);
        await hGen.resolveLookup(1, "codex");
        expect(hGen.inspectLiveAgentWriteSurface("codex").hasAlternateReturnAmbiguity).toBe(false);
      } finally {
        hGen.dispose();
      }
    }
  });

  const writeTermP14 = (term: Terminal, data: string) =>
    new Promise<void>((resolve) => term.write(data, resolve));

  const compileSfcSubset = (
    names: readonly string[],
    bindings: Record<string, unknown>,
    prelude = "",
  ) => {
    const decls = names.map((name) => {
      const node = setupAst.statements.find(
        (stmt) => ts.isFunctionDeclaration(stmt) && stmt.name?.text === name,
      );
      if (!node) throw new Error(`Missing TerminalPane function ${name}`);
      return node.getText(setupAst);
    });
    const js = ts.transpileModule(`${prelude}\n${decls.join("\n")}`, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    const keys = Object.keys(bindings);
    return new Function(...keys, `${js}\nreturn { ${names.join(", ")} };`)(
      ...keys.map((k) => bindings[k]),
    );
  };

  it("preserves closed-box Explorer pre-caret and post-caret spaces across insert, erase, and submit (P14 Cause A)", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 80 });
    try {
      const edge = 49;
      let field = "";
      let caret = 0;
      const submitted: string[] = [];
      const paint = async () => {
        const lines = [
          `╭${"─".repeat(edge - 1)}╮`,
          `${`│ › ${field}`.padEnd(edge, " ")}│`,
          `╰${"─".repeat(edge - 1)}╯`,
          "? for shortcuts",
        ];
        await writeTermP14(term, `\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[2;${5 + caret}H`);
      };
      await paint();
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid, data) => {
          if (data === "\r") {
            submitted.push(field);
            return;
          }
          if (data === "\x1b[D") {
            caret = Math.max(0, caret - 1);
          } else if (/^\x7f+$/.test(data)) {
            const n = Math.min(caret, data.length);
            field = field.slice(0, caret - n) + field.slice(caret);
            caret -= n;
          } else {
            field = field.slice(0, caret) + data + field.slice(caret);
            caret += data.length;
          }
          await paint();
        },
      });
      await h.send("A  ");
      expect(await h.appendToPrompt("/demo/file.ts", { requirePathInteractions: false })).toBe(true);
      expect(field).toBe("A  /demo/file.ts");
      expect(h.draftInput.value).toBe("A  /demo/file.ts");

      // Erasing the exact recorded length empties BOTH physical field and local draft cleanly.
      await h.send("\x7f".repeat(h.draftInput.value.length));
      expect(field).toBe("");
      expect(h.draftInput.value).toBe("");
      await h.send("\r");
      expect(submitted).toEqual([""]);
      expect(h.tracker.snapshot().status).not.toBe("working");

      // Leading single space inside closed box inserts once with no extra separator.
      await h.send(" ");
      expect(await h.appendToPrompt("/demo/file.ts", { requirePathInteractions: false })).toBe(true);
      expect(field).toBe(" /demo/file.ts");
      expect(h.draftInput.value).toBe(" /demo/file.ts");

      // Post-caret acknowledged spaces (`Hello  ` then Left twice) stay reconciled on shadow draft.
      await h.send("\x7f".repeat(h.draftInput.value.length));
      await h.send("Hello  ");
      await h.send("\x1b[D");
      await h.send("\x1b[D");
      expect(caret).toBe(5);
      expect(await h.appendToPrompt("/demo/file.ts", { requirePathInteractions: false })).toBe(true);
      expect(field).toBe("Hello /demo/file.ts  ");
      expect(h.draftInput.value).toBe("Hello /demo/file.ts  ");
    } finally {
      term.dispose();
    }
  });

  it("enforces enclosed framed/quoted and unboxed whitespace-only field ownership across Composer, Source, History, and physical Enter (P14 Cause B)", async () => {
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };
    const footer = [
      "",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "? for shortcuts",
    ];
    const cases = [
      { name: "cue", box: false, line2: "Fix plan mode bug", expectWorkingOnEnter: true },
      { name: "boxed-shortcuts", box: true, line2: "? for shortcuts", expectWorkingOnEnter: true },
      { name: "whitespace-only", box: false, line2: "  ", expectWorkingOnEnter: false },
    ] as const;

    for (const spec of cases) {
      const term = new Terminal({ allowProposedApi: true, rows: 16, cols: 90 });
      try {
        const edge = 55;
        const rows = spec.box
          ? [
              `╭${"─".repeat(edge - 1)}╮`,
              `${"│ › ".padEnd(edge, " ")}│`,
              `${`│   ${spec.line2}`.padEnd(edge, " ")}│`,
              `╰${"─".repeat(edge - 1)}╯`,
              ...footer,
            ]
          : ["› ", `  ${spec.line2}`, ...footer];
        const cy = spec.box ? 2 : 1;
        const cx = spec.box ? 5 : 3;
        await writeTermP14(term, `\x1b[2J\x1b[H${rows.join("\r\n")}\x1b[${cy};${cx}H`);

        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
          sourceControlTarget: target,
        });
        await h.send("\x1b\r");
        await h.send(spec.line2);
        await h.send("\x1b[A");
        h.writes.length = 0;

        await expect(h.submitFromAgentComposer("Review public wording")).rejects.toThrow(
          /Finish the current terminal prompt/i,
        );
        await expect(h.sendAgentPrompt("Review public wording", target)).rejects.toThrow(
          /Finish the current terminal input/i,
        );
        expect(await h.runProgrammaticCommand("Review public wording", "history")).toBe(false);
        expect(h.writes).toHaveLength(0);

        await h.send("\r");
        expect(h.writes.map((w) => w.data)).toEqual(["\r"]);
        if (spec.expectWorkingOnEnter) {
          expect(h.tracker.snapshot().status, spec.name).toBe("working");
        } else {
          expect(h.tracker.snapshot().status, spec.name).not.toBe("working");
        }
      } finally {
        term.dispose();
      }
    }
  });

  it("acknowledges early-promotion shell agent launches across pwsh and cmd without duplicating history or missing Done (P14 Cause C)", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80 });
    try {
      await writeTermP14(term, "\x1b[2J\x1b[HPS C:\\Demo> ");
      const emittedHistory: string[] = [];
      const localSessionId = { value: "session-a" as string | null };
      const activeAgentId = { value: null as CliAgentId | null };
      const draftInput = { value: "" };
      const lastNonEmptyDraft = { value: "" };
      const pendingInput = { value: "" };
      const suggestion = { value: null as string | null };
      const suggestionLoading = { value: false };
      const terminalInputQueue = createGenerationInputQueue();
      const tracker = createAgentTurnTracker();
      const markers = createArmedExitMarkerTracker();

      const runPhysicalEarly = async (shellId: string, cmd: string) => {
        emittedHistory.length = 0;
        activeAgentId.value = null;
        draftInput.value = "";
        lastNonEmptyDraft.value = "";
        pendingInput.value = "";
        tracker.onAgentChanged(null);
        markers.clear();
        const api = compileSfcSubset(
          [
            "clearDraftState",
            "rememberDraftInput",
            "setSuggestionValue",
            "clearSuggestion",
            "markAgentLaunchState",
            "setActiveAgent",
            "armExitMarkerForLaunch",
            "tryAcknowledgeIntendedEarlyAgentLaunch",
            "isInputGenerationCurrent",
            "waitForInputSlot",
            "isSlashAgentCommand",
            "planAugmentedEnterPayload",
            "recordShellCommand",
            "resolveEnterCommandLine",
            "getActiveDraft",
            "prepareAcknowledgedAgentEdit",
            "stageAgyWrite",
            "forwardTerminalInput",
          ],
          {
            disposed: false,
            terminal: term,
            localSessionId,
            bootstrapGeneration: 1,
            activeAgentId,
            tuiModeActive: { value: false },
            agentComposerOpen: { value: false },
            draftInput,
            lastNonEmptyDraft,
            pendingInput,
            suggestion,
            suggestionLoading,
            terminalInputQueue,
            turnTracker: tracker,
            armedExitMarkers: markers,
            isSshSession: { value: false },
            agentExitDisposition: { value: "unknown" },
            agentExitHandledLocally: { value: false },
            agentExitConfirmPending: { value: false },
            promptClearSuppressUntil: { value: 0 },
            awaitingOutputSinceFocus: { value: false },
            launchError: { value: null },
            bootstrapAwaitingLayout: false,
            pendingBootstrapInput: [],
            pendingInputFlush: null,
            blockRenderer: null,
            props: { paneId: "pane-c", shellId, active: true, tabActive: true },
            window: { clearTimeout() {}, setTimeout() { return 1; } },
            explicitSignalCoalescer: { cancelAll() {} },
            sessionLifecycle: { canSend: () => true, isEnding: () => false },
            clearAgentExitTracking: () => {},
            clearPendingAgentExitMarker: () => markers.clear(),
            markAgentExitHandledLocally: () => {},
            applyTurnTransition: () => {},
            scheduleLiveScreenInspect: () => {},
            syncActiveAgentFromProcess: () => {},
            scheduleSuggestion: () => {},
            finalizeExchange: () => {},
            emit: (ev: string, val: unknown) => {
              if (ev === "commandSubmitted" && typeof val === "string") emittedHistory.push(val);
            },
            agentLaunchPromptClearSuppressUntil,
            normalizeSubmittedCommand,
            isRecordableCommand: (value: string) => value.trim().length > 0,
            detectCliAgent,
            classifyTerminalInputSubmit,
            prepareLiveScreenAnalysis,
            captureXtermLiveBottomScreen,
            applyTerminalInputDraft,
            getTerminalSubmitBoundaries,
            mayEditAgentDraft,
            inspectOpaqueAgentComposerInput,
            readTerminalCurrentInput,
            resolveTerminalDraftInput,
            planTypedEnterExitMarker,
            planShellCommandExitMarker,
            commandHasAgentPromptArg,
            readAgyLaunchLiteral,
            isAgentExitCommand,
            writeSession: async (_sid: string, data: string) => {
              if (data.includes("\r")) {
                api.setActiveAgent("codex", false, { cleanExit: false });
              }
            },
          },
          "let suggestionRequestId = 0; let suggestionOccurrenceId = 0; let exitMarkerCorroborateTimer; let sshExitFallbackTimer; let capturingResponse = false; let responseBuffer = ''; let lastSubmittedCommand = ''; let promptScanBuffer = '';",
        );
        await api.forwardTerminalInput(cmd);
        await api.forwardTerminalInput("\r");
        return {
          status: tracker.snapshot().status,
          turnActive: tracker.snapshot().turnActive,
          armed: markers.getArmed()?.agentId ?? null,
          history: emittedHistory.slice(),
          doneOnZeroExit: tracker.onAgentChanged(null, { cleanExit: true }).actionableNotification?.kind ?? null,
        };
      };

      const pwshPrompt = await runPhysicalEarly("pwsh", 'codex "Summarize public notes"');
      expect(pwshPrompt).toEqual({
        status: "working",
        turnActive: true,
        armed: "codex",
        history: ['codex "Summarize public notes"'],
        doneOnZeroExit: "done",
      });

      const cmdPrompt = await runPhysicalEarly("cmd", 'codex "Summarize public notes"');
      expect(cmdPrompt).toEqual({
        status: "working",
        turnActive: true,
        armed: null,
        history: ['codex "Summarize public notes"'],
        doneOnZeroExit: "done",
      });

      const pwshBare = await runPhysicalEarly("pwsh", "codex");
      expect(pwshBare).toEqual({
        status: "unknown",
        turnActive: false,
        armed: "codex",
        history: ["codex"],
        doneOnZeroExit: null,
      });
    } finally {
      term.dispose();
    }
  });

  it("pins async exit-marker process corroboration to exact observation identity across replacement incarnations (P14 Cause D)", async () => {
    for (const mode of ["stale-alive", "stale-null-same", "stale-null-other"] as const) {
      let clock = 1000;
      let incarnation = 1;
      const role = { value: "codex" as CliAgentId | null };
      const session = { value: "session-a" as string | null };
      const markers = createArmedExitMarkerTracker(() => clock);
      const query = deferred<string | null>();
      const applied: unknown[] = [];
      const timers: Array<() => void> = [];
      const api = compileSfcSubset(
        ["handleAgentExitMarker", "scheduleExitMarkerProcessCorroboration"],
        {
          disposed: false,
          isSshSession: { value: false },
          activeAgentId: role,
          localSessionId: session,
          bootstrapGeneration: 1,
          terminalInputQueue: { roleIncarnation: () => incarnation },
          parseDetectedCliAgentId,
          queryTerminalActiveAgent: () => query.promise,
          armedExitMarkers: markers,
          EXIT_MARKER_CORROBORATE_DELAY_MS: 120,
          window: {
            setTimeout: (cb: () => void) => {
              timers.push(cb);
              return timers.length;
            },
            clearTimeout: () => {},
          },
          applyCorroboratedExitMarker: (corroborated: unknown) => applied.push(corroborated),
        },
        "let exitMarkerCorroborateTimer;",
      );
      markers.arm({ sessionId: "session-a", generation: 1, agentId: "codex", roleIncarnation: 1 });
      api.handleAgentExitMarker(0);
      clock += 120;
      timers.shift()!(); // Starts async query for incarnation 1

      // Replace incarnation 1 -> 3 (same provider or claude) with its own armed + observed marker.
      role.value = null;
      incarnation += 1;
      markers.clear();
      role.value = mode === "stale-null-other" ? "claude" : "codex";
      incarnation += 1;
      markers.arm({
        sessionId: "session-a",
        generation: 1,
        agentId: role.value,
        roleIncarnation: incarnation,
      });
      api.handleAgentExitMarker(1);
      const replacementObsId = markers.getPending("session-a", 1)?.observationId;
      expect(replacementObsId).toBeGreaterThan(0);

      query.resolve(mode === "stale-alive" ? "codex" : null);
      await tick();

      expect(markers.getPending("session-a", 1)?.observationId, mode).toBe(replacementObsId);
      expect(markers.getPending("session-a", 1)?.roleIncarnation, mode).toBe(3);
      expect(applied, mode).toHaveLength(0);
    }
  });

  it("holds generated Enter on whole-row closed-box echo until caret returns inside valid box bounds (P14 Cause E)", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 80 });
    try {
      const edge = 45;
      const expected = "Public wording";
      const top = `╭${"─".repeat(edge - 1)}╮`;
      const bottom = `╰${"─".repeat(edge - 1)}╯`;
      await writeTermP14(
        term,
        `\x1b[2J\x1b[H${top}\r\n${"│ › ".padEnd(edge, " ")}│\r\n${bottom}\r\n? for shortcuts\x1b[2;5H`,
      );
      const payloadSent = deferred<void>();
      const enterCols: number[] = [];
      const h = createPasteHarness({
        agentId: "codex",
        terminal: term,
        composerOpen: true,
        writeImpl: async (_sid, data) => {
          if (data.startsWith("\x1b[200~")) payloadSent.resolve();
          if (data === "\r") enterCols.push(term.buffer.active.cursorX);
        },
      });
      const sendPromise = h.submitFromAgentComposer(expected);
      await payloadSent.promise;
      await tick();

      // Natural whole-row write leaves cursorX at 46 (> right rail 45) -> MUST NOT emit Enter yet.
      await writeTermP14(term, `\x1b[2;1H${`│ › ${expected}`.padEnd(edge, " ")}│`);
      await new Promise((r) => setTimeout(r, 70));
      expect(enterCols).toEqual([]);

      // Reposition caret inside [4, 45) -> emits Enter once at valid column 18.
      await writeTermP14(term, `\x1b[2;${4 + expected.length + 1}H`);
      await sendPromise;
      expect(enterCols).toEqual([4 + expected.length]);
    } finally {
      term.dispose();
    }
  });

  it("binds suggestion acceptance to private per-pane occurrence identity across Escape and identical republication (P14 Cause F)", async () => {
    let nextHint: string | null = "public example";
    const gate = deferred<void>();
    const atPort = deferred<void>();
    const localSessionId = { value: "session-a" as string | null };
    const activeAgentId = { value: null as CliAgentId | null };
    const draftInput = { value: "pu" };
    const lastNonEmptyDraft = { value: "pu" };
    const suggestion = { value: null as string | null };
    const suggestionLoading = { value: false };
    const terminalInputQueue = createGenerationInputQueue();
    const writes: string[] = [];
    let blockFirst = true;

    const api = compileSfcSubset(
      [
        "clearDraftState",
        "rememberDraftInput",
        "commitDirectPromptInsertion",
        "setSuggestionValue",
        "clearSuggestion",
        "requestSuggestion",
        "acceptSuggestion",
        "appendToPrompt",
        "isInputGenerationCurrent",
        "waitForInputSlot",
      ],
      {
        disposed: false,
        terminal: null,
        localSessionId,
        bootstrapGeneration: 1,
        activeAgentId,
        draftInput,
        lastNonEmptyDraft,
        pendingInput: { value: "" },
        suggestion,
        suggestionLoading,
        exchanges: { value: [] },
        autocompleteSettings: { value: { commandContextCount: 2 } },
        paneCwd: { value: "/repo" },
        terminalInputQueue,
        turnTracker: createAgentTurnTracker(),
        blockRenderer: null,
        pendingBootstrapInput: [],
        pendingInputFlush: null,
        sessionLifecycle: { canSend: () => true, isEnding: () => false },
        pathsInteractiveEnabled: () => true,
        canSuggest: () => true,
        getActiveDraft: () => draftInput.value,
        getAutocompleteDraft: () => draftInput.value,
        applyTerminalInputDraft,
        getTerminalSubmitBoundaries,
        mayEditAgentDraft,
        fetchTerminalAutocompleteSuggestion: async () => nextHint,
        writeSession: async (_sid: string, data: string) => {
          if (blockFirst && data.includes("/noop")) {
            blockFirst = false;
            atPort.resolve();
            await gate.promise;
            throw new Error("aborted predecessor");
          }
          writes.push(data);
        },
      },
      "let suggestionRequestId = 0; let suggestionOccurrenceId = 0;",
    );

    await api.requestSuggestion("pu");
    expect(suggestion.value).toBe("public example");
    expect("_occurrenceId" in suggestion).toBe(false);

    const blocker = api.appendToPrompt("/noop", { requirePathInteractions: false });
    await atPort.promise;
    const dismissedTab = api.acceptSuggestion();
    api.clearSuggestion();
    expect(suggestion.value).toBeNull();
    expect("_occurrenceId" in suggestion).toBe(false);

    // Republish identical text after Escape.
    nextHint = "public example";
    await api.requestSuggestion("pu");
    expect(suggestion.value).toBe("public example");

    gate.resolve();
    await blocker;
    expect(await dismissedTab).toBe(false);
    expect(writes).toEqual([]);
    expect(draftInput.value).toBe("pu");

    // A fresh explicit Tab accepts the newly published occurrence once.
    expect(await api.acceptSuggestion()).toBe(true);
    expect(writes).toEqual(["blic example"]);
    expect(draftInput.value).toBe("public example");

    // Verify TerminalPane.vue declares private suggestionOccurrenceId cleanly without ad hoc
    // ref properties or optional chaining on turnTracker.acknowledgeInitialPromptLaunch.
    expect(setupContent).toMatch(/let\s+suggestionOccurrenceId\s*=\s*0\s*;/);
    expect(setupContent).not.toContain("SuggestionOccurrenceHost");
    expect(setupContent).not.toContain("_occurrenceId");
    expect(setupContent).not.toContain("acknowledgeInitialPromptLaunch?.");
  });

  it("retains mixed prose-and-cue unboxed drafts and seeds Working past first screen-only Ready before write ACK (P14 preflight)", async () => {
    for (const mixedSecondRow of [
      "Review public notes · ? for shortcuts",
      "? for shortcuts · Review public notes",
    ]) {
      const term = new Terminal({ allowProposedApi: true, rows: 16, cols: 100 });
      try {
        await writeTermP14(
          term,
          `\x1b[2J\x1b[H› \r\n  ${mixedSecondRow}\r\n\r\n  gpt-5.4 high · 100% left · C:\\Demo\\\r\n  fixture\\worktree\x1b[1;3H`,
        );
        const target: SourceControlAgentTarget = {
          paneId: "pane-test",
          sessionId: "session-a",
          agentId: "codex",
          cwd: "/repo",
          repoRoot: "/repo",
          scopeKey: "pane:pane-test",
        };
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
          sourceControlTarget: target,
        });
        await h.send("\x1b[A");
        h.writes.length = 0;
        await expect(h.submitFromAgentComposer("Review public wording")).rejects.toThrow(
          /Finish the current terminal prompt before sending/i,
        );
        await expect(h.sendAgentPrompt("Review public wording", target)).rejects.toThrow(
          /Finish the current terminal input before sending/i,
        );
        expect(h.writes).toEqual([]);
        await h.send("\r");
        expect(h.writes.map((w) => w.data)).toEqual(["\r"]);
        expect(h.tracker.snapshot().status).toBe("working");
      } finally {
        term.dispose();
      }
    }

    for (const [cmd, expectWorking] of [
      ['codex "Summarize public notes"', true],
      ["codex", false],
    ] as const) {
      const writeAck = deferred<void>();
      const writeStarted = deferred<void>();
      const h = createPasteHarness({
        agentId: null,
        writeImpl: async () => {
          writeStarted.resolve();
          await writeAck.promise;
        },
      });
      const launchPromise = h.runProgrammaticCommand(cmd, "launcher");
      await writeStarted.promise;
      h.setActiveAgent("codex", true);
      h.tracker.onScreenSnapshot(READY_SCREEN);
      expect(h.tracker.snapshot()).toMatchObject({ status: "idle", turnActive: false });
      writeAck.resolve();
      expect(await launchPromise).toBe(true);
      expect(h.tracker.snapshot().status).toBe(expectWorking ? "working" : "idle");
      expect(h.tracker.snapshot().turnActive).toBe(expectWorking);
      const exitTransition = h.tracker.onAgentChanged(null, { cleanExit: true });
      expect(exitTransition.actionableNotification?.kind ?? null).toBe(
        expectWorking ? "done" : null,
      );
    }
  });

  it("reconciles acknowledged boxed multiline trailing spaces above the current caret across Explorer insert, kill, erase, and Enter (P15 R12-03)", async () => {
    for (const [box, line1, nspaces] of [
      [true, "Alpha", 2],
      [true, "Café", 2],
      [true, "Alpha", 0],
      [false, "Alpha", 2],
    ] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 16, cols: 100 });
      try {
        let field = "";
        let caret = 0;
        const received: string[] = [];
        const paint = async () => {
          const lines = field.split("\n");
          const before = field.slice(0, caret).split("\n");
          const cy = before.length - 1;
          const cx = before[before.length - 1]!.length;
          const edge = 62;
          const body = lines.map((s, i) => (box ? "│ " : "") + (i ? "  " : "› ") + s);
          const frame = box
            ? [`╭${"─".repeat(edge - 1)}╮`, ...body.map((s) => `${s.padEnd(edge)}│`), `╰${"─".repeat(edge - 1)}╯`]
            : body;
          await writeTermP14(
            term,
            `\x1b[2J\x1b[H${[...frame, "", "? for shortcuts"].join("\r\n")}\x1b[${cy + 1 + Number(box)};${cx + 3 + (box ? 2 : 0)}H`,
          );
        };
        const insertStr = (s: string) => {
          field = field.slice(0, caret) + s + field.slice(caret);
          caret += s.length;
        };
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          writeImpl: async (_sid, data) => {
            if (data === "\x1b[D") caret = Math.max(0, caret - 1);
            else if (data === "\x1b[C") caret = Math.min(field.length, caret + 1);
            else if (data === "\x7f") {
              if (caret > 0) {
                field = field.slice(0, caret - 1) + field.slice(caret);
                caret -= 1;
              }
            } else if (data === "\x0b") field = field.slice(0, caret);
            else if (data === "\r") received.push(field);
            else if (data === "\x1b\r") insertStr("\n");
            else insertStr(data);
            await paint();
          },
        });
        await paint();
        await h.send(line1);
        await h.send("\x1b\r");
        await h.send("Beta");
        expect(await h.appendToPrompt("/one", { requirePathInteractions: false })).toBe(true);
        expect(field).toBe(`${line1}\nBeta /one`);
        expect(h.draftInput.value).toBe(field);

        while (caret > line1.length) await h.send("\x1b[D");
        if (nspaces > 0) await h.send(" ".repeat(nspaces));
        await h.send("\x1b[C");
        expect(h.draftInput.value).toBe(`${line1}${" ".repeat(nspaces)}\nBeta /one`);

        expect(await h.appendToPrompt("/two", { requirePathInteractions: false })).toBe(true);
        const expected = `${line1}${" ".repeat(nspaces)}\n/twoBeta /one`;
        expect(field, `${box}/${line1}/${nspaces}`).toBe(expected);
        expect(h.draftInput.value, `${box}/${line1}/${nspaces}`).toBe(expected);

        await h.send("\x0b");
        for (let i = 0; i < 10; i += 1) await h.send("\x7f");
        expect(h.draftInput.value, `${box}/${line1}/${nspaces} after erase`).toBe(field);
        await h.send("\r");
        expect(received).toEqual([field]);
        expect(h.tracker.snapshot().status === "working").toBe(Boolean(field.trim()));
      } finally {
        term.dispose();
      }
    }
  });

  it("acknowledges early-promotion shell launches across pasted CR/CRLF/LF and pre-bootstrap single/split FIFO chunks while blocking wrong provider (P15 R12-06)", async () => {
    const command = 'codex "Summarize public notes"';

    const runRoute = async (
      mode: "paste-cr" | "paste-crlf" | "paste-lf" | "bootstrap-single" | "bootstrap-split",
      promotedAgent: CliAgentId | null,
    ) => {
      const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80 });
      try {
        const emittedHistory: string[] = [];
        const localSessionId = {
          value: mode.startsWith("bootstrap") ? (null as string | null) : "session-a",
        };
        let canSendNow = !mode.startsWith("bootstrap");
        const activeAgentId = { value: null as CliAgentId | null };
        const draftInput = { value: "" };
        const lastNonEmptyDraft = { value: "" };
        const pendingInput = { value: "" };
        const suggestion = { value: null as string | null };
        const suggestionLoading = { value: false };
        const pendingBootstrapInput: unknown[] = [];
        const terminalInputQueue = createGenerationInputQueue();
        const tracker = createAgentTurnTracker();
        const markers = createArmedExitMarkerTracker();
        const clipboardText =
          mode === "paste-crlf"
            ? `${command}\r\n`
            : mode === "paste-lf"
              ? `${command}\n`
              : `${command}\r`;

        const api = compileSfcSubset(
          [
            "clearDraftState",
            "rememberDraftInput",
            "setSuggestionValue",
            "clearSuggestion",
            "markAgentLaunchState",
            "setActiveAgent",
            "armExitMarkerForLaunch",
            "tryAcknowledgeIntendedEarlyAgentLaunch",
            "isInputGenerationCurrent",
            "waitForInputSlot",
            "flushPendingBootstrapInput",
            "isSlashAgentCommand",
            "planAugmentedEnterPayload",
            "recordShellCommand",
            "resolveEnterCommandLine",
            "getActiveDraft",
            "prepareAcknowledgedAgentEdit",
            "stageAgyWrite",
            "forwardTerminalInput",
            "pasteClipboardText",
          ],
          {
            disposed: false,
            terminal: term,
            localSessionId,
            bootstrapGeneration: 1,
            activeAgentId,
            tuiModeActive: { value: false },
            agentComposerOpen: { value: false },
            draftInput,
            lastNonEmptyDraft,
            pendingInput,
            suggestion,
            suggestionLoading,
            terminalInputQueue,
            turnTracker: tracker,
            armedExitMarkers: markers,
            isSshSession: { value: false },
            agentExitDisposition: { value: "unknown" },
            agentExitHandledLocally: { value: false },
            agentExitConfirmPending: { value: false },
            promptClearSuppressUntil: { value: 0 },
            awaitingOutputSinceFocus: { value: false },
            launchError: { value: null },
            bootstrapAwaitingLayout: false,
            pendingBootstrapInput,
            blockRenderer: null,
            props: { paneId: "pane-r12-06", shellId: "pwsh", active: true, tabActive: true },
            window: { clearTimeout() {}, setTimeout() { return 1; } },
            explicitSignalCoalescer: { cancelAll() {} },
            sessionLifecycle: { canSend: (sid: string | null) => Boolean(sid && canSendNow), isEnding: () => false },
            clearAgentExitTracking: () => {},
            clearPendingAgentExitMarker: () => markers.clear(),
            markAgentExitHandledLocally: () => {},
            applyTurnTransition: () => {},
            scheduleLiveScreenInspect: () => {},
            syncActiveAgentFromProcess: () => {},
            scheduleSuggestion: () => {},
            finalizeExchange: () => {},
            bootstrapSession: async () => {},
            readClipboardText: async () => clipboardText,
            emit: (ev: string, val: unknown) => {
              if (ev === "commandSubmitted" && typeof val === "string") emittedHistory.push(val);
            },
            agentLaunchPromptClearSuppressUntil,
            normalizeSubmittedCommand,
            isRecordableCommand: (value: string) => value.trim().length > 0,
            detectCliAgent,
            classifyTerminalInputSubmit,
            prepareLiveScreenAnalysis,
            captureXtermLiveBottomScreen,
            applyTerminalInputDraft,
            getTerminalSubmitBoundaries,
            mayEditAgentDraft,
            inspectOpaqueAgentComposerInput,
            readTerminalCurrentInput,
            resolveTerminalDraftInput,
            planTypedEnterExitMarker,
            planShellCommandExitMarker,
            commandHasAgentPromptArg,
            readAgyLaunchLiteral,
            isAgentExitCommand,
            writeSession: async (_sid: string, data: string) => {
              if (promotedAgent && /[\r\n]/.test(data)) {
                api.setActiveAgent(promotedAgent, false, { cleanExit: false });
              }
            },
          },
          "let suggestionRequestId = 0; let suggestionOccurrenceId = 0; let exitMarkerCorroborateTimer; let sshExitFallbackTimer; let capturingResponse = false; let responseBuffer = ''; let lastSubmittedCommand = ''; let promptScanBuffer = ''; let pendingInputFlush = null;",
        );

        let handled: boolean | null = null;
        if (mode.startsWith("paste-")) {
          await writeTermP14(term, "\x1b[2J\x1b[HPS C:\\Demo> ");
          handled = await api.pasteClipboardText();
        } else {
          const chunks = mode === "bootstrap-split" ? [command, "\r"] : [`${command}\r`];
          for (const ch of chunks) await api.forwardTerminalInput(ch);
          localSessionId.value = "session-a";
          canSendNow = true;
          await api.flushPendingBootstrapInput();
        }
        return {
          handled,
          active: activeAgentId.value,
          status: tracker.snapshot().status,
          turnActive: tracker.snapshot().turnActive,
          history: emittedHistory.slice(),
          doneOnZeroExit: tracker.onAgentChanged(null, { cleanExit: true }).actionableNotification?.kind ?? null,
        };
      } finally {
        term.dispose();
      }
    };

    for (const mode of [
      "paste-cr",
      "paste-crlf",
      "paste-lf",
      "bootstrap-single",
      "bootstrap-split",
    ] as const) {
      for (const promoted of [null, "codex"] as const) {
        const res = await runRoute(mode, promoted);
        expect(res.active, `${mode}/${promoted}`).toBe("codex");
        expect(res.status, `${mode}/${promoted}`).toBe("working");
        expect(res.turnActive, `${mode}/${promoted}`).toBe(true);
        expect(res.history, `${mode}/${promoted}`).toEqual([command]);
        expect(res.doneOnZeroExit, `${mode}/${promoted}`).toBe("done");
        if (mode.startsWith("paste-")) {
          expect(res.handled, `${mode}/${promoted}`).toBe(true);
        }
      }
      const wrong = await runRoute(mode, "claude");
      expect(wrong.active, `${mode}/claude`).toBe("claude");
      expect(wrong.status, `${mode}/claude`).toBe("unknown");
      expect(wrong.history, `${mode}/claude`).toEqual([]);
      if (mode.startsWith("paste-")) {
        expect(wrong.handled, `${mode}/claude`).toBe(false);
      }
    }
  });

  it("holds authored adjacent and blank-separated context-shaped drafts on Composer/Source while keeping physical Enter working and detached labels empty (P15 pre-freeze)", async () => {
    const contextLiteral = `100% context left${" ".repeat(11)}Review public notes`;
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    const runScenario = async (
      specRows: string[],
      footerRows: string[],
      route: "composer" | "source" | "physical",
    ) => {
      const term = new Terminal({ cols: 100, rows: 18, allowProposedApi: true });
      let lines = [""];
      let curRow = 0;
      let curCol = 0;
      const submitted: string[] = [];
      let phase: "setup" | "op" = "setup";
      const opWrites: string[] = [];

      const paint = async () => {
        const body = lines.map((entry, idx) => `${idx === 0 ? "› " : "  "}${entry}`);
        const all = [...body, ...footerRows];
        await writeTermP14(
          term,
          `\x1b[2J\x1b[H${all.join("\r\n")}\x1b[${curRow + 1};${curCol + 3}H`,
        );
      };
      const insertText = (text: string) => {
        const parts = text.replace(/\r\n|\r/g, "\n").split("\n");
        const left = lines[curRow]!.slice(0, curCol);
        const right = lines[curRow]!.slice(curCol);
        if (parts.length === 1) {
          lines[curRow] = left + parts[0]! + right;
          curCol += parts[0]!.length;
          return;
        }
        lines.splice(
          curRow,
          1,
          left + parts[0]!,
          ...parts.slice(1, -1),
          parts[parts.length - 1]! + right,
        );
        curRow += parts.length - 1;
        curCol = parts[parts.length - 1]!.length;
      };

      try {
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: route === "composer",
          sourceControlTarget: target,
          writeImpl: async (_sid: string, data: string) => {
            if (phase === "op") opWrites.push(data);
            if (data === "\x1b\r") insertText("\n");
            else if (data === "\x1b[A") {
              curRow = Math.max(0, curRow - 1);
              curCol = Math.min(curCol, lines[curRow]!.length);
            } else if (data === "\r") {
              submitted.push(lines.join("\n"));
            } else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
              insertText(data.slice(6, -6));
            } else {
              insertText(data);
            }
            await paint();
          },
        });
        await paint();
        for (const part of specRows.slice(1)) {
          await h.send("\x1b\r");
          if (part) await h.send(part);
        }
        for (let i = 1; i < specRows.length; i += 1) {
          await h.send("\x1b[A");
        }
        phase = "op";
        let err: string | null = null;
        try {
          if (route === "composer") {
            await h.submitFromAgentComposer("Review public wording");
          } else if (route === "source") {
            await h.sendAgentPrompt("Review public wording", target);
          } else {
            await h.send("\r");
          }
        } catch (e) {
          err = String((e as Error)?.message ?? e);
        }
        return { opWrites, submitted, status: h.tracker.snapshot().status, err };
      } finally {
        term.dispose();
      }
    };

    // 1. Adjacent authored context-shaped row AND blank-separated authored context-shaped row:
    //    Composer & Source hold (0 writes); physical Enter submits full draft and enters Working.
    for (const [label, specRows] of [
      ["adjacent", ["", contextLiteral]],
      ["blank-separated", ["", "", contextLiteral]],
    ] as const) {
      for (const route of ["composer", "source"] as const) {
        const res = await runScenario([...specRows], ["", "? for shortcuts"], route);
        expect(res.opWrites, `${label}/${route}`).toEqual([]);
        expect(res.submitted, `${label}/${route}`).toEqual([]);
        expect(res.err, `${label}/${route}`).toMatch(/Finish the current terminal/i);
      }
      const phys = await runScenario([...specRows], ["", "? for shortcuts"], "physical");
      expect(phys.opWrites, `${label}/physical`).toEqual(["\r"]);
      expect(phys.submitted, `${label}/physical`).toEqual([specRows.join("\n")]);
      expect(phys.status, `${label}/physical`).toBe("working");
    }

    // 2. Genuinely detached external context-status labels (including punctuation and >6 words)
    //    allow Composer & Source to send only the selected phrase once.
    for (const label of [
      "Review public notes",
      "OTerm @ Home",
      "Sales & Support",
      "Public notes for the North Star launch",
    ]) {
      const extFooter = ["", `  100% context left${" ".repeat(11)}${label}`, "? for shortcuts"];
      for (const route of ["composer", "source"] as const) {
        const res = await runScenario([""], extFooter, route);
        expect(res.err, `external/${label}/${route}`).toBeNull();
        expect(res.opWrites.length, `external/${label}/${route}`).toBe(2);
        expect(res.submitted, `external/${label}/${route}`).toEqual(["Review public wording"]);
        expect(res.status, `external/${label}/${route}`).toBe("working");
      }
    }
  });

  it.each([
    ["grapheme", ""], ["scalar", "e"], ["scalar-nav", "e"],
    ["delayed", ""], ["unseen", ""], ["delayed-repaint", ""], ["delayed-fresh", ""],
    ["independent-footer", ""], ["late-scalar", "e"], ["combined-scalar", "e"],
  ])("uses actual Codex fields after the same composed-character Backspace (%s)", async (mode, remainder) => {
    const term = new Terminal({ cols: 80, rows: 14, allowProposedApi: true });
    const initial = "e\u0301";
    const choice = "Review public wording";
    const paste = `\x1b[200~${choice}\x1b[201~`;
    const submitted: string[] = [];
    let field = "";
    const footer = mode === "independent-footer" ? "  100% context left           Review public notes\r\n" : "";
    const paint = (shown = field, caretAtStart = false) => writeTermP14(term,
      `\x1b[2J\x1b[H› ${shown}\r\n\r\n${footer}? for shortcuts\x1b[1;${caretAtStart ? 3 : 3 + shown.replace(/\u0301/g, "").length}H`,
    );
    try {
      const h = createPasteHarness({
        agentId: "codex", terminal: term, composerOpen: true,
        writeImpl: async (_id, data) => {
          if (data === "\r") { submitted.push(field); return; }
          if (data === "\x1b[H") { await paint(field, true); return; }
          if (data === "\x7f" || data === initial + "\x7f") field = remainder;
          else field += data === paste ? choice : data;
          if (data === "Fresh public notes") { await paint(""); return; }
          if (mode === "late-scalar" && data === initial) return;
          if (mode !== "unseen" && (data !== "\x7f" || !mode.startsWith("delayed"))) await paint();
        },
      });
      await paint();
      const input = mode === "combined-scalar" ? [initial + "\x7f"] : [initial, "\x7f"];
      for (const data of input) await h.send(data);
      expect(h.writes.map(({ data }) => data)).toEqual(input);
      if (mode === "delayed-fresh") await h.send("Fresh public notes");
      if (mode === "delayed-repaint") {
        await expect(h.submitFromAgentComposer(choice)).rejects.toThrow();
        await paint();
      }
      const start = h.writes.length;
      if (mode === "grapheme" || mode === "delayed-repaint" || mode === "independent-footer") {
        await h.submitFromAgentComposer(choice);
        expect(submitted).toEqual([choice]);
        expect(h.writes.slice(start).map(({ data }) => data)).toEqual([paste, "\r"]);
      } else {
        // A parsed update without a field/caret change cannot make an earlier frame current.
        await writeTermP14(term, "\x1b[?25l");
        await expect(h.submitFromAgentComposer(choice)).rejects.toThrow();
        expect(h.writes).toHaveLength(start);
        if (mode === "scalar-nav") await h.send("\x1b[H");
        if (mode === "delayed-fresh") await paint();
        await h.send("\r");
        expect(submitted).toEqual([mode === "delayed-fresh" ? "Fresh public notes" : remainder]);
        expect(h.writes.slice(start).map(({ data }) => data)).toEqual(
          mode === "scalar-nav" ? ["\x1b[H", "\r"] : ["\r"],
        );
      }
      expect(h.tracker.snapshot().status === "working").toBe(mode !== "delayed" && mode !== "unseen");
    } finally { term.dispose(); }
  });

  it.each(["word-clear", "kill-join", "kill-stays", "kill-stays-twice", "kill-inside"])("reconciles multiline destructive edits with the actual field (%s)", async (mode) => {
    const term = new Terminal({ cols: 100, rows: 16, allowProposedApi: true });
    const choice = "Review public wording";
    const suffix = "100% context left           Review public notes";
    const key = mode === "word-clear" ? "\x17" : "\x0b";
    const lines = [""];
    let row = 0;
    let col = 0;
    const submitted: string[] = [];
    const paint = () => {
      const body = lines.map((line, idx) => idx === 0 ? `› ${line}` : line ? `  ${line}` : "");
      return writeTermP14(term, `\x1b[2J\x1b[H${[...body, "", "? for shortcuts"].join("\r\n")}\x1b[${row + 1};${col + 3}H`);
    };
    try {
      const h = createPasteHarness({
        agentId: "codex", terminal: term, composerOpen: true,
        writeImpl: async (_id, data) => {
          if (data === "\x1b\r") { row += 1; lines.push(""); col = 0; }
          else if (data === "\x1b[A") { row -= 1; col = Math.min(col, lines[row]!.length); }
          else if (data === "\x1b[D") {
            if (col > 0) col -= 1;
            else { row -= 1; col = lines[row]!.length; }
          } else if (data === "\x1b[H") col = 0;
          else if (data === "\x17") { lines.splice(0, 2, ""); row = 0; col = 0; }
          else if (data === "\x0b") {
            if (mode === "kill-join") lines.splice(1, 1);
            if (mode === "kill-inside") lines[row] = lines[row]!.slice(0, col);
          }
          else if (data.endsWith("\r")) {
            lines[row] += data.slice(0, -1);
            submitted.push(lines.join("\n"));
          } else { lines[row] += data; col += data.length; }
          await paint();
        },
      });
      await paint();
      if (mode === "word-clear") {
        await h.send("hello");
        await h.send("\x1b\r");
      } else if (mode === "kill-inside") {
        await h.send("Erase");
        await h.send("\x1b\r");
        await h.send("Retain");
        for (let i = 0; i < 7; i += 1) await h.send("\x1b[D");
        await h.send("\x1b[H");
      } else {
        for (let i = 0; i < 3; i += 1) await h.send("\x1b\r");
        await h.send(suffix);
        for (let i = 0; i < 3; i += 1) await h.send("\x1b[A");
      }
      await h.send(key);
      if (mode === "kill-stays-twice") await h.send(key);
      const start = h.writes.length;
      if (mode === "word-clear") {
        expect(await h.runProgrammaticCommand(choice, "history")).toBe(true);
        expect(h.writes.slice(start).map(({ data }) => data)).toEqual([choice + "\r"]);
        expect(submitted).toEqual([choice]);
      } else {
        expect(await h.runProgrammaticCommand(choice, "history")).toBe(false);
        await h.send("\r");
        expect(h.writes.slice(start).map(({ data }) => data)).toEqual(["\r"]);
        const kept = mode === "kill-inside" ? "\nRetain" : (mode === "kill-join" ? "\n\n" : "\n\n\n") + suffix;
        expect(submitted).toEqual([kept]);
      }
      expect(h.tracker.snapshot().status).toBe("working");
    } finally { term.dispose(); }
  });

  type DraftStep = [key: string, field: string, caret: number, paint?: false];
  const newline = "\x1b\r", home = "\x1b[H", wordDelete = "\x17", killEnd = "\x0b", killStart = "\x15";
  const firstWord: DraftStep[] = [["readme.md", "readme.md", 9]];
  const joinedLine: DraftStep[] = [[newline, "\n", 1], ["hello", "\nhello", 6], ["\x1b[A", "\nhello", 0]];
  const beforeLastLine = (head: string, tail: string): DraftStep[] => [
    [head, head, head.length], [newline, head + "\n", head.length + 1],
    [tail, head + "\n" + tail, head.length + 1 + tail.length], [home, head + "\n" + tail, head.length + 1],
  ];
  const collapse: DraftStep[] = [
    ["ab", "ab", 2], [newline, "ab\n", 3], ["c", "ab\nc", 4], [home, "ab\nc", 3],
    ["\x1b[3~", "ab\n", 3], ["\x7f", "ab", 2], ["\x7f", "a", 1], ["\x7f", "", 0],
  ];
  it.each<{
    name: string; steps: DraftStep[]; route?: "history" | "held"; working?: boolean;
    resize?: boolean; rejectNext?: string; retires?: boolean;
  }>([
    { name: "backward punctuation", steps: [...firstWord, [wordDelete, "readme.", 7]], working: true },
    { name: "forward punctuation", steps: [...firstWord, [home, "readme.md", 0], ["\x1bd", ".md", 0]], working: true },
    { name: "observed word movement then deletion", steps: [...firstWord, ["\x1b[1;5D", "readme.md", 7], [wordDelete, "readmemd", 6]], working: true },
    { name: "actual multiline erase", steps: collapse },
    { name: "History after actual multiline erase", steps: collapse, route: "history", working: true },
    { name: "two accepted edits before a repaint", steps: [...joinedLine, [killEnd, "hello", 0, false], [killEnd, "", 0]], route: "history", working: true },
    { name: "rejected second edit preserves the first", steps: [...joinedLine, [killEnd, "hello", 0, false]], rejectNext: killEnd, working: true },
    { name: "blank hard row with authored spaces", steps: [["  ", "  ", 2], [newline, "  \n", 3], [" ", "  \n ", 4], [wordDelete, "", 0]], route: "history", working: true },
    { name: "previously verified empty across resize", steps: [["hello", "hello", 5], [newline, "hello\n", 6], [wordDelete, "", 0]], route: "history", resize: true, working: true },
    { name: "layout-only rebound cannot prove empty", steps: [["hello", "hello", 5, false], [newline, "hello\n", 6, false], [wordDelete, "", 0, false]], route: "held", resize: true },
    { name: "known trailing task before any repaint", steps: [...beforeLastLine("first", "Retain"), [killStart, "firstRetain", 5, false]], working: true },
    { name: "surviving slash command cannot establish a task", steps: [...beforeLastLine("first", "/status"), [killStart, "/status", 0, false]] },
    { name: "surviving prefix and suffix can form exit", steps: [...beforeLastLine("ex", "it"), [killStart, "exit", 2, false]] },
    { name: "hard newlines do not manufacture exit commands", steps: beforeLastLine("ex", "it"), working: true },
    { name: "verified current exit retains real command class", steps: [...beforeLastLine("first", "/exit"), [killStart, "/exit", 0]], retires: true },
  ])("uses the acknowledged live editor for $name", async ({ steps, route, working = false, resize, rejectNext, retires }) => {
    const term = new Terminal({ cols: 100, rows: 16, allowProposedApi: true });
    const choice = "Review selected public wording";
    let field = "", caret = 0, accepted = 0, rejected = 0;
    const submissions: string[] = [];
    const paint = async () => {
      const before = field.slice(0, caret).split("\n");
      const lastColumn = before[before.length - 1]!.length;
      const body = field.split("\n").map((line, i) => i === 0 ? `› ${line}` : line ? `  ${line}` : "");
      await writeTermP14(term, `\x1b[2J\x1b[H${[...body, "", "? for shortcuts"].join("\r\n")}\x1b[${before.length};${lastColumn + 3}H`);
      expect([term.buffer.active.cursorY, term.buffer.active.cursorX]).toEqual([before.length - 1, lastColumn + 2]);
    };
    try {
      const h = createPasteHarness({
        agentId: "codex", terminal: term,
        writeImpl: async (_id, data) => {
          const step = steps[accepted];
          if (step) {
            expect(data).toBe(step[0]);
            [, field, caret] = step;
            accepted += 1;
            if (step[3] !== false) await paint();
          } else if (data === rejectNext) {
            rejected += 1;
            throw new Error("Synthetic PTY write rejected");
          } else if (data === "\r") {
            submissions.push(field);
          } else {
            expect(data).toBe(choice + "\r");
            submissions.push(field + choice);
          }
        },
      });
      await paint();
      for (const [data] of steps) await h.send(data);
      expect(accepted).toBe(steps.length);
      if (rejectNext) {
        const ack = h.tracker.getAcknowledgedDraftState("session-a", 10);
        await h.send(rejectNext);
        expect(rejected).toBe(1);
        expect(h.tracker.getAcknowledgedDraftState("session-a", 10)).toEqual(ack);
      }
      if (resize) { term.resize(107, 16); await paint(); }
      if (route) expect(await h.runProgrammaticCommand(choice, "history")).toBe(route === "history");
      else await h.send("\r");
      expect(h.writes.slice(steps.length).map(({ data }) => data)).toEqual(
        route === "history" ? [choice + "\r"] : route === "held" ? [] : ["\r"],
      );
      expect(submissions).toEqual(route === "history" ? [choice] : route === "held" ? [] : [steps[steps.length - 1]![1]]);
      expect(h.tracker.snapshot().status === "working").toBe(working);
      expect(h.activeAgentId.value).toBe(retires ? null : "codex");
    } finally { term.dispose(); }
  });

  it("holds authored multiline drafts after reversible/mixed row-0 edits across erased blanks and 2-space margins while resuming cleanly after history replacement or total erasure (P16 R13-01)", async () => {
    const contextLiteral = `100% context left${" ".repeat(11)}Review public notes`;
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    const term = new Terminal({ cols: 100, rows: 18, allowProposedApi: true });
    try {
      const runEditedDraftHoldAndEnter = async (opts: {
        blankMargin: "" | "  ";
        footerRows: string[];
        edits: string[];
        expectedDraft: string;
        tag: string;
      }) => {
        let lines = [""];
        let curRow = 0;
        let curCol = 0;
        const submitted: string[] = [];
        let phase: "setup" | "op" = "setup";
        const opWrites: string[] = [];

        const paint = async () => {
          const body = lines.map((entry, idx) =>
            idx === 0 ? `› ${entry}` : entry.length === 0 ? opts.blankMargin : `  ${entry}`,
          );
          const all = [...body, ...opts.footerRows];
          const colOffset =
            curRow === 0 ? 3 : lines[curRow]!.length === 0 && opts.blankMargin === "" ? 1 : 3;
          await writeTermP14(
            term,
            `\x1b[2J\x1b[H${all.join("\r\n")}\x1b[${curRow + 1};${curCol + colOffset}H`,
          );
        };
        const insertText = (text: string) => {
          const parts = text.replace(/\r\n|\r/g, "\n").split("\n");
          const left = lines[curRow]!.slice(0, curCol);
          const right = lines[curRow]!.slice(curCol);
          if (parts.length === 1) {
            lines[curRow] = left + parts[0]! + right;
            curCol += parts[0]!.length;
            return;
          }
          lines.splice(
            curRow,
            1,
            left + parts[0]!,
            ...parts.slice(1, -1),
            parts[parts.length - 1]! + right,
          );
          curRow += parts.length - 1;
          curCol = parts[parts.length - 1]!.length;
        };

        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
          sourceControlTarget: target,
          writeImpl: async (_sid: string, data: string) => {
            if (phase === "op") opWrites.push(data);
            if (data === "\x1b\r") {
              insertText("\n");
            } else if (data === "\x1b[A") {
              curRow = Math.max(0, curRow - 1);
              curCol = Math.min(curCol, lines[curRow]!.length);
            } else if (data === "\x1b[B") {
              curRow = Math.min(lines.length - 1, curRow + 1);
              curCol = Math.min(curCol, lines[curRow]!.length);
            } else if (data === "\x7f") {
              if (curCol > 0) {
                const chars = Array.from(lines[curRow]!.slice(0, curCol));
                const removed = chars.pop() ?? "";
                lines[curRow] = chars.join("") + lines[curRow]!.slice(curCol);
                curCol -= removed.length;
              } else if (curRow > 0) {
                const prevLen = lines[curRow - 1]!.length;
                lines[curRow - 1] += lines[curRow]!;
                lines.splice(curRow, 1);
                curRow -= 1;
                curCol = prevLen;
              }
            } else if (data.endsWith("\r")) {
              const body = data.slice(0, -1);
              if (body) insertText(body);
              submitted.push(lines.join("\n"));
            } else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
              insertText(data.slice(6, -6));
            } else {
              insertText(data);
            }
            await paint();
          },
        });
        await paint();
        await h.send("\x1b\r");
        await h.send("\x1b\r");
        await h.send(contextLiteral);
        await h.send("\x1b[A");
        await h.send("\x1b[A");
        for (const edit of opts.edits) {
          await h.send(edit);
        }
        phase = "op";
        await expect(
          h.submitFromAgentComposer("Review public wording"),
          `${opts.tag}/composer`,
        ).rejects.toThrow(/Finish the current terminal/i);
        await expect(
          h.sendAgentPrompt("Review public wording", target),
          `${opts.tag}/source`,
        ).rejects.toThrow(/Finish the current terminal/i);
        expect(
          await h.runProgrammaticCommand("Review public wording", "history"),
          `${opts.tag}/history`,
        ).toBe(false);
        expect(opWrites, `${opts.tag}/held-writes`).toEqual([]);
        expect(submitted, `${opts.tag}/held-submitted`).toEqual([]);

        await h.send("\r");
        expect(opWrites, `${opts.tag}/phys-writes`).toEqual(["\r"]);
        expect(submitted, `${opts.tag}/phys-submitted`).toEqual([opts.expectedDraft]);
        expect(h.tracker.snapshot().status, `${opts.tag}/phys-status`).toBe("working");
      };

      // 1. Reversible ASCII (`x`+BS), reversible Unicode (`🚀`+BS), non-neutral (`a`), and line-join
      //    across BOTH visually erased blank row and 2-space margin, and BOTH footer shapes.
      const editVariants = [
        { label: "rev-ascii", edits: ["x", "\x7f"], expectedDraft: `\n\n${contextLiteral}` },
        { label: "rev-unicode", edits: ["🚀", "\x7f"], expectedDraft: `\n\n${contextLiteral}` },
        { label: "non-neutral", edits: ["a"], expectedDraft: `a\n\n${contextLiteral}` },
        { label: "line-join", edits: ["\x1b[B", "\x7f"], expectedDraft: `\n${contextLiteral}` },
      ] as const;
      for (const [blankMargin, footerLabel, footerRows] of [
        ["", "blank-footer", ["", "? for shortcuts"]],
        ["  ", "blank-footer", ["", "? for shortcuts"]],
        ["", "adjacent-footer", ["? for shortcuts"]],
        ["  ", "adjacent-footer", ["? for shortcuts"]],
      ] as const) {
        for (const variant of editVariants) {
          if (
            footerLabel === "adjacent-footer" &&
            variant.label !== "rev-ascii" &&
            variant.label !== "rev-unicode"
          ) {
            continue;
          }
          await runEditedDraftHoldAndEnter({
            blankMargin,
            footerRows: [...footerRows],
            edits: [...variant.edits],
            expectedDraft: variant.expectedDraft,
            tag: `${variant.label}/${footerLabel}/${blankMargin}`,
          });
        }
      }

      // 2. Opposite control: history replacement past row 0 (clearing the field) resumes clean send.
      for (const route of ["composer", "source", "history"] as const) {
        let lines = [""];
        let curRow = 0;
        let curCol = 0;
        const submitted: string[] = [];
        const paint = async () => {
          const body = lines.map((entry, idx) => (idx === 0 ? `› ${entry}` : entry ? `  ${entry}` : ""));
          const all = [...body, "", "? for shortcuts"];
          await writeTermP14(term, `\x1b[2J\x1b[H${all.join("\r\n")}\x1b[${curRow + 1};${curCol + 3}H`);
        };
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: route === "composer",
          sourceControlTarget: target,
          writeImpl: async (_sid: string, data: string) => {
            if (data === "\x1b\r") {
              lines.splice(curRow + 1, 0, "");
              curRow += 1;
              curCol = 0;
            } else if (data === "\x1b[A") {
              if (curRow === 0) {
                lines = [""];
                curRow = 0;
                curCol = 0;
              } else {
                curRow -= 1;
                curCol = Math.min(curCol, lines[curRow]!.length);
              }
            } else if (data.endsWith("\r")) {
              const body = data.slice(0, -1);
              if (body) lines[curRow] = `${lines[curRow]!}${body}`;
              submitted.push(lines.join("\n"));
            } else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
              const txt = data.slice(6, -6);
              lines[curRow] = `${lines[curRow]!}${txt}`;
              curCol = lines[curRow]!.length;
            } else {
              lines[curRow] = `${lines[curRow]!}${data}`;
              curCol = lines[curRow]!.length;
            }
            await paint();
          },
        });
        await paint();
        await h.send("\x1b\r");
        await h.send("\x1b\r");
        await h.send(contextLiteral);
        await h.send("\x1b[A");
        await h.send("\x1b[A");
        await h.send("\x1b[A"); // boundary recall clears field
        if (route === "composer") {
          await h.submitFromAgentComposer("Review public wording");
        } else if (route === "source") {
          await h.sendAgentPrompt("Review public wording", target);
        } else {
          expect(await h.runProgrammaticCommand("Review public wording", "history")).toBe(true);
        }
        expect(submitted, `history-cleared/${route}`).toEqual(["Review public wording"]);
        expect(h.tracker.snapshot().status, `history-cleared/${route}`).toBe("working");
      }
    } finally {
      term.dispose();
    }
  });

  it("re-derives dispatch-time role, draft, and Enter submit classification in pre-bootstrap FIFO flushes (P16 R13-04)", async () => {
    const runFifoCase = async (opts: {
      chunks: Array<{
        data: string;
        expectedRole?: { agentId: CliAgentId | null; incarnation: number };
      }>;
      failAtWriteIndex?: number;
      bumpGenerationBeforeFlush?: boolean;
    }) => {
      const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80 });
      try {
        const writes: string[] = [];
        const history: string[] = [];
        const localSessionId = { value: null as string | null };
        let canSendNow = false;
        const activeAgentId = { value: null as CliAgentId | null };
        const draftInput = { value: "" };
        const lastNonEmptyDraft = { value: "" };
        const pendingInput = { value: "" };
        const suggestion = { value: null as string | null };
        const suggestionLoading = { value: false };
        const pendingBootstrapInput: unknown[] = [];
        const terminalInputQueue = createGenerationInputQueue();
        const tracker = createAgentTurnTracker();
        const markers = createArmedExitMarkerTracker();

        const api = compileSfcSubset(
          [
            "clearDraftState",
            "rememberDraftInput",
            "setSuggestionValue",
            "clearSuggestion",
            "markAgentLaunchState",
            "setActiveAgent",
            "armExitMarkerForLaunch",
            "tryAcknowledgeIntendedEarlyAgentLaunch",
            "isInputGenerationCurrent",
            "waitForInputSlot",
            "flushPendingBootstrapInput",
            "isSlashAgentCommand",
            "planAugmentedEnterPayload",
            "recordShellCommand",
            "resolveEnterCommandLine",
            "getActiveDraft",
            "prepareAcknowledgedAgentEdit",
            "stageAgyWrite",
            "forwardTerminalInput",
          ],
          {
            disposed: false,
            terminal: term,
            localSessionId,
            bootstrapGeneration: 1,
            activeAgentId,
            tuiModeActive: { value: false },
            agentComposerOpen: { value: false },
            draftInput,
            lastNonEmptyDraft,
            pendingInput,
            suggestion,
            suggestionLoading,
            terminalInputQueue,
            turnTracker: tracker,
            armedExitMarkers: markers,
            isSshSession: { value: false },
            agentExitDisposition: { value: "unknown" },
            agentExitHandledLocally: { value: false },
            agentExitConfirmPending: { value: false },
            promptClearSuppressUntil: { value: 0 },
            awaitingOutputSinceFocus: { value: false },
            launchError: { value: null },
            bootstrapAwaitingLayout: false,
            pendingBootstrapInput,
            blockRenderer: null,
            props: { paneId: "pane-r13-04", shellId: "cmd", active: true, tabActive: true },
            window: { clearTimeout() {}, setTimeout() { return 1; } },
            explicitSignalCoalescer: { cancelAll() {} },
            sessionLifecycle: {
              canSend: (sid: string | null) => Boolean(sid && canSendNow),
              isEnding: () => false,
            },
            clearAgentExitTracking: () => {},
            clearPendingAgentExitMarker: () => markers.clear(),
            markAgentExitHandledLocally: () => {},
            applyTurnTransition: () => {},
            scheduleLiveScreenInspect: () => {},
            syncActiveAgentFromProcess: () => {},
            scheduleSuggestion: () => {},
            finalizeExchange: () => {},
            bootstrapSession: async () => {},
            emit: (ev: string, val: unknown) => {
              if (ev === "commandSubmitted" && typeof val === "string") history.push(val);
            },
            agentLaunchPromptClearSuppressUntil,
            normalizeSubmittedCommand,
            isRecordableCommand: (value: string) => value.trim().length > 0,
            detectCliAgent,
            classifyTerminalInputSubmit,
            prepareLiveScreenAnalysis,
            captureXtermLiveBottomScreen,
            applyTerminalInputDraft,
            getTerminalSubmitBoundaries,
            mayEditAgentDraft,
            inspectOpaqueAgentComposerInput,
            readTerminalCurrentInput,
            resolveTerminalDraftInput,
            planTypedEnterExitMarker,
            planShellCommandExitMarker,
            commandHasAgentPromptArg,
            readAgyLaunchLiteral,
            isAgentExitCommand,
            writeSession: async (_sid: string, data: string) => {
              const idx = writes.length;
              if (opts.failAtWriteIndex === idx) {
                throw new Error("simulated write failure");
              }
              writes.push(data);
            },
          },
          "let suggestionRequestId = 0; let suggestionOccurrenceId = 0; let exitMarkerCorroborateTimer; let sshExitFallbackTimer; let capturingResponse = false; let responseBuffer = ''; let lastSubmittedCommand = ''; let promptScanBuffer = ''; let pendingInputFlush = null;",
        );

        for (const chunk of opts.chunks) {
          await api.forwardTerminalInput(
            chunk.data,
            chunk.expectedRole ? { _expectedRole: chunk.expectedRole } : undefined,
          );
        }
        if (opts.bumpGenerationBeforeFlush) {
          // Mutate pending item generation to simulate stale generation before session binds.
          for (const item of pendingBootstrapInput as Array<{ generation?: number }>) {
            item.generation = 99;
          }
        }
        localSessionId.value = "session-a";
        canSendNow = true;
        await api.flushPendingBootstrapInput();
        return {
          writes,
          history,
          activeAgent: activeAgentId.value,
          status: tracker.snapshot().status,
          turnActive: tracker.snapshot().turnActive,
          remainingQueued: pendingBootstrapInput.length,
        };
      } finally {
        term.dispose();
      }
    };

    // 1. Bare `codex\r` + task + separate `\r` in first-bind FIFO enters Working with exact wire.
    const bareThenTask = await runFifoCase({
      chunks: [{ data: "codex\r" }, { data: "Review the public notes" }, { data: "\r" }],
    });
    expect(bareThenTask).toEqual({
      writes: ["codex\r", "Review the public notes", "\r"],
      history: ["codex"],
      activeAgent: "codex",
      status: "working",
      turnActive: true,
      remainingQueued: 0,
    });

    // 2. Split `"codex"` + `"\r"` + task + `"\r"` in FIFO also transitions cleanly to Working.
    const splitLaunch = await runFifoCase({
      chunks: [
        { data: "codex" },
        { data: "\r" },
        { data: "Review the public notes" },
        { data: "\r" },
      ],
    });
    expect(splitLaunch).toEqual({
      writes: ["codex", "\r", "Review the public notes", "\r"],
      history: ["codex"],
      activeAgent: "codex",
      status: "working",
      turnActive: true,
      remainingQueued: 0,
    });

    // 3. Negative controls: bare launch alone, task without Enter, and empty Enter stay non-working.
    for (const [label, chunks] of [
      ["bare-only", [{ data: "codex\r" }]],
      ["task-no-enter", [{ data: "codex\r" }, { data: "Review the public notes" }]],
      ["empty-enter", [{ data: "codex\r" }, { data: "\r" }]],
    ] as const) {
      const res = await runFifoCase({ chunks: [...chunks] });
      expect(res.activeAgent, label).toBe("codex");
      expect(res.status, label).not.toBe("working");
      expect(res.turnActive, label).toBe(false);
    }

    // 4. Failed write in FIFO commits NO phantom turn/status; mismatched expectedRole & stale generation drop cleanly.
    const failedEnter = await runFifoCase({
      chunks: [{ data: "codex\r" }, { data: "Review the public notes" }, { data: "\r" }],
      failAtWriteIndex: 2,
    });
    expect(failedEnter.writes).toEqual(["codex\r", "Review the public notes"]);
    expect(failedEnter.status).not.toBe("working");
    expect(failedEnter.remainingQueued).toBe(1);

    const roleGuarded = await runFifoCase({
      chunks: [
        { data: "codex\r" },
        { data: "echo leaked\r", expectedRole: { agentId: null, incarnation: 0 } },
      ],
    });
    expect(roleGuarded.writes).toEqual(["codex\r"]);
    expect(roleGuarded.history).toEqual(["codex"]);

    const staleGen = await runFifoCase({
      chunks: [{ data: "codex\r" }, { data: "Review\r" }],
      bumpGenerationBeforeFlush: true,
    });
    expect(staleGen.writes).toEqual([]);
    expect(staleGen.activeAgent).toBeNull();
  });

  it("reconciles closed-box prior-line trailing spaces across Up/Down navigation on Explorer insertions without leaking across history recall (P16 R13-05)", async () => {
    const edge = 60;
    for (const [box, nspaces, navSeq] of [
      [true, 0, ["\x1b[A", "\x1b[B"]],
      [true, 2, ["\x1b[A", "\x1b[B"]],
      [true, 2, ["\x1b[A", "x", "\x7f", "\x1b[B"]],
      [false, 2, ["\x1b[A", "\x1b[B"]],
    ] as const) {
      const term = new Terminal({ cols: 80, rows: 14, allowProposedApi: true });
      let field = "";
      let caret = 0;
      const received: string[] = [];
      const lineAndCol = () => {
        const before = field.slice(0, caret).split("\n");
        return { row: before.length - 1, col: before[before.length - 1]!.length };
      };
      const paint = async () => {
        const lines = field.split("\n");
        const { row, col } = lineAndCol();
        const rendered = box
          ? [
              `╭${"─".repeat(edge - 1)}╮`,
              ...lines.map((l, i) => `${`${i === 0 ? "│ › " : "│   "}${l}`.padEnd(edge, " ")}│`),
              `╰${"─".repeat(edge - 1)}╯`,
              "? for shortcuts",
            ]
          : [...lines.map((l, i) => `${i === 0 ? "› " : "  "}${l}`), "? for shortcuts"];
        const r = box ? 2 + row : 1 + row;
        const c = (box ? 5 : 3) + col;
        await writeTermP14(term, `\x1b[2J\x1b[H${rendered.join("\r\n")}\x1b[${r};${c}H`);
      };
      const moveVertical = (delta: -1 | 1) => {
        const lines = field.split("\n");
        const { row, col } = lineAndCol();
        const nextRow = Math.max(0, Math.min(lines.length - 1, row + delta));
        const nextCol = Math.min(col, lines[nextRow]!.length);
        let offset = nextCol;
        for (let i = 0; i < nextRow; i += 1) offset += lines[i]!.length + 1;
        caret = offset;
      };
      try {
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          writeImpl: async (_sid: string, data: string) => {
            if (data === "\x1b\r") {
              field = `${field.slice(0, caret)}\n${field.slice(caret)}`;
              caret += 1;
            } else if (data === "\x1b[A") {
              moveVertical(-1);
            } else if (data === "\x1b[B") {
              moveVertical(1);
            } else if (data === "\x1b[D") {
              caret = Math.max(0, caret - 1);
            } else if (data === "\x7f") {
              if (caret > 0) {
                field = field.slice(0, caret - 1) + field.slice(caret);
                caret -= 1;
              }
            } else if (data === "\x0b") {
              const nl = field.indexOf("\n", caret);
              field = nl === -1 ? field.slice(0, caret) : field.slice(0, caret) + field.slice(nl);
            } else if (data === "\r") {
              received.push(field);
            } else {
              field = field.slice(0, caret) + data + field.slice(caret);
              caret += data.length;
            }
            await paint();
          },
        });
        await paint();
        // Keep line 0 longer than `"Beta /one"` so Up/Down preserves end-of-line caret col, and
        // also test mid-line clamped Up/Down on a shorter line 0 separately below.
        const line1Base = "Alpha-heading";
        await h.send(`${line1Base}${" ".repeat(nspaces)}`);
        await h.send("\x1b\r");
        await h.send("Beta");
        expect(await h.appendToPrompt("/one", { requirePathInteractions: false })).toBe(true);
        expect(field).toBe(`${line1Base}${" ".repeat(nspaces)}\nBeta /one`);

        for (const key of navSeq) {
          await h.send(key);
        }
        expect(await h.appendToPrompt("/two", { requirePathInteractions: false })).toBe(true);
        const expected = `${line1Base}${" ".repeat(nspaces)}\nBeta /one /two`;
        const tag = `${box}/${nspaces}/${navSeq.join(",")}`;
        expect(field, tag).toBe(expected);
        expect(h.draftInput.value, tag).toBe(expected);

        await h.send("\r");
        expect(received, tag).toEqual([expected]);
        expect(h.tracker.snapshot().status, tag).toBe("working");
      } finally {
        term.dispose();
      }
    }

    // Opposite control: crossing row 0 boundary (history recall replacing draft with no trailing
    // spaces) does NOT synthesize stale trailing spaces onto the recalled entry.
    {
      const term = new Terminal({ cols: 80, rows: 14, allowProposedApi: true });
      let field = "";
      let caret = 0;
      const paint = async () => {
        const lines = field.split("\n");
        const before = field.slice(0, caret).split("\n");
        const row = before.length - 1;
        const col = before[before.length - 1]!.length;
        const rendered = [
          `╭${"─".repeat(edge - 1)}╮`,
          ...lines.map((l, i) => `${`${i === 0 ? "│ › " : "│   "}${l}`.padEnd(edge, " ")}│`),
          `╰${"─".repeat(edge - 1)}╯`,
          "? for shortcuts",
        ];
        await writeTermP14(term, `\x1b[2J\x1b[H${rendered.join("\r\n")}\x1b[${2 + row};${5 + col}H`);
      };
      try {
        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          writeImpl: async (_sid: string, data: string) => {
            if (data === "\x1b\r") {
              field = `${field.slice(0, caret)}\n${field.slice(caret)}`;
              caret += 1;
            } else if (data === "\x1b[A") {
              const before = field.slice(0, caret).split("\n");
              if (before.length === 1) {
                // Simulate history recall replacing the field with 0 trailing spaces on row 0.
                field = "Alpha\nBeta";
                caret = field.length;
              } else {
                caret = Math.min(before[before.length - 1]!.length, before[0]!.length);
              }
            } else {
              field = field.slice(0, caret) + data + field.slice(caret);
              caret += data.length;
            }
            await paint();
          },
        });
        await paint();
        await h.send("Alpha  ");
        await h.send("\x1b\r");
        await h.send("Beta");
        await h.send("\x1b[A"); // move to row 0
        await h.send("\x1b[A"); // boundary recall -> replaces with "Alpha\nBeta" (no trailing spaces)
        expect(await h.appendToPrompt("/two", { requirePathInteractions: false })).toBe(true);
        expect(field).toBe("Alpha\nBeta /two");
        expect(h.draftInput.value).toBe("Alpha\nBeta /two");
      } finally {
        term.dispose();
      }
    }
  });

  it("separates uncertain top-row Up navigation from occupied-field provenance across no-op, history replacement, uncertain mid-edits, and boxed Explorer (P16 pre-freeze)", async () => {
    const contextLiteral = `100% context left${" ".repeat(11)}Café public notes`;
    const target: SourceControlAgentTarget = {
      paneId: "pane-test",
      sessionId: "session-a",
      agentId: "codex",
      cwd: "/repo",
      repoRoot: "/repo",
      scopeKey: "pane:pane-test",
    };

    const term = new Terminal({ cols: 100, rows: 18, allowProposedApi: true });
    try {
      const runTopUpScenario = async (opts: {
        initialRows: string[];
        topUpBehavior: "noop" | "recall-empty" | "recall-occupied" | "hidden-row-edit";
        edits: string[];
        expectOccupied: boolean;
        expectSubmitted: string;
        tag: string;
      }) => {
        let lines = [...opts.initialRows];
        let curRow = 0;
        let curCol = 0;
        const submitted: string[] = [];
        let phase: "setup" | "op" = "setup";
        const opWrites: string[] = [];

        const paint = async () => {
          const body = lines.map((entry, idx) =>
            idx === 0 ? `› ${entry}` : entry.length === 0 ? "" : `  ${entry}`,
          );
          const all = [...body, "", "? for shortcuts"];
          const colOffset = curRow === 0 ? 3 : lines[curRow]!.length === 0 ? 1 : 3;
          await writeTermP14(
            term,
            `\x1b[2J\x1b[H${all.join("\r\n")}\x1b[${curRow + 1};${curCol + colOffset}H`,
          );
        };
        const applyKey = (ch: string) => {
          if (ch === "\x1b\r") {
            const left = lines[curRow]!.slice(0, curCol);
            const right = lines[curRow]!.slice(curCol);
            lines.splice(curRow, 1, left, right);
            curRow += 1;
            curCol = 0;
          } else if (ch === "\x1b[A") {
            if (curRow === 0) {
              if (opts.topUpBehavior === "recall-empty") {
                lines = [""];
                curRow = 0;
                curCol = 0;
              } else if (opts.topUpBehavior === "recall-occupied") {
                lines = ["Review recalled public notes"];
                curRow = 0;
                curCol = lines[0]!.length;
              }
            } else {
              curRow -= 1;
              curCol = Math.min(curCol, lines[curRow]!.length);
            }
          } else if (ch === "\x7f") {
            if (curCol > 0) {
              lines[curRow] = lines[curRow]!.slice(0, curCol - 1) + lines[curRow]!.slice(curCol);
              curCol -= 1;
            }
          } else if (ch === "\x1b") {
            lines = [""];
            curRow = 0;
            curCol = 0;
          } else if (ch.endsWith("\r")) {
            const body = ch.slice(0, -1);
            if (body) lines[curRow] = `${lines[curRow]!}${body}`;
            submitted.push(lines.join("\n"));
          } else if (ch.startsWith("\x1b[200~") && ch.endsWith("\x1b[201~")) {
            const txt = ch.slice(6, -6);
            lines[curRow] = lines[curRow]!.slice(0, curCol) + txt + lines[curRow]!.slice(curCol);
            curCol += txt.length;
          } else if (opts.topUpBehavior === "hidden-row-edit" && ch === "z" && lines.length >= 3) {
            // Simulate an unverified mid-edit landing on row 2 while row 0 stays visually blank.
            lines[2] = `${lines[2]!}z`;
          } else {
            lines[curRow] = lines[curRow]!.slice(0, curCol) + ch + lines[curRow]!.slice(curCol);
            curCol += ch.length;
          }
        };

        const h = createPasteHarness({
          agentId: "codex",
          terminal: term,
          composerOpen: true,
          sourceControlTarget: target,
          writeImpl: async (_sid: string, data: string) => {
            if (phase === "op") opWrites.push(data);
            if (data === "\x1b[Ax\x7f" || data === "\x1b[Az") {
              applyKey("\x1b[A");
              for (const k of data.slice(3)) applyKey(k);
            } else {
              applyKey(data);
            }
            await paint();
          },
        });
        // Seed initial state through acknowledged writes so tracker provenance matches real usage.
        lines = [""];
        curRow = 0;
        curCol = 0;
        await paint();
        for (let idx = 0; idx < opts.initialRows.length; idx += 1) {
          if (idx > 0) await h.send("\x1b\r");
          if (opts.initialRows[idx]) await h.send(opts.initialRows[idx]!);
        }
        for (let idx = 1; idx < opts.initialRows.length; idx += 1) {
          await h.send("\x1b[A");
        }
        for (const edit of opts.edits) {
          await h.send(edit);
        }

        phase = "op";
        if (opts.expectOccupied) {
          await expect(
            h.submitFromAgentComposer("Review public wording"),
            `${opts.tag}/composer`,
          ).rejects.toThrow(/Finish the current terminal/i);
          await expect(
            h.sendAgentPrompt("Review public wording", target),
            `${opts.tag}/source`,
          ).rejects.toThrow(/Finish the current terminal/i);
          expect(
            await h.runProgrammaticCommand("Review public wording", "history"),
            `${opts.tag}/history`,
          ).toBe(false);
          expect(opWrites, `${opts.tag}/held-writes`).toEqual([]);
          expect(submitted, `${opts.tag}/held-submitted`).toEqual([]);

          if (opts.topUpBehavior === "hidden-row-edit") {
            // Direct Escape clears uncertain draft and restores clean Composer send.
            await h.send("\x1b");
            opWrites.length = 0;
            await h.submitFromAgentComposer("Review public wording");
            expect(submitted, `${opts.tag}/after-esc`).toEqual(["Review public wording"]);
            expect(h.tracker.snapshot().status, `${opts.tag}/after-esc-status`).toBe("working");
          } else {
            await h.send("\r");
            expect(opWrites, `${opts.tag}/phys-writes`).toEqual(["\r"]);
            expect(submitted, `${opts.tag}/phys-submitted`).toEqual([opts.expectSubmitted]);
            expect(h.tracker.snapshot().status, `${opts.tag}/phys-status`).toBe("working");
          }
        } else {
          // True empty field: Composer sends ONLY the selected text cleanly.
          await h.submitFromAgentComposer("Review public wording");
          expect(submitted, `${opts.tag}/empty-composer`).toEqual(["Review public wording"]);
          expect(h.tracker.snapshot().status, `${opts.tag}/empty-status`).toBe("working");
        }
      };

      // 1. Extra Up at top with no history + x + DEL (both separate keys and single burst) holds
      //    Composer/Source/History and enters Working on physical Enter.
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "noop",
        edits: ["\x1b[A", "x", "\x7f"],
        expectOccupied: true,
        expectSubmitted: `\n\n${contextLiteral}`,
        tag: "top-noop-step",
      });
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "noop",
        edits: ["\x1b[Ax\x7f"],
        expectOccupied: true,
        expectSubmitted: `\n\n${contextLiteral}`,
        tag: "top-noop-burst",
      });

      // 2. Uncertain mid-edit mutating row 2 while row 0 stays blank fails closed until Escape.
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "hidden-row-edit",
        edits: ["\x1b[Az"],
        expectOccupied: true,
        expectSubmitted: `\n\n${contextLiteral}z`,
        tag: "uncertain-hidden-edit",
      });

      // 3. History replacing occupied draft with genuinely empty prompt (+ x + DEL) resumes clean send.
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "recall-empty",
        edits: ["\x1b[A", "x", "\x7f"],
        expectOccupied: false,
        expectSubmitted: "",
        tag: "history-replaced-empty-then-edit",
      });
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "recall-empty",
        edits: ["\x1b[Ax\x7f"],
        expectOccupied: false,
        expectSubmitted: "",
        tag: "history-replaced-empty-in-one-callback",
      });

      // 4. History replacing occupied draft with another occupied draft (+ x + DEL) stays held,
      //    and physical Enter submits recalled text into Working.
      await runTopUpScenario({
        initialRows: ["", "", contextLiteral],
        topUpBehavior: "recall-occupied",
        edits: ["\x1b[A", "x", "\x7f"],
        expectOccupied: true,
        expectSubmitted: "Review recalled public notes",
        tag: "history-replaced-occupied-then-edit",
      });

      // 5. Genuinely empty draft + top Up + x + DEL stays empty and sends cleanly.
      await runTopUpScenario({
        initialRows: [""],
        topUpBehavior: "noop",
        edits: ["\x1b[A", "x", "\x7f"],
        expectOccupied: false,
        expectSubmitted: "",
        tag: "genuinely-empty-top-up",
      });

      // 6. Closed box: boundary Up recalling 0-space "Alpha\nBeta" followed by x + DEL + Explorer
      //    never synthesizes stale prior trailing spaces even after live-cell re-anchoring.
      const edge = 60;
      let field = "";
      let caret = 0;
      const paintBox = async () => {
        const boxLines = field.split("\n");
        const before = field.slice(0, caret).split("\n");
        const row = before.length - 1;
        const col = before[before.length - 1]!.length;
        const rendered = [
          `╭${"─".repeat(edge - 1)}╮`,
          ...boxLines.map((l, i) => `${`${i === 0 ? "│ › " : "│   "}${l}`.padEnd(edge, " ")}│`),
          `╰${"─".repeat(edge - 1)}╯`,
          "? for shortcuts",
        ];
        await writeTermP14(term, `\x1b[2J\x1b[H${rendered.join("\r\n")}\x1b[${2 + row};${5 + col}H`);
      };
      const hBox = createPasteHarness({
        agentId: "codex",
        terminal: term,
        writeImpl: async (_sid: string, data: string) => {
          if (data === "\x1b\r") {
            field = `${field.slice(0, caret)}\n${field.slice(caret)}`;
            caret += 1;
          } else if (data === "\x1b[A") {
            const before = field.slice(0, caret).split("\n");
            if (before.length === 1) {
              field = "Alpha\nBeta";
              caret = field.length;
            } else {
              caret = Math.min(before[before.length - 1]!.length, before[0]!.length);
            }
          } else if (data === "\x7f") {
            if (caret > 0) {
              field = field.slice(0, caret - 1) + field.slice(caret);
              caret -= 1;
            }
          } else {
            field = field.slice(0, caret) + data + field.slice(caret);
            caret += data.length;
          }
          await paintBox();
        },
      });
      await paintBox();
      await hBox.send("Alpha  ");
      await hBox.send("\x1b\r");
      await hBox.send("Beta");
      await hBox.send("\x1b[A"); // move to row 0
      await hBox.send("\x1b[A"); // boundary recall -> "Alpha\nBeta" (0 spaces)
      await hBox.send("x");
      await hBox.send("\x7f");
      expect(await hBox.appendToPrompt("/two", { requirePathInteractions: false })).toBe(true);
      expect(field).toBe("Alpha\nBeta /two");
      expect(hBox.draftInput.value).toBe("Alpha\nBeta /two");
    } finally {
      term.dispose();
    }
  });

  it("stages direct keyboard Agy 1.5.27 typing across shortcut-less footers, word-wrapped drafts, Ctrl+Backspace, and history recall", async () => {
    const rule = "─".repeat(96);
    const readyEmpty = "? for shortcuts".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const readyTyped = " ".repeat(68) + "plan · Gemini 4 Neon · xhigh";
    const cancel = "esc to cancel".padEnd(68) + "plan · Gemini 4 Neon · xhigh";
    const line1 = "Why does OTerm not correctly know what state agy is in?";
    const line2 = "C:\\Users\\Filip\\AppData\\Local\\Temp\\oterm\\clipboard-paste\\479604be-9bfa-4319-8541-544c17bee8b9.png";

    for (const scenario of ["wrapped-typing", "ctrl-backspace-wrapped", "history-recall-wrapped"] as const) {
      const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 100 });
      const write = (value: string) => new Promise<void>((complete) => term.write(value, complete));
      let stagedOnEnter = false;
      const h = createPasteHarness({
        agentId: "agy",
        terminal: term,
        inspectOnSchedule: true,
        writeImpl: async (_session, data) => {
          if (data === "\r") stagedOnEnter = h.tracker.hasStagedAgySubmission();
        },
      });
      try {
        await write("\x1b[2J\x1b[H" + [rule, ">", rule, readyEmpty].join("\r\n") + "\x1b[2;3H");
        h.inspectLive();

        if (scenario === "wrapped-typing") {
          await h.send(`${line1} `);
          await write("\x1b[2J\x1b[H" + [rule, `> ${line1} `, rule, readyTyped].join("\r\n") + `\x1b[2;${4 + line1.length}H`);
          h.inspectLive();
          await h.send(line2);
          await write("\x1b[2J\x1b[H" + [rule, `> ${line1}`, `  ${line2}`, rule, readyTyped].join("\r\n") + `\x1b[3;${3 + line2.length}H`);
          h.inspectLive();
          expect(h.tracker.getAcknowledgedDraftState("session-a", 10)?.screenMatchLost).toBeUndefined();
        } else if (scenario === "ctrl-backspace-wrapped") {
          await h.send(`${line1} extra`);
          await h.send("\x17");
          await h.send(line2);
          await write("\x1b[2J\x1b[H" + [rule, `> ${line1}`, `  ${line2}`, rule, readyTyped].join("\r\n") + `\x1b[3;${3 + line2.length}H`);
          h.inspectLive();
        } else {
          await h.send("\x1b[A");
          await write("\x1b[2J\x1b[H" + [rule, `> ${line1}`, `  ${line2}`, rule, readyTyped].join("\r\n") + `\x1b[3;${3 + line2.length}H`);
          h.inspectLive();
        }

        await h.send("\r");
        expect(stagedOnEnter, scenario).toBe(true);
        await write(
          "\x1b[2J\x1b[H" +
          [`> ${line1}`, `  ${line2}`, "⣷  Calling MCP tool...", "└ Tip: Press ctrl+o to expand or collapse tool details.", rule, ">", rule, cancel].join("\r\n"),
        );
        h.inspectLive();
        expect(h.tracker.snapshot().status, scenario).toBe("working");

        await write(
          "\x1b[2J\x1b[H" +
          [`> ${line1}`, `  ${line2}`, "  Here is why OTerm stayed working.", rule, ">", rule, readyEmpty].join("\r\n"),
        );
        h.inspectLive();
        expect(h.tracker.snapshot(), scenario).toMatchObject({ status: "idle", confirmedCompletion: true, turnActive: false });
        expect(h.notifications, scenario).toEqual(["done"]);
      } finally {
        h.tracker.dispose();
        expect(term.markers).toHaveLength(0);
        term.dispose();
      }
    }
  });

  it("strips control sequences and CR/LF from appendToPrompt before writing to the PTY", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80 });
    const h = createPasteHarness({ agentId: "codex", terminal: term });
    try {
      await new Promise<void>((resolve) =>
        term.write("› \r\n\r\n? for shortcuts\x1b[1;3H", resolve));

      expect(await h.appendToPrompt("\r\n\x1b\x03\x9b", { requirePathInteractions: false })).toBe(false);
      expect(h.writes).toEqual([]);

      expect(await h.appendToPrompt("/repo/alpha\r\x1b[201~\x03\x9bbeta.txt", { requirePathInteractions: false })).toBe(true);
      expect(h.writes.map((w) => w.data)).toEqual(["/repo/alpha[201~beta.txt"]);
    } finally {
      h.tracker.dispose();
      term.dispose();
    }
  });

  it("strips control sequences and bracketed-paste escapes from native agent clipboard pastes", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 12, cols: 80 });
    const h = createPasteHarness({ agentId: "codex", terminal: term });
    try {
      const emptyPaste = h.shortcutPaste();
      await tick();
      h.clipboardQueue[0]!.resolve("\x1b[201~\x03\x9b201~");
      expect(await emptyPaste).toBe(false);
      expect(h.writes).toEqual([]);

      const dirtyPaste = h.shortcutPaste();
      await tick();
      h.clipboardQueue[1]!.resolve("alpha\x1b[201~\rbeta\x03\x9b201~gamma");
      expect(await dirtyPaste).toBe(true);
      expect(h.writes.map((w) => w.data)).toEqual([
        "\x1b[200~alpha\nbetagamma\x1b[201~",
      ]);
    } finally {
      h.tracker.dispose();
      term.dispose();
    }
  });
});
