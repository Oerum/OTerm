import { describe, expect, it } from "vitest";
import {
  applyHorizontalLineEdit,
  applyTerminalInputDraft,
  forEachTerminalInputToken,
  getTerminalSubmitBoundaries,
  isRecordableCommand,
  normalizeSubmittedCommand,
  type TerminalInputToken,
} from "./terminalInputDraft";

describe("normalizeSubmittedCommand", () => {
  it("finds every real Enter while preserving quoted, modified and trailing input", () => {
    const first = "one\r\n";
    const second = "\x1b[200~two\rthree\x1b[201~\x1b\rfour\r";
    const third = "\x1b]title\rinside\x07five\r";
    const input = first + second + third + "six";
    expect(getTerminalSubmitBoundaries(input)).toEqual([
      first.length, first.length + second.length, first.length + second.length + third.length,
    ]);
    expect(getTerminalSubmitBoundaries("\n\x1b\r\x1b[200~one\rtwo\x1b[201~")).toEqual([]);
  });

  it("strips ANSI and control chars from tab-completed input", () => {
    const raw = "\x1b[?25lcd cleanQuote\\CleanQuoteCore\\\r";
    expect(normalizeSubmittedCommand(raw)).toBe("cd cleanQuote\\CleanQuoteCore\\");
  });

  it("keeps plain cd commands", () => {
    expect(normalizeSubmittedCommand("cd desktop\r\n")).toBe("cd desktop");
  });
});

describe("isRecordableCommand", () => {
  it("rejects empty and overlong commands", () => {
    expect(isRecordableCommand("")).toBe(false);
    expect(isRecordableCommand("cd")).toBe(true);
    expect(isRecordableCommand("x".repeat(201))).toBe(false);
  });
});

