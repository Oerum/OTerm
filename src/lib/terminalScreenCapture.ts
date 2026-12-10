import { registerLiveMenuDisplayEdges, type LiveScreenSnapshot } from "./agentBottomWidgetClassifier";
import { MENU_DISPLAY_CELL_TEXT_RE } from "./agentStructuralMenu";
import { BLOCK_BODY_LEFT_INSET, BLOCK_BODY_TOP_BLEED, getBlockPaintReader } from "./terminalBlockRenderer";

export const MCP_MAX_SCREEN_BYTES = 32 * 1024;
const MAX_CAPTURE_ROWS = 500;
const MAX_CAPTURE_COLS = 1000;

export interface XtermCellLike {
  getChars(): string;
  getWidth(): number;
  isInvisible(): number;
  isInverse?(): number;
  isBold?(): number;
  isDim?(): number;
  isFgDefault?(): boolean;
  isBgDefault?(): boolean;
  getFgColorMode?(): number;
  getBgColorMode?(): number;
  getFgColor?(): number;
  getBgColor?(): number;
}

export interface ScreenCaptureColorLike {
  readonly rgba: number;
}

export interface ScreenCapturePaletteLike {
  readonly foreground: ScreenCaptureColorLike;
  readonly background: ScreenCaptureColorLike;
  readonly ansi: ReadonlyArray<ScreenCaptureColorLike | undefined>;
  readonly selectionForeground?: ScreenCaptureColorLike;
  readonly selectionBackgroundOpaque?: ScreenCaptureColorLike;
  readonly selectionInactiveBackgroundOpaque?: ScreenCaptureColorLike;
}

interface SelectionRange {
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

interface XtermDecorationLike {
  readonly marker: XtermMarkerLike;
  readonly options: {
    readonly x?: number;
    readonly width?: number;
    readonly layer?: "bottom" | "top";
    readonly foregroundColor?: string;
    readonly backgroundColor?: string;
  };
  readonly foregroundColorRGB?: ScreenCaptureColorLike;
  readonly backgroundColorRGB?: ScreenCaptureColorLike;
}

// xterm 6 has public selection bounds, but exposes renderer colors, focus, selection
// mode and registered decorations only through its mounted core.
interface XtermCaptureCore {
  readonly _themeService?: { readonly colors?: Partial<ScreenCapturePaletteLike> };
  readonly _decorationService?: { readonly decorations: Iterable<XtermDecorationLike> };
  readonly _selectionService?: { readonly _activeSelectionMode?: number };
  readonly _renderService?: { readonly dimensions?: { readonly css?: {
    readonly canvas?: { width: number; height: number };
    readonly cell?: { width: number; height: number };
  } } };
  readonly _coreBrowserService?: { readonly isFocused?: boolean };
}

export interface XtermMarkerLike {
  readonly line: number;
  readonly isDisposed: boolean;
  dispose(): void;
}

export interface XtermDisposableLike {
  dispose(): void;
}

export interface XtermBufferLineLike {
  readonly length: number;
  readonly isWrapped?: boolean;
  getCell(x: number, cell?: XtermCellLike): XtermCellLike | undefined;
}

export interface XtermBufferLike {
  readonly type: "normal" | "alternate";
  readonly viewportY: number;
  readonly baseY: number;
  readonly cursorY: number;
  readonly cursorX: number;
  readonly length: number;
  getLine(y: number): XtermBufferLineLike | undefined;
  getNullCell(): XtermCellLike;
}

export interface XtermTerminalLike {
  readonly rows: number;
  readonly cols: number;
  readonly element?: Element | null;
  readonly options?: {
    readonly scrollback?: number;
    readonly drawBoldTextInBrightColors?: boolean;
  };
  /** Optional exact palette override for non-mounted/synthetic mock terminals. */
  readonly resolvedPalette?: ScreenCapturePaletteLike;
  readonly buffer: {
    readonly active: XtermBufferLike;
    readonly normal?: XtermBufferLike;
    readonly onBufferChange?: (
      listener: (buffer: XtermBufferLike) => void,
    ) => XtermDisposableLike;
  };
  getSelectionPosition?(): SelectionRange | undefined;
  registerMarker?(cursorYOffset?: number): XtermMarkerLike | undefined;
  onScroll?(listener: (viewportY: number) => void): XtermDisposableLike;
  readonly parser?: {
    registerCsiHandler(id: { final: string }, callback: (params: (number | number[])[]) => boolean): XtermDisposableLike;
    registerEscHandler(id: { final: string }, callback: () => boolean): XtermDisposableLike;
  };
  onResize?(
    listener: (size: { cols: number; rows: number }) => void,
  ): XtermDisposableLike;
}

const liveScreenTerminals = new WeakMap<LiveScreenSnapshot, {
  terminal: XtermTerminalLike;
  unobscuredFieldThrough?: number;
  emptyFieldThrough?: number;
  hardFieldStart?: number;
  hardFieldEnd?: number;
}>();

/**
 * Retrieve the originating xterm instance associated with a live-bottom snapshot
 * captured via `captureXtermLiveBottomScreen` (non-enumerable, GC-safe, never serialized).
 */
export function getLiveScreenTerminal(
  screen: LiveScreenSnapshot,
): XtermTerminalLike | null {
  return liveScreenTerminals.get(screen)?.terminal ?? null;
}

/** Private cell facts for the physical cursor row of this exact capture. */
export function getLiveScreenCursorEvidence(screen: LiveScreenSnapshot): Readonly<{
  unobscuredFieldThrough?: number;
  emptyFieldThrough?: number;
  hardFieldStart?: number;
  hardFieldEnd?: number;
}> | undefined {
  return liveScreenTerminals.get(screen);
}

export interface ViewportCaptureResult {
  text: string;
  truncated: boolean;
}

const UNSAFE_C0_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

function utf8CodePointByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Truncate text to at most `maxBytes` UTF-8 bytes on a clean Unicode code-point boundary
 * without splitting surrogate pairs or emitting malformed UTF-8.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): ViewportCaptureResult {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }

  let byteCount = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const charUnits = codePoint > 0xffff ? 2 : 1;
    const nextBytes = utf8CodePointByteLength(codePoint);
    if (byteCount + nextBytes > maxBytes) {
      return {
        text: text.slice(0, index),
        truncated: true,
      };
    }
    byteCount += nextBytes;
    index += charUnits;
  }

  return { text, truncated: false };
}

const COLOR_MODE_P16 = 0x01000000;
const COLOR_MODE_P256 = 0x02000000;
const COLOR_MODE_RGB = 0x03000000;
const TERMINAL_BACKDROP_RGBA = 0x000000ff;
const MAX_DOM_ANCESTOR_DEPTH = 128;

const CHANNEL_DEFAULT = 0;
const CHANNEL_PALETTE = 1;
const CHANNEL_RGB = 2;

