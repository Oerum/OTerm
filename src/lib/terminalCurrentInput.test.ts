import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import {
  classifyLiveBottomWidget,
  prepareLiveScreenAnalysis,
} from "./agentBottomWidgetClassifier";
import { captureXtermLiveBottomScreen } from "./terminalScreenCapture";
import {
  commandColumnOnLine,
  commandInputStartColumn,
  extractInputAfterPrompt,
  inferLastCommandBlock,
  inspectOpaqueAgentComposerDetail,
  inspectOpaqueAgentComposerInput,
  isGhostSuggestionCell,
  mergeTerminalDraftSources,
  readTerminalCurrentInput,
  resolveActiveCommandColumn,
  resolveTerminalAutocompleteInput,
  waitForObservedCodexPayloadEcho,
} from "./terminalCurrentInput";

describe("extractInputAfterPrompt", () => {
  it("strips PowerShell prompts", () => {
    expect(extractInputAfterPrompt("PS C:\\Users\\Oerum\\Desktop\\oterm> hello")).toBe(
      "hello",
    );
    expect(extractInputAfterPrompt("PS D:\\Projects> ")).toBe("");
  });

  it("strips CMD prompts", () => {
    expect(extractInputAfterPrompt("C:\\Users\\Oerum> dir")).toBe("dir");
    expect(extractInputAfterPrompt("C:\\Projects\\myapp> ")).toBe("");
  });

  it("strips CMD prompts wrapped in OSC 133 shell-integration markers", () => {
    const raw =
      "\x1b]133;D;0\x1b\\\x1b]133;A\x1b\\ C:\\Users\\Filip\\Desktop\\oterm> adasdasd\x1b]133;B\x1b\\";
    expect(extractInputAfterPrompt(raw)).toBe("adasdasd");
  });

  it("strips CMD prompts when command follows > without a space", () => {
    expect(
      extractInputAfterPrompt(
        "C:\\Users\\Filip\\Desktop\\CleanQuote\\CleanQuoteCore\\.worktree\\cq-1316>dasdsad",
      ),
    ).toBe("dasdsad");
  });

  it("strips bash-style prompts", () => {
    expect(extractInputAfterPrompt("user@host:/home/user/projects$ ls")).toBe("ls");
    expect(extractInputAfterPrompt("root@host:/var/www# apt")).toBe("apt");
  });

  it("strips unix path prompts", () => {
    expect(extractInputAfterPrompt("/home/user/projects/oterm> npm")).toBe("npm");
  });

  it("returns user-only lines unchanged", () => {
    expect(extractInputAfterPrompt("hello world")).toBe("hello world");
  });

  it("strips ANSI escape sequences", () => {
    expect(
      extractInputAfterPrompt("\x1b[32mPS C:\\dev>\x1b[0m echo test"),
    ).toBe("echo test");
  });

  it("does not truncate commands containing delimiters", () => {
    expect(extractInputAfterPrompt("PS C:\\dev> echo $VAR")).toBe("echo $VAR");
    expect(extractInputAfterPrompt('user@host:~$ git commit -m "fixes #12"')).toBe(
      'git commit -m "fixes #12"',
    );
    expect(extractInputAfterPrompt('C:\\Users\\Oerum> echo "hello > world"')).toBe(
      'echo "hello > world"',
    );
  });
});

describe("commandColumnOnLine", () => {
  it("finds command text after a CMD prompt", () => {
    const line = "C:\\Users\\Filip\\Desktop\\oterm> asdasd";
    expect(commandColumnOnLine(line, "asdasd")).toBe(line.indexOf("asdasd"));
  });

  it("finds command text after a PowerShell prompt", () => {
    const line = "PS C:\\Users\\Filip\\Desktop\\oterm> git status";
    expect(commandColumnOnLine(line, "git status")).toBe(line.indexOf("git"));
  });

  it("finds command text through cmd OSC 133 prompt wrappers", () => {
    const line =
      "\x1b]133;D;0\x1b\\\x1b]133;A\x1b\\ C:\\Users\\Filip\\Desktop\\oterm> adasdasd\x1b]133;B\x1b\\";
    expect(commandColumnOnLine(line, "adasdasd")).toBe(line.indexOf("adasdasd"));
  });

  it("finds command text when OSC 133 leaves a leading space before the prompt", () => {
    const line =
      "\x1b]133;D;0\x1b\\\x1b]133;A\x1b\\ C:\\Users\\Filip\\Desktop\\oterm>asdasd\x1b]133;B\x1b\\";
    expect(commandColumnOnLine(line, "asdasd")).toBe(line.indexOf("asdasd"));
    expect(commandInputStartColumn(line)).toBe(line.indexOf("asdasd"));
  });
});

describe("resolveActiveCommandColumn", () => {
  it("anchors draft-only input after the cmd prompt", () => {
    const prompt =
      "\x1b]133;D;0\x1b\\\x1b]133;A\x1b\\ C:\\Users\\Filip\\Desktop\\CleanQuote\\CleanQuoteCore\\.worktree\\cq-1316>";
    expect(resolveActiveCommandColumn(prompt, "dasdsad")).toBe(commandInputStartColumn(prompt));
  });

  it("uses echoed command position when the buffer already contains it", () => {
    const line = "C:\\repo>dasdsad";
    expect(resolveActiveCommandColumn(line, "dasdsad")).toBe(line.indexOf("dasdsad"));
  });
});

describe("commandInputStartColumn", () => {
  it("returns the column immediately after a cmd prompt", () => {
    const line = "C:\\repo>dasdsad";
    expect(commandInputStartColumn(line)).toBe(line.indexOf("dasdsad"));
  });

  it("detects the live cmd prompt from the screenshot shape", () => {
    const line = "C:\\Users\\Filip>asdasdsad";
    expect(commandInputStartColumn(line)).toBe(line.indexOf("asdasdsad"));
    expect(resolveActiveCommandColumn(line, "asdasdsad")).toBe(line.indexOf("asdasdsad"));
  });

  it("detects cmd prompts with a leading shell-integration space", () => {
    const line = " C:\\Users\\Filip> asdasdsad";
    expect(commandInputStartColumn(line)).toBe(line.indexOf("asdasdsad"));
  });
});

describe("inferLastCommandBlock", () => {
  it("finds the command line above a fresh prompt", () => {
    const terminal = makeMockTerminal(
      [
        { text: "PS C:\\dev> asdasd" },
        { text: "asdasd: The term 'asdasd' is not recognized" },
        { text: "PS C:\\dev> " },
      ],
      2,
      12,
    );
    expect(inferLastCommandBlock(terminal)).toEqual({
      command: "asdasd",
      commandLine: 0,
      endLine: 1,
    });
  });
});

type MockCellStyle = {
  dim?: boolean;
  italic?: boolean;
  fgPalette?: number;
};

function makeMockTerminal(
  lines: { text: string; wrapped?: boolean; ghostFrom?: number; cellStyles?: MockCellStyle[] }[],
  cursorY: number,
  cursorX: number,
): Terminal {
  const bufferLines = lines.map((entry) => {
    const text = entry.text;
    const ghostFrom = entry.ghostFrom ?? text.length;
    return {
      length: text.length,
      isWrapped: entry.wrapped ?? false,
      translateToString: (_trimRight: boolean, start: number, end: number) =>
        text.slice(start, end),
      getCell: (x: number) => {
        const ch = text[x];
        if (ch === undefined) return undefined;
        const style = entry.cellStyles?.[x];
        const dim = style?.dim ?? x >= ghostFrom;
        const italic = style?.italic ?? false;
        const fgPalette = style?.fgPalette;
        return {
          getChars: () => ch,
          isDim: () => (dim ? 1 : 0),
          isItalic: () => (italic ? 1 : 0),
          isFgPalette: () => fgPalette !== undefined,
          getFgColor: () => fgPalette ?? 0,
        };
      },
    };
  });

  return {
    buffer: {
      active: {
        baseY: 0,
        cursorY,
        cursorX,
        getLine: (y: number) => bufferLines[y],
      },
    },
  } as Terminal;
}

describe("isGhostSuggestionCell", () => {
  it("detects dim, italic, and muted palette styling", () => {
    expect(
      isGhostSuggestionCell({
        isDim: () => 1,
        isItalic: () => 0,
        isFgPalette: () => false,
        getFgColor: () => 0,
      } as never),
    ).toBe(true);
    expect(
      isGhostSuggestionCell({
        isDim: () => 0,
        isItalic: () => 1,
        isFgPalette: () => false,
        getFgColor: () => 0,
      } as never),
    ).toBe(true);
    expect(
      isGhostSuggestionCell({
        isDim: () => 0,
        isItalic: () => 0,
        isFgPalette: () => true,
        getFgColor: () => 240,
      } as never),
    ).toBe(true);
    expect(
      isGhostSuggestionCell({
        isDim: () => 0,
        isItalic: () => 0,
        isFgPalette: () => true,
        getFgColor: () => 15,
      } as never),
    ).toBe(false);
  });

  it("treats cells without optional style methods as normal text", () => {
    expect(
      isGhostSuggestionCell({
        getChars: () => "g",
        getWidth: () => 1,
        getCode: () => "g".charCodeAt(0),
      } as never),
    ).toBe(false);
  });
});

describe("readTerminalCurrentInput", () => {
  it("reads wrapped command lines from the buffer", () => {
    const terminal = makeMockTerminal(
      [
        { text: "PS C:\\dev> very long comm", wrapped: false },
        { text: "and continues", wrapped: true },
      ],
      1,
      13,
    );

    expect(readTerminalCurrentInput(terminal)).toBe("very long command continues");
  });

  it("stops before dim ghost suggestion cells on the cursor line", () => {
    const line = "PS C:\\dev> git status";
    const ghostFrom = line.indexOf("tus");
    const terminal = makeMockTerminal([{ text: line, ghostFrom }], 0, line.length);

    expect(readTerminalCurrentInput(terminal)).toBe("git sta");
  });

  it("stops before muted palette ghost suggestion cells", () => {
    const line = "PS C:\\dev> git status";
    const ghostFrom = line.indexOf("tus");
    const cellStyles = line.split("").map((_, index) =>
      index >= ghostFrom ? { fgPalette: 240 } : {},
    );
    const terminal = makeMockTerminal([{ text: line, cellStyles }], 0, line.length);

    expect(readTerminalCurrentInput(terminal)).toBe("git sta");
  });

  it("reads full logical line including text right of a mid-line cursor and wrapped continuation rows (P4 editor)", () => {
    expect(
      readTerminalCurrentInput(makeMockTerminal([{ text: "PS C:\\fixture> xcode" }], 0, 16)),
    ).toBe("xcode");
    expect(
      readTerminalCurrentInput(makeMockTerminal([{ text: "PS C:\\fixture> hoec" }], 0, 17)),
    ).toBe("hoec");
    expect(
      readTerminalCurrentInput(makeMockTerminal([{ text: "PS C:\\fixture> codex" }], 0, 15)),
    ).toBe("codex");
    expect(
      readTerminalCurrentInput(
        makeMockTerminal(
          [
            { text: "PS C:\\dev> very long comm", wrapped: false },
            { text: "and continues", wrapped: true },
          ],
          0,
          12,
        ),
      ),
    ).toBe("very long command continues");
  });
});

