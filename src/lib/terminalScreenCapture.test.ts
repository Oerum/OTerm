// @vitest-environment jsdom

import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TERMINAL_THEMES } from "./terminalThemes";
import {
  captureXtermLiveBottomScreen,
  captureXtermViewport,
  createCoalescedMaxWaitScheduler,
  MCP_MAX_SCREEN_BYTES,
  truncateUtf8Bytes,
  type ScreenCapturePaletteLike,
  type XtermCellLike,
  type XtermTerminalLike,
} from "./terminalScreenCapture";

interface MockCellSpec {
  chars: string;
  width?: number;
  invisible?: boolean;
  fgDefault?: boolean;
  bgDefault?: boolean;
  fgMode?: number;
  bgMode?: number;
  fgColor?: number;
  bgColor?: number;
}

function makeCell(spec: MockCellSpec): XtermCellLike {
  return {
    getChars: () => spec.chars,
    getWidth: () => spec.width ?? 1,
    isInvisible: () => (spec.invisible ? 1 : 0),
    isFgDefault: () => spec.fgDefault ?? true,
    isBgDefault: () => spec.bgDefault ?? true,
    getFgColorMode: () => spec.fgMode ?? 0,
    getBgColorMode: () => spec.bgMode ?? 0,
    getFgColor: () => spec.fgColor ?? 0,
    getBgColor: () => spec.bgColor ?? 0,
  };
}

function cellsFromText(text: string): MockCellSpec[] {
  const specs: MockCellSpec[] = [];
  for (const ch of text) {
    specs.push({ chars: ch, width: 1 });
  }
  return specs;
}

function makeTerminal(opts: {
  rows: number;
  cols: number;
  viewportY?: number;
  baseY?: number;
  type?: "normal" | "alternate";
  lines: MockCellSpec[][];
}): XtermTerminalLike {
  const nullCell = makeCell({ chars: "" });
  return {
    rows: opts.rows,
    cols: opts.cols,
    buffer: {
      active: {
        type: opts.type ?? "normal",
        viewportY: opts.viewportY ?? 0,
        baseY: opts.baseY ?? 0,
        cursorY: 0,
        cursorX: 0,
        length: opts.lines.length,
        getNullCell: () => nullCell,
        getLine: (y: number) => {
          const row = opts.lines[y];
          if (!row) return undefined;
          return {
            length: row.length,
            getCell: (x: number) => (row[x] ? makeCell(row[x]!) : undefined),
          };
        },
      },
    },
  };
}