interface RgbaFloat {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

type ResolvedCanvasBackdrop =
  | { readonly kind: "resolved"; readonly canvasBgRgba: number }
  | { readonly kind: "backdrop_unresolvable" }
  | { readonly kind: "subtree_unresolvable" };

const CSS_RGB_COMMA_RE =
  /^rgba?\(\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)\s*,\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)\s*,\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)(?:\s*,\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?))?\s*\)$/;
const CSS_RGB_SPACE_RE =
  /^rgba?\(\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)\s+((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)\s+((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)(?:\s*\/\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?))?\s*\)$/;
const CSS_HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/;

function parseCssRgbChannel(token: string): number | null {
  const isPercent = token.endsWith("%");
  const raw = Number(isPercent ? token.slice(0, -1) : token);
  if (!Number.isFinite(raw) || raw < 0) return null;
  const scaled = isPercent ? raw * 2.55 : raw;
  return Math.max(0, Math.min(255, scaled));
}

function parseCssAlphaChannel(token: string | undefined): number | null {
  if (token === undefined) return 1;
  const isPercent = token.endsWith("%");
  const raw = Number(isPercent ? token.slice(0, -1) : token);
  if (!Number.isFinite(raw) || raw < 0) return null;
  const scaled = isPercent ? raw / 100 : raw;
  return Math.max(0, Math.min(1, scaled));
}

/**
 * Parse a computed CSS sRGB background-color value into exact float channels.
 * Returns null for unsupported/unresolvable color syntaxes (e.g. oklch, color(), color-mix).
 */