describe("mergeTerminalDraftSources", () => {
  it("prefers the longer draft when PTY echo lags by a character", () => {
    expect(mergeTerminalDraftSources("hello me to", "hello me too")).toBe(
      "hello me too",
    );
  });

  it("prefers the longer buffer when the shell completed ahead of local draft", () => {
    expect(mergeTerminalDraftSources("git checkout", "git ch")).toBe("git checkout");
  });

  it("returns the sole source when the other is empty", () => {
    expect(mergeTerminalDraftSources("", "npm test")).toBe("npm test");
    expect(mergeTerminalDraftSources("ls -la", "")).toBe("ls -la");
  });

  it("still prefers longer buffer for submit flows when buffer extends draft", () => {
    expect(mergeTerminalDraftSources("git status", "git sta")).toBe("git status");
  });

  it("prefers authoritative rendered buffer when buffer and draft diverge non-monotonically", () => {
    expect(mergeTerminalDraftSources("xcode", "codex")).toBe("xcode");
    expect(mergeTerminalDraftSources("hoec", "echo")).toBe("hoec");
  });
});

describe("resolveTerminalAutocompleteInput", () => {
  it("prefers keystroke draft over buffer that includes ghost suffix", () => {
    const line = "PS C:\\dev> git status";
    const ghostFrom = line.indexOf("tus");
    const terminal = makeMockTerminal([{ text: line, ghostFrom }], 0, line.length);

    expect(resolveTerminalAutocompleteInput(terminal, "git sta")).toBe("git sta");
  });

  it("falls back to buffer read when draft is empty", () => {
    const terminal = makeMockTerminal([{ text: "PS C:\\dev> npm test" }], 0, 20);

    expect(resolveTerminalAutocompleteInput(terminal, "")).toBe("npm test");
  });
});