describe("captureXtermViewport", () => {
  it("reads ONLY displayed rows anchored at viewportY and respects cols clamp", () => {
    const term = makeTerminal({
      rows: 3,
      cols: 10,
      viewportY: 2,
      baseY: 4,
      lines: [
        cellsFromText("scrollback-0"),
        cellsFromText("scrollback-1"),
        cellsFromText("visible-row-A-overflow"),
        cellsFromText("visible-row-B"),
        cellsFromText("visible-row-C"),
        cellsFromText("below-viewport"),
      ],
    });

    const result = captureXtermViewport(term);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe("visible-ro\nvisible-ro\nvisible-ro");
    expect(result.text).not.toContain("scrollback");
    expect(result.text).not.toContain("below-viewport");
  });

  it("redacts SGR-invisible cells and explicit equal non-default fg/bg cells while keeping default colors", () => {
    const term = makeTerminal({
      rows: 2,
      cols: 20,
      lines: [
        [
          { chars: "u" },
          { chars: "s" },
          { chars: "e" },
          { chars: "r" },
          { chars: ":" },
          { chars: "s", invisible: true },
          { chars: "e", invisible: true },
          { chars: "c", invisible: true },
          { chars: "!" },
        ],
        [
          { chars: "p" },
          { chars: "w" },
          { chars: ":" },
          // Explicit same non-default fg & bg -> redacted
          {
            chars: "X",
            fgDefault: false,
            bgDefault: false,
            fgMode: 1,
            bgMode: 1,
            fgColor: 0,
            bgColor: 0,
          },
          {
            chars: "Y",
            fgDefault: false,
            bgDefault: false,
            fgMode: 1,
            bgMode: 1,
            fgColor: 0,
            bgColor: 0,
          },
          // Default fg & default bg -> NOT redacted even though raw color integers both default to 0
          { chars: "Z", fgDefault: true, bgDefault: true, fgMode: 0, bgMode: 0, fgColor: 0, bgColor: 0 },
        ],
      ],
    });

    const result = captureXtermViewport(term);
    expect(result.text).toBe("user:   !\npw:  Z");
    expect(result.text).not.toContain("sec");
    expect(result.text).not.toContain("XY");
  });

  it("preserves wide CJK characters, surrogate-pair emoji, combining marks, and supports alternate screen", () => {
    const term = makeTerminal({
      rows: 2,
      cols: 20,
      type: "alternate",
      lines: [
        [
          { chars: "中", width: 2 },
          { chars: "", width: 0 }, // wide spacer cell must be skipped
          { chars: "文", width: 2 },
          { chars: "", width: 0 },
          { chars: " " },
          { chars: "🚀", width: 2 },
          { chars: "", width: 0 },
          { chars: "e\u0301", width: 1 },
        ],
      ],
    });

    const result = captureXtermViewport(term);
    expect(result.text).toBe("中文 🚀e\u0301");
    expect(result.truncated).toBe(false);
  });

  it("truncates to 32 KiB UTF-8 byte cap cleanly without splitting multi-byte surrogate pairs", () => {
    const emoji = "🚀"; // 4 UTF-8 bytes, 2 UTF-16 code units
    const small = truncateUtf8Bytes(`${emoji}${emoji}${emoji}`, 10);
    expect(small.truncated).toBe(true);
    expect(small.text).toBe(`${emoji}${emoji}`);
    expect(new TextEncoder().encode(small.text).byteLength).toBe(8);

    // Full 32 KiB viewport cap
    const bigLine = cellsFromText("A".repeat(400));
    const lines = Array.from({ length: 120 }, () => bigLine);
    const term = makeTerminal({ rows: 120, cols: 400, lines });
    const captured = captureXtermViewport(term);
    expect(captured.truncated).toBe(true);
    expect(new TextEncoder().encode(captured.text).byteLength).toBeLessThanOrEqual(
      MCP_MAX_SCREEN_BYTES,
    );
  });

  it("captures live bottom screen at baseY even when user scrolled viewportY into history", () => {
    const term = makeTerminal({
      rows: 2,
      cols: 40,
      viewportY: 0,
      baseY: 2,
      lines: [
        cellsFromText("old scrollback prompt"),
        cellsFromText("old output"),
        cellsFromText("live bottom line 1"),
        cellsFromText("live bottom line 2"),
      ],
    });

    const live = captureXtermLiveBottomScreen(term);
    expect(live.lines).toEqual(["live bottom line 1", "live bottom line 2"]);
    expect(live.wrappedLines).toEqual([false, false]);
    expect(live.baseY).toBe(2);
    expect(live.bufferType).toBe("normal");
  });

  it("captures xterm isWrapped flags, preserves written spaces before soft wraps, drops unwritten CJK edge padding, and keeps snapshots serializable", async () => {
    const xterm = new Terminal({ allowProposedApi: true, rows: 10, cols: 25 });
    const write = (input: string) => new Promise<void>((resolve) => xterm.write(input, resolve));
    try {
      await write(
        [
          "● Old reply that is very long and wraps right on a space boundary.",
          "● Alpha  beta   gamma    delta     epsilon.",
          "● 中文测试字符串这是一段很长的中文回复内容。",
        ].join("\r\n"),
      );

      const live = captureXtermLiveBottomScreen(xterm);
      expect(live.wrappedLines?.length).toBe(live.lines.length);
      expect(live.wrappedLines?.some(Boolean)).toBe(true);
      // Reassembling wrapped runs directly with "" reconstructs exact original logical lines.
      const logical: string[] = [];
      for (let i = 0; i < live.lines.length; i += 1) {
        if (live.wrappedLines?.[i] && logical.length > 0) {
          logical[logical.length - 1] += live.lines[i]!;
        } else if (live.lines[i]!.trim()) {
          logical.push(live.lines[i]!);
        }
      }
      expect(logical.map((s) => s.trimEnd())).toEqual([
        "● Old reply that is very long and wraps right on a space boundary.",
        "● Alpha  beta   gamma    delta     epsilon.",
        "● 中文测试字符串这是一段很长的中文回复内容。",
      ]);

      // Snapshot has no leaked terminal/marker fields and serializes cleanly; MCP capture stays unchanged.
      expect(Object.keys(live).sort()).toEqual([
        "baseY",
        "bufferType",
        "cols",
        "cursorX",
        "cursorY",
        "lines",
        "rows",
        "wrappedLines",
      ]);
      expect(() => JSON.stringify(live)).not.toThrow();
      const mcp = captureXtermViewport(xterm);
      expect(mcp.truncated).toBe(false);
      expect(mcp.text).toContain("Old reply that is very");
    } finally {
      xterm.dispose();
    }
  });

  it("redacts effective rendered fg==bg collisions across custom zero-alpha inverse, built-in themes, bold-as-bright, dim, wide glyphs, live ThemeService OSC mutations, zero-copy palette access, and unmounted fallback (R2-08)", async () => {
    const otermDefault = BUILTIN_TERMINAL_THEMES.find((t) => t.id === "oterm-default")!.xterm;
    const solarizedDark = BUILTIN_TERMINAL_THEMES.find((t) => t.id === "solarized-dark")!.xterm;
    const dracula = BUILTIN_TERMINAL_THEMES.find((t) => t.id === "dracula")!.xterm;
    const write = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    function hexToRgba(hex: string | undefined, fallback: number): number {
      if (!hex || hex === "transparent" || !hex.startsWith("#")) return fallback;
      const body = hex.slice(1);
      if (body.length === 6) return ((Number.parseInt(body, 16) << 8) | 0xff) >>> 0;
      if (body.length === 8) return Number.parseInt(body, 16) >>> 0;
      return fallback;
    }

    function buildPaletteFromTheme(theme: {
      foreground?: string;
      background?: string;
      black?: string;
      red?: string;
      green?: string;
      yellow?: string;
      blue?: string;
      magenta?: string;
      cyan?: string;
      white?: string;
      brightBlack?: string;
      brightRed?: string;
      brightGreen?: string;
      brightYellow?: string;
      brightBlue?: string;
      brightMagenta?: string;
      brightCyan?: string;
      brightWhite?: string;
    }): {
      foreground: { rgba: number };
      background: { rgba: number };
      ansi: Array<{ rgba: number }>;
    } {
      const defaults16 = [
        0x2e3436ff, 0xcc0000ff, 0x4e9a06ff, 0xc4a000ff, 0x3465a4ff, 0x75507bff, 0x06989aff, 0xd3d7cfff,
        0x555753ff, 0xef2929ff, 0x8ae234ff, 0xfce94fff, 0x729fcfff, 0xad7fa8ff, 0x34e2e2ff, 0xeeeeecff,
      ];
      const keys = [
        theme.black, theme.red, theme.green, theme.yellow, theme.blue, theme.magenta, theme.cyan, theme.white,
        theme.brightBlack, theme.brightRed, theme.brightGreen, theme.brightYellow,
        theme.brightBlue, theme.brightMagenta, theme.brightCyan, theme.brightWhite,
      ];
      const ansi: Array<{ rgba: number }> = [];
      for (let i = 0; i < 16; i += 1) {
        ansi.push({ rgba: hexToRgba(keys[i], defaults16[i]!) });
      }
      const steps = [0, 95, 135, 175, 215, 255];
      for (let i = 0; i < 216; i += 1) {
        const r = steps[Math.floor(i / 36) % 6]!;
        const g = steps[Math.floor(i / 6) % 6]!;
        const b = steps[i % 6]!;
        ansi.push({ rgba: (((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0) });
      }
      for (let i = 0; i < 24; i += 1) {
        const v = 8 + 10 * i;
        ansi.push({ rgba: (((v << 24) | (v << 16) | (v << 8) | 0xff) >>> 0) });
      }
      return {
        foreground: { rgba: hexToRgba(theme.foreground, 0xffffffff) },
        background: { rgba: hexToRgba(theme.background, 0x000000ff) },
        ansi,
      };
    }

    function attachLiveThemeService(
      term: Terminal,
      colors: ReturnType<typeof buildPaletteFromTheme>,
    ) {
      (term as unknown as { _core: { _themeService?: { colors: typeof colors } } })._core._themeService = {
        colors,
      };
    }

    // 1. Real inverse zero-alpha custom theme background (#77889900):
    //    xterm DomRenderer uses color.opaque(raw theme background) = rgb(119,136,153)
    {
      const term = new Terminal({ allowProposedApi: true, rows: 4, cols: 80 });
      const colors = buildPaletteFromTheme({
        foreground: "#ccddee",
        background: "#77889900",
        green: "#ccddee",
      });
      attachLiveThemeService(term, colors);
      try {
        await write(
          term,
          [
            "ok:\x1b[7;38;2;119;136;153mINV_ZERO_ALPHA\x1b[0m! \x1b[2;7;38;2;119;136;153mDIM_INV_ZERO\x1b[0m! \x1b[42mDEF_ON_GRN\x1b[0m! visible",
            "ok:\x1b[38;2;119;136;153mNONINV_RGB_VIS\x1b[0m! \x1b[38;2;0;0;0mNONINV_BLK_HID\x1b[0m! \x1b[7mORD_INV_VIS\x1b[0m",
          ].join("\r\n"),
        );

        const viewport = captureXtermViewport(term).text;
        const live = captureXtermLiveBottomScreen(term).lines.join("\n");
        for (const text of [viewport, live]) {
          expect(text).not.toContain("INV_ZERO_ALPHA");
          expect(text).not.toContain("DIM_INV_ZERO");
          expect(text).not.toContain("DEF_ON_GRN");
          expect(text).not.toContain("NONINV_BLK_HID");
          expect(text).toContain("visible");
          expect(text).toContain("NONINV_RGB_VIS");
          expect(text).toContain("ORD_INV_VIS");
        }
      } finally {
        term.dispose();
      }
    }

    // 2. Built-in oterm-default (transparent bg -> #000000, green/brightGreen & cyan/brightCyan aliases, fg==white, wide glyphs)
    {
      const term = new Terminal({ allowProposedApi: true, rows: 10, cols: 60 });
      attachLiveThemeService(term, buildPaletteFromTheme(otermDefault));
      try {
        await write(
          term,
          [
            "ok:\x1b[32;102mALIAS_GRN\x1b[0m!",
            "ok:\x1b[92;42mALIAS_BGRN\x1b[0m!",
            "ok:\x1b[36;106mALIAS_CYN\x1b[0m!",
            "ok:\x1b[38;2;0;229;186;42mRGB_VS_PAL\x1b[0m!",
            "ok:\x1b[47mDEF_ON_WHT\x1b[0m!",
            "ok:\x1b[38;2;0;0;0mBLK_ON_TRN\x1b[0m!",
            "ok:\x1b[38;5;16mP256_BLK\x1b[0m!",
            "ok:\x1b[7;47mINV_WHT\x1b[0m!\x1b[7mINV_VIS\x1b[0m",
            "ok:\x1b[32;102m中文\x1b[0m!\x1b[8mSGR8_HID\x1b[0m!",
          ].join("\r\n"),
        );

        const viewport = captureXtermViewport(term).text;
        const live = captureXtermLiveBottomScreen(term).lines.join("\n");
        for (const text of [viewport, live]) {
          for (const hidden of [
            "ALIAS_GRN",
            "ALIAS_BGRN",
            "ALIAS_CYN",
            "RGB_VS_PAL",
            "DEF_ON_WHT",
            "BLK_ON_TRN",
            "P256_BLK",
            "INV_WHT",
            "中文",
            "SGR8_HID",
          ]) {
            expect(text, `must redact ${hidden}`).not.toContain(hidden);
          }
          expect(text).toContain("INV_VIS");
        }
        expect(viewport.split("\n")[8]).toBe("ok:    !        !");
      } finally {
        term.dispose();
      }
    }

    // 3. Built-in solarized-dark (RGB matching default bg/fg + ANSI aliases + dim)
    {
      const term = new Terminal({ allowProposedApi: true, rows: 6, cols: 50 });
      attachLiveThemeService(term, buildPaletteFromTheme(solarizedDark));
      try {
        await write(
          term,
          [
            "a:\x1b[38;2;0;43;54mSOL_BG_RGB\x1b[0m!",
            "b:\x1b[48;2;131;148;150mSOL_FG_RGB\x1b[0m!",
            "c:\x1b[33;103mSOL_YEL\x1b[0m!\x1b[34;104mSOL_BLU\x1b[0m!",
            "d:\x1b[2;32;102mDIM_EQ\x1b[0m!\x1b[2;37;40mDIM_VIS\x1b[0m!",
          ].join("\r\n"),
        );
        const text = captureXtermViewport(term).text;
        for (const hidden of ["SOL_BG_RGB", "SOL_FG_RGB", "SOL_YEL", "SOL_BLU", "DIM_EQ"]) {
          expect(text, `must redact ${hidden}`).not.toContain(hidden);
        }
        expect(text).toContain("DIM_VIS");
      } finally {
        term.dispose();
      }
    }

    // 4. drawBoldTextInBrightColors on dracula (green #50fa7b vs brightGreen #69ff94)
    {
      const boldBright = new Terminal({
        allowProposedApi: true,
        rows: 4,
        cols: 50,
        drawBoldTextInBrightColors: true,
      });
      const boldPlain = new Terminal({
        allowProposedApi: true,
        rows: 4,
        cols: 50,
        drawBoldTextInBrightColors: false,
      });
      attachLiveThemeService(boldBright, buildPaletteFromTheme(dracula));
      attachLiveThemeService(boldPlain, buildPaletteFromTheme(dracula));
      try {
        const sample = "x:\x1b[1;32;102mBOLD_TO_BRT\x1b[0m!\x1b[1;32;42mBOLD_DIFF\x1b[0m!";
        await write(boldBright, sample);
        await write(boldPlain, sample);

        const brightText = captureXtermViewport(boldBright).text;
        expect(brightText).not.toContain("BOLD_TO_BRT");
        expect(brightText).toContain("BOLD_DIFF");

        const plainText = captureXtermViewport(boldPlain).text;
        expect(plainText).toContain("BOLD_TO_BRT");
        expect(plainText).not.toContain("BOLD_DIFF");
      } finally {
        boldBright.dispose();
        boldPlain.dispose();
      }
    }

    // 5. Dynamic live ThemeService.colors mutations (OSC 4/104, OSC 10/110, OSC 11/111)
    {
      const term = new Terminal({ allowProposedApi: true, rows: 4, cols: 60 });
      const colors = buildPaletteFromTheme({
        foreground: "#ccddee",
        background: "#112233",
        red: "#c00000",
      });
      attachLiveThemeService(term, colors);
      try {
        await write(term, "k:\x1b[38;2;18;52;86;41mOSC4_SAMPLE\x1b[0m! DEF_TEXT");
        expect(captureXtermViewport(term).text).toContain("OSC4_SAMPLE");
        expect(captureXtermViewport(term).text).toContain("DEF_TEXT");

        // OSC 4;1;rgb:12/34/56 -> ANSI red becomes #123456
        colors.ansi[1] = { rgba: 0x123456ff };
        expect(captureXtermViewport(term).text).not.toContain("OSC4_SAMPLE");
        expect(captureXtermViewport(term).text).toContain("DEF_TEXT");

        // OSC 104;1 -> restores ANSI red
        colors.ansi[1] = { rgba: 0xc00000ff };
        expect(captureXtermViewport(term).text).toContain("OSC4_SAMPLE");

        // OSC 10;rgb:11/22/33 -> foreground matches background
        colors.foreground = { rgba: 0x112233ff };
        expect(captureXtermViewport(term).text).not.toContain("DEF_TEXT");

        // OSC 110 -> restores foreground
        colors.foreground = { rgba: 0xccddeeff };
        expect(captureXtermViewport(term).text).toContain("DEF_TEXT");

        // OSC 11;rgb:cc/dd/ee -> background matches foreground
        colors.background = { rgba: 0xccddeeff };
        expect(captureXtermViewport(term).text).not.toContain("DEF_TEXT");

        // OSC 111 -> restores background
        colors.background = { rgba: 0x112233ff };
        expect(captureXtermViewport(term).text).toContain("DEF_TEXT");
      } finally {
        term.dispose();
      }
    }

    // 6. Zero per-capture 256-entry copy: default text reads 0 ansi indices; single palette cell reads only its index
    {
      let ansiReads = 0;
      const backing = Array.from({ length: 256 }, () => ({ rgba: 0x112233ff }));
      const trackedAnsi = new Proxy(backing, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            ansiReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const suppliedPalette: ScreenCapturePaletteLike = {
        foreground: { rgba: 0xffffffff },
        background: { rgba: 0x000000ff },
        ansi: trackedAnsi,
      };
      const defaultOnlyTerm: XtermTerminalLike = {
        ...makeTerminal({ rows: 2, cols: 20, lines: [cellsFromText("ordinary text")] }),
        resolvedPalette: suppliedPalette,
      };
      expect(captureXtermViewport(defaultOnlyTerm).text).toBe("ordinary text");
      expect(captureXtermLiveBottomScreen(defaultOnlyTerm).lines).toEqual(["ordinary text"]);
      expect(ansiReads).toBe(0);
    }

    // 7. Unmounted fallback preserves visible text while redacting SGR 8 and explicit equal non-default fg/bg
    {
      const headless = new Terminal({ allowProposedApi: true, rows: 3, cols: 40 });
      try {
        await write(headless, "vis \x1b[8mCONCEAL\x1b[0m \x1b[31;41mEQ_RED\x1b[0m tail");
        const out = captureXtermViewport(headless).text;
        expect(out).toContain("vis");
        expect(out).toContain("tail");
        expect(out).not.toContain("CONCEAL");
        expect(out).not.toContain("EQ_RED");
      } finally {
        headless.dispose();
      }
    }
  });

  it("resolves effective mounted DOM backdrop once per capture across zero/partial/opaque/gradient/dynamic/OSC/inverse cases without double-applying or per-cell DOM reads", async () => {
    const write = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    type LayerStyle = {
      backgroundColor?: string;
      backgroundImage?: string;
      opacity?: string;
      filter?: string;
      backdropFilter?: string;
      mixBlendMode?: string;
    };

    interface FakeElement {
      classList: { contains: (token: string) => boolean };
      parentElement: FakeElement | null;
      ownerDocument: { defaultView: { getComputedStyle: (el: unknown) => LayerStyle } };
      querySelector: (selector: string) => FakeElement | null;
      style: LayerStyle;
    }

    function createMountedStack(
      layersTopToBottom: Array<{ classes?: string[]; style: LayerStyle }>,
    ) {
      let computedStyleCalls = 0;
      const defaultView = {
        getComputedStyle: (el: unknown): LayerStyle => {
          computedStyleCalls += 1;
          const s = (el as FakeElement).style;
          return {
            backgroundColor: s.backgroundColor ?? "rgba(0, 0, 0, 0)",
            backgroundImage: s.backgroundImage ?? "none",
            opacity: s.opacity ?? "1",
            filter: s.filter ?? "none",
            backdropFilter: s.backdropFilter ?? "none",
            mixBlendMode: s.mixBlendMode ?? "normal",
          };
        },
      };
      const nodes: FakeElement[] = layersTopToBottom.map((spec) => {
        const classSet = new Set(spec.classes ?? []);
        return {
          classList: { contains: (token: string) => classSet.has(token) },
          parentElement: null,
          ownerDocument: { defaultView },
          querySelector: () => null,
          style: { ...spec.style },
        };
      });
      for (let i = 0; i < nodes.length - 1; i += 1) {
        nodes[i]!.parentElement = nodes[i + 1]!;
      }
      const rowsEl = nodes[0]!;
      const termEl =
        nodes.find((n) => n.classList.contains("xterm")) ?? rowsEl;
      termEl.querySelector = (selector: string) =>
        selector === ".xterm-rows" ? rowsEl : null;

      return {
        termEl: termEl as unknown as Element,
        nodes,
        getComputedStyleCalls: () => computedStyleCalls,
        resetCalls: () => {
          computedStyleCalls = 0;
        },
      };
    }

    function makePalette(bgHex: string, fgHex = "#ececec", greenHex = "#00e5ba"): {
      foreground: { rgba: number };
      background: { rgba: number };
      ansi: Array<{ rgba: number }>;
    } {
      const parse = (h: string) => {
        const body = h.slice(1);
        return body.length === 8
          ? Number.parseInt(body, 16) >>> 0
          : (((Number.parseInt(body, 16) << 8) | 0xff) >>> 0);
      };
      const ansi = Array.from({ length: 256 }, () => ({ rgba: 0x334455ff }));
      ansi[1] = { rgba: 0xc00000ff };
      ansi[2] = { rgba: parse(greenHex) };
      ansi[4] = { rgba: 0x268bd2ff };
      ansi[7] = { rgba: 0xffffffff };
      return {
        foreground: { rgba: parse(fgHex) },
        background: { rgba: parse(bgHex) },
        ansi,
      };
    }

    function attachMounted(
      term: Terminal,
      palette: ScreenCapturePaletteLike,
      element: Element,
    ) {
      const target = term as unknown as {
        _core: { element?: Element; _themeService?: { colors: ScreenCapturePaletteLike } };
      };
      target._core.element = element;
      target._core._themeService = { colors: palette };
    }

    // 1. Imported zero-alpha #00000000 over OTerm default chrome (#090a0f) + dynamic backdrop change between reads
    {
      const stack = createMountedStack([
        { classes: ["xterm-rows"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["xterm-screen"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["xterm-scrollable-element"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["xterm"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["terminal-window-container"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["oterm-app"], style: { backgroundColor: "rgb(9, 10, 15)" } },
      ]);
      const term = new Terminal({ allowProposedApi: true, rows: 10, cols: 80 });
      attachMounted(term, makePalette("#00000000"), stack.termEl);
      try {
        await write(
          term,
          "ok:\x1b[38;2;9;10;15mCHROME_A\x1b[0m! \x1b[38;2;26;43;60mCHROME_B\x1b[0m! \x1b[38;2;0;0;0mBLK_VIS\x1b[0m! visible",
        );

        stack.resetCalls();
        const read1 = captureXtermViewport(term).text;
        // Exact once-per-ancestor DOM walk (6 ancestors), zero per-cell DOM reads across 10x80 viewport!
        expect(stack.getComputedStyleCalls()).toBe(6);
        expect(read1).not.toContain("CHROME_A");
        expect(read1).toContain("CHROME_B");
        expect(read1).toContain("BLK_VIS");
        expect(read1).toContain("ok:");
        expect(read1).toContain("visible");

        // Change backdrop between reads without recreating terminal -> immediately reflected on next capture
        stack.nodes[5]!.style.backgroundColor = "rgb(26, 43, 60)";
        const read2 = captureXtermViewport(term).text;
        expect(read2).toContain("CHROME_A");
        expect(read2).not.toContain("CHROME_B");
        expect(read2).toContain("BLK_VIS");
        expect(captureXtermLiveBottomScreen(term).lines.join("\n")).not.toContain("CHROME_B");
      } finally {
        term.dispose();
      }
    }

    // 2. Imported semi-transparent #090a0f80 over #090a0f chrome AND non-double-application check
    {
      // Single semi-transparent scrollable layer over opaque blue (#0000ff):
      // exact blend is (128, 0, 128), NOT double-applied (191, 0, 64).
      const singleLayer = createMountedStack([
        { classes: ["xterm-rows"], style: {} },
        { classes: ["xterm-scrollable-element"], style: { backgroundColor: "rgba(255, 0, 0, 0.5)" } },
        { classes: ["xterm"], style: {} },
        { classes: ["oterm-app"], style: { backgroundColor: "rgb(0, 0, 255)" } },
      ]);
      const term = new Terminal({ allowProposedApi: true, rows: 3, cols: 80 });
      attachMounted(term, makePalette("#ff000080"), singleLayer.termEl);
      try {
        await write(
          term,
          "a:\x1b[38;2;128;0;128mONCE_HID\x1b[0m! \x1b[38;2;191;0;64mTWICE_VIS\x1b[0m!",
        );
        const out = captureXtermViewport(term).text;
        expect(out).not.toContain("ONCE_HID");
        expect(out).toContain("TWICE_VIS");

        // Adding pane container semi-transparent layer composes BOTH real DOM layers -> (191, 0, 64)
        singleLayer.nodes[2]!.style.backgroundColor = "rgba(255, 0, 0, 0.5)";
        const stackedOut = captureXtermViewport(term).text;
        expect(stackedOut).toContain("ONCE_HID");
        expect(stackedOut).not.toContain("TWICE_VIS");
      } finally {
        term.dispose();
      }
    }

    // 3. Literal "transparent" black pane fallback vs imported alpha custom + inverse + OSC 11/111
    {
      const blackPane = createMountedStack([
        { classes: ["xterm-rows"], style: {} },
        { classes: ["xterm-scrollable-element"], style: { backgroundColor: "rgb(0, 0, 0)" } },
        { classes: ["xterm"], style: {} },
        { classes: ["terminal-window-container"], style: { backgroundColor: "rgb(0, 0, 0)" } },
        { classes: ["oterm-app"], style: { backgroundColor: "rgb(9, 10, 15)" } },
      ]);
      const palette = makePalette("#000000", "#ccddee", "#ccddee");
      const term = new Terminal({ allowProposedApi: true, rows: 4, cols: 80 });
      attachMounted(term, palette, blackPane.termEl);
      try {
        await write(
          term,
          "ok:\x1b[38;2;0;0;0mBLK_HID\x1b[0m! \x1b[38;2;9;10;15mCHROME_VIS\x1b[0m! \x1b[7;38;2;119;136;153mINV_CHECK\x1b[0m!",
        );
        const out1 = captureXtermViewport(term).text;
        expect(out1).not.toContain("BLK_HID");
        expect(out1).toContain("CHROME_VIS");
        expect(out1).toContain("INV_CHECK");

        // Switch to #77889900 translucent background over #090a0f -> inverse default still uses opaque raw RGB (119,136,153)
        palette.background = { rgba: 0x77889900 };
        blackPane.nodes[1]!.style.backgroundColor = "rgba(119, 136, 153, 0)";
        blackPane.nodes[3]!.style.backgroundColor = "rgba(119, 136, 153, 0)";
        const out2 = captureXtermViewport(term).text;
        expect(out2).toContain("BLK_HID");
        expect(out2).not.toContain("CHROME_VIS");
        expect(out2).not.toContain("INV_CHECK");

        // Live OSC 11 sets opaque #123456 on scrollable element (and palette) -> overrides underlying chrome
        palette.background = { rgba: 0x123456ff };
        blackPane.nodes[1]!.style.backgroundColor = "rgb(18, 52, 86)";
        const out3 = captureXtermViewport(term).text;
        expect(out3).toContain("CHROME_VIS");
      } finally {
        term.dispose();
      }
    }

    // 4. Unknown gradient / open transparent stack / backdrop-filter conservatively withholds ONLY unresolvable output
    {
      const gradientStack = createMountedStack([
        { classes: ["xterm-rows"], style: {} },
        { classes: ["xterm-scrollable-element"], style: { backgroundColor: "rgba(0, 0, 0, 0)" } },
        { classes: ["xterm"], style: {} },
        {
          classes: ["terminal-window-container"],
          style: {
            backgroundColor: "rgb(9, 10, 15)",
            backgroundImage: "linear-gradient(rgb(9, 10, 15), rgb(30, 40, 60))",
          },
        },
      ]);
      const palette = makePalette("#00000000", "#ececec");
      const term = new Terminal({ allowProposedApi: true, rows: 4, cols: 80 });
      attachMounted(term, palette, gradientStack.termEl);
      try {
        await write(
          term,
          "DEF_UNRESOLVABLE \x1b[44;37mOPAQUE_VIS\x1b[0m \x1b[44;34mOPAQUE_HID\x1b[0m \x1b[7mINV_OPAQUE_VIS\x1b[0m",
        );
        const overGradient = captureXtermViewport(term).text;
        expect(overGradient).not.toContain("DEF_UNRESOLVABLE");
        expect(overGradient).toContain("OPAQUE_VIS");
        expect(overGradient).not.toContain("OPAQUE_HID");
        expect(overGradient).toContain("INV_OPAQUE_VIS");

        // Opaque OSC 11 on scrollable element occludes the gradient behind it -> default text becomes resolvable again!
        gradientStack.nodes[1]!.style.backgroundColor = "rgb(17, 34, 51)";
        palette.background = { rgba: 0x112233ff };
        const occluded = captureXtermViewport(term).text;
        expect(occluded).toContain("DEF_UNRESOLVABLE");
        expect(occluded).toContain("OPAQUE_VIS");
        expect(occluded).not.toContain("OPAQUE_HID");

        // Open transparent stack all the way to root (no opaque layer) withholds only unresolvable default-bg cells
        gradientStack.nodes[1]!.style.backgroundColor = "rgba(0, 0, 0, 0)";
        gradientStack.nodes[3]!.style.backgroundImage = "none";
        gradientStack.nodes[3]!.style.backgroundColor = "rgba(0, 0, 0, 0)";
        palette.background = { rgba: 0x00000000 };
        const openTransparent = captureXtermViewport(term).text;
        expect(openTransparent).not.toContain("DEF_UNRESOLVABLE");
        expect(openTransparent).toContain("OPAQUE_VIS");

        // Unparseable CSS color (oklch) or backdrop-filter also withholds unresolvable default-bg cells only
        gradientStack.nodes[3]!.style.backgroundColor = "oklch(0.3 0.1 240)";
        const unsupportedColor = captureXtermViewport(term).text;
        expect(unsupportedColor).not.toContain("DEF_UNRESOLVABLE");
        expect(unsupportedColor).toContain("OPAQUE_VIS");

        gradientStack.nodes[3]!.style.backgroundColor = "rgba(9, 10, 15, 0.5)";
        gradientStack.nodes[3]!.style.backdropFilter = "blur(12px)";
        const blurredBackdrop = captureXtermViewport(term).text;
        expect(blurredBackdrop).not.toContain("DEF_UNRESOLVABLE");
        expect(blurredBackdrop).toContain("OPAQUE_VIS");

        // Whole-subtree filter / opacity < 1 affects even opaque-bg cells -> conservatively withhold all
        gradientStack.nodes[3]!.style.backdropFilter = "none";
        gradientStack.nodes[3]!.style.backgroundColor = "rgb(9, 10, 15)";
        gradientStack.nodes[3]!.style.opacity = "0";
        expect(captureXtermViewport(term).text).toBe("");
      } finally {
        term.dispose();
      }
    }
  });
  it("projects the mounted body paint across visible rows without suppressing uncovered neighbors", () => {
    const host = document.createElement("div");
    host.innerHTML = '<div class="xterm-rows"></div><div class="xterm-decoration-container"><div class="terminal-block-body"></div></div>';
    host.style.backgroundColor = "black";
    document.body.appendChild(host);
    const box = host.querySelector<HTMLElement>(".terminal-block-body")!;
    const rows = host.querySelector<HTMLElement>(".xterm-rows")!;
    const rect = vi.spyOn(rows, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 200, 80, 60));
    const geometry = vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(110, 180, 50, 60));
    const palette = { foreground: { rgba: 0xffffffff }, background: { rgba: 0xff }, ansi: [] };
    const terminal: XtermTerminalLike = {
      ...makeTerminal({
        rows: 3,
        cols: 8,
        viewportY: 2,
        lines: ["history!", "outdated", "A MASK B", "C BODY D", "E NEXT F"].map(cellsFromText),
      }),
      element: host,
      resolvedPalette: palette,
    };
    try {
      box.style.backgroundColor = "rgb(35, 69, 103)";
      expect(captureXtermViewport(terminal).text).toBe("A      B\nC      D\nE NEXT F");
      expect(geometry).toHaveBeenCalledTimes(1);
      expect(rect).toHaveBeenCalledTimes(1);
      for (const fill of ["transparent", "rgba(35, 69, 103, 0.35)"]) {
        box.style.backgroundColor = fill;
        expect(captureXtermViewport(terminal).text).toBe("A MASK B\nC BODY D\nE NEXT F");
      }
      palette.foreground.rgba = 0x010101ff;
      box.style.backgroundColor = "rgba(0, 0, 0, 0.75)";
      expect(captureXtermViewport(terminal).text).toBe("A      B\nC      D\nE NEXT F");
      palette.foreground.rgba = 0xffffffff;
      box.style.backgroundColor = "rgb(35, 69, 103)";
      box.style.opacity = "0";
      expect(captureXtermViewport(terminal).text).toContain("C BODY D");
      box.style.opacity = "1";
      box.style.visibility = "hidden";
      expect(captureXtermViewport(terminal).text).toContain("C BODY D");
      box.style.visibility = "visible";
      box.remove();
      expect(captureXtermViewport(terminal).text).toContain("A MASK B");
    } finally {
      host.remove();
    }
  });

  it("withholds a potentially painted body when a retained pane has no layout", () => {
    const host = document.createElement("div");
    host.innerHTML = '<div class="xterm-rows"></div><div class="xterm-decoration-container"><div class="terminal-block-body"></div></div>';
    host.style.backgroundColor = "black";
    document.body.appendChild(host);
    const body = host.querySelector<HTMLElement>(".terminal-block-body")!;
    const grid = host.querySelector<HTMLElement>(".xterm-rows")!;
    const bodyRect = vi.spyOn(body, "getBoundingClientRect").mockReturnValue(new DOMRect());
    const gridRect = vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(new DOMRect());
    const terminal: XtermTerminalLike = {
      ...makeTerminal({ rows: 1, cols: 8, lines: [cellsFromText("A MASK B")] }),
      element: host,
      resolvedPalette: { foreground: { rgba: 0xffffffff }, background: { rgba: 0xff }, ansi: [] },
    };
    try {
      body.style.backgroundColor = "rgb(35, 69, 103)";
      expect(captureXtermViewport(terminal).text).toBe("");
      body.style.backgroundColor = "transparent";
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      body.style.borderLeft = "3px solid red";
      expect(captureXtermViewport(terminal).text).toBe("");
      body.style.position = "absolute";
      body.style.marginLeft = "-14px";
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      body.style.backgroundColor = "rgb(35, 69, 103)";
      body.style.display = "none";
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      body.style.display = "block";
      body.style.opacity = "0";
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      body.style.opacity = "1";
      gridRect.mockReturnValue(new DOMRect(100, 200, 80, 20));
      bodyRect.mockReturnValue(new DOMRect(110, 200, 50, 20));
      expect(captureXtermViewport(terminal).text).toBe("A      B");
      bodyRect.mockReturnValue(new DOMRect(110, 230, 50, 20));
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      bodyRect.mockReturnValue(new DOMRect());
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
      gridRect.mockReturnValue(new DOMRect());
      body.remove();
      expect(captureXtermViewport(terminal).text).toBe("A MASK B");
    } finally {
      host.remove();
    }
  });

  it("preserves hidden high contrast under overlapping tints and withholds uncertain rounding collapse", () => {
    const host = document.createElement("div");
    host.innerHTML = '<div class="xterm-rows"></div><div class="xterm-decoration-container"></div>';
    host.style.backgroundColor = "black";
    document.body.appendChild(host);
    const stack = host.querySelector(".xterm-decoration-container")!;
    const addBody = (background: string) => {
      const body = document.createElement("div");
      body.className = "terminal-block-body";
      body.style.backgroundColor = background;
      stack.append(body);
      return body;
    };
    const black = { bgDefault: false, bgMode: 3, bgColor: 0 };
    const terminal: XtermTerminalLike = {
      ...makeTerminal({ rows: 1, cols: 2, lines: [[
        { chars: "A" },
        { chars: "B", fgDefault: false, fgMode: 3, fgColor: 1, ...black },
      ]] }),
      element: host,
      resolvedPalette: { foreground: { rgba: 0xecececff }, background: { rgba: 0xff }, ansi: [] },
    };
    try {
      expect(captureXtermViewport(terminal).text).toBe("AB");
      // Blue (0, 1) stays distinct with no layers and with both layers (2, 3),
      // but the second layer alone rounds both to 0.
      const blackTint = (channel: number) => Math.round(channel * (255 - 140) / 255);
      expect([blackTint(0), blackTint(1)]).toEqual([0, 0]);
      expect([blackTint(5), blackTint(6)]).toEqual([2, 3]);
      const first = addBody("rgba(0, 0, 255, 0.02)");
      const second = addBody("rgba(0, 0, 0, 0.55)");
      expect(captureXtermViewport(terminal).text).toBe("A");
      second.remove();
      first.style.backgroundColor = "rgba(255, 255, 255, 0.06)";
      expect(captureXtermViewport(terminal).text).toBe("A");
      first.style.backgroundColor = "rgba(127, 29, 29, 0.42)";
      expect(captureXtermViewport(terminal).text).toBe("A");
      first.style.backgroundColor = "rgb(35, 69, 103)";
      expect(captureXtermViewport(terminal).text).toBe("");
    } finally {
      host.remove();
    }
  });

  it("uses mounted decoration layers and selection as additional concealment without exposing underlying masks", async () => {
    const media = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const theme = {
      foreground: "#ffffff",
      background: "#000000",
      white: "#ffffff",
      selectionForeground: "#000000",
      selectionBackground: "rgba(0,0,0,0.5)",
      selectionInactiveBackground: "rgba(0,0,0,0.5)",
    };
    const term = new Terminal({ allowProposedApi: true, rows: 8, cols: 80, theme });
    const write = (text: string) => new Promise<void>((resolve) => term.write(text, resolve));
    try {
      term.open(host);
      await write([
        "out TOP_HIDDEN TOP_VISIBLE NEIGHBOR!",
        "\x1b[8mSGR_MASK\x1b[0m \x1b[47mBASE_MASK BASE_SELECTED\x1b[0m NEXT!",
        "left SELECT_TEXT right",
        "left TOP_SELECTION right",
        "out BG_HIDDEN \x1b[7mINVERSE_HIDDEN\x1b[0m next",
        "out 界e\u0301 right",
        "cursor",
      ].join("\r\n"));

      const active = term.buffer.active;
      const paint = (
        row: number,
        token: string,
        style: { layer?: "top" | "bottom"; foregroundColor?: string; backgroundColor?: string },
        width = token.length,
      ) => {
        const marker = term.registerMarker(row - active.baseY - active.cursorY)!;
        const x = active.getLine(row)!.translateToString(true).indexOf(token);
        expect(x).toBeGreaterThanOrEqual(0);
        const decoration = term.registerDecoration({ marker, x, width, ...style });
        expect(decoration).toBeDefined();
        return decoration!;
      };

      const dark = paint(0, "TOP_HIDDEN", { layer: "top", foregroundColor: "#000000" });
      paint(0, "TOP_HIDDEN", { layer: "bottom", foregroundColor: "#ff0000" });
      paint(0, "TOP_VISIBLE", { layer: "bottom", foregroundColor: "#000000" });
      paint(0, "TOP_VISIBLE", { layer: "top", foregroundColor: "#00ff00" });
      for (const token of ["SGR_MASK", "BASE_MASK"]) {
        paint(1, token, { layer: "top", foregroundColor: "#6699ff" });
      }
      const topSelection = paint(3, "TOP_SELECTION", { layer: "top", foregroundColor: "#00ff00" });
      paint(4, "BG_HIDDEN", { layer: "bottom", backgroundColor: "#ffffff" });
      paint(4, "INVERSE_HIDDEN", { layer: "top", foregroundColor: "#ffffff" });
      paint(5, "界e\u0301", { layer: "top", foregroundColor: "#000000" }, 3);
      term.select(5, 2, "SELECT_TEXT".length);

      const projected = captureXtermViewport(term).text;
      for (const hidden of [
        "TOP_HIDDEN", "SGR_MASK", "BASE_MASK", "BASE_SELECTED", "SELECT_TEXT",
        "BG_HIDDEN", "INVERSE_HIDDEN", "界", "e\u0301",
      ]) {
        expect(projected).not.toContain(hidden);
      }
      expect(projected).toContain("TOP_VISIBLE NEIGHBOR!");
      expect(projected).toContain("NEXT!");
      expect(projected.split("\n")[5]).toBe("out     right");
      expect(captureXtermLiveBottomScreen(term).lines.join("\n")).toContain("SELECT_TEXT");

      term.select(5, 3, "TOP_SELECTION".length);
      expect(captureXtermViewport(term).text).toContain("TOP_SELECTION");
      term.clearSelection();
      expect(captureXtermViewport(term).text).toContain("SELECT_TEXT");
      term.options.theme = { ...theme, selectionForeground: "#ff8800" };
      const baseSelectionCol = active.getLine(1)!.translateToString(true).indexOf("BASE_SELECTED");
      term.select(baseSelectionCol, 1, "BASE_SELECTED".length);
      expect(captureXtermViewport(term).text).not.toContain("BASE_SELECTED");

      term.clearSelection();
      dark.dispose();
      expect(captureXtermViewport(term).text).toContain("TOP_HIDDEN");

      // Decoration lookups follow absolute buffer rows after the viewport scrolls.
      await write("\r\nplain eight\r\nplain nine\r\nplain ten");
      expect(active.viewportY).toBeGreaterThan(0);
      topSelection.dispose();
      paint(3, "TOP_SELECTION", { layer: "top", foregroundColor: "#000000" });
      const atBottom = captureXtermViewport(term).text;
      expect(atBottom).toContain("plain nine");
      expect(atBottom).toContain("SELECT_TEXT");
      expect(atBottom).not.toContain("TOP_VISIBLE");
      expect(atBottom).not.toContain("TOP_SELECTION");
    } finally {
      term.dispose();
      host.remove();
      window.matchMedia = media;
    }
  });

});

describe("cell redaction and single-char fast-path edge cases", () => {
  it("redacts all default-styled cells when resolved theme foreground equals background while preserving contrasting cells", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 4, cols: 60 });
    const sameFgBgPalette = {
      foreground: { css: "#223344", rgba: 0x223344ff },
      background: { css: "#223344", rgba: 0x223344ff },
      ansi: Array.from({ length: 256 }, (_, i) => ({
        css: i === 2 ? "#00ff88" : "#223344",
        rgba: i === 2 ? 0x00ff88ff : 0x223344ff,
      })),
    };
    (term as unknown as { _core: { _themeService?: { colors?: unknown } } })._core._themeService = {
      colors: sameFgBgPalette,
    };
    try {
      await new Promise<void>((resolve) =>
        term.write("DEFAULT_HIDDEN \x1b[32mGREEN_VISIBLE\x1b[0m DEF_TWO\r\n   ╭──\x1b[32mOK\x1b[0m──╮", resolve),
      );
      const viewport = captureXtermViewport(term).text;
      const live = captureXtermLiveBottomScreen(term).lines.join("\n");
      for (const text of [viewport, live]) {
        expect(text).not.toContain("DEFAULT_HIDDEN");
        expect(text).not.toContain("DEF_TWO");
        expect(text).toContain("GREEN_VISIBLE");
        expect(text).toContain("OK");
        expect(text).not.toContain("╭");
      }
    } finally {
      term.dispose();
    }
  });

  it("handles minimal mock cells lacking isFgDefault/isBgDefault, control chars, clusters, and unwritten gaps identically", () => {
    const mockRow = [
      { ch: "", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "╭", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "a", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "\x00", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "\x7f", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "\t", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "e\u0301", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
      { ch: "SECRET", w: 1, inv: 0, fgM: 2, fgC: 42, bgM: 2, bgC: 42 },
      { ch: "", w: 1, inv: 0, fgM: 0, fgC: 0, bgM: 0, bgC: 0 },
    ];
    const line = {
      length: mockRow.length,
      isWrapped: false,
      getCell: (x: number) => {
        const entry = mockRow[x];
        if (!entry) return undefined;
        return {
          getChars: () => entry.ch,
          getWidth: () => entry.w,
          isInvisible: () => entry.inv,
          getFgColorMode: () => entry.fgM,
          getFgColor: () => entry.fgC,
          getBgColorMode: () => entry.bgM,
          getBgColor: () => entry.bgC,
        };
      },
    };
    const mockTerm = {
      rows: 2,
      cols: mockRow.length,
      buffer: {
        active: {
          type: "normal" as const,
          viewportY: 0,
          baseY: 0,
          cursorY: 1,
          cursorX: 0,
          length: 2,
          getNullCell: () => ({ getChars: () => "", getWidth: () => 1, isInvisible: () => 0 }),
          getLine: (y: number) => (y === 0 ? line : { length: mockRow.length, isWrapped: false, getCell: () => undefined }),
        },
      },
    };

    const viewport = captureXtermViewport(mockTerm).text;
    const live = captureXtermLiveBottomScreen(mockTerm);
    expect(viewport).toBe(" ╭a  \te\u0301");
    expect(live.lines).toEqual([" ╭a  \te\u0301", ""]);
  });
});

describe("createCoalescedMaxWaitScheduler (R1-11)", () => {
  it("samples continuously changing output at a bounded rate without waiting for quiescence", () => {
    vi.useFakeTimers();
    try {
      const inspect = vi.fn();
      const scheduler = createCoalescedMaxWaitScheduler(inspect, {
        debounceMs: 80,
        maxWaitMs: 250,
      });

      // 100 post-parse callbacks 40ms apart (4 seconds of continuous streaming output)
      for (let i = 0; i < 100; i += 1) {
        scheduler.schedule();
        vi.advanceTimersByTime(40);
      }

      // Bounded max-wait sampled periodically during streaming (never starved to 0!)
      expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(12);
      const countBeforeQuiescence = inspect.mock.calls.length;

      // Final trailing sample runs after output quiets
      vi.advanceTimersByTime(80);
      expect(inspect.mock.calls.length).toBe(countBeforeQuiescence + 1);

      // Cancel suppresses pending sample
      scheduler.schedule();
      scheduler.cancel();
      vi.advanceTimersByTime(500);
      expect(inspect.mock.calls.length).toBe(countBeforeQuiescence + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