function parseComputedCssColor(raw: string | undefined): RgbaFloat | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "" || s === "transparent") {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  const rgbMatch = CSS_RGB_COMMA_RE.exec(s) ?? CSS_RGB_SPACE_RE.exec(s);
  if (rgbMatch) {
    const r = parseCssRgbChannel(rgbMatch[1]!);
    const g = parseCssRgbChannel(rgbMatch[2]!);
    const b = parseCssRgbChannel(rgbMatch[3]!);
    const a = parseCssAlphaChannel(rgbMatch[4]);
    if (r === null || g === null || b === null || a === null) return null;
    return { r, g, b, a };
  }

  const hexMatch = CSS_HEX_RE.exec(s);
  if (hexMatch) {
    const body = hexMatch[1]!;
    if (body.length === 3 || body.length === 4) {
      const r = Number.parseInt(body[0]! + body[0]!, 16);
      const g = Number.parseInt(body[1]! + body[1]!, 16);
      const b = Number.parseInt(body[2]! + body[2]!, 16);
      const a = body.length === 4 ? Number.parseInt(body[3]! + body[3]!, 16) / 255 : 1;
      return { r, g, b, a };
    }
    const r = Number.parseInt(body.slice(0, 2), 16);
    const g = Number.parseInt(body.slice(2, 4), 16);
    const b = Number.parseInt(body.slice(4, 6), 16);
    const a = body.length === 8 ? Number.parseInt(body.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  return null;
}

function compositeOpaqueLayers(layers: readonly RgbaFloat[]): number {
  const base = layers[layers.length - 1]!;
  let r = base.r;
  let g = base.g;
  let b = base.b;
  for (let i = layers.length - 2; i >= 0; i -= 1) {
    const layer = layers[i]!;
    if (layer.a <= 0) continue;
    if (layer.a >= 1) {
      r = layer.r;
      g = layer.g;
      b = layer.b;
      continue;
    }
    r += (layer.r - r) * layer.a;
    g += (layer.g - g) * layer.a;
    b += (layer.b - b) * layer.a;
  }
  const outR = Math.max(0, Math.min(255, Math.round(r)));
  const outG = Math.max(0, Math.min(255, Math.round(g)));
  const outB = Math.max(0, Math.min(255, Math.round(b)));
  return (((outR << 24) | (outG << 16) | (outB << 8) | 0xff) >>> 0);
}

/**
 * Resolve the effective painted canvas backdrop behind `.xterm-rows` ONCE per capture
 * (zero per-cell DOM reads). Walks the mounted DOM ancestor stack to composite opaque/partial
 * CSS background layers without double-applying xterm's `.xterm-scrollable-element` layer,
 * and marks unknown gradients/images/filters/open-transparent stacks unresolvable so only
 * unresolvable output is conservatively withheld.
 */
function resolveTerminalCanvasBackdrop(
  terminal: XtermTerminalLike,
  palette: ScreenCapturePaletteLike | null,
): ResolvedCanvasBackdrop | null {
  if (!palette) return null;
  const themeBgRgba = palette.background.rgba >>> 0;

  const rootEl = terminal.element ?? null;
  const view =
    rootEl?.ownerDocument?.defaultView ??
    (typeof window !== "undefined" ? window : null);
  const getComputedStyleFn =
    typeof view?.getComputedStyle === "function"
      ? view.getComputedStyle.bind(view)
      : null;

  if (!rootEl || !getComputedStyleFn) {
    return {
      kind: "resolved",
      canvasBgRgba: blendOverOpaque(TERMINAL_BACKDROP_RGBA, themeBgRgba),
    };
  }

  const rowsEl =
    typeof rootEl.querySelector === "function"
      ? rootEl.querySelector(".xterm-rows")
      : null;
  const startEl = rowsEl ?? rootEl;

  const layers: RgbaFloat[] = [];
  let reachedOpaqueBackdrop = false;
  let backdropUnresolvable = false;
  let sawScrollableLayer = false;
  let depth = 0;

  for (let el: Element | null = startEl; el; el = el.parentElement) {
    depth += 1;
    if (depth > MAX_DOM_ANCESTOR_DEPTH) {
      if (!reachedOpaqueBackdrop) backdropUnresolvable = true;
      break;
    }

    const style = getComputedStyleFn(el);

    const rawOpacity = style.opacity?.trim() ?? "";
    if (rawOpacity !== "") {
      const opacity = Number(rawOpacity);
      if (!Number.isFinite(opacity) || opacity < 1) {
        return { kind: "subtree_unresolvable" };
      }
    }

    const rawFilter = style.filter?.trim().toLowerCase() ?? "";
    if (rawFilter !== "" && rawFilter !== "none") {
      return { kind: "subtree_unresolvable" };
    }

    const rawMixBlend = style.mixBlendMode?.trim().toLowerCase() ?? "";
    if (rawMixBlend !== "" && rawMixBlend !== "normal") {
      return { kind: "subtree_unresolvable" };
    }

    if (reachedOpaqueBackdrop || backdropUnresolvable) {
      continue;
    }

    if (el.classList?.contains("xterm-scrollable-element")) {
      sawScrollableLayer = true;
    }

    // CSS background-image paints over background-color on the same element.
    const rawBgImage = style.backgroundImage?.trim().toLowerCase() ?? "";
    if (rawBgImage !== "" && rawBgImage !== "none") {
      backdropUnresolvable = true;
      continue;
    }

    const parsed = parseComputedCssColor(style.backgroundColor);
    if (!parsed) {
      backdropUnresolvable = true;
      continue;
    }

    const rawBackdropFilter = (
      style.backdropFilter ||
      (style as unknown as { webkitBackdropFilter?: string }).webkitBackdropFilter ||
      ""
    )
      .trim()
      .toLowerCase();
    if (rawBackdropFilter !== "" && rawBackdropFilter !== "none" && parsed.a < 1) {
      backdropUnresolvable = true;
      continue;
    }

    if (parsed.a > 0) {
      layers.push(parsed);
    }
    if (parsed.a >= 1) {
      reachedOpaqueBackdrop = true;
    }
  }

  if (sawScrollableLayer) {
    if (reachedOpaqueBackdrop && !backdropUnresolvable && layers.length > 0) {
      return { kind: "resolved", canvasBgRgba: compositeOpaqueLayers(layers) };
    }
    return { kind: "backdrop_unresolvable" };
  }

  // Fallback when mounted root has no `.xterm-scrollable-element` layer (e.g. synthetic wrapper):
  // apply xterm's theme.background once over the resolved DOM backdrop.
  if ((themeBgRgba & 0xff) === 255) {
    return { kind: "resolved", canvasBgRgba: themeBgRgba };
  }
  if (reachedOpaqueBackdrop && !backdropUnresolvable && layers.length > 0) {
    const domBackdropRgba = compositeOpaqueLayers(layers);
    return {
      kind: "resolved",
      canvasBgRgba: blendOverOpaque(domBackdropRgba, themeBgRgba),
    };
  }
  return { kind: "backdrop_unresolvable" };
}

/**
 * Read-only zero-allocation view over the mounted pinned xterm ThemeService palette
 * (already incorporating theme options, defaults, and live OSC 4/10/11/104/110/111),
 * or an explicitly supplied mock palette. Returns null when unmounted/unavailable.
 */
function readLiveTerminalPalette(
  terminal: XtermTerminalLike,
): ScreenCapturePaletteLike | null {
  const supplied = terminal.resolvedPalette;
  if (
    supplied &&
    typeof supplied.foreground?.rgba === "number" &&
    Number.isFinite(supplied.foreground.rgba) &&
    typeof supplied.background?.rgba === "number" &&
    Number.isFinite(supplied.background.rgba) &&
    Array.isArray(supplied.ansi)
  ) {
    return supplied;
  }

  const colors = getCaptureCore(terminal)?._themeService?.colors;
  if (
    !colors ||
    typeof colors.foreground?.rgba !== "number" ||
    !Number.isFinite(colors.foreground.rgba) ||
    typeof colors.background?.rgba !== "number" ||
    !Number.isFinite(colors.background.rgba) ||
    !Array.isArray(colors.ansi) ||
    colors.ansi.length < 256
  ) {
    return null;
  }
  return colors as ScreenCapturePaletteLike;
}

function blendOverOpaque(backdropRgba: number, overlayRgba: number): number {
  const alphaByte = overlayRgba & 0xff;
  if (alphaByte === 255) return overlayRgba;
  if (alphaByte === 0) return backdropRgba;
  const alpha = alphaByte / 255;
  const bgR = (backdropRgba >>> 24) & 0xff;
  const bgG = (backdropRgba >>> 16) & 0xff;
  const bgB = (backdropRgba >>> 8) & 0xff;
  const fgR = (overlayRgba >>> 24) & 0xff;
  const fgG = (overlayRgba >>> 16) & 0xff;
  const fgB = (overlayRgba >>> 8) & 0xff;
  const r = (bgR + Math.round((fgR - bgR) * alpha)) & 0xff;
  const g = (bgG + Math.round((fgG - bgG) * alpha)) & 0xff;
  const b = (bgB + Math.round((fgB - bgB) * alpha)) & 0xff;
  return (((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0);
}

function classifyColorKind(
  isDefault: boolean | undefined,
  mode: number | undefined,
): number {
  if (isDefault === true || mode === undefined || mode === 0) {
    return CHANNEL_DEFAULT;
  }
  if (mode === COLOR_MODE_RGB || mode === 3) {
    return CHANNEL_RGB;
  }
  if (mode === COLOR_MODE_P16 || mode === COLOR_MODE_P256 || mode === 1 || mode === 2) {
    return CHANNEL_PALETTE;
  }
  return CHANNEL_DEFAULT;
}

interface CellPaint {
  // xterm paints overrides as inline RGB, even when the source CSS color has alpha.
  // null marks an applicable but unresolved override.
  foreground?: number | null;
  background?: number | null;
  top?: boolean;
}

const XTERM_COLUMN_SELECTION = 3;

function getCaptureCore(terminal: XtermTerminalLike): XtermCaptureCore | undefined {
  return (terminal as XtermTerminalLike & { _core?: XtermCaptureCore })._core;
}

function readPaintRgb(color: ScreenCaptureColorLike | undefined): number | null {
  return color && Number.isFinite(color.rgba) ? color.rgba >>> 8 : null;
}

function readDecorationRgb(
  decoration: XtermDecorationLike,
  channel: "foreground" | "background",
): number | undefined | null {
  if (!decoration.options[channel === "foreground" ? "foregroundColor" : "backgroundColor"]) {
    return undefined;
  }
  try {
    return readPaintRgb(channel === "foreground" ? decoration.foregroundColorRGB : decoration.backgroundColorRGB);
  } catch {
    // Invalid custom CSS must not make an affected cell visible to capture.
    return null;
  }
}

/** Build only the current viewport's style overrides, once per read. */
function readViewportPaint(
  terminal: XtermTerminalLike,
  palette: ScreenCapturePaletteLike | null,
  startRow: number,
  endRow: number,
  cols: number,
): Map<number, Array<CellPaint | undefined>> {
  const rows = new Map<number, Array<CellPaint | undefined>>();
  const core = getCaptureCore(terminal);
  const getRow = (y: number): Array<CellPaint | undefined> => {
    let row = rows.get(y);
    if (!row) {
      row = [];
      rows.set(y, row);
    }
    return row;
  };

  // The decoration service is sorted by physical marker row, as in DomRendererRowFactory.
  for (const decoration of core?._decorationService?.decorations ?? []) {
    const { line: y, isDisposed } = decoration.marker;
    if (y >= endRow) break;
    if (isDisposed || y < startRow) continue;
    const { x = 0, width = 1, layer } = decoration.options;
    const start = Math.max(0, Math.ceil(x));
    const end = Math.min(cols, Math.ceil(x + width));
    if (start >= end) continue;
    const top = layer === "top";
    const foreground = readDecorationRgb(decoration, "foreground");
    const background = readDecorationRgb(decoration, "background");
    if (!top && foreground === undefined && background === undefined) continue;
    const row = getRow(y);
    for (let column = start; column < end; column += 1) {
      const paint = (row[column] ??= {});
      if (paint.top && !top) continue;
      if (foreground !== undefined) paint.foreground = foreground;
      if (background !== undefined) paint.background = background;
      if (top) paint.top = true;
    }
  }

  const selection = terminal.getSelectionPosition?.();
  if (!selection) return rows;
  const { start, end } = selection;
  const columnSelection = core?._selectionService?._activeSelectionMode === XTERM_COLUMN_SELECTION;
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const background = readPaintRgb(
    core?._coreBrowserService?.isFocused
      ? palette?.selectionBackgroundOpaque
      : palette?.selectionInactiveBackgroundOpaque,
  );
  const foreground = palette?.selectionForeground
    ? readPaintRgb(palette.selectionForeground)
    : undefined;
  for (let y = Math.max(startRow, start.y); y < Math.min(endRow, end.y + 1); y += 1) {
    const first = Math.max(0, columnSelection ? left : y === start.y ? start.x : 0);
    const last = Math.min(cols, columnSelection ? right : y === end.y ? end.x : cols);
    if (first >= last) continue;
    const row = getRow(y);
    for (let column = first; column < last; column += 1) {
      const paint = (row[column] ??= {});
      // A top decoration keeps its styling above the selection.
      if (paint.top) continue;
      paint.background = background;
      if (foreground !== undefined) paint.foreground = foreground;
    }
  }

  return rows;
}

interface BlockBodyPaint {
  readonly start: number;
  readonly end: number;
  readonly rgba: number | null;
  readonly optional: boolean;
}

function cssPixels(value: string | undefined): number | undefined {
  if (value === "0") return 0;
  if (!value?.endsWith("px")) return undefined;
  const number = Number(value.slice(0, -2));
  return Number.isFinite(number) ? number : undefined;
}

function hasUnknownBodyEffect(style: CSSStyleDeclaration | undefined): boolean {
  return Boolean(style && (
    (style.backgroundImage && style.backgroundImage !== "none") ||
    (style.filter && style.filter !== "none") ||
    (style.backdropFilter && style.backdropFilter !== "none") ||
    (style.mixBlendMode && style.mixBlendMode !== "normal")
  ));
}

function packBodyColor(color: RgbaFloat, opacity: number, optional: boolean): number {
  const sourceAlpha = Math.ceil(color.a * 255);
  const alpha = optional
    ? Math.ceil(sourceAlpha * Math.ceil(opacity * 255) / 255)
    : Math.round(color.a * opacity * 255);
  return ((Math.round(color.r) << 24) | (Math.round(color.g) << 16) |
    (Math.round(color.b) << 8) | Math.min(255, alpha)) >>> 0;
}

/** The block body is an actual DOM overlay above the xterm row, even when registered "bottom". */
function readBlockBodyPaint(
  terminal: XtermTerminalLike,
  startRow: number,
  endRow: number,
  cols: number,
): Map<number, BlockBodyPaint[]> {
  const rows = new Map<number, BlockBodyPaint[]>();
  const root = terminal.element;
  if (terminal.buffer.active.type === "alternate" || typeof root?.querySelectorAll !== "function") return rows;
  const bodies = root.querySelectorAll(".xterm-decoration-container > .terminal-block-body");
  const view = root.ownerDocument?.defaultView;
  const readSpans = getBlockPaintReader(terminal);
  if (!view || (!bodies.length && !readSpans)) return rows;

  const grid = root.querySelector(".xterm-rows")?.getBoundingClientRect();
  const cellWidth = (grid?.width ?? 0) / terminal.cols;
  const cellHeight = (grid?.height ?? 0) / terminal.rows;
  const hasGrid = grid && cellWidth > 0 && cellHeight > 0;
  const dimensions = getCaptureCore(terminal)?._renderService?.dimensions?.css;
  const liveCell = dimensions?.canvas && dimensions.cell &&
    Math.abs(dimensions.canvas.width - dimensions.cell.width * terminal.cols) < 0.01 &&
    Math.abs(dimensions.canvas.height - dimensions.cell.height * terminal.rows) < 0.01
    ? dimensions.cell : undefined;
  const paints: Array<BlockBodyPaint & { firstRow: number; lastRow: number; z: number }> = [];
  const addPaint = (
    firstRow: number, lastRow: number, start: number, end: number,
    rgba: number | null, optional: boolean, z: number,
  ) => {
    firstRow = Math.max(startRow, firstRow);
    lastRow = Math.min(endRow, lastRow);
    start = Math.max(0, start);
    end = Math.min(cols, end);
    if (start < end && firstRow < lastRow && (rgba === null || (rgba & 0xff) !== 0)) {
      paints.push({ firstRow, lastRow, start, end, rgba, optional, z });
    }
  };
  const readStyle = (element: Element) => view.getComputedStyle(element);
  const isHiddenBody = (style: CSSStyleDeclaration) => style.display === "none" ||
    style.visibility === "hidden" || style.visibility === "collapse";
  if (hasGrid) {
    for (const body of bodies) {
      const box = body.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0 || box.right <= grid.left || box.left >= grid.right ||
          box.bottom <= grid.top || box.top >= grid.bottom) continue;
      const style = readStyle(body);
      if (isHiddenBody(style)) continue;
      const opacity = parseCssAlphaChannel(style.opacity || undefined);
      if (opacity === 0) continue;
      const fill = parseComputedCssColor(style.backgroundColor);
      const railWidth = cssPixels(style.borderLeftWidth) ?? 0;
      const railRight = Math.min(box.right, box.left + railWidth);
      const top = (box.top - grid.top) / cellHeight;
      const bottom = (box.bottom - grid.top) / cellHeight;
      const z = Number.parseInt(style.zIndex, 10) || 0;
      const add = (left: number, right: number, color: RgbaFloat | null) => {
        const x1 = (left - grid.left) / cellWidth;
        const x2 = (right - grid.left) / cellWidth;
        const optional = ![top, bottom, x1, x2].every(Number.isInteger) ||
          [style.borderTopLeftRadius, style.borderTopRightRadius,
            style.borderBottomLeftRadius, style.borderBottomRightRadius].some((radius) => radius && radius !== "0px");
        addPaint(startRow + Math.floor(top), startRow + Math.ceil(bottom),
          Math.floor(x1), Math.ceil(x2), color && opacity !== null ? packBodyColor(color, opacity, optional) : null,
          optional, z);
      };
      if (!fill || opacity === null || hasUnknownBodyEffect(style)) {
        add(box.left, box.right, null);
        continue;
      }
      add(box.left, box.right, fill);
      if (railRight > box.left && railRight > grid.left) {
        add(box.left, railRight, parseComputedCssColor(style.borderLeftColor));
      }
    }
  } else {
    // Hidden xterm keeps computed paint and live producer markers, but no usable DOM rectangle.
    // An unrecognized DOM body has unknown row bounds, so consider it throughout the viewport.
    const spans = readSpans?.(startRow, endRow) ?? Array.from(bodies, (element) => ({
      start: startRow, end: endRow, topBleed: false, kind: "success" as const, fallbackColor: "",
      element: element as HTMLElement,
    }));
    let rootStyle: CSSStyleDeclaration | undefined;
    for (const span of spans) {
      const style = span.element ? readStyle(span.element) : undefined;
      if (style && isHiddenBody(style)) continue;
      const opacity = parseCssAlphaChannel(style?.opacity || undefined);
      if (opacity === 0) continue;
      const cssFill = style ? style.backgroundColor : span.kind === "active" ? span.fallbackColor :
        (rootStyle ??= readStyle(root)).getPropertyValue("--term-block-" + span.kind + "-bg").trim() || span.fallbackColor;
      const fill = parseComputedCssColor(cssFill);
      const marginTop = cssPixels(style?.marginTop) ?? (span.topBleed ? -BLOCK_BODY_TOP_BLEED : 0);
      const bleed = Math.max(0, -marginTop);
      const firstRow = liveCell?.height
        ? span.start - Math.ceil(bleed / liveCell.height)
        : bleed > BLOCK_BODY_TOP_BLEED ? startRow : span.start - Number(bleed > 0);
      const bodyHeight = cssPixels(style?.height);
      const lastRow = liveCell?.height && bodyHeight !== undefined
        ? Math.max(span.end, span.start + Math.ceil((marginTop + bodyHeight) / liveCell.height))
        : span.end;
      const z = Number.parseInt(style?.zIndex ?? "", 10) || 0;
      const placed = !style || (style.position === "absolute" &&
        (!style.left || style.left === "auto" || cssPixels(style.left) !== undefined) &&
        (!style.right || style.right === "auto") && (!style.transform || style.transform === "none"));
      const marginLeft = style ? cssPixels(style.marginLeft) : -BLOCK_BODY_LEFT_INSET;
      const left = placed && marginLeft !== undefined ? (cssPixels(style?.left) ?? 0) + marginLeft : undefined;
      const width = cssPixels(style?.width);
      const railWidth = cssPixels(style?.borderLeftWidth) ?? 0;
      const railRight = left === undefined ? undefined : left + railWidth;
      const add = (from: number | undefined, to: number | undefined, color: RgbaFloat | null) => {
        if (to !== undefined && to <= 0) return;
        const first = from !== undefined && liveCell?.width ? Math.floor(from / liveCell.width) : 0;
        const last = to !== undefined && liveCell?.width ? Math.ceil(to / liveCell.width) : cols;
        addPaint(firstRow, lastRow, first, last,
          color && opacity !== null ? packBodyColor(color, opacity, true) : null, true, z);
      };
      const right = left !== undefined && width !== undefined ? left + width : undefined;
      if (!fill || opacity === null || hasUnknownBodyEffect(style)) {
        add(left, right, null);
        continue;
      }
      add(left, right, fill);
      if (railWidth > 0 && (railRight === undefined || railRight > 0)) {
        // Retain a separate rounding step for the rail over the body background.
        add(left, railRight, parseComputedCssColor(style?.borderLeftColor));
      }
    }
  }
  paints.sort((a, b) => a.z - b.z);
  for (const paint of paints) {
    for (let y = paint.firstRow; y < paint.lastRow; y += 1) {
      const row = rows.get(y);
      if (row) row.push(paint);
      else rows.set(y, [paint]);
    }
  }
  return rows;
}

function canBodyPaintConceal(
  foreground: number,
  background: number,
  paints: readonly BlockBodyPaint[],
  column: number,
  width: number,
): boolean {
  let first: number | undefined;
  let uncertain = false;
  let layers = 0;
  let retention = 1;
  const contrast = Math.max(
    Math.abs((foreground >>> 24) - (background >>> 24)),
    Math.abs(((foreground >>> 16) & 255) - ((background >>> 16) & 255)),
    Math.abs(((foreground >>> 8) & 255) - ((background >>> 8) & 255)),
  );
  for (const paint of paints) {
    if (paint.start >= column + width || paint.end <= column) continue;
    if (paint.rgba === null || (paint.rgba & 255) === 255) return true;
    uncertain ||= paint.optional || first !== undefined;
    first ??= paint.rgba;
    retention *= (255 - (paint.rgba & 255)) / 255;
    layers += 1;
  }
  if (first === undefined) return foreground === background;
  // Each covered rounded blend retains its share of the channel gap and can lose less
  // than one further 8-bit step. Taking all attenuation and all rounding loss bounds
  // every ordering and subset, including an isolated layer that alone removes contrast.
  if (uncertain) return contrast * retention <= layers;
  return blendOverOpaque(foreground, first) === blendOverOpaque(background, first);
}

function isCellRedactedInvisible(
  cell: XtermCellLike,
  palette: ScreenCapturePaletteLike | null,
  drawBoldTextInBrightColors: boolean,
  backdrop: ResolvedCanvasBackdrop | null = null,
  paint?: CellPaint,
  bodyPaint?: readonly BlockBodyPaint[],
  column = 0,
): boolean {
  if (cell.isInvisible() !== 0 || paint?.foreground === null || paint?.background === null) return true;

  let fgKind = classifyColorKind(cell.isFgDefault?.(), cell.getFgColorMode?.());
  let fgVal = fgKind === CHANNEL_DEFAULT ? 0 : (cell.getFgColor?.() ?? 0);
  if (fgKind === CHANNEL_RGB) fgVal &= 0xffffff;

  let bgKind = classifyColorKind(cell.isBgDefault?.(), cell.getBgColorMode?.());
  let bgVal = bgKind === CHANNEL_DEFAULT ? 0 : (cell.getBgColor?.() ?? 0);
  if (bgKind === CHANNEL_RGB) bgVal &= 0xffffff;

  const inverse = Boolean(cell.isInverse?.());
  if (inverse) {
    const tmpKind = fgKind;
    const tmpVal = fgVal;
    fgKind = bgKind;
    fgVal = bgVal;
    bgKind = tmpKind;
    bgVal = tmpVal;
  }

  // Match xterm's override order: inverse, decoration/selection, then palette bold.
  if (paint?.foreground !== undefined) {
    fgKind = CHANNEL_RGB;
    fgVal = paint.foreground;
  }
  if (paint?.background !== undefined) {
    bgKind = CHANNEL_RGB;
    bgVal = paint.background;
  }

  if (
    fgKind === CHANNEL_PALETTE &&
    cell.isBold?.() &&
    drawBoldTextInBrightColors &&
    fgVal >= 0 &&
    fgVal < 8
  ) {
    fgVal += 8;
  }

  if (backdrop?.kind === "subtree_unresolvable") {
    return true;
  }

  // When mounted live palette resolution is unavailable (unmounted headless terminal or minimal
  // synthetic mock), preserve ordinary visible default cells and still redact explicit equal
  // non-default encoded colors.
  if (!palette) {
    const cellEnd = column + cell.getWidth();
    if (bodyPaint?.some((body) => body.start < cellEnd && body.end > column)) return true;
    if (paint && (fgKind !== CHANNEL_RGB || bgKind !== CHANNEL_RGB)) return true;
    return fgKind !== CHANNEL_DEFAULT && fgKind === bgKind && fgVal === bgVal;
  }

  const themeFgRgba = palette.foreground.rgba >>> 0;
  const themeBgRgba = palette.background.rgba >>> 0;
  const effectiveBackdrop: ResolvedCanvasBackdrop = backdrop ?? {
    kind: "resolved",
    canvasBgRgba: blendOverOpaque(TERMINAL_BACKDROP_RGBA, themeBgRgba),
  };

  let effectiveBg: number;
  if (bgKind === CHANNEL_DEFAULT && !inverse) {
    // Non-inverse default background cells have transparent span backgrounds in xterm's DOM
    // renderer, so their pixel background is the resolved canvas backdrop without double-applying
    // theme.background. Conservatively withhold if that backdrop cannot be resolved.
    if (effectiveBackdrop.kind !== "resolved") {
      return true;
    }
    effectiveBg = effectiveBackdrop.canvasBgRgba;
  } else {
    let cellBgRgba: number;
    if (bgKind === CHANNEL_PALETTE) {
      const ansiEntry = bgVal >= 0 && bgVal < palette.ansi.length ? palette.ansi[bgVal]?.rgba : undefined;
      cellBgRgba = typeof ansiEntry === "number" && Number.isFinite(ansiEntry) ? (ansiEntry >>> 0) : themeBgRgba;
    } else if (bgKind === CHANNEL_RGB) {
      cellBgRgba = ((bgVal << 8) | 0xff) >>> 0;
    } else {
      cellBgRgba = themeFgRgba;
    }

    if ((cellBgRgba & 0xff) === 255) {
      effectiveBg = cellBgRgba;
    } else if (effectiveBackdrop.kind !== "resolved") {
      return true;
    } else {
      effectiveBg = blendOverOpaque(effectiveBackdrop.canvasBgRgba, cellBgRgba);
    }
  }

  let fgRgba: number;
  if (fgKind === CHANNEL_PALETTE) {
    const ansiEntry = fgVal >= 0 && fgVal < palette.ansi.length ? palette.ansi[fgVal]?.rgba : undefined;
    fgRgba = typeof ansiEntry === "number" && Number.isFinite(ansiEntry) ? (ansiEntry >>> 0) : themeFgRgba;
  } else if (fgKind === CHANNEL_RGB) {
    fgRgba = ((fgVal << 8) | 0xff) >>> 0;
  } else {
    // Mirror xterm DomRenderer INVERTED_DEFAULT_COLOR: color.opaque(theme.background) retains
    // the raw theme RGB channels even when background alpha is 0 (e.g. #77889900 -> #778899ff).
    fgRgba = inverse ? ((themeBgRgba | 0xff) >>> 0) : themeFgRgba;
  }

  if (cell.isDim?.() && paint?.foreground === undefined) {
    const dimmedAlpha = Math.round((fgRgba & 0xff) * 0.5);
    fgRgba = ((fgRgba & 0xffffff00) | (dimmedAlpha & 0xff)) >>> 0;
  }
  const effectiveFg = blendOverOpaque(effectiveBg, fgRgba);
  return bodyPaint
    ? canBodyPaintConceal(effectiveFg, effectiveBg, bodyPaint, column, cell.getWidth())
    : effectiveFg === effectiveBg;
}

function createRedactionContext(terminal: XtermTerminalLike, palette: ScreenCapturePaletteLike | null) {
  const drawBoldTextInBrightColors = terminal.options?.drawBoldTextInBrightColors !== false;
  // Hoist canvas backdrop blending and default-cell visibility once per capture frame.
  const effectiveBackdrop = resolveTerminalCanvasBackdrop(terminal, palette) ?? (palette
    ? { kind: "resolved" as const, canvasBgRgba: blendOverOpaque(TERMINAL_BACKDROP_RGBA, palette.background.rgba >>> 0) }
    : null);
  const defaultRedacted = effectiveBackdrop?.kind === "subtree_unresolvable" || (palette !== null && (
    effectiveBackdrop?.kind !== "resolved" ||
    blendOverOpaque(effectiveBackdrop.canvasBgRgba, palette.foreground.rgba >>> 0) === effectiveBackdrop.canvasBgRgba
  ));
  return { palette, drawBoldTextInBrightColors, backdrop: effectiveBackdrop, defaultRedacted };
}

type CellRedactionContext = ReturnType<typeof createRedactionContext>;

function isUnpaintedCellRedacted(cell: XtermCellLike, ctx: CellRedactionContext): boolean {
  if (cell.isInvisible() !== 0) return true;
  if (cell.isFgDefault?.() === true && cell.isBgDefault?.() === true && !cell.isInverse?.() && !cell.isDim?.()) {
    return ctx.defaultRedacted;
  }
  return isCellRedactedInvisible(cell, ctx.palette, ctx.drawBoldTextInBrightColors, ctx.backdrop);
}

function sanitizeCellChars(rawChars: string): string {
  if (rawChars.length !== 1) return rawChars.replace(UNSAFE_C0_RE, "");
  const code = rawChars.charCodeAt(0);
  return (code >= 0x20 && code !== 0x7f) || code === 0x09 || code === 0x0a ? rawChars : "";
}

function readRowText(
  line: XtermBufferLineLike,
  colsClamp: number,
  reusableCell: XtermCellLike,
  redaction: CellRedactionContext,
  rowPaint?: readonly (CellPaint | undefined)[],
  bodyPaint?: readonly BlockBodyPaint[],
): string {
  const limit = Math.min(colsClamp, Math.max(0, line.length));
  if (limit === 0) return "";

  let row = "";
  for (let x = 0; x < limit; x += 1) {
    const cell = line.getCell(x, reusableCell);
    if (!cell) {
      row += " ";
      continue;
    }

    const width = cell.getWidth();
    // Skip trailing spacer cells of wide Unicode characters (CJK / fullwidth / emoji).
    if (width === 0) continue;

    const paint = rowPaint?.[x];
    const hasPaintColor = paint?.foreground !== undefined || paint?.background !== undefined;
    if (
      !hasPaintColor && !bodyPaint
        ? isUnpaintedCellRedacted(cell, redaction)
        : (hasPaintColor && isCellRedactedInvisible(cell, redaction.palette, redaction.drawBoldTextInBrightColors, redaction.backdrop)) ||
          isCellRedactedInvisible(cell, redaction.palette, redaction.drawBoldTextInBrightColors, redaction.backdrop, paint, bodyPaint, x)
    ) {
      row += " ".repeat(Math.max(1, width));
      continue;
    }

    const rawChars = cell.getChars();
    if (!rawChars) {
      row += " ";
      continue;
    }

    row += sanitizeCellChars(rawChars) || " ";
  }

  return row.trimEnd();
}

function trimTrailingBlankRows(rows: string[]): string[] {
  let end = rows.length;
  while (end > 0 && rows[end - 1] === "") {
    end -= 1;
  }
  return rows.slice(0, end);
}

/**
 * Capture ONLY the actually displayed rows at xterm's current `buffer.active.viewportY`
 * (supporting both normal and alternate screens) with cols clamp, invisible-cell redaction,
 * Unicode preservation, and 32 KiB UTF-8 byte bound. Performs zero mutations/focus/scroll.
 */
export function captureXtermViewport(
  terminal: XtermTerminalLike,
  maxBytes = MCP_MAX_SCREEN_BYTES,
): ViewportCaptureResult {
  const rawRows = Number.isFinite(terminal.rows) ? Math.floor(terminal.rows) : 0;
  const rawCols = Number.isFinite(terminal.cols) ? Math.floor(terminal.cols) : 0;
  if (rawRows <= 0 || rawCols <= 0) {
    return { text: "", truncated: false };
  }

  const rowsClamped = rawRows > MAX_CAPTURE_ROWS;
  const colsClamped = rawCols > MAX_CAPTURE_COLS;
  const rowLimit = Math.min(rawRows, MAX_CAPTURE_ROWS);
  const colLimit = Math.min(rawCols, MAX_CAPTURE_COLS);

  const buffer = terminal.buffer.active;
  const startRow = Math.max(0, Math.floor(buffer.viewportY));
  const endRow = Math.min(buffer.length, startRow + rowLimit);
  const reusableCell = buffer.getNullCell();
  const palette = readLiveTerminalPalette(terminal);
  const redaction = createRedactionContext(terminal, palette);
  const viewportPaint = readViewportPaint(terminal, palette, startRow, endRow, colLimit);
  const blockBodyPaint = readBlockBodyPaint(terminal, startRow, endRow, colLimit);

  const lines: string[] = [];
  for (let y = startRow; y < endRow; y += 1) {
    const line = buffer.getLine(y);
    lines.push(
      line
        ? readRowText(line, colLimit, reusableCell, redaction, viewportPaint.get(y), blockBodyPaint.get(y))
        : "",
    );
  }

  const joined = trimTrailingBlankRows(lines).join("\n");
  const bounded = truncateUtf8Bytes(joined, maxBytes);
  return {
    text: bounded.text,
    truncated: bounded.truncated || rowsClamped || colsClamped,
  };
}

const MENU_DISPLAY_EDGE_RE = /^[│┃─━═╭╮╰╯┌┐└┘├┤┬┴┼]$/;

function readLiveRowText(
  line: XtermBufferLineLike,
  colsClamp: number,
  reusableCell: XtermCellLike,
  redaction: CellRedactionContext,
  preserveTrailingWrittenSpaces: boolean,
  evidence?: {
    unobscured: boolean; writtenEnd: number; lastAsciiSpace: boolean;
    menuEdgeColumn: number; menuEdgeOffset: number; menuEdgeWidths: boolean;
  },
): string {
  const limit = Math.min(colsClamp, Math.max(0, line.length));
  if (limit === 0) return "";

  let row = "";
  let pendingUnwrittenCount = 0;
  let wideContinuation = false;
  for (let x = 0; x < limit; x += 1) {
    const cell = line.getCell(x, reusableCell);
    if (!cell) {
      if (evidence) evidence.unobscured = false;
      pendingUnwrittenCount += 1;
      continue;
    }

    const width = cell.getWidth();
    if (evidence && ((width !== 0 && width !== 1 && width !== 2) || x + width > limit)) {
      evidence.unobscured = false;
    }
    if (evidence) {
      if ((width === 0) !== wideContinuation) evidence.menuEdgeWidths = false;
      wideContinuation = width === 2;
    }
    // Skip trailing spacer cells of wide Unicode characters (CJK / fullwidth / emoji).
    if (width === 0) {
      if (evidence && x >= evidence.writtenEnd) evidence.unobscured = false;
      continue;
    }

    if (isUnpaintedCellRedacted(cell, redaction)) {
      if (evidence) evidence.unobscured = false;
      row += (pendingUnwrittenCount > 0 ? " ".repeat(pendingUnwrittenCount) : "") + (width > 1 ? " ".repeat(width) : " ");
      pendingUnwrittenCount = 0;
      continue;
    }

    const rawChars = cell.getChars();
    if (!rawChars) {
      pendingUnwrittenCount += 1;
      continue;
    }

    const sanitized = sanitizeCellChars(rawChars);
    if (evidence) {
      const code = rawChars.length === 1 ? rawChars.charCodeAt(0) : -1;
      if (code >= 0 ? code < 0x20 || code === 0x7f : rawChars !== sanitized || /[\t\n]/.test(rawChars)) {
        evidence.unobscured = false;
      }
      evidence.writtenEnd = x + width;
      evidence.lastAsciiSpace = code === 0x20 && width === 1;
      if (width === 1 && code >= 0x2500 && code <= 0x257f && MENU_DISPLAY_EDGE_RE.test(rawChars)) {
        evidence.menuEdgeColumn = x;
        evidence.menuEdgeOffset = row.length + pendingUnwrittenCount;
      }
    }
    row += (pendingUnwrittenCount > 0 ? " ".repeat(pendingUnwrittenCount) : "") + (sanitized || " ");
    pendingUnwrittenCount = 0;
  }

  return preserveTrailingWrittenSpaces ? row : row.trimEnd();
}

/** Read one marked physical row with the same masking and wrap rules as the live capture. */
export function readXtermAnchorRow(terminal: XtermTerminalLike, row: number): {
  text: string;
  wrapped: boolean;
  continues: boolean;
} | null {
  const buffer = terminal.buffer.active;
  const line = buffer.getLine(row);
  if (!line || terminal.cols < 1 || terminal.cols > MAX_CAPTURE_COLS || line.length !== terminal.cols) return null;
  const continues = Boolean(buffer.getLine(row + 1)?.isWrapped);
  const redaction = createRedactionContext(terminal, readLiveTerminalPalette(terminal));
  return {
    text: readLiveRowText(line, terminal.cols, buffer.getNullCell(), redaction, continues),
    wrapped: Boolean(line.isWrapped),
    continues,
  };
}

/** Capture only the live bottom screen anchored at `buffer.active.baseY`. */
export function captureXtermLiveBottomScreen(
  terminal: XtermTerminalLike,
): LiveScreenSnapshot {
  const rawRows = Number.isFinite(terminal.rows) ? Math.floor(terminal.rows) : 0;
  const rawCols = Number.isFinite(terminal.cols) ? Math.floor(terminal.cols) : 0;
  const buffer = terminal.buffer.active;

  if (rawRows <= 0 || rawCols <= 0) {
    const emptySnapshot: LiveScreenSnapshot = {
      lines: [],
      wrappedLines: [],
      baseY: Math.max(0, Math.floor(buffer.baseY)),
      cursorY: 0,
      cursorX: 0,
      rows: 0,
      cols: 0,
      bufferType: buffer.type,
    };
    liveScreenTerminals.set(emptySnapshot, { terminal });
    return emptySnapshot;
  }

  const rowLimit = Math.min(rawRows, MAX_CAPTURE_ROWS);
  const colLimit = Math.min(rawCols, MAX_CAPTURE_COLS);
  const startRow = Math.max(0, Math.floor(buffer.baseY));
  const endRow = Math.min(buffer.length, startRow + rowLimit);
  const reusableCell = buffer.getNullCell();
  const redaction = createRedactionContext(terminal, readLiveTerminalPalette(terminal));

  const lines: string[] = [];
  const wrappedLines: boolean[] = [];
  const cursorY = buffer.cursorY;
  const cursorX = buffer.cursorX;
  const completeGeometry = buffer.type === "normal" && terminal.rows === rowLimit && terminal.cols === colLimit &&
    startRow === buffer.baseY && endRow === startRow + rowLimit;
  const exactGeometry = completeGeometry &&
    Number.isInteger(cursorY) && cursorY >= 0 && cursorY < rowLimit &&
    Number.isInteger(cursorX) && cursorX >= 0 && cursorX < colLimit;
  const scratch = {
    unobscured: true, writtenEnd: 0, lastAsciiSpace: false,
    menuEdgeColumn: -1, menuEdgeOffset: -1, menuEdgeWidths: true,
  };
  let menuDisplayEdges: Map<number, { column: number; text: string }> | undefined;
  let unobscuredCursorRow = false;
  let emptyFieldCaret = false;
  let clearThrough: number | undefined;
  let hardFieldStart = 0;
  let hardFieldEnd = rowLimit;
  let nextLine = startRow < endRow ? buffer.getLine(startRow) : undefined;
  for (let y = startRow; y < endRow; y += 1) {
    const line = nextLine;
    nextLine = y + 1 < endRow ? buffer.getLine(y + 1) : undefined;
    const preserveTrailingWrittenSpaces = Boolean(nextLine?.isWrapped);
    const rawIndex = y - startRow;
    const isCursor = rawIndex === cursorY;
    const readEvidence = completeGeometry &&
      line?.length === colLimit && !line.isWrapped && !preserveTrailingWrittenSpaces;
    const inspect = exactGeometry && readEvidence;
    if (readEvidence) {
      scratch.unobscured = true;
      scratch.writtenEnd = 0;
      scratch.lastAsciiSpace = false;
      scratch.menuEdgeColumn = -1;
      scratch.menuEdgeOffset = -1;
      scratch.menuEdgeWidths = true;
    }
    const row = line
      ? readLiveRowText(
            line,
            colLimit,
            reusableCell,
            redaction,
            preserveTrailingWrittenSpaces || inspect,
            readEvidence ? scratch : undefined,
          )
      : "";
    const visible = inspect ? row.trimEnd() : row;
    const hardUnobscured = readEvidence && line.isWrapped === false &&
      (rawIndex + 1 === rowLimit || nextLine?.isWrapped === false) && scratch.unobscured;
    if (!inspect || !hardUnobscured || row !== visible) {
      if (rawIndex <= cursorY) hardFieldStart = rawIndex + 1;
      else if (hardFieldEnd === rowLimit) hardFieldEnd = rawIndex;
    }
    if (inspect && scratch.unobscured) {
      if (isCursor) {
        unobscuredCursorRow = row === visible;
        const afterContent = unobscuredCursorRow && (cursorX === scratch.writtenEnd || cursorX === scratch.writtenEnd + 1);
        const afterSeparator = scratch.lastAsciiSpace && row === visible + " " && cursorX === scratch.writtenEnd;
        emptyFieldCaret = afterContent || afterSeparator;
        if (unobscuredCursorRow || emptyFieldCaret) clearThrough = rawIndex + 1;
      } else if (rawIndex === clearThrough && scratch.writtenEnd === 0) {
        clearThrough = rawIndex + 1;
      }
    }
    if (hardUnobscured && (rawIndex + 1 < rowLimit || endRow === buffer.length) && scratch.menuEdgeWidths &&
        scratch.menuEdgeColumn >= 0 && scratch.menuEdgeOffset === visible.length - 1 && !MENU_DISPLAY_CELL_TEXT_RE.test(visible)) {
      (menuDisplayEdges ??= new Map()).set(rawIndex, { column: scratch.menuEdgeColumn, text: visible });
    }
    lines.push(visible);
    wrappedLines.push(Boolean(line?.isWrapped));
  }

  const snapshot: LiveScreenSnapshot = {
    lines,
    wrappedLines,
    baseY: startRow,
    cursorY: Math.max(0, Math.floor(buffer.cursorY)),
    cursorX: Math.max(0, Math.floor(buffer.cursorX)),
    rows: rowLimit,
    cols: colLimit,
    bufferType: buffer.type,
  };
  const hardField = exactGeometry && hardFieldStart <= cursorY && cursorY < hardFieldEnd;
  liveScreenTerminals.set(snapshot, {
    terminal,
    unobscuredFieldThrough: unobscuredCursorRow ? clearThrough : undefined,
    emptyFieldThrough: emptyFieldCaret ? clearThrough : undefined,
    hardFieldStart: hardField ? hardFieldStart : undefined,
    hardFieldEnd: hardField ? hardFieldEnd : undefined,
  });
  if (menuDisplayEdges) registerLiveMenuDisplayEdges(snapshot, menuDisplayEdges);
  return snapshot;
}

export interface CoalescedMaxWaitScheduler {
  schedule(): void;
  cancel(): void;
}

/**
 * Coalesced trailing scheduler with a strict max-wait throttle bound so continuous streaming
 * terminal output still samples the parsed viewport periodically without waiting for quiescence.
 */
export function createCoalescedMaxWaitScheduler(
  run: () => void,
  opts: { debounceMs: number; maxWaitMs: number },
): CoalescedMaxWaitScheduler {
  const debounceMs = Math.max(0, opts.debounceMs);
  const maxWaitMs = Math.max(debounceMs, opts.maxWaitMs);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;

  function clearTimers() {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (maxWaitTimer !== undefined) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = undefined;
    }
  }

  function flush() {
    clearTimers();
    run();
  }

  function schedule() {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(flush, debounceMs);
    if (maxWaitTimer === undefined) {
      maxWaitTimer = setTimeout(flush, maxWaitMs);
    }
  }

  function cancel() {
    clearTimers();
  }

  return { schedule, cancel };
}