function writeXterm(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

it("only corroborates a blank hard continuation inside the current bottom editor", async () => {
  const term = new Terminal({ allowProposedApi: true, rows: 14, cols: 80 });
  const acknowledgedDraftAtCaret = { lines: ["  ", " "], cursorLine: 1, cursorCol: 1, exactCaret: true };
  try {
    for (const [otherRows, owned] of [
      ["", true],
      ["› Another public prompt\r\n", false],
      ["Question 1/1: Pick a language\r\n› 1. Danish\r\n  2. French\r\nEnter to select\r\n", false],
      ["  100% context left           Review public notes\r\n", false],
    ] as const) {
      await writeXterm(term, `\x1b[2J\x1b[H›   \r\n   \r\n\r\n${otherRows}? for shortcuts\x1b[2;4H`);
      expect([term.buffer.active.cursorY, term.buffer.active.cursorX]).toEqual([1, 3]);
      const observed = inspectOpaqueAgentComposerDetail(term, undefined, { acknowledgedDraftAtCaret });
      expect(observed.hasAcknowledgedDraftAtBlankCaret === true, otherRows).toBe(owned);
    }
  } finally { term.dispose(); }
});

describe("inspectOpaqueAgentComposerInput (P5 §2)", () => {
  it("classifies genuine recalled prompts, slash commands, and exit commands from the live editable composer", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      // Real Codex two-turn layout after Up-arrow recall (cursor at end of recalled prompt).
      await writeXterm(
        terminal,
        [
          "› First prompt",
          "• First reply",
          "─ Worked for 4s ─",
          "› Respond to this synthetic fixture prompt.",
        ].join("\r\n") + "\r\n? for shortcuts · 95% context left\x1b[4;44H",
      );
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("prompt");

      // Recalled slash command in live composer.
      await writeXterm(terminal, "\x1b[2J\x1b[H› /status\r\n? for shortcuts\x1b[1;10H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("slash");

      // Recalled exit command in live composer.
      await writeXterm(terminal, "\x1b[2J\x1b[H› /exit\r\n? for shortcuts\x1b[1;8H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("exit");

      // Wrapped multi-row recalled prompt in live composer.
      await writeXterm(terminal, "\x1b[2J\x1b[H❯ " + "word ".repeat(24) + "\r\n? for shortcuts\x1b[2;23H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("prompt");
    } finally {
      terminal.dispose();
    }
  });

  it("distinguishes confirmed empty/placeholder/picker composers from unknown/old-transcript/unframed editors", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      // Unrecognized completely blank screen with no composer prompt -> unknown.
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("unknown");

      // Blank composer prompt (with and without trailing space).
      await writeXterm(terminal, "› \r\n? for shortcuts\x1b[1;3H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");
      await writeXterm(terminal, "\x1b[2J\x1b[H>\x1b[1;2H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");

      // Dim placeholder.
      await writeXterm(terminal, "\x1b[2J\x1b[H› \x1b[2mAsk Codex to do anything\x1b[0m\r\n? for shortcuts\x1b[1;3H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");

      // ANSI bright-black (\x1b[90m, palette 8) placeholder with cursor at input start.
      await writeXterm(terminal, "\x1b[2J\x1b[H› \x1b[90mExplain this codebase\x1b[0m\r\n? for shortcuts\x1b[1;3H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");

      // Plain unstyled known placeholder with cursor at input start.
      await writeXterm(terminal, "\x1b[2J\x1b[H› Ask Codex to do anything\r\n? for shortcuts\x1b[1;3H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");

      // Picker option & picker footer veto.
      await writeXterm(terminal, "\x1b[2J\x1b[H› 1. Yes, allow once\r\n  2. No\r\n↑/↓ to navigate · enter to select\x1b[1;21H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("empty");

      // Cursor sitting on an old transcript prompt above a reply bullet and newer composer -> unknown.
      await writeXterm(
        terminal,
        "\x1b[2J\x1b[H› Old recalled prompt\r\n• Old reply\r\n› \r\n? for shortcuts\x1b[1;22H",
      );
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("unknown");

      // Alternate screen without composer rule/footer anchor (e.g. generic full-screen editor/TUI) -> unknown.
      await writeXterm(terminal, "\x1b[?1049h\x1b[H> quoted markdown in vim\x1b[1;25H");
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("unknown");

      // Alternate screen WITH verified composer box rule + footer still works.
      await writeXterm(
        terminal,
        "\x1b[2J\x1b[H────────────────────\r\n❯ Recalled alternate prompt\r\n────────────────────\r\n? for shortcuts\x1b[2;28H",
      );
      expect(inspectOpaqueAgentComposerInput(terminal)).toBe("prompt");
    } finally {
      terminal.dispose();
    }
  });

  it("treats Markdown numbered and checkbox prompts in an editable composer as prompts while rejecting actual provider pickers (P6 §1)", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 119, rows: 26 });
    try {
      // Recalled numbered and checkbox tasks in Codex composer (with ? for shortcuts and with editing-mode footer).
      for (const sample of ["1. List services", "[ ] Update tests", "[x] Ship fix", "☐ Audit logs"]) {
        await writeXterm(
          terminal,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H  Worked for 8s\x1b[23;1H› ${sample}\x1b[25;1H  fixture default · ~\\workspace  ← for agents · ? for shortcuts\x1b[23;${3 + sample.length}H`,
        );
        expect(inspectOpaqueAgentComposerDetail(terminal), `${sample} w/ shortcuts`).toEqual({
          kind: "prompt",
          isPicker: false,
        });

        // Same recalled prompt when provider hides `? for shortcuts` while editing (or shows `↑/↓ history`).
        await writeXterm(
          terminal,
          `\x1b[2J\x1b[H\x1b[10;1H› ${sample}\x1b[13;1H• Synthetic fixture finished.\x1b[15;1H  Worked for 8s\x1b[23;1H› ${sample}\x1b[25;1H  gpt-5-codex · ~\\workspace · ↑/↓ history\x1b[23;${3 + sample.length}H`,
        );
        expect(inspectOpaqueAgentComposerDetail(terminal), `${sample} w/o shortcuts`).toEqual({
          kind: "prompt",
          isPicker: false,
        });
      }

      // Assistant numbered list immediately above user's `› 1. List services` (even after Home at col 2) is NOT a picker.
      await writeXterm(
        terminal,
        "\x1b[2J\x1b[H• Next steps:\r\n  1. List services\r\n  2. Update tests\r\n› 1. List services\r\n  gpt-5-codex · ~\\workspace\x1b[4;3H",
      );
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      // Real pickers with navigation/confirmation controls are rejected as pickers (isPicker: true, kind: "empty").
      await writeXterm(
        terminal,
        "\x1b[2J\x1b[H› 1. Yes, allow once\r\n  2. No\r\n↑/↓ to navigate · enter to select\x1b[1;21H",
      );
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "empty",
        isPicker: true,
      });

      await writeXterm(
        terminal,
        "\x1b[2J\x1b[HSelect features:\r\n❯ [ ] Logging\r\n  [x] Metrics\r\nSpace to toggle · Enter to submit\x1b[2;3H",
      );
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "empty",
        isPicker: true,
      });

      // Header-anchored contiguous sibling pickers (unboxed + boxed, EOL + gutter, first/middle/last)
      // and footer-anchored pickers are caught; bare headerless+footerless lines are NOT inferred as pickers.
      await writeXterm(
        terminal,
        "\x1b[2J\x1b[HSelect an option:\r\n❯ 1. Staging\r\n  2. Production\x1b[2;13H",
      );
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "empty",
        isPicker: true,
      });

      await writeXterm(
        terminal,
        "\x1b[2J\x1b[H❯ 1. Staging\r\n  2. Production\x1b[1;3H",
      );
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      // Blank composer remains confirmed empty with isPicker: false.
      await writeXterm(terminal, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      expect(inspectOpaqueAgentComposerDetail(terminal)).toEqual({
        kind: "empty",
        isPicker: false,
      });
    } finally {
      terminal.dispose();
    }
  });

  it("applies locally anchored structural menu evidence across footerless, boxed, multi-position, Home-adjacent list, stale heading, and history controls (P8 §1)", async () => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 100, rows: 20 });
    try {
      // 1. Real explicit footerless choices at EOL and gutter, including question counters and middle/last selection.
      const positivePickers: Array<[string, string]> = [
        ["header + EOL first", "Select an option:\r\n❯ 1. English\r\n  2. Danish\x1b[2;13H"],
        ["header + gutter first", "Select an option:\r\n❯ 1. English\r\n  2. Danish\x1b[2;3H"],
        ["question counter + EOL", "Question 1/1 Select an option:\r\n❯ 1. English\r\n  2. Danish\x1b[2;13H"],
        ["middle selected + EOL", "Select an option:\r\n  1. English\r\n❯ 2. Danish\r\n  3. Swedish\x1b[3;12H"],
        ["last selected + EOL", "Select an option:\r\n  1. English\r\n  2. Danish\r\n❯ 3. Swedish\x1b[4;13H"],
        [
          "boxed footerless + EOL",
          "╭────────────────────────╮\r\n│ Select an option:      │\r\n│ ❯ 1. English           │\r\n│   2. Danish            │\r\n╰────────────────────────╯\x1b[3;15H",
        ],
        [
          "boxed footerless middle + gutter",
          "╭────────────────────────╮\r\n│ Question 1/2: Locale   │\r\n│   1. English           │\r\n│ ❯ 2. Danish            │\r\n│   3. Swedish           │\r\n╰────────────────────────╯\x1b[4;5H",
        ],
        [
          "anchored footer without header",
          "  1. Staging\r\n❯ 2. Production\r\n↑/↓ to navigate · Enter to select\x1b[2;16H",
        ],
        [
          "plain non-numbered choice with footer",
          "Select language:\r\n  English\r\n❯ Danish\r\n↑/↓ to navigate · Enter to select\x1b[3;9H",
        ],
        [
          "six-option menu exceeding footer line cutoff",
          "Select an option:\r\n❯ 1. One\r\n  2. Two\r\n  3. Three\r\n  4. Four\r\n  5. Five\r\n  6. Six\x1b[2;9H",
        ],
      ];
      for (const [label, frame] of positivePickers) {
        await writeXterm(terminal, `\x1b[2J\x1b[H${frame}`);
        expect(inspectOpaqueAgentComposerDetail(terminal), label).toEqual({
          kind: "empty",
          isPicker: true,
        });
      }

      // 2. Editable Home/EOL numbered and checkbox lines adjacent to preceding assistant lists,
      //    stale headings, and `↑/↓ history` cues stay editable prompts (isPicker: false).
      const editablePrompts: Array<[string, string]> = [
        [
          "numbered Home after assistant list ending in 1",
          "• Next steps:\r\n  1. List services\r\n› 2. Update tests\r\n  gpt-5-codex · ~\\workspace\x1b[3;3H",
        ],
        [
          "numbered EOL after assistant list ending in 1",
          "• Next steps:\r\n  1. List services\r\n› 2. Update tests\r\n  gpt-5-codex · ~\\workspace\x1b[3;18H",
        ],
        [
          "checkbox Home after assistant checkbox list",
          "• Next steps:\r\n  [ ] List services\r\n› [ ] Update tests\r\n  gpt-5-codex · ~\\workspace\x1b[3;3H",
        ],
        [
          "numbered Home with ↑/↓ history footer cue",
          "• Next steps:\r\n  1. List services\r\n› 2. Update tests\r\n  gpt-5-codex · ~\\workspace · ↑/↓ history\x1b[3;3H",
        ],
        [
          "stale heading separated by assistant bullet",
          "Select an option:\r\n• Next steps:\r\n  1. List services\r\n› 2. Update tests\x1b[4;3H",
        ],
        [
          "stale heading separated by Worked summary",
          "Question 1/1: Select an option:\r\n─ Worked for 4s ─\r\n  1. List services\r\n› 2. Update tests\x1b[4;3H",
        ],
        [
          "stale heading separated by closing box border",
          "╭────────────────────────╮\r\n│ Select an option:      │\r\n╰────────────────────────╯\r\n  1. List services\r\n› 2. Update tests\x1b[5;3H",
        ],
        [
          "stale heading separated by blank gap",
          "Select an option:\r\n\r\n\r\n  1. List services\r\n› 2. Update tests\x1b[5;3H",
        ],
      ];
      for (const [label, frame] of editablePrompts) {
        await writeXterm(terminal, `\x1b[2J\x1b[H${frame}`);
        expect(inspectOpaqueAgentComposerDetail(terminal), label).toEqual({
          kind: "prompt",
          isPicker: false,
        });
      }
    } finally {
      terminal.dispose();
    }
  });

  it("matches status normalizer across ConPTY rule-prefixed wraps, wrapped short rule tails, clipped first wrapped rows, and scrolled baseY offsets (P8 clarification)", async () => {
    // 1. ConPTY soft-wrapped rule+prompt composer below a stale footerless picker:
    //    both stale picker cursor and live composer cursor see the expanded newer composer.
    const termWrap = new Terminal({ allowProposedApi: true, cols: 40, rows: 12 });
    try {
      const rule40 = "─".repeat(40);
      await writeXterm(
        termWrap,
        [
          "Select an option:",
          "❯ 1. English",
          "  2. Danish",
          `${rule40}❯ follow-up prompt`,
          `${rule40}? for shortcuts`,
        ].join("\r\n") + "\x1b[2;13H",
      );
      expect(termWrap.buffer.active.getLine(4)?.isWrapped).toBe(true);
      expect(inspectOpaqueAgentComposerDetail(termWrap)).toEqual({
        kind: "unknown",
        isPicker: false,
      });

      await writeXterm(termWrap, "\x1b[5;19H");
      expect(inspectOpaqueAgentComposerDetail(termWrap)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      // 2. Wrapped 2-char rule tail (`──`) after a 40-col horizontal rule beneath a boxed
      //    footerless picker stays stitched into the rule (not a trailing non-rule line).
      await writeXterm(
        termWrap,
        "\x1b[2J\x1b[H" +
          [
            `╭${"─".repeat(38)}╮`,
            `│ Select an option:${" ".repeat(20)}│`,
            `│ ❯ 1. English${" ".repeat(25)}│`,
            `│   2. Danish${" ".repeat(26)}│`,
            "─".repeat(42),
          ].join("\r\n") +
          "\x1b[3;15H",
      );
      expect(termWrap.buffer.active.getLine(5)?.isWrapped).toBe(true);
      expect(termWrap.buffer.active.getLine(5)?.translateToString(true)).toBe("──");
      expect(inspectOpaqueAgentComposerDetail(termWrap)).toEqual({
        kind: "empty",
        isPicker: true,
      });
    } finally {
      termWrap.dispose();
    }

    // 3. Clipped first wrapped row at baseY (`startsWrapped: true` whose continuation text is
    //    "Select an option:") must NOT act as a fresh header anchor, while non-zero baseY live
    //    footerless pickers still map exact absolute rows.
    const termScroll = new Terminal({ allowProposedApi: true, cols: 40, rows: 6, scrollback: 50 });
    try {
      // Fill 40 cols of prose so "Select an option:" wraps onto the next row, then scroll row 0
      // off the top of the 6-row viewport (baseY > 0) so row `baseY` starts wrapped.
      const prefix40 = "• Long wrapped prose note about menus:  ";
      expect(prefix40.length).toBe(40);
      await writeXterm(
        termScroll,
        [
          `${prefix40}Select an option:`,
          "  1. List services",
          "› 2. Update tests",
          "  gpt-5-codex · ~\\workspace",
          "",
          "",
        ].join("\r\n") + "\x1b[3;3H",
      );
      const active = termScroll.buffer.active;
      expect(active.baseY).toBeGreaterThan(0);
      expect(active.getLine(active.baseY)?.isWrapped).toBe(true);
      expect(active.getLine(active.baseY)?.translateToString(true)).toBe("Select an option:");
      expect(inspectOpaqueAgentComposerDetail(termScroll)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      // Genuine live footerless picker with non-zero baseY still maps absolute cursor rows cleanly.
      await writeXterm(
        termScroll,
        "\x1b[2J\x1b[HSelect an option:\r\n❯ 1. English\r\n  2. Danish\x1b[2;13H",
      );
      expect(termScroll.buffer.active.baseY).toBeGreaterThan(0);
      expect(inspectOpaqueAgentComposerDetail(termScroll)).toEqual({
        kind: "empty",
        isPicker: true,
      });
    } finally {
      termScroll.dispose();
    }
  });

  it("recognizes tall 12–20 visible footerless menus, passive footers, clipped tall choosers, and balanced/incomplete multiline drafts (P9 R6-02 & R6-03)", async () => {
    const termTall = new Terminal({ allowProposedApi: true, cols: 120, rows: 30 });
    try {
      const buildMenu = (n: number, selected: number, tail: string[] = []) => [
        "Select an option:",
        ...Array.from({ length: n }, (_, i) => `${i + 1 === selected ? "❯ " : "  "}${i + 1}. Language ${i + 1}`),
        ...tail,
      ];
      for (const n of [12, 13, 14, 15, 20]) {
        for (const selected of [1, Math.ceil(n / 2), n]) {
          await writeXterm(
            termTall,
            `\x1b[2J\x1b[H${buildMenu(n, selected).join("\r\n")}\x1b[${selected + 1};12H`,
          );
          expect(inspectOpaqueAgentComposerDetail(termTall), `${n} sel ${selected}`).toEqual({
            kind: "empty",
            isPicker: true,
          });
        }
      }

      // Passive model/cwd footer beneath header-anchored footerless menu stays isPicker: true.
      await writeXterm(
        termTall,
        `\x1b[2J\x1b[H${buildMenu(2, 1, ["  gpt-5-codex · ~\\workspace"]).join("\r\n")}\x1b[2;14H`,
      );
      expect(inspectOpaqueAgentComposerDetail(termTall)).toEqual({ kind: "empty", isPicker: true });

      // Balanced and incomplete fenced multiline drafts quoting an entire menu stay isPicker: false
      // even when cursor is moved to row 0 above the quoted navigation footer.
      await writeXterm(
        termTall,
        "\x1b[2J\x1b[H" +
          [
            "› Review feedback:",
            "  ```",
            "  Select an option:",
            "  1. English",
            "  2. Danish",
            "  ↑/↓ to navigate · Enter to select",
            "  ```",
            "  gpt-5-codex · ~\\workspace",
          ].join("\r\n") +
          "\x1b[1;10H",
      );
      expect(inspectOpaqueAgentComposerDetail(termTall)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      await writeXterm(
        termTall,
        "\x1b[2J\x1b[H" +
          [
            "› Draft modal:",
            "  ```",
            "  Select an option:",
            "  1. English",
            "  2. Danish",
            "  ↑/↓ to navigate · Enter to select",
            "  gpt-5-codex · ~\\workspace",
          ].join("\r\n") +
          "\x1b[6;36H",
      );
      expect(inspectOpaqueAgentComposerDetail(termTall).isPicker).toBe(false);
    } finally {
      termTall.dispose();
    }

    // Clipped-header tall chooser (`baseY > 0`, rows 5..20 visible in a 16-row viewport):
    // middle selection is corroborated as isPicker: true; bottom selection flags ambiguousChooser: true.
    const termClipped = new Terminal({ allowProposedApi: true, cols: 100, rows: 16, scrollback: 50 });
    try {
      const renderClipped = (selected: number) =>
        [
          "Select an option:",
          ...Array.from({ length: 20 }, (_, i) => `${i + 1 === selected ? "❯ " : "  "}${i + 1}. Language ${i + 1}`),
        ].join("\r\n");

      await writeXterm(termClipped, `${renderClipped(10)}\x1b[6;14H`);
      expect(termClipped.buffer.active.baseY).toBeGreaterThan(0);
      expect(inspectOpaqueAgentComposerDetail(termClipped)).toEqual({
        kind: "empty",
        isPicker: true,
      });

      await writeXterm(termClipped, `\x1b[2J\x1b[H${renderClipped(20)}\x1b[16;14H`);
      expect(termClipped.buffer.active.baseY).toBeGreaterThan(0);
      expect(inspectOpaqueAgentComposerDetail(termClipped)).toEqual({
        kind: "prompt",
        isPicker: false,
        ambiguousChooser: true,
      });
    } finally {
      termClipped.dispose();
    }
  });

  it("matches rendered concealed-heading redaction and physical top-edge vs visible-leading-blank controls (P9 clarification)", async () => {
    // 1. SGR-8 and fg===bg concealed headings are elided identically for status and editor paths.
    const termConcealed = new Terminal({ allowProposedApi: true, cols: 100, rows: 16 });
    try {
      await writeXterm(
        termConcealed,
        "\x1b[2J\x1b[H\x1b[8mSelect an option:\x1b[0m\r\n❯ 1. Language 1\r\n  2. Language 2\r\n  3. Language 3\x1b[2;14H",
      );
      const preparedSgr8 = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termConcealed));
      expect(classifyLiveBottomWidget("codex", preparedSgr8.screen, preparedSgr8)).toBeNull();
      expect(inspectOpaqueAgentComposerDetail(termConcealed, preparedSgr8)).toEqual({
        kind: "prompt",
        isPicker: false,
      });
      expect(inspectOpaqueAgentComposerDetail(termConcealed)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      await writeXterm(
        termConcealed,
        "\x1b[2J\x1b[H\x1b[30;40mSelect an option:\x1b[0m\r\n❯ 1. Language 1\r\n  2. Language 2\x1b[2;14H",
      );
      const preparedSameColor = prepareLiveScreenAnalysis(
        captureXtermLiveBottomScreen(termConcealed),
      );
      expect(
        classifyLiveBottomWidget("codex", preparedSameColor.screen, preparedSameColor),
      ).toBeNull();
      expect(inspectOpaqueAgentComposerDetail(termConcealed, preparedSameColor)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      // Paired control: visible heading triggers both status and editor picker detection.
      await writeXterm(
        termConcealed,
        "\x1b[2J\x1b[HSelect an option:\r\n❯ 1. Language 1\r\n  2. Language 2\x1b[2;14H",
      );
      const preparedVisible = prepareLiveScreenAnalysis(
        captureXtermLiveBottomScreen(termConcealed),
      );
      expect(classifyLiveBottomWidget("codex", preparedVisible.screen, preparedVisible)).toMatchObject({
        status: "needs_input",
        reason: "Selection required",
      });
      expect(inspectOpaqueAgentComposerDetail(termConcealed, preparedVisible)).toEqual({
        kind: "empty",
        isPicker: true,
      });
    } finally {
      termConcealed.dispose();
    }

    // 2. Paired physical top-edge (including first clipped soft-wrap) vs visible-leading-blank controls.
    const termEdge = new Terminal({ allowProposedApi: true, cols: 40, rows: 6, scrollback: 50 });
    try {
      // Scroll into scrollback so baseY > 0, then leave physical row 0 visibly BLANK above 5..7.
      const filler = Array.from({ length: 8 }, (_, i) => `old ${i}`).join("\r\n");
      await writeXterm(
        termEdge,
        `${filler}\x1b[2J\x1b[H\r\n  5. Language 5\r\n  6. Language 6\r\n❯ 7. Language 7\x1b[4;14H`,
      );
      expect(termEdge.buffer.active.baseY).toBeGreaterThan(0);
      const blankPrepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termEdge));
      expect(classifyLiveBottomWidget("codex", blankPrepared.screen, blankPrepared)).toBeNull();
      expect(inspectOpaqueAgentComposerDetail(termEdge, blankPrepared)).toEqual({
        kind: "prompt",
        isPicker: false,
      });
      expect(inspectOpaqueAgentComposerInput(termEdge, blankPrepared)).toBe("prompt");

      // Paired clipped soft-wrap header at physical top edge (`rows[0].startsWrapped && startRawIdx === 0`).
      const wrappedHeader = "Select the preferred output language for workspace option:";
      await writeXterm(
        termEdge,
        `\x1b[2J\x1b[H${wrappedHeader}\r\n  1. Language 1\r\n❯ 2. Language 2\r\n  3. Language 3\r\n\r\n`,
      );
      const activeBuf = termEdge.buffer.active;
      expect(activeBuf.getLine(activeBuf.baseY)?.isWrapped).toBe(true);
      let rowOf2 = -1;
      for (let y = activeBuf.baseY; y < activeBuf.baseY + termEdge.rows; y += 1) {
        if (activeBuf.getLine(y)?.translateToString(true).includes("❯ 2. Language 2")) {
          rowOf2 = y - activeBuf.baseY;
        }
      }
      expect(rowOf2).toBeGreaterThan(0);
      await writeXterm(termEdge, `\x1b[${rowOf2 + 1};14H`);
      const wrapPrepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termEdge));
      expect(classifyLiveBottomWidget("codex", wrapPrepared.screen, wrapPrepared)).toMatchObject({
        status: "needs_input",
        reason: "Selection required",
      });
      expect(inspectOpaqueAgentComposerDetail(termEdge, wrapPrepared)).toEqual({
        kind: "empty",
        isPicker: true,
      });
    } finally {
      termEdge.dispose();
    }
  });

  it("aligns shared ConPTY-wrapped picker, header-only top-clipped ambiguity, and multiline continuation drafts in real @xterm/xterm (P10 §1-3)", async () => {
    const writeXterm = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    // 1. ConPTY-wrapped language modal (row 1 padded to col 119 wrapping row 2) with caret on footer.
    const termWrap = new Terminal({ allowProposedApi: true, cols: 119, rows: 12 });
    try {
      const opt1 = "› 1. English".padEnd(119, " ");
      const opt2 = "  2. Danish";
      await writeXterm(
        termWrap,
        `Select a language:\r\n${opt1}${opt2}\r\n  Press enter to confirm`,
      );
      expect(termWrap.buffer.active.getLine(2)?.isWrapped).toBe(true);
      const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termWrap));
      expect(classifyLiveBottomWidget("codex", prepared.screen, prepared)).toMatchObject({
        status: "needs_input",
        reason: "Selection required",
      });
      expect(inspectOpaqueAgentComposerDetail(termWrap, prepared)).toEqual({
        kind: "empty",
        isPicker: true,
      });
    } finally {
      termWrap.dispose();
    }

    // 2. Header-only top-clipped 14-option language picker (baseY === 1, first visible `1.`) flags
    //    ambiguousChooser across first and last positions without misclassifying as passive alert.
    const termClip = new Terminal({ allowProposedApi: true, cols: 80, rows: 14, scrollback: 50 });
    try {
      const render14 = (activePos: number) =>
        [
          "Select a language:",
          ...Array.from({ length: 14 }, (_, i) => {
            const n = i + 1;
            return `${n === activePos ? "›" : " "} ${n}. Language ${n}`;
          }),
        ].join("\r\n");

      for (const [activePos, expectedKind] of [
        [1, "unknown"],
        [14, "prompt"],
      ] as const) {
        termClip.reset();
        await writeXterm(termClip, render14(activePos));
        expect(termClip.buffer.active.baseY).toBe(1);
        await writeXterm(termClip, `\x1b[${activePos};14H`);
        const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termClip));
        expect(classifyLiveBottomWidget("codex", prepared.screen, prepared)).toBeNull();
        expect(prepared.analysis.hasAmbiguousClippedMenu).toBe(true);
        expect(inspectOpaqueAgentComposerDetail(termClip, prepared)).toEqual({
          kind: expectedKind,
          isPicker: false,
          ambiguousChooser: true,
        });
      }
    } finally {
      termClip.dispose();
    }

    // 3. Multiline editable draft quoting `? for shortcuts` and `• Working (...)` with cursor on
    //    continuation row still classifies as editable prompt (not picker or empty), while muted
    //    ghost/placeholder at Home stays empty.
    const termDraft = new Terminal({ allowProposedApi: true, cols: 100, rows: 12 });
    try {
      await writeXterm(
        termDraft,
        "› Document CLI help:\r\n  ? for shortcuts\r\n  • Working (3s • esc to interrupt)\r\n  closing note\r\n? for shortcuts\x1b[4;15H",
      );
      const preparedDraft = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termDraft));
      expect(classifyLiveBottomWidget("codex", preparedDraft.screen, preparedDraft)).toMatchObject({
        status: "idle",
      });
      expect(inspectOpaqueAgentComposerDetail(termDraft, preparedDraft)).toEqual({
        kind: "prompt",
        isPicker: false,
      });

      await writeXterm(
        termDraft,
        "\x1b[2J\x1b[H› \x1b[90mAsk Codex anything\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      const preparedGhost = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(termDraft));
      expect(inspectOpaqueAgentComposerDetail(termDraft, preparedGhost)).toEqual({
        kind: "empty",
        isPicker: false,
      });
    } finally {
      termDraft.dispose();
    }
  });

  it("verifies same-operation field ownership across exact own echo, soft wraps, hard blanks, boxed margins, free-text fields, and foreign/corrupted text (I20)", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 18 });
    const termNarrow = new Terminal({ allowProposedApi: true, cols: 45, rows: 18 });
    try {
      const inspectWith = (
        t: Terminal,
        options: { expectedText?: string | null; allowFreeTextQuestionField?: boolean },
      ) => {
        const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(t));
        return inspectOpaqueAgentComposerDetail(t, prepared, options);
      };

      // 1. Empty ordinary prompt & muted placeholder at start -> empty.
      await writeXterm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");
      expect(inspectWith(term, { expectedText: "Danish document style" }).fieldMatch).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mAsk Codex anything\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");

      // Caret in gutter before inputStartCol -> unverified.
      await writeXterm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;1H");
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("unverified");

      // 2. Single-line exact own echo vs foreign words, changed middle char, interior whitespace, prefix, suffix.
      await writeXterm(term, "\x1b[2J\x1b[H› Danish document style\r\n? for shortcuts\x1b[1;24H");
      expect(inspectWith(term, { expectedText: "Danish document style" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");
      expect(inspectWith(term, { expectedText: "Danish docXment style" }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(inspectWith(term, { expectedText: "Danish document" }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(inspectWith(term, { expectedText: "document style" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(term, "\x1b[2J\x1b[H› Review Release Notes.txt\r\n? for shortcuts\x1b[1;27H");
      expect(inspectWith(term, { expectedText: "Review Release  Notes.txt" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      // 3. Multiline provider indent + hard blank line exact match vs removed hard blank.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› Line one\r\n  \r\n  Line three\r\n? for shortcuts\x1b[3;13H",
      );
      expect(inspectWith(term, { expectedText: "Line one\n\nLine three" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "Line one\nLine three" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(term, "\x1b[2J\x1b[H› Line one\r\n  Line three\r\n? for shortcuts\x1b[2;13H");
      expect(inspectWith(term, { expectedText: "Line one\n\nLine three" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      // 4. Genuine xterm soft-wrap (isWrapped) + provider continuation indent.
      const wrappedPrompt =
        "Review punctuation and greeting choices for the public Danish handbook\nUse formal language";
      const wrappedLines = wrappedPrompt.split("\n");
      await writeXterm(termNarrow, `\x1b[2J\x1b[H› ${wrappedLines[0]}\r\n  ${wrappedLines[1]}`);
      const cy = termNarrow.buffer.active.cursorY;
      const cx = termNarrow.buffer.active.cursorX;
      await writeXterm(termNarrow, `\r\n? for shortcuts\x1b[${cy + 1};${cx + 1}H`);
      expect(termNarrow.buffer.active.getLine(1)?.isWrapped).toBe(true);
      expect(inspectWith(termNarrow, { expectedText: wrappedPrompt }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(
        inspectWith(termNarrow, { expectedText: wrappedPrompt.replace("Danish", "French") })
          .fieldMatch,
      ).toBe("foreign_occupied");

      // 5. Boxed multiline with hard blank line.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H╭──────────────────────────╮\r\n│ › First boxed line       │\r\n│                          │\r\n│   Third boxed line       │\r\n╰──────────────────────────╯\r\n? for shortcuts\x1b[4;21H",
      );
      expect(
        inspectWith(term, { expectedText: "First boxed line\n\nThird boxed line" }).fieldMatch,
      ).toBe("exact_expected");

      // 6. Choice-shaped own echo vs real choice menu + extra foreign numbered second line.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› ❯ 1. English\r\n    2. Danish\r\n? for shortcuts\x1b[2;14H",
      );
      expect(inspectWith(term, { expectedText: "❯ 1. English\n  2. Danish" }).fieldMatch).toBe(
        "exact_expected",
      );

      await writeXterm(
        term,
        "\x1b[2J\x1b[HQuestion 1/1 Select an option\r\n❯ 1. English\r\n  2. Danish\r\n↑/↓ to navigate · Enter to select\x1b[2;3H",
      );
      expect(inspectWith(term, { expectedText: "❯ 1. English\n  2. Danish" }).fieldMatch).toBe(
        "unverified",
      );

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› 1. Review fixture\r\n  2. Extra foreign line\r\n? for shortcuts\x1b[1;20H",
      );
      expect(inspectWith(term, { expectedText: "1. Review fixture" }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(
        inspectWith(term, { expectedText: "1. Review fixture\n2. Extra foreign line" }).fieldMatch,
      ).toBe("exact_expected");

      // 7. Dim inline ghost hint on row 0 cannot mask a foreign second line.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mAsk Codex anything\x1b[0m\r\n  French punctuation conventions\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // 8. Free-text question field: empty -> empty; prefilled foreign -> foreign_occupied; exact own -> exact_expected.
      await writeXterm(
        term,
        "\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› \r\nEnter to submit · Esc to cancel\x1b[2;3H",
      );
      expect(
        inspectWith(term, { expectedText: null, allowFreeTextQuestionField: true }).fieldMatch,
      ).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› French punctuation conventions\r\nEnter to submit · Esc to cancel\x1b[2;33H",
      );
      expect(
        inspectWith(term, { expectedText: null, allowFreeTextQuestionField: true }).fieldMatch,
      ).toBe("foreign_occupied");
      expect(
        inspectWith(term, {
          expectedText: "Danish document style",
          allowFreeTextQuestionField: true,
        }).fieldMatch,
      ).toBe("foreign_occupied");

      await writeXterm(
        term,
        "\x1b[2J\x1b[HQuestion 1/1: Enter your answer\r\n› Danish document style\r\nEnter to submit · Esc to cancel\x1b[2;24H",
      );
      expect(
        inspectWith(term, {
          expectedText: "Danish document style",
          allowFreeTextQuestionField: true,
        }).fieldMatch,
      ).toBe("exact_expected");
    } finally {
      term.dispose();
      termNarrow.dispose();
    }
  });

  it("distinguishes explicit authored whitespace cells from unused cells, provider indent, painted box padding, and wide-glyph wrap padding (I21)", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 18 });
    const termWide = new Terminal({ allowProposedApi: true, cols: 10, rows: 10 });
    const termSoft = new Terminal({ allowProposedApi: true, cols: 36, rows: 12 });
    const nbsp = "\u00a0";
    try {
      const inspectWith = (
        t: Terminal,
        options: { expectedText?: string | null; allowFreeTextQuestionField?: boolean },
      ) => {
        const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(t));
        return inspectOpaqueAgentComposerDetail(t, prepared, options);
      };
      const cellChars = (t: Terminal, row: number, col: number) =>
        t.buffer.active.getLine(t.buffer.active.baseY + row)?.getCell(col)?.getChars() ?? null;

      // 1. Explicit initial whitespace-only fields (ASCII spaces / NBSP) are never empty.
      await writeXterm(term, "\x1b[2J\x1b[H›   \r\n? for shortcuts\x1b[1;5H");
      expect([cellChars(term, 0, 2), cellChars(term, 0, 3), cellChars(term, 0, 4)]).toEqual([
        " ",
        " ",
        "",
      ]);
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");

      await writeXterm(term, `\x1b[2J\x1b[H› ${nbsp}\r\n? for shortcuts\x1b[1;4H`);
      expect([cellChars(term, 0, 2), cellChars(term, 0, 3)]).toEqual([nbsp, ""]);
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // 2. Markdown hard-break trailing ASCII spaces & trailing NBSP vs unused cells before hard newline.
      await writeXterm(term, "\x1b[2J\x1b[H› Line one  \r\n  Line two\r\n? for shortcuts\x1b[2;11H");
      expect([
        cellChars(term, 0, 9),
        cellChars(term, 0, 10),
        cellChars(term, 0, 11),
        cellChars(term, 0, 12),
      ]).toEqual(["e", " ", " ", ""]);
      expect(inspectWith(term, { expectedText: "Line one  \nLine two" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "Line one\nLine two" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(term, "\x1b[2J\x1b[H› Line one\r\n  Line two\r\n? for shortcuts\x1b[2;11H");
      expect(inspectWith(term, { expectedText: "Line one\nLine two" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "Line one  \nLine two" }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(inspectWith(term, { expectedText: `Line one${nbsp}\nLine two` }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(
        term,
        `\x1b[2J\x1b[H› Line one${nbsp}\r\n  Line two\r\n? for shortcuts\x1b[2;11H`,
      );
      expect(inspectWith(term, { expectedText: `Line one${nbsp}\nLine two` }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "Line one\nLine two" }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(inspectWith(term, { expectedText: "Line one  \nLine two" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      // 3. Authored spaces-only interior hard row vs provider-indent-only blank hard row + leading continuation indent.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› First\r\n    \r\n  Third\r\n? for shortcuts\x1b[3;8H",
      );
      expect(inspectWith(term, { expectedText: "First\n  \nThird" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "First\n\nThird" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(term, "\x1b[2J\x1b[H› First\r\n  \r\n  Third\r\n? for shortcuts\x1b[3;8H");
      expect(inspectWith(term, { expectedText: "First\n\nThird" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "First\n  \nThird" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(term, "\x1b[2J\x1b[H› First\r\n    Second\r\n? for shortcuts\x1b[2;11H");
      expect(inspectWith(term, { expectedText: "First\n  Second" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(term, { expectedText: "First\nSecond" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      // 4. Genuine soft-wrap explicit spaces vs shifted wrap + wide-glyph auto-wrap padding.
      const softBase = "A".repeat(32);
      const softWithSpaces = `${softBase}  blue\nKeep punctuation`;
      const softNoSpaces = `${softBase}blue\nKeep punctuation`;
      await writeXterm(
        termSoft,
        `\x1b[2J\x1b[H› ${softBase}  blue\r\n  Keep punctuation\r\n? for shortcuts\x1b[3;19H`,
      );
      expect(termSoft.buffer.active.getLine(1)?.isWrapped).toBe(true);
      expect(inspectWith(termSoft, { expectedText: softWithSpaces }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(termSoft, { expectedText: softNoSpaces }).fieldMatch).toBe(
        "foreign_occupied",
      );

      await writeXterm(termWide, "\x1b[2J\x1b[H› abcdefg漢\r\n  next\r\n? for shortcuts\x1b[3;7H");
      expect(termWide.buffer.active.getLine(1)?.isWrapped).toBe(true);
      expect(cellChars(termWide, 0, 9)).toBe("");
      expect(inspectWith(termWide, { expectedText: "abcdefg漢\nnext" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith(termWide, { expectedText: "abcdefg 漢\nnext" }).fieldMatch).toBe(
        "foreign_occupied",
      );

      // 5. Boxed painted right-border padding: unambiguous non-trailing-space lines pass; trailing/blank
      //    expected spaces with no witness hold as unverified; changed body holds as foreign_occupied.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H╭──────────────────────────╮\r\n│ › First boxed line       │\r\n│                          │\r\n│   Third boxed line       │\r\n╰──────────────────────────╯\r\n? for shortcuts\x1b[4;21H",
      );
      expect(
        inspectWith(term, { expectedText: "First boxed line\n\nThird boxed line" }).fieldMatch,
      ).toBe("exact_expected");
      expect(
        inspectWith(term, { expectedText: "First boxEd line\n\nThird boxed line" }).fieldMatch,
      ).toBe("foreign_occupied");
      expect(
        inspectWith(term, { expectedText: "First boxed line  \n\nThird boxed line" }).fieldMatch,
      ).toBe("unverified");
      expect(
        inspectWith(term, { expectedText: "First boxed line\n  \nThird boxed line" }).fieldMatch,
      ).toBe("unverified");

      // 6. Concealed SGR-8 cells inside the live editable body hold as unverified.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› Line one\x1b[8mEXTRA\x1b[0m\r\n? for shortcuts\x1b[1;16H",
      );
      expect(inspectWith(term, { expectedText: "Line one" }).fieldMatch).toBe("unverified");

      // 7. Placeholder & mixed-style ghost ownership proof at Home:
      //    - Unstyled normal-foreground recalled text matching placeholder wording is foreign_occupied
      //      for write proof (while legacy 1-arg descriptive kind remains empty).
      //    - Uniform SGR-dim or palette-8 placeholder at Home remains empty.
      //    - Mixed SGR-dim prefix followed by default-foreground tail (same row or wrapped) holds
      //      both before Write 1 and after own payload before Write 2.
      for (const phrase of ["Ask Claude to review this note", "Type a message…"]) {
        await writeXterm(term, `\x1b[2J\x1b[H› ${phrase}\x1b[0m\r\n? for shortcuts\x1b[1;3H`);
        expect(inspectWith(term, { expectedText: null }).fieldMatch, `${phrase} unstyled`).toBe(
          "foreign_occupied",
        );
        expect(inspectOpaqueAgentComposerDetail(term).kind, `${phrase} legacy kind`).toBe("empty");
      }

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mAsk Claude to review this note\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[90mType a message…\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mReview the release notes\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mReview \x1b[0mthe release notes\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // Mixed dim + unmuted tail after matching own payload must NOT certify exact_expected.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› Danish\x1b[2m hint \x1b[0mforeign tail\r\n? for shortcuts\x1b[1;9H",
      );
      expect(inspectWith(term, { expectedText: "Danish" }).fieldMatch).toBe("foreign_occupied");

      // Genuine uniform dim inline ghost after matching own payload stays exact_expected.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› Danish\x1b[2m document style\x1b[0m\r\n? for shortcuts\x1b[1;9H",
      );
      expect(inspectWith(term, { expectedText: "Danish" }).fieldMatch).toBe("exact_expected");

      // Boxed uniform dim placeholder stays empty; boxed mixed dim + unmuted tail holds.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H╭──────────────────────────╮\r\n│ › \x1b[2mAsk Codex\x1b[0m              │\r\n╰──────────────────────────╯\r\n? for shortcuts\x1b[2;5H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("empty");

      await writeXterm(
        term,
        "\x1b[2J\x1b[H╭──────────────────────────╮\r\n│ › \x1b[2mReview \x1b[0mnotes           │\r\n╰──────────────────────────╯\r\n? for shortcuts\x1b[2;5H",
      );
      expect(inspectWith(term, { expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // Soft-wrapped mixed dim prefix on row 0 + unmuted tail on wrapped row 1 holds.
      await writeXterm(
        termSoft,
        `\x1b[2J\x1b[H› \x1b[2m${"A".repeat(34)}\x1b[0mvisible tail\r\n? for shortcuts\x1b[1;3H`,
      );
      expect(termSoft.buffer.active.getLine(1)?.isWrapped).toBe(true);
      expect(inspectWith(termSoft, { expectedText: null }).fieldMatch).toBe("foreign_occupied");
    } finally {
      term.dispose();
      termWide.dispose();
      termSoft.dispose();
    }
  });

  it("rejects generic shell prompts, keeps field extent independent of expectedText, and corroborates right box borders by column (P12 A/B/C)", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 18 });
    try {
      const inspectWith = (
        options: { expectedText?: string | null; allowFreeTextQuestionField?: boolean },
      ) => {
        const snap = captureXtermLiveBottomScreen(term);
        const prepared = prepareLiveScreenAnalysis(snap);
        return inspectOpaqueAgentComposerDetail(term, prepared, options);
      };

      // 1. Finding A: Generic shell prompts never certify an agent editor, even with stale agent role.
      for (const shellPrompt of [
        "C:\\Demo>",
        "C:\\Demo> ",
        "PS C:\\Demo>",
        "PS C:\\Demo> ",
        "/workspace>",
        "public@fixture:/demo$",
        "public@fixture:/demo$ ",
      ]) {
        await writeXterm(term, `\x1b[2J\x1b[H${shellPrompt}`);
        expect(inspectWith({ expectedText: null }), shellPrompt).toEqual({
          kind: "unknown",
          isPicker: false,
          fieldMatch: "unverified",
        });
      }

      // 2. Finding B: Field extent is strictly payload-independent — expectedText length cannot
      //    truncate unnumbered ordinary continuation rows or blank-separated prose after a numbered head.
      for (const extra of [["French notes"], ["2. French notes"], ["", "French notes"]]) {
        const allLines = ["1. Danish notes", ...extra];
        const body = `› ${allLines[0]}${allLines.slice(1).map((l) => `\r\n  ${l}`).join("")}`;
        await writeXterm(term, `\x1b[2J\x1b[H${body}\r\n? for shortcuts\x1b[1;18H`);
        expect(
          inspectWith({ expectedText: "1. Danish notes" }).fieldMatch,
          `short expected vs ${JSON.stringify(extra)}`,
        ).toBe("foreign_occupied");
        expect(
          inspectWith({ expectedText: allLines.join("\n") }).fieldMatch,
          `full expected vs ${JSON.stringify(extra)}`,
        ).toBe("exact_expected");
      }

      // 3. Finding C: Only a column-corroborated closed box strips its outer right border; literal
      //    trailing `│` in left-only, accent, unboxed, or inside a closed box is always preserved.
      const width = 42;
      const edge = width - 1;
      const top = `╭${"─".repeat(width - 2)}╮`;
      const bottom = `╰${"─".repeat(width - 2)}╯`;
      for (const frame of ["closed", "left", "accent", "unboxed"] as const) {
        const paintFrame = async (field: string) => {
          let row = (frame === "unboxed" ? "› " : "│ › ") + field;
          if (frame === "closed") row = row.padEnd(edge, " ") + "│";
          const framed = frame === "closed" || frame === "left";
          const out = `${framed ? `${top}\r\n` : ""}${row}\r\n${framed ? `${bottom}\r\n` : ""}? for shortcuts`;
          const cy = framed ? 2 : 1;
          const cx = (frame === "unboxed" ? 2 : 4) + field.length + 1;
          await writeXterm(term, `\x1b[2J\x1b[H${out}\x1b[${cy};${cx}H`);
        };

        await paintFrame("Danish notes│");
        expect(inspectWith({ expectedText: "Danish notes" }).fieldMatch, `${frame} extra-bar`).toBe(
          "foreign_occupied",
        );
        expect(inspectWith({ expectedText: "Danish notes│" }).fieldMatch, `${frame} own-bar`).toBe(
          "exact_expected",
        );

        await paintFrame("Danish notes");
        expect(inspectWith({ expectedText: "Danish notes" }).fieldMatch, `${frame} exact`).toBe(
          "exact_expected",
        );
      }

      // Multi-row left-only box where row 2 places a literal `│` at the corner column (41) while
      // row 1 has no right border: frame is not closed, so row 2's literal `│` stays literal.
      const paddedLine2 = "x".repeat(edge - 4) + "│";
      await writeXterm(
        term,
        `\x1b[2J\x1b[H${top}\r\n│ › short\r\n│   ${paddedLine2}\r\n${bottom}\r\n? for shortcuts\x1b[3;${edge + 2}H`,
      );
      expect(inspectWith({ expectedText: `short\n${"x".repeat(edge - 4)}` }).fieldMatch).toBe(
        "foreign_occupied",
      );
      expect(inspectWith({ expectedText: `short\n${paddedLine2}` }).fieldMatch).toBe(
        "exact_expected",
      );
    } finally {
      term.dispose();
    }
  });

  it("supports visible tall closed box frames, alternate-buffer passive status anchors, verified editable body capture, and Codex echo observation (P13 Roots A, C, G, H)", async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 24, cols: 80 });
    const inspectWith = (opts: {
      expectedText?: string | null;
      captureEditableBody?: boolean;
    }) => {
      const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(term));
      return inspectOpaqueAgentComposerDetail(term, prepared, opts);
    };

    try {
      // 1. Root C: Completely visible aligned closed box with 8 context rows above the editor
      //    (beyond old fixed walk limit 8) strips outer right border, whereas misaligned border does not.
      const width = 50;
      const edge = width - 1;
      const top = `╭${"─".repeat(width - 2)}╮`;
      const bottom = `╰${"─".repeat(width - 2)}╯`;
      const contextRows = Array.from({ length: 8 }, (_, idx) =>
        `│ Context item ${idx + 1}`.padEnd(edge, " ") + "│",
      );
      const emptyPromptRow = "│ › ".padEnd(edge, " ") + "│";
      await writeXterm(
        term,
        `\x1b[2J\x1b[H${top}\r\n${contextRows.join("\r\n")}\r\n${emptyPromptRow}\r\n${bottom}\r\n? for shortcuts\x1b[10;5H`,
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("empty");

      const typedRow = "│ › Public wording for current editor".padEnd(edge, " ") + "│";
      await writeXterm(
        term,
        `\x1b[2J\x1b[H${top}\r\n${contextRows.join("\r\n")}\r\n${typedRow}\r\n${bottom}\r\n? for shortcuts\x1b[10;38H`,
      );
      expect(inspectWith({ expectedText: "Public wording for current editor" }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "Public wording for current editor",
        caretOffset: "Public wording for current editor".length,
      });

      const misalignedRow = "│ › Public wording".padEnd(edge - 2, " ") + "│";
      await writeXterm(
        term,
        `\x1b[2J\x1b[H${top}\r\n${contextRows.join("\r\n")}\r\n${misalignedRow}\r\n${bottom}\r\n? for shortcuts\x1b[10;19H`,
      );
      expect(inspectWith({ expectedText: "Public wording" }).fieldMatch).toBe("foreign_occupied");

      // 2. Root G & H: Compact alternate-buffer Codex screen anchored only by passive status bar
      //    (including cursor-moved unused cell at x=1) and hard-rendered status continuation;
      //    bare unanchored alternate-buffer prompt remains unverified.
      await writeXterm(
        term,
        "\x1b[?1049h\x1b[2J\x1b[H›\x1b[1;3HReview the public locale notes.\r\n  fixture · 100% left · C:\\Demo\\w\x1b[1;34H",
      );
      expect(inspectWith({ expectedText: "Review the public locale notes." }).fieldMatch).toBe(
        "exact_expected",
      );
      expect(inspectWith({ expectedText: "Review the public locale notes. Extra" }).isPartialExpectedPrefix).toBe(
        true,
      );
      expect(
        Boolean(inspectWith({ expectedText: "Unrelated prompt" }).isPartialExpectedPrefix),
      ).toBe(false);

      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \r\n  gpt-5.4 high · 100% left · C:\\Demo\\\r\n  fixture\\worktree\x1b[1;3H",
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("empty");

      await writeXterm(term, "\x1b[2J\x1b[H› \x1b[1;3H");
      expect(inspectWith({ expectedText: null })).toEqual({
        kind: "unknown",
        isPicker: false,
        fieldMatch: "unverified",
      });
      await writeXterm(term, "\x1b[?1049l");

      // 3. Root A: captureEditableBody returns exact editable text and caretOffset across empty,
      //    placeholder, mid-line caret, and literal prompt/rail characters.
      await writeXterm(
        term,
        "\x1b[2J\x1b[H› \x1b[2mAsk Codex anything\x1b[0m\r\n? for shortcuts\x1b[1;3H",
      );
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "",
        caretOffset: 0,
      });

      await writeXterm(term, "\x1b[2J\x1b[H› hello › world│\r\n? for shortcuts\x1b[1;8H");
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "hello › world│",
        caretOffset: 5,
      });

      // 4. Root H: waitForObservedCodexPayloadEcho resolves immediately, on late chunk, after
      //    partial prefix completion, aborts immediately on foreign text, and rejects on timeout.
      await writeXterm(term, "\x1b[2J\x1b[H› Review notes\r\n? for shortcuts\x1b[1;15H");
      await expect(
        waitForObservedCodexPayloadEcho(
          term,
          () =>
            inspectWith({ expectedText: "Review notes" }).fieldMatch === "exact_expected"
              ? { state: "ready" }
              : { state: "wait" },
          300,
        ),
      ).resolves.toBeUndefined();

      await writeXterm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      setTimeout(() => {
        void writeXterm(term, "\x1b[2J\x1b[H› Review\r\n? for shortcuts\x1b[1;9H").then(() =>
          writeXterm(term, "\x1b[2J\x1b[H› Review notes\r\n? for shortcuts\x1b[1;15H"),
        );
      }, 20);
      await expect(
        waitForObservedCodexPayloadEcho(
          term,
          () => {
            const detail = inspectWith({ expectedText: "Review notes" });
            if (detail.fieldMatch === "exact_expected") return { state: "ready" };
            if (detail.fieldMatch === "foreign_occupied" && !detail.isPartialExpectedPrefix) {
              return { state: "abort", reason: "foreign text" };
            }
            return { state: "wait" };
          },
          500,
        ),
      ).resolves.toBeUndefined();

      await writeXterm(term, "\x1b[2J\x1b[H› Foreign text\r\n? for shortcuts\x1b[1;15H");
      await expect(
        waitForObservedCodexPayloadEcho(
          term,
          () => {
            const detail = inspectWith({ expectedText: "Review notes" });
            if (detail.fieldMatch === "foreign_occupied" && !detail.isPartialExpectedPrefix) {
              return { state: "abort", reason: "foreign text" };
            }
            return { state: "wait" };
          },
          500,
        ),
      ).rejects.toThrow(/foreign text/);

      await writeXterm(term, "\x1b[2J\x1b[H› \r\n? for shortcuts\x1b[1;3H");
      await expect(
        waitForObservedCodexPayloadEcho(term, () => ({ state: "wait" }), 60),
      ).rejects.toThrow(/Timed out waiting for Codex/);
    } finally {
      term.dispose();
    }
  });

  it("preserves closed-box pre-caret spaces, detects unboxed whitespace-only continuations, and enforces exact caret row/column bounds (P14 Causes A, B, E)", async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 18 });
    const inspectWith = (opts?: {
      expectedText?: string | null;
      captureEditableBody?: boolean;
    }) => {
      const prepared = prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(term));
      return opts === undefined
        ? inspectOpaqueAgentComposerDetail(term, prepared)
        : inspectOpaqueAgentComposerDetail(term, prepared, opts);
    };

    try {
      const edge = 45;
      const top = `╭${"─".repeat(edge - 1)}╮`;
      const bottom = `╰${"─".repeat(edge - 1)}╯`;
      const paintBox = async (body: string, caretCol0: number, caretRow0 = 1, extraDisplayCols = 0) => {
        const row = `│ › ${body}`.padEnd(edge - extraDisplayCols, " ") + "│";
        await writeXterm(
          term,
          `\x1b[2J\x1b[H${top}\r\n${row}\r\n${bottom}\r\n? for shortcuts\x1b[${caretRow0 + 1};${caretCol0 + 1}H`,
        );
      };

      // 1. Cause A: Pre-caret spaces in closed boxes (ASCII, Unicode, CJK, whitespace-only, mid-caret)
      //    are positively preserved without guessing post-caret padding as authored text.
      await paintBox("A  ", 4 + 3);
      const trailAscii = inspectWith({ captureEditableBody: true });
      expect(trailAscii.fieldMatch).toBe("foreign_occupied");
      expect(trailAscii.verifiedEditableBody).toEqual({ text: "A  ", caretOffset: 3 });

      await paintBox("Café  ", 4 + 6);
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "Café  ",
        caretOffset: 6,
      });

      await paintBox("漢  ", 4 + 4, 1, 1); // 2-col wide glyph + 2 spaces -> UTF-16 length 3, right border aligned at col 45
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "漢  ",
        caretOffset: 3,
      });

      await paintBox(" ", 4 + 1);
      const boxedLeadingSpace = inspectWith({ captureEditableBody: true });
      expect(boxedLeadingSpace.kind).toBe("empty");
      expect(boxedLeadingSpace.fieldMatch).toBe("foreign_occupied");
      expect(boxedLeadingSpace.verifiedEditableBody).toEqual({ text: " ", caretOffset: 1 });

      await paintBox("  ", 4 + 2);
      const boxedTwoSpaces = inspectWith({ captureEditableBody: true });
      expect(boxedTwoSpaces.fieldMatch).toBe("foreign_occupied");
      expect(boxedTwoSpaces.verifiedEditableBody).toEqual({ text: "  ", caretOffset: 2 });

      // Caret left of post-caret padding does NOT fabricate trailing spaces from box filler.
      await paintBox("Hello", 4 + 5);
      expect(inspectWith({ captureEditableBody: true }).verifiedEditableBody).toEqual({
        text: "Hello",
        caretOffset: 5,
      });

      // Truly empty closed box stays empty.
      await paintBox("", 4);
      expect(inspectWith({ expectedText: null, captureEditableBody: true })).toMatchObject({
        kind: "empty",
        fieldMatch: "empty",
        verifiedEditableBody: { text: "", caretOffset: 0 },
      });

      // 2. Cause E: Caret outside verified row/column bounds (left rail, prompt glyph, right rail,
      //    past right rail from natural whole-row write, top rail, bottom rail, below box) stays unverified.
      const expected = "Public wording";
      for (const [label, cy, cx] of [
        ["left-rail", 1, 0],
        ["prompt-glyph", 1, 2],
        ["right-rail", 1, edge],
        ["past-right-rail", 1, edge + 1],
        ["top-rail", 0, 4 + expected.length],
        ["bottom-rail", 2, 4 + expected.length],
        ["below-box", 3, 4 + expected.length],
      ] as const) {
        await paintBox(expected, cx, cy);
        expect(inspectWith({ expectedText: expected }).fieldMatch, label).toBe("unverified");
      }

      // Natural whole-row repaint without cursor-reposition leaves cursorX at edge + 1 -> unverified.
      await paintBox("", 4, 1);
      await writeXterm(term, `\x1b[2;1H${`│ › ${expected}`.padEnd(edge, " ")}│`);
      expect(term.buffer.active.cursorX).toBe(edge + 1);
      expect(inspectWith({ expectedText: expected }).fieldMatch).toBe("unverified");

      // Once repositioned inside [4, edge), exact_expected is certified.
      await writeXterm(term, `\x1b[2;${4 + expected.length + 1}H`);
      expect(inspectWith({ expectedText: expected }).fieldMatch).toBe("exact_expected");

      // Multiline closed box rejects caret in continuation left margin/rail and accepts inside body.
      await writeXterm(
        term,
        `\x1b[2J\x1b[H${top}\r\n${"│ › Line one".padEnd(edge, " ")}│\r\n${"│   Line two".padEnd(edge, " ")}│\r\n${bottom}\r\n? for shortcuts\x1b[3;2H`,
      );
      expect(inspectWith({ expectedText: "Line one\nLine two" }).fieldMatch).toBe("unverified");
      await writeXterm(term, "\x1b[3;13H");
      expect(inspectWith({ expectedText: "Line one\nLine two" }).fieldMatch).toBe("exact_expected");

      // 3. Cause B: Unboxed blank first row + explicit authored whitespace on second row is occupied
      //    for generated sends (`foreign_occupied`) while remaining `kind: "empty"` for physical Enter,
      //    whereas genuine blank rows and full-width styled background padding stay `"empty"`.
      const footer = ["", "  gpt-5.4 high · 100% left · C:\\Demo\\", "  fixture\\worktree", "? for shortcuts"];
      await writeXterm(term, `\x1b[2J\x1b[H${["› ", "    ", ...footer].join("\r\n")}\x1b[1;3H`);
      const wsOccupied = inspectWith({ expectedText: null, captureEditableBody: true });
      expect(wsOccupied.kind).toBe("empty");
      expect(wsOccupied.fieldMatch).toBe("foreign_occupied");
      expect(wsOccupied.verifiedEditableBody).toEqual({ text: "\n  ", caretOffset: 0 });
      expect(inspectWith().kind).toBe("empty");

      // Genuine empty prompt stays empty.
      await writeXterm(term, `\x1b[2J\x1b[H${["› ", ...footer].join("\r\n")}\x1b[1;3H`);
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("empty");

      // Full-width styled background padding row beneath an empty prompt stays empty.
      await writeXterm(
        term,
        `\x1b[2J\x1b[H› \r\n\x1b[48;5;236m${" ".repeat(100)}\x1b[0m\r\n? for shortcuts\x1b[1;3H`,
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("empty");

      // Framed model/path draft matches full text and rejects head-only match at head AND end carets.
      const rule = "─".repeat(55);
      const framedLines = [
        rule,
        "› First public row",
        "  gpt-5.4 high · 100% left · C:\\Demo\\",
        "  fixture\\worktree",
        rule,
        "? for shortcuts",
      ];
      const fullText = "First public row\ngpt-5.4 high · 100% left · C:\\Demo\\\nfixture\\worktree";
      for (const [cy, cx] of [
        [2, 3],
        [4, 19],
      ] as const) {
        await writeXterm(term, `\x1b[2J\x1b[H${framedLines.join("\r\n")}\x1b[${cy};${cx}H`);
        expect(inspectWith({ expectedText: fullText }).fieldMatch).toBe("exact_expected");
        expect(inspectWith({ expectedText: "First public row" }).fieldMatch).toBe("foreign_occupied");
      }
    } finally {
      term.dispose();
    }
  });

  it("handles ConPTY-wrapped footers, right-hand context labels, and boxed quotes/cue prose (P15 R12-01/02/04/05)", async () => {
    const term = new Terminal({ cols: 80, rows: 12, allowProposedApi: true });
    const inspectWith = (opts?: { expectedText?: string | null; captureEditableBody?: boolean }) =>
      inspectOpaqueAgentComposerDetail(
        term,
        prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(term)),
        opts,
      );

    try {
      // R12-01: Full-width passive status row soft-wrapping directly into a shortcuts/warning footer.
      const statusRow = "  gpt-5.4 high · 100% left · C:\\Demo\\worktree".padEnd(80, " ");
      const wrappedFooter = "← for agents · ? for shortcuts   ⚠ 1 warning · F2 to view";
      await writeXterm(term, `\x1b[2J\x1b[H› \r\n\r\n${statusRow}${wrappedFooter}\x1b[1;3H`);
      expect(term.buffer.active.getLine(3)?.isWrapped).toBe(true);
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("empty");

      // R12-02: Right-hand aligned context-status labels (ordinary, Unicode, path, punctuation,
      // and >6-word display labels) across detached compact/hard/soft external layouts stay empty,
      // while adjacent or uncorroborated context-shaped rows and real drafts stay occupied.
      const labels = [
        "public pane",
        "public design notes",
        "OTerm @ Home",
        "Sales & Support",
        "Public notes for the North Star launch",
        "Café Notes",
        "C:\\Demo",
      ];
      for (const label of labels) {
        const ctxRow = `${"  100% context left".padEnd(80 - label.length, " ")}${label}`;
        await writeXterm(term, `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}\r\n\r\n  ? for shortcuts\x1b[1;3H`);
        expect(inspectWith({ expectedText: null }).fieldMatch, `compact:${label}`).toBe("empty");

        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}\r\n  Public workflow details\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(inspectWith({ expectedText: null }).fieldMatch, `hard:${label}`).toBe("empty");

        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}  Public workflow details\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(term.buffer.active.getLine(3)?.isWrapped, `soft-wrapped:${label}`).toBe(true);
        expect(inspectWith({ expectedText: null }).fieldMatch, `soft:${label}`).toBe("empty");

        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \x1b[2mAsk about public wording\x1b[0m\r\n  An authored continuation\r\n${ctxRow}\r\n  Public workflow details\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(inspectWith({ expectedText: null }).fieldMatch, `real-draft:${label}`).toBe(
          "foreign_occupied",
        );
      }

      // Negative controls:
      // 1) Adjacent authored context-shaped row directly beneath empty prompt head + blank + shortcuts.
      await writeXterm(
        term,
        `\x1b[2J\x1b[H› \r\n  100% context left           Review public notes\r\n\r\n? for shortcuts\x1b[1;3H`,
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // 2) Adjacent or detached context-shaped row with no lower shortcuts footer.
      await writeXterm(
        term,
        `\x1b[2J\x1b[H› \r\n  100% context left          public design notes\x1b[1;3H`,
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("foreign_occupied");
      await writeXterm(
        term,
        `\x1b[2J\x1b[H› \r\n\r\n  100% context left          public design notes\x1b[1;3H`,
      );
      expect(inspectWith({ expectedText: null }).fieldMatch).toBe("foreign_occupied");

      // R12-04 & R12-05: Closed boxed multiline editor with interior blockquotes, quoted selectors,
      // and picker/submit cue prose retains the full field at both head and tail carets.
      const edge = 60;
      const top = `╭${"─".repeat(edge - 1)}╮`;
      const bottom = `╰${"─".repeat(edge - 1)}╯`;
      const boxedRows = [
        top,
        `${"│ › Draft heading".padEnd(edge, " ")}│`,
        `${"│   > Quoted markdown line".padEnd(edge, " ")}│`,
        `${"│   › Quoted selector line".padEnd(edge, " ")}│`,
        `${"│   Enter to submit".padEnd(edge, " ")}│`,
        `${"│   Question 1/1".padEnd(edge, " ")}│`,
        bottom,
        "? for shortcuts",
      ];
      const expectedBoxed =
        "Draft heading\n> Quoted markdown line\n› Quoted selector line\nEnter to submit\nQuestion 1/1";
      for (const [cy, cx] of [
        [2, 5],
        [6, 17],
      ] as const) {
        await writeXterm(term, `\x1b[2J\x1b[H${boxedRows.join("\r\n")}\x1b[${cy};${cx}H`);
        expect(inspectWith({ expectedText: expectedBoxed }).fieldMatch).toBe("exact_expected");
        expect(inspectWith({ expectedText: "Draft heading" }).fieldMatch).toBe("foreign_occupied");
      }
    } finally {
      term.dispose();
    }
  });

  it("handles wide 238/261/1,000-col external footers/context labels and erased-blank acknowledged drafts (P16 R13-01/02/03)", async () => {
    const alignTwo = (cols: number, left: string, right: string) =>
      `${left}${" ".repeat(Math.max(2, cols - left.length - right.length))}${right}`;

    // R13-02 & R13-03 across wide xterm panes including the 1,000-col capture cap.
    for (const cols of [238, 261, 1000] as const) {
      const term = new Terminal({ cols, rows: 10, allowProposedApi: true });
      const inspectWith = (opts?: {
        expectedText?: string | null;
        acknowledgedDraftLines?: readonly string[] | null;
      }) =>
        inspectOpaqueAgentComposerDetail(
          term,
          prepareLiveScreenAnalysis(
            captureXtermLiveBottomScreen(term),
            opts?.acknowledgedDraftLines
              ? { acknowledgedDraftLines: opts.acknowledgedDraftLines }
              : undefined,
          ),
          opts ? { expectedText: opts.expectedText } : undefined,
        );
      try {
        // R13-02: Wrapped full-width passive status + wide right-aligned shortcut/warning footer.
        const statusRow = "  gpt-5.4 high · 100% left · C:\\Demo\\worktree".padEnd(cols, " ");
        const wideFooter = alignTwo(
          cols,
          "← for agents · ? for shortcuts",
          "⚠ 1 warning · F2 to view",
        );
        await writeXterm(term, `\x1b[2J\x1b[H› \r\n\r\n${statusRow}${wideFooter}\x1b[1;3H`);
        expect(term.buffer.active.getLine(3)?.isWrapped, `wrapped:${cols}`).toBe(true);
        expect(inspectWith({ expectedText: null }).fieldMatch, `wide-footer:${cols}`).toBe("empty");

        // R13-03: Detached right-aligned Unicode context label across compact/hard/soft layouts.
        const ctxRow = alignTwo(cols, "  100% context left", "Café Notes");
        await writeXterm(term, `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}\r\n\r\n  ? for shortcuts\x1b[1;3H`);
        expect(inspectWith({ expectedText: null }).fieldMatch, `compact:${cols}`).toBe("empty");

        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}\r\n  Public workflow details\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(inspectWith({ expectedText: null }).fieldMatch, `hard:${cols}`).toBe("empty");

        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n\r\n${ctxRow}  Public workflow details\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(term.buffer.active.getLine(3)?.isWrapped, `soft-wrap:${cols}`).toBe(true);
        expect(inspectWith({ expectedText: null }).fieldMatch, `soft:${cols}`).toBe("empty");

        // Opposite control: adjacent authored context-shaped row directly under `› ` stays occupied.
        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n${ctxRow}\r\n\r\n  ? for shortcuts\x1b[1;3H`,
        );
        expect(inspectWith({ expectedText: null }).fieldMatch, `adjacent:${cols}`).toBe(
          "foreign_occupied",
        );
      } finally {
        term.dispose();
      }
    }

    // R13-01: Visually erased blank interior row AND explicit 2-space margin both match exact
    // acknowledged draft lines after reversible edits on row 0.
    const term = new Terminal({ cols: 100, rows: 10, allowProposedApi: true });
    try {
      const ctxLiteral = `100% context left${" ".repeat(11)}Review public notes`;
      for (const [label, blankRow] of [
        ["erased-blank", ""],
        ["two-space-margin", "  "],
      ] as const) {
        await writeXterm(
          term,
          `\x1b[2J\x1b[H› \r\n${blankRow}\r\n  ${ctxLiteral}\r\n\r\n? for shortcuts\x1b[1;3H`,
        );
        const detail = inspectOpaqueAgentComposerDetail(
          term,
          prepareLiveScreenAnalysis(captureXtermLiveBottomScreen(term), {
            acknowledgedDraftLines: ["", "", ctxLiteral],
          }),
          { expectedText: null },
        );
        expect(detail.fieldMatch, label).toBe("foreign_occupied");
        expect(detail.kind, label).toBe("prompt");
      }
    } finally {
      term.dispose();
    }
  });
});