describe("applyTerminalInputDraft", () => {
  it("moves and erases ordinary Codex graphemes while retaining scalar shell and Thai-mark Backspace", () => {
    const codex = (value: string, key: string) => applyTerminalInputDraft(value, key, undefined, undefined, true);
    for (const grapheme of ["é", "e\u0301", "👩‍💻", "\u0600a"]) {
      expect(codex(`A${grapheme}`, "\x7f")).toBe("A");
      expect(codex(`${grapheme}Z`, "\x1b[H\x1b[3~")).toBe("Z");
      expect(codex(`${grapheme}Z`, "\x1b[H\x1b[Cx")).toBe(`${grapheme}xZ`);
    }
    expect(codex("ก\u0e31", "\x7f")).toBe("ก");
    expect(applyTerminalInputDraft("ก\u0e31", "\x7f")).toBe("ก");
    expect(applyTerminalInputDraft("e\u0301", "\x7f")).toBe("e");
    expect(codex("abc", "\x7f")).toBe("ab");
  });

  it("deletes the previous word on Ctrl+W", () => {
    expect(applyTerminalInputDraft("npm run build", "\x17")).toBe("npm run ");
  });

  it("still deletes a single character on backspace", () => {
    expect(applyTerminalInputDraft("abc", "\x7f")).toBe("ab");
  });

  it("tracks cursor position for mid-line edits, no-op boundary deletes, bracketed paste, and explicit erasure (R2-02 & P4 editor)", () => {
    // Cursor navigation sequences preserve live draft
    expect(applyTerminalInputDraft("hello", "\x1b[D")).toBe("hello");
    expect(applyTerminalInputDraft("hello", "\x1b[C\x1b[A\x1b[B\x1b[H\x1b[F\x1b[1;5D")).toBe("hello");
    expect(applyTerminalInputDraft("hello", "\x1bOD\x1bOC")).toBe("hello");

    // Bracketed paste preserves pasted text (including multiline) and keeps blank paste empty
    expect(applyTerminalInputDraft("", "\x1b[200~hello world\x1b[201~")).toBe("hello world");
    expect(applyTerminalInputDraft("fix: ", "\x1b[200~line1\r\nline2\x1b[201~")).toBe("fix: line1 line2");
    expect(applyTerminalInputDraft("", "\x1b[200~   \r\n\t  \x1b[201~").trim()).toBe("");

    // Multiline Alt+Enter preserves non-empty draft without arming empty draft
    expect(applyTerminalInputDraft("hello", "\x1b\r")).toBe("hello ");
    expect(applyTerminalInputDraft("", "\x1b\r")).toBe("");

    // Boundary Delete / Backspace semantics match real Readline
    expect(applyTerminalInputDraft("x", "\x1b[3~")).toBe("x"); // Delete at EOL is a no-op
    expect(applyTerminalInputDraft("x", "\x1b[H\x7f")).toBe("x"); // Home + Backspace is a no-op
    expect(applyTerminalInputDraft("x", "\x1b[D\x7f")).toBe("x"); // Left + Backspace at col 0 is a no-op
    expect(applyTerminalInputDraft("x", "\x1b[H\x1b[3~")).toBe(""); // Home + Delete truly erases x
    expect(applyTerminalInputDraft("ab", "\x1b[D\x1b[3~")).toBe("a"); // Left + Delete removes b
    expect(applyTerminalInputDraft("hello world", "\x1b[H\x1b[3;5~")).toBe(" world"); // Home + Ctrl+Delete removes first word

    // Mid-line insertion avoids false exit / false provider / wrong history
    expect(applyTerminalInputDraft("exi", "\x1b[Ht")).toBe("texi");
    expect(applyTerminalInputDraft("code", "\x1b[Hx")).toBe("xcode");
    expect(applyTerminalInputDraft("ec", "\x1b[Hho")).toBe("hoec");

    // Stateful chunked cursor tracking marks navigation/opacity accurately
    const state = { cursor: 0, navigated: false, opaque: false };
    let draft = "";
    draft = applyTerminalInputDraft(draft, "codex", state);
    expect({ draft, ...state }).toEqual({ draft: "codex", cursor: 5, navigated: false, opaque: false });
    draft = applyTerminalInputDraft(draft, "\x1b[D", state);
    expect({ draft, ...state }).toEqual({ draft: "codex", cursor: 4, navigated: true, opaque: false });
    draft = applyTerminalInputDraft(draft, "\x1b[A", state);
    expect(state.opaque).toBe(true);

    // Explicit erase/cancel controls clear draft accurately
    expect(applyTerminalInputDraft("hello world", "\x1b\x7f")).toBe("hello ");
    expect(applyTerminalInputDraft("hello", "\x15")).toBe("");
    expect(applyTerminalInputDraft("hello", "\x03")).toBe("");
    expect(applyTerminalInputDraft("hello", "\x1b")).toBe("");
  });

  it("moves and deletes on Unicode code-point boundaries for non-BMP characters and combining marks matching Readline (P4 Unicode)", () => {
    const emoji = "\u{1F642}";

    // Backspace and Home+Delete on a single supplementary character leave empty draft (no lone surrogate)
    expect(applyTerminalInputDraft(emoji, "\x7f")).toBe("");
    expect(applyTerminalInputDraft(emoji, "\x1b[H\x1b[3~")).toBe("");
    expect(applyTerminalInputDraft(emoji, "\x1b[H\x04")).toBe("");

    // Left/Right navigation and insertion never split surrogate pairs
    const moveState = { cursor: 0, navigated: false, opaque: false };
    let draft = applyTerminalInputDraft("", `${emoji}x`, moveState);
    draft = applyTerminalInputDraft(draft, "\x1b[D", moveState);
    draft = applyTerminalInputDraft(draft, "\x1b[D", moveState);
    draft = applyTerminalInputDraft(draft, "y", moveState);
    expect(draft).toBe(`y${emoji}x`);
    expect(moveState.cursor).toBe(1);

    const shellState = { cursor: 0, navigated: false, opaque: false };
    let shellDraft = applyTerminalInputDraft("", `echo ${emoji}`, shellState);
    shellDraft = applyTerminalInputDraft(shellDraft, "\x1b[D", shellState);
    shellDraft = applyTerminalInputDraft(shellDraft, "x", shellState);
    expect(shellDraft).toBe(`echo x${emoji}`);
    expect(shellState.cursor).toBe(6);

    // Home + Right steps cleanly across the 2-unit surrogate pair; Ctrl+B / Ctrl+F / word delete stay aligned
    expect(applyTerminalInputDraft(emoji, "\x1b[H\x1b[Cx")).toBe(`${emoji}x`);
    expect(applyTerminalInputDraft(emoji, "\x01\x06x")).toBe(`${emoji}x`);
    expect(applyTerminalInputDraft(`${emoji}x`, "\x02\x02y")).toBe(`y${emoji}x`);
    expect(applyTerminalInputDraft(`a ${emoji}`, "\x17")).toBe("a ");
    expect(applyTerminalInputDraft(`${emoji} b`, "\x1b[H\x1b[3;5~")).toBe(" b");

    // Combining sequences follow real Node Readline code-point semantics
    expect(applyTerminalInputDraft("e\u0301", "\x7f")).toBe("e");
    expect(applyTerminalInputDraft("e\u0301", "\x1b[H\x1b[3~")).toBe("\u0301");
    expect(applyTerminalInputDraft("e\u0301", "\x1b[Dx")).toBe("ex\u0301");
    expect(applyTerminalInputDraft("e\u0301", "\x1b[H\x1b[Cx")).toBe("ex\u0301");
  });

  it("inserts large contiguous Unicode and multiline bracketed-paste runs in the middle with exact cursor and sticky opaque preservation (P5 §3)", () => {
    const baseLeft = "prefix-\u{1F642}-日本語-";
    const baseRight = "-suffix-\u{1F680}";
    const state = { cursor: baseLeft.length, navigated: true, opaque: true };
    const pasteBody = "αβγ\t漢字\u{1F642}e\u0301\r\nsecond-line";
    const next = applyTerminalInputDraft(
      baseLeft + baseRight,
      `\x1b[200~${pasteBody}\x1b[201~`,
      state,
    );
    const expectedInserted = "αβγ\t漢字\u{1F642}e\u0301 second-line";
    expect(next).toBe(baseLeft + expectedInserted + baseRight);
    expect(state).toEqual({
      cursor: baseLeft.length + expectedInserted.length,
      navigated: true,
      opaque: true,
    });

    // Large 64 KiB midpoint paste produces byte-for-byte identical text and exact cursor.
    const prefix = "a".repeat(32_768);
    const suffix = "b".repeat(32_768);
    const largeChunk = "c\u{1F642}d".repeat(16_384);
    const largeState = { cursor: prefix.length, navigated: true, opaque: false };
    const largeResult = applyTerminalInputDraft(prefix + suffix, largeChunk, largeState);
    expect(largeResult).toBe(prefix + largeChunk + suffix);
    expect(largeState.cursor).toBe(prefix.length + largeChunk.length);
  });

  it("marks Readline history-replacement controls (Ctrl+P/N/R/S, Alt+</>/r, Ctrl+Up/Down, undo) opaque and reports exact observer offsets without altering cursor-state shape (P5 §2)", () => {
    for (const seq of [
      "\x10", // Ctrl+P
      "\x0e", // Ctrl+N
      "\x12", // Ctrl+R
      "\x13", // Ctrl+S
      "\x1b<", // Alt+< beginning-of-history
      "\x1b>", // Alt+> end-of-history
      "\x1br", // Alt+r revert-line
      "\x1b[1;5A", // Ctrl+Up
      "\x1b[1;5B", // Ctrl+Down
    ]) {
      const state = { cursor: 5, navigated: false, opaque: false };
      const observed = { lastOpaqueEnd: -1, historyReplaced: false };
      expect(applyTerminalInputDraft("draft", seq, state, observed)).toBe("draft");
      expect(state).toEqual({ cursor: 5, navigated: true, opaque: true });
      expect(observed).toEqual({ lastOpaqueEnd: seq.length, historyReplaced: true });
    }

    // Non-history opaque controls report lastOpaqueEnd with historyReplaced=false, and bracketed-paste tabs do not trigger opaque.
    for (const seq of ["\t", "\x14", "\x18", "\x19", "\x1f"]) {
      const state = { cursor: 5, navigated: false, opaque: false };
      const observed = { lastOpaqueEnd: -1, historyReplaced: false };
      expect(applyTerminalInputDraft("draft", `${seq}tail`, state, observed)).toBe("drafttail");
      expect(state).toEqual({ cursor: 9, navigated: true, opaque: true });
      expect(observed).toEqual({ lastOpaqueEnd: seq.length, historyReplaced: false });
    }

    const pasteState = { cursor: 0, navigated: false, opaque: false };
    const pasteObserved = { lastOpaqueEnd: 99, historyReplaced: true };
    expect(applyTerminalInputDraft("", "\x1b[200~a\tb\x1b[201~", pasteState, pasteObserved)).toBe("a\tb");
    expect(pasteState).toEqual({ cursor: 3, navigated: false, opaque: false });
    expect(pasteObserved).toEqual({ lastOpaqueEnd: -1, historyReplaced: false });
  });

  it("shares one normalized CSI/SS3/paste/Unicode token decoder and horizontal edit primitive (P16 pre-freeze)", () => {
    const tokens: TerminalInputToken[] = [];
    forEachTerminalInputToken(
      "\x1b[I\x1b[A\x1bOA\x1b[1;5A\x1b[D\x1bOD\x02\x1b[H\x1bOH\x01\x1b\r\x1b[200~hi\r\n\t🚀\x1b[201~\x1b]0;title\x07\x7f",
      (token) => {
        tokens.push(token);
      },
    );
    expect(tokens.map((t) => (t.kind === "text" ? `text:${t.text}:${t.inBracketedPaste}` : t.kind === "up" ? `up:${t.modified}` : t.kind === "newline" ? `nl:${t.alt}:${t.inBracketedPaste}` : t.kind))).toEqual([
      "up:false",
      "up:false",
      "up:true",
      "left",
      "left",
      "left",
      "home",
      "home",
      "home",
      "nl:true:false",
      "text:hi:true",
      "nl:false:true",
      "text:\t🚀:true",
      "backspace",
    ]);

    // Horizontal boundary returns false without mutating so 2D multiline callers can cross line breaks.
    const buf = { before: "", after: "🚀b" };
    expect(applyHorizontalLineEdit(buf, "left")).toBe(false);
    expect(applyHorizontalLineEdit(buf, "backspace")).toBe(false);
    expect(applyHorizontalLineEdit(buf, "right")).toBe(true);
    expect(buf).toEqual({ before: "🚀", after: "b" });
    expect(applyHorizontalLineEdit(buf, "delete_forward")).toBe(true);
    expect(buf).toEqual({ before: "🚀", after: "" });
    expect(applyHorizontalLineEdit(buf, "delete_forward")).toBe(false);
  });
});
