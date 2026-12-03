import { describe, expect, it } from "vitest";
import {
  analyzeLiveViewportMenu,
  classifyWrappedExternalComponent,
  expandConPtyWrappedOptions,
  isCertifiedContextStatusWithRightLabel,
  isCertifiedPassiveStatusRow,
  isPassiveStatusBarContinuationLine,
  isStandaloneIdleComposerFooter,
  shouldBreakWrappedExternalFooterRow,
  type StructuralMenuRow,
} from "./agentStructuralMenu";

function makeRows(lines: string[], wrapped: boolean[] = []): StructuralMenuRow[] {
  const out: StructuralMenuRow[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]!;
    const isWrapped = Boolean(wrapped[i]);
    const prev = out[out.length - 1];
    if (isWrapped && prev && prev.endRawIdx === i - 1) {
      prev.text += text;
      prev.endRawIdx = i;
    } else {
      out.push({
        startRawIdx: i,
        endRawIdx: i,
        startsWrapped: isWrapped,
        text,
      });
    }
  }
  return out
    .map((entry) => ({ ...entry, text: entry.text.trimEnd() }))
    .filter((entry) => entry.text.trim().length > 0);
}

const isWorkingStub = (line: string) =>
  /^\s*[•●◦]?\s*(?:working|thinking|running)\s*\(\d+\s*s\b/i.test(line);

describe("agentStructuralMenu", () => {
  it("splits ConPTY right-padded and aligned physical choice options while refusing arbitrary wrapped prose (P10 §1)", () => {
    // 1. 119-column ConPTY-padded approval row 1 wrapping into row 2 and row 3.
    const rawApproval = [
      "  Would you like to run the following command?",
      "",
      "  $ echo public-fixture",
      "",
      "› 1. Yes, proceed".padEnd(119, " "),
      "  2. Yes, and don't ask again for commands that start with `echo`".padEnd(119, " "),
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ];
    const wrappedApproval = [false, false, false, false, false, true, false, false, false];
    const stitched = makeRows(rawApproval, wrappedApproval);
    const expanded = expandConPtyWrappedOptions(stitched, rawApproval, wrappedApproval);
    expect(expanded).not.toBeNull();
    const menuRes = analyzeLiveViewportMenu(expanded!, {
      cursorRawY: 8,
      cursorX: 41,
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    });
    expect(menuRes.menu).not.toBeNull();
    expect(menuRes.editableSpan).toBeNull();

    // 2. Padded heading wrapping into option 1 and padded last option wrapping into footer.
    const rawHeaderFooterWrap = [
      "  Select a language:".padEnd(80, " "),
      "› 1. English".padEnd(80, " "),
      "  2. Danish".padEnd(80, " "),
      "  Press enter to confirm",
    ];
    const wrappedHF = [false, true, true, true];
    const expandedHF = expandConPtyWrappedOptions(
      makeRows(rawHeaderFooterWrap, wrappedHF),
      rawHeaderFooterWrap,
      wrappedHF,
    );
    expect(expandedHF?.map((r) => r.text)).toEqual([
      "  Select a language:",
      "› 1. English",
      "  2. Danish",
      "  Press enter to confirm",
    ]);

    // 3. Narrow-width aligned options (bodyCol >= 2) without trailing right-padding.
    const rawAligned = [
      "Select an option:",
      "› 1. Alpha",
      "  2. Beta",
    ];
    const wrappedAligned = [false, false, true];
    const expandedAligned = expandConPtyWrappedOptions(
      makeRows(rawAligned, wrappedAligned),
      rawAligned,
      wrappedAligned,
    );
    expect(expandedAligned?.map((r) => r.text)).toEqual([
      "Select an option:",
      "› 1. Alpha",
      "  2. Beta",
    ]);

    // 4. Negative control: ordinary wrapped prose whose wrapped continuation begins with `2.` must NOT split.
    const rawProse = [
      "This long sentence wraps right before the list item number at the margin",
      "2. and continues the same paragraph without a choice menu.",
    ];
    const wrappedProse = [false, true];
    expect(
      expandConPtyWrappedOptions(makeRows(rawProse, wrappedProse), rawProse, wrappedProse),
    ).toBeNull();

    // 5. Negative control: wrapped continuation of a long option label stays stitched to that option.
    const rawLongOption = [
      "Select an option:",
      "› 1. Very long option label that wraps onto a second physical line naturally",
      "     continued option text without a new ordinal",
      "  2. Second option",
    ];
    const wrappedLongOption = [false, false, true, false];
    expect(
      expandConPtyWrappedOptions(
        makeRows(rawLongOption, wrappedLongOption),
        rawLongOption,
        wrappedLongOption,
      ),
    ).toBeNull();
  });

  it("lets corroborated menus supersede tentative editor spans while preserving enclosing non-option multiline drafts (P10 §2)", () => {
    // 1. Plain non-numbered chooser with caret on indented footer.
    const plainChooser = makeRows([
      "Select a language:",
      "  › English",
      "    Danish",
      "  Press enter to confirm",
    ]);
    const plainRes = analyzeLiveViewportMenu(plainChooser, {
      cursorRawY: 3,
      cursorX: 24,
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    });
    expect(plainRes.menu).toEqual({
      startIdx: 0,
      endIdx: 3,
      hasHeader: true,
      hasQuestionCounter: false,
    });
    expect(plainRes.editableSpan).toBeNull();

    // 2. Numbered picker with option-description sublines and caret on indented footer.
    const descPicker = makeRows([
      "Question 1/1: Pick a color",
      "  ❯ 1. Blue",
      "      Use blue accent",
      "    2. Green",
      "      Use green accent",
      "  Enter to select · Esc to cancel",
    ]);
    const descRes = analyzeLiveViewportMenu(descPicker, {
      cursorRawY: 5,
      cursorX: 33,
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    });
    expect(descRes.menu).toEqual({
      startIdx: 0,
      endIdx: 5,
      hasHeader: true,
      hasQuestionCounter: true,
    });
    expect(descRes.editableSpan).toBeNull();

    // 3. Negative control: enclosing non-option multiline draft quoting a dialog must remain editable.
    const enclosingDraft = makeRows([
      "› Review feedback:",
      "  Do you want to use this theme?",
      "  1. Dark",
      "  2. Light",
      "  Enter to confirm",
    ]);
    const enclosingRes = analyzeLiveViewportMenu(enclosingDraft, {
      cursorRawY: 4,
      cursorX: 18,
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    });
    expect(enclosingRes.menu).toBeNull();
    expect(enclosingRes.editableSpan).toEqual({ startIdx: 0, endIdx: 4, isMultiline: true });

    // 4. Negative control: simple multiline editable dialog without a corroborated choice run.
    const simpleEditable = makeRows([
      "› Do you want to use this theme?",
      "  Yes",
      "  Enter to confirm",
    ]);
    const simpleRes = analyzeLiveViewportMenu(simpleEditable, {
      cursorRawY: 2,
      cursorX: 18,
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    });
    expect(simpleRes.menu).toBeNull();
    expect(simpleRes.editableSpan).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });
  });

  it("holds top-clipped header-only choice groups at ordinal 1 across first/middle/last positions while rejecting non-clipped controls (P10 §3)", () => {
    const buildClipped = (count: number, activePos: number) =>
      makeRows(
        Array.from({ length: count }, (_, idx) => {
          const n = idx + 1;
          return `${n === activePos ? "›" : " "} ${n}. Language ${n}`;
        }),
      );

    // Header-only clipped (isTopClipped=true, first visible is 1.) across short (3) and long (14)
    // groups at first, middle, and last active selector positions -> ambiguous hold without false menu alert.
    for (const [count, positions] of [
      [3, [1, 2, 3]],
      [14, [1, 7, 14]],
    ] as const) {
      for (const pos of positions) {
        const res = analyzeLiveViewportMenu(buildClipped(count, pos), {
          cursorRawY: pos - 1,
          cursorX: 12,
          topRawIdx: 0,
          isTopClipped: true,
          isWorkingLine: isWorkingStub,
          isBorderedCancelFooter: () => false,
        });
        expect(res.menu).toBeNull();
        expect(res.hasAmbiguousClippedMenu).toBe(true);
      }
    }

    // Negative controls: visible leading blank row, unselected list, idle footer below, or not top-clipped.
    const withLeadingBlank = makeRows([
      "",
      "› 1. Language 1",
      "  2. Language 2",
      "  3. Language 3",
    ]);
    expect(
      analyzeLiveViewportMenu(withLeadingBlank, {
        cursorRawY: 1,
        cursorX: 12,
        topRawIdx: 0,
        isTopClipped: true,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }),
    ).toMatchObject({ menu: null, hasAmbiguousClippedMenu: false });

    const unselectedList = makeRows(["  1. Language 1", "  2. Language 2", "  3. Language 3"]);
    expect(
      analyzeLiveViewportMenu(unselectedList, {
        cursorRawY: 0,
        cursorX: 12,
        topRawIdx: 0,
        isTopClipped: true,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }),
    ).toMatchObject({ menu: null, hasAmbiguousClippedMenu: false });

    const withIdleFooter = makeRows([
      "› 1. Language 1",
      "  2. Language 2",
      "  3. Language 3",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(withIdleFooter, {
        cursorRawY: 0,
        cursorX: 12,
        topRawIdx: 0,
        isTopClipped: true,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }),
    ).toMatchObject({ menu: null, hasAmbiguousClippedMenu: false });

    expect(
      analyzeLiveViewportMenu(buildClipped(3, 1), {
        cursorRawY: 0,
        cursorX: 12,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }),
    ).toMatchObject({ menu: null, hasAmbiguousClippedMenu: false });
  });

  it("keeps quoted shortcut/working lines inside multiline drafts at head, middle, and end while leaving real trailing footers outside (P10 §2)", () => {
    const draftWithChromeAndRealFooter = makeRows([
      "› Document CLI help text:",
      "  ? for shortcuts",
      "  • Working (4s • esc to interrupt)",
      "  Final line of pasted draft",
      "  ? for shortcuts",
      "  gpt-5-codex · ~/workspace",
    ]);

    for (const [cursorRawY, cursorX] of [
      [0, 2], // HEAD
      [1, 6], // MIDDLE (on quoted shortcut line)
      [2, 10], // MIDDLE (on quoted working line)
      [3, 28], // END
    ] as const) {
      const res = analyzeLiveViewportMenu(draftWithChromeAndRealFooter, {
        cursorRawY,
        cursorX,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      });
      expect(res.editableSpan).toEqual({ startIdx: 0, endIdx: 3, isMultiline: true });
      expect(res.menu).toBeNull();
    }
  });

  it("owns blank-paragraph multiline drafts and caret-on-final-literal progress lines with an independent footer while keeping genuine/uncorroborated progress excluded (P10 preflight)", () => {
    // 1. Five-blank-line paragraph gap inside a corroborated live draft: HEAD, MIDDLE, and END caret.
    const fiveBlankLines = [
      "› Update the documentation:",
      "",
      "",
      "",
      "",
      "",
      "  • Working (2s • esc to interrupt)",
      "  Keep this paragraph as example text.",
      "  gpt-5-codex · ~/fixture",
    ];
    const fiveBlankRows = makeRows(fiveBlankLines);
    for (const [cursorRawY, cursorX] of [
      [0, 2], // HEAD
      [6, 10], // MIDDLE on quoted Working
      [7, 25], // END on ordinary text
    ] as const) {
      const res = analyzeLiveViewportMenu(fiveBlankRows, {
        cursorRawY,
        cursorX,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      });
      expect(res.editableSpan).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });
      expect(res.menu).toBeNull();
    }

    // 2. Caret directly on final literal `  • Working (2s • esc to interrupt)` at Home, middle, and End
    //    with an independent passive/idle editor footer beneath it.
    const caretOnFinalWorking = makeRows([
      "› Update the documentation:",
      "  Keep this paragraph as example text.",
      "  • Working (2s • esc to interrupt)",
      "  gpt-5-codex · ~/fixture",
    ]);
    for (const col of [2, 9, 35]) {
      const res = analyzeLiveViewportMenu(caretOnFinalWorking, {
        cursorRawY: 2,
        cursorX: col,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      });
      expect(res.editableSpan).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });
    }

    // 3. Negative control: genuine column-0 `• Working (...)` is never swallowed even with a footer below.
    const genuineCol0Working = makeRows([
      "› Update the documentation:",
      "• Working (2s • esc to interrupt)",
      "  gpt-5-codex · ~/fixture",
    ]);
    expect(
      analyzeLiveViewportMenu(genuineCol0Working, {
        cursorRawY: 1,
        cursorX: 9,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }).editableSpan,
    ).toBeNull();

    // 4. Negative control: indented `• Working (...)` with NO ordinary draft below and NO independent footer.
    const uncorroboratedIndentedWorking = makeRows([
      "› Run the test suite",
      "  • Working (2s • esc to interrupt)",
    ]);
    expect(
      analyzeLiveViewportMenu(uncorroboratedIndentedWorking, {
        cursorRawY: 1,
        cursorX: 9,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }).editableSpan,
    ).toBeNull();

    // 5. Negative control: old prompt separated by 5 blank lines from indented text with NO editor footer.
    const uncorroboratedFiveBlank = makeRows([
      "› Old submitted prompt",
      "",
      "",
      "",
      "",
      "",
      "  • Working (2s • esc to interrupt)",
      "  Some indented output without editor footer",
    ]);
    expect(
      analyzeLiveViewportMenu(uncorroboratedFiveBlank, {
        cursorRawY: 7,
        cursorX: 15,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }).editableSpan,
    ).toBeNull();

    // 6. Negative control: genuine working stripe above a live composer prompt stays excluded.
    const workingAbovePrompt = makeRows([
      "› Earlier prompt",
      "  • Working (2s • esc to interrupt)",
      "› ",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(workingAbovePrompt, {
        cursorRawY: 1,
        cursorX: 9,
        topRawIdx: 0,
        isTopClipped: false,
        isWorkingLine: isWorkingStub,
        isBorderedCancelFooter: () => false,
      }).editableSpan,
    ).toBeNull();
  });

  it("handles top-clipped checkbox/radio, single-option selects, ConPTY-padded plain menus, multiline free-text echoes, panel boundaries, and draft provenance (P11)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    };

    // 1. ConPTY-padded plain (non-numbered) choice & approval modals split in linear O(N) time while
    //    500-row ordinary wrapped prose refuses splitting without re-parsing growing prefixes.
    const rawHooks = [
      "Hooks need review".padEnd(119, " "),
      "❯ Review hooks".padEnd(119, " "),
      "  Trust all and continue".padEnd(119, " "),
      "  Continue without trusting".padEnd(119, " "),
      "Enter to select · Esc to cancel",
    ];
    const wrappedHooks = [false, true, true, true, true];
    const expandedHooks = expandConPtyWrappedOptions(
      makeRows(rawHooks, wrappedHooks),
      rawHooks,
      wrappedHooks,
    );
    expect(expandedHooks?.map((r) => r.text)).toEqual([
      "Hooks need review",
      "❯ Review hooks",
      "  Trust all and continue",
      "  Continue without trusting",
      "Enter to select · Esc to cancel",
    ]);
    const hooksAnalysis = analyzeLiveViewportMenu(expandedHooks!, {
      ...baseOpts,
      cursorRawY: 1,
      cursorX: 3,
      isTopClipped: false,
    });
    expect(hooksAnalysis.menu).not.toBeNull();
    expect(hooksAnalysis.editableSpan).toBeNull();

    const longProseRaw = Array.from({ length: 500 }, (_, i) => `Wrapped prose segment ${i} padding text.`);
    const longProseWrapped = longProseRaw.map((_, i) => i > 0);
    expect(
      expandConPtyWrappedOptions(
        makeRows(longProseRaw, longProseWrapped),
        longProseRaw,
        longProseWrapped,
      ),
    ).toBeNull();

    // 2. Top-clipped checkbox & radio runs (direct top-edge and wrapped-header) flag ambiguity/menu;
    //    visible leading blank row disproves clipping.
    for (const [marker, selectedMarker] of [
      ["[ ]", "[x]"],
      ["( )", "(●)"],
    ] as const) {
      const clipped = makeRows([
        `› ${selectedMarker} Option 1`,
        `  ${marker} Option 2`,
        `  ${marker} Option 3`,
        `  ${marker} Option 4`,
      ]);
      const clippedRes = analyzeLiveViewportMenu(clipped, {
        ...baseOpts,
        cursorRawY: 0,
        cursorX: 3,
        isTopClipped: true,
      });
      expect(clippedRes.hasAmbiguousClippedMenu).toBe(true);

      const withLeadingBlank = makeRows([
        "",
        `› ${selectedMarker} Option 1`,
        `  ${marker} Option 2`,
        `  ${marker} Option 3`,
      ]);
      const blankRes = analyzeLiveViewportMenu(withLeadingBlank, {
        ...baseOpts,
        cursorRawY: 1,
        cursorX: 3,
        isTopClipped: true,
      });
      expect(blankRes.menu).toBeNull();
      expect(blankRes.hasAmbiguousClippedMenu).toBe(false);
    }

    // 3. Doubly-anchored single-option active select (›, >, ▸, ●, clipped) is a menu, not free text.
    for (const glyph of ["›", ">", "▸", "●"] as const) {
      const single = makeRows([
        "Select a language:",
        `${glyph} English`,
        "Enter to select · Esc to cancel",
      ]);
      const res = analyzeLiveViewportMenu(single, {
        ...baseOpts,
        cursorRawY: 1,
        cursorX: 4,
        isTopClipped: false,
      });
      expect(res.menu, glyph).not.toBeNull();
    }
    const singleClipped = makeRows(["› English", "Enter to select · Esc to cancel"]);
    expect(
      analyzeLiveViewportMenu(singleClipped, {
        ...baseOpts,
        cursorRawY: 0,
        cursorX: 3,
        isTopClipped: true,
      }).menu,
    ).not.toBeNull();

    // 4. Own 2- and 3-line free-text answer echo under `Question 1/1` + `Enter to submit` stays editable.
    const threeLineAnswer = makeRows([
      "Question 1/1: Enter your answer",
      "› Line one",
      "  Line two",
      "  Line three",
      "Enter to submit · Esc to cancel",
    ]);
    const answerRes = analyzeLiveViewportMenu(threeLineAnswer, {
      ...baseOpts,
      cursorRawY: 3,
      cursorX: 12,
      isTopClipped: false,
    });
    expect(answerRes.menu).toBeNull();
    expect(answerRes.editableSpan).toEqual({ startIdx: 1, endIdx: 3, isMultiline: true });

    // 5. Standalone free-text question with caret parked on indented submit footer stays non-editable.
    const indentFooter = makeRows([
      "  Question 1/1: Enter your answer",
      "› ",
      "  Enter to submit · Esc to cancel",
    ]);
    expect(
      analyzeLiveViewportMenu(indentFooter, {
        ...baseOpts,
        cursorRawY: 2,
        cursorX: 33,
        isTopClipped: false,
      }).editableSpan,
    ).toBeNull();

    // 6. Indented horizontal dividers, blockquotes (`  > `), interior selector examples (`  › `),
    //    and panel boundaries (framed composer & attached assistant continuation) keep draft ownership.
    const dividerAndQuote = makeRows([
      "› Document this public example:",
      "  ────────────────",
      "  > Quoted note",
      "  › English",
      "  Question 1/1",
      "  Press Enter to confirm",
      "  gpt-5-codex · ~/fixture",
    ]);
    for (const cy of [0, 1, 2, 3, 5]) {
      const res = analyzeLiveViewportMenu(dividerAndQuote, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: 5,
        isTopClipped: false,
      });
      expect(res.menu, `row ${cy}`).toBeNull();
      expect(res.editableSpan, `row ${cy}`).toEqual({ startIdx: 0, endIdx: 5, isMultiline: true });
    }

    const claudeFramed = makeRows([
      "● Assistant reply:",
      "  Question 1/1: What copy should we use?",
      "────────────────────────────────────────────────",
      "❯ Yes, proceed",
      "  No, cancel",
      "  Press Enter to confirm",
      "────────────────────────────────────────────────",
      "  ? for shortcuts",
    ]);
    const framedRes = analyzeLiveViewportMenu(claudeFramed, {
      ...baseOpts,
      cursorRawY: 5,
      cursorX: 24,
      isTopClipped: false,
    });
    expect(framedRes.menu).toBeNull();
    expect(framedRes.editableSpan).toEqual({ startIdx: 3, endIdx: 5, isMultiline: true });

    // 7. Acknowledged multiline draft provenance disambiguates pasted numbered+confirm list above
    //    `? for shortcuts`, while without provenance the same pixels remain a protected menu.
    const ambiguousNumbered = makeRows([
      "› 1. First item",
      "  2. Second item",
      "  Press Enter to confirm",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(ambiguousNumbered, {
        ...baseOpts,
        cursorRawY: 2,
        cursorX: 24,
        isTopClipped: false,
      }).menu,
    ).not.toBeNull();
    const withProvenance = analyzeLiveViewportMenu(ambiguousNumbered, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 24,
      isTopClipped: false,
      acknowledgedDraftLines: ["1. First item", "2. Second item", "Press Enter to confirm"],
    });
    expect(withProvenance.menu).toBeNull();
    expect(withProvenance.matchedAcknowledgedDraft).toBe(true);
    expect(withProvenance.editableSpan).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });

    // 8. Exact interior whitespace/tabs, physical hard-blank continuity, genuine wrap/indent echo,
    //    changed-text rejection, and superseding chooser supremacy in linear O(N) time.
    const doubleSpaceExpected = ['Review "Release  Notes.txt".', "2. Second item", "Press Enter to confirm"];
    const exactDoubleSpaceRows = makeRows([
      '› Review "Release  Notes.txt".',
      "  2. Second item",
      "  Press Enter to confirm",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(exactDoubleSpaceRows, {
        ...baseOpts,
        cursorRawY: 2,
        cursorX: 24,
        isTopClipped: false,
        acknowledgedDraftLines: doubleSpaceExpected,
      }).matchedAcknowledgedDraft,
    ).toBe(true);

    const changedSingleSpaceRows = makeRows([
      '› Review "Release Notes.txt".',
      "  2. Second item",
      "  Press Enter to confirm",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(changedSingleSpaceRows, {
        ...baseOpts,
        cursorRawY: 2,
        cursorX: 24,
        isTopClipped: false,
        acknowledgedDraftLines: doubleSpaceExpected,
      }).matchedAcknowledgedDraft,
    ).toBeUndefined();

    // Missing physical blank row in `["first", "", "second"]` must NOT match.
    const withBlankExpected = ["1. First paragraph", "", "2. Second paragraph"];
    const withPhysicalBlankRows = makeRows([
      "› 1. First paragraph",
      "",
      "  2. Second paragraph",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(withPhysicalBlankRows, {
        ...baseOpts,
        cursorRawY: 2,
        cursorX: 21,
        isTopClipped: false,
        acknowledgedDraftLines: withBlankExpected,
      }).matchedAcknowledgedDraft,
    ).toBe(true);

    const missingPhysicalBlankRows = makeRows([
      "› 1. First paragraph",
      "  2. Second paragraph",
      "  ? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(missingPhysicalBlankRows, {
        ...baseOpts,
        cursorRawY: 1,
        cursorX: 21,
        isTopClipped: false,
        acknowledgedDraftLines: withBlankExpected,
      }).matchedAcknowledgedDraft,
    ).toBeUndefined();

    // Genuine soft-wrapped line + indented continuation matches verbatim, while a superseding
    // chooser below revokes provenance.
    const wrappedHead = "Document this public example:".padEnd(98, " ") + "────────────────";
    const wrappedDraftExpected = [wrappedHead, "Question 1/1", "Press Enter to confirm"];
    const wrappedRenderedRows = makeRows(
      [
        "› " + wrappedHead.slice(0, 98),
        wrappedHead.slice(98),
        "  Question 1/1",
        "  Press Enter to confirm",
        "  ? for shortcuts",
      ],
      [false, true, false, false, false],
    );
    expect(
      analyzeLiveViewportMenu(wrappedRenderedRows, {
        ...baseOpts,
        cursorRawY: 3,
        cursorX: 24,
        isTopClipped: false,
        acknowledgedDraftLines: wrappedDraftExpected,
      }).matchedAcknowledgedDraft,
    ).toBe(true);

    const supersededByChooserRows = makeRows([
      '› Review "Release  Notes.txt".',
      "  2. Second item",
      "  Press Enter to confirm",
      "Select a language:",
      "› 1. English",
      "  2. Danish",
      "↑/↓ to navigate · Enter to select",
    ]);
    const supersededRes = analyzeLiveViewportMenu(supersededByChooserRows, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 24,
      isTopClipped: false,
      acknowledgedDraftLines: doubleSpaceExpected,
    });
    expect(supersededRes.matchedAcknowledgedDraft).toBeUndefined();
    expect(supersededRes.menu).not.toBeNull();
  });

  it("handles right-bordered free-text heads, indented/boxed submit footers, same-row flat menus/approvals, and choice-shaped multiline prompts (P12 B/G/H/I/J)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    };

    // 1. Finding G: right-bordered empty boxed free-text prompt consumes only one space after `›`.
    const boxedEmptyFreeText = makeRows([
      "╭────────────────────────────────────────────╮",
      "│ Question 1/1: Enter your answer            │",
      "│ ›                                          │",
      "│ Enter to submit · Esc to cancel            │",
      "╰────────────────────────────────────────────╯",
    ]);
    const gRes = analyzeLiveViewportMenu(boxedEmptyFreeText, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 4,
      isTopClipped: false,
    });
    expect(gRes.menu).toBeNull();
    expect(gRes.editableSpan).toEqual({ startIdx: 2, endIdx: 2, isMultiline: false });

    // 2. Finding H: 2-space-indented and boxed submit footers are not swallowed into 2-line free-text echo.
    const indentedSubmitEcho = makeRows([
      "  Question 1/1: Enter your answer",
      "› Line one",
      "  Line two",
      "  Enter to submit · Esc to cancel",
    ]);
    const hIndented = analyzeLiveViewportMenu(indentedSubmitEcho, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 10,
      isTopClipped: false,
    });
    expect(hIndented.menu).toBeNull();
    expect(hIndented.editableSpan).toEqual({ startIdx: 1, endIdx: 2, isMultiline: true });

    const boxedSubmitEcho = makeRows([
      "╭────────────────────────────────────────────",
      "│ Question 1/1: Enter your answer",
      "│ › Line one",
      "│   Line two",
      "│ Enter to submit · Esc to cancel",
      "╰────────────────────────────────────────────",
    ]);
    const hBoxed = analyzeLiveViewportMenu(boxedSubmitEcho, {
      ...baseOpts,
      cursorRawY: 3,
      cursorX: 12,
      isTopClipped: false,
    });
    expect(hBoxed.menu).toBeNull();
    expect(hBoxed.editableSpan).toEqual({ startIdx: 2, endIdx: 3, isMultiline: true });

    // 3. Finding I: same-row flat choice menus and boxed approvals with blank interior separator
    //    take priority over tentativeEditableSpan regardless of option/footer caret position.
    const flatBulletMenu = makeRows([
      "• Which language should we use?",
      "",
      "› English",
      "  Danish",
      "  ↑/↓ to navigate · Enter to select",
    ]);
    for (const [cy, cx] of [[2, 3], [3, 2]] as const) {
      const iFlat = analyzeLiveViewportMenu(flatBulletMenu, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
        isTopClipped: false,
      });
      expect(iFlat.editableSpan, `flat caret [${cy},${cx}]`).toBeNull();
      expect(iFlat.menu, `flat caret [${cy},${cx}]`).toEqual({
        startIdx: 1,
        endIdx: 3,
        hasHeader: false,
        hasQuestionCounter: false,
      });
    }

    const boxedApprovalBlankSep = makeRows([
      "• Proposed edit to docs/locale.md:",
      "╭──────────────────────────────────────────────╮",
      "│ Do you want to edit docs/locale.md?          │",
      "│   Target: docs/locale.md                     │",
      "│                                              │",
      "│ ❯ Yes                                        │",
      "│   No, keep current formatting                │",
      "│ Esc to cancel · ↑/↓ to navigate              │",
      "╰──────────────────────────────────────────────╯",
    ]);
    for (const [cy, cx] of [[6, 4], [7, 33]] as const) {
      const iBoxed = analyzeLiveViewportMenu(boxedApprovalBlankSep, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
        isTopClipped: false,
      });
      expect(iBoxed.editableSpan, `boxed approval [${cy},${cx}]`).toBeNull();
      expect(iBoxed.menu, `boxed approval [${cy},${cx}]`).toEqual({
        startIdx: 2,
        endIdx: 7,
        hasHeader: true,
        hasQuestionCounter: false,
      });
    }

    // 4. Findings B & J: 2-line numbered/checkbox/radio prompts under idle editor footer stay
    //    editable from row 0 or row 1, and choice-shaped heads include ordinary/blank-separated prose.
    for (const pair of [
      ["› 1. First locale check", "  2. Second locale check"],
      ["› [ ] First locale check", "  [ ] Second locale check"],
      ["› ( ) First locale check", "  ( ) Second locale check"],
      ["› 1. Danish notes", "  French notes"],
    ]) {
      const rows = makeRows([...pair, "? for shortcuts"]);
      for (const cy of [0, 1]) {
        const res = analyzeLiveViewportMenu(rows, {
          ...baseOpts,
          cursorRawY: cy,
          cursorX: 10,
          isTopClipped: false,
        });
        expect(res.menu, `${pair[0]} row ${cy}`).toBeNull();
        expect(res.editableSpan, `${pair[0]} row ${cy}`).toEqual({
          startIdx: 0,
          endIdx: 1,
          isMultiline: true,
        });
      }
    }

    const blankSepChoiceHead = makeRows(["› 1. Danish notes", "", "  French notes", "? for shortcuts"]);
    for (const cy of [0, 2]) {
      const res = analyzeLiveViewportMenu(blankSepChoiceHead, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: 6,
        isTopClipped: false,
      });
      expect(res.menu, `blank-sep row ${cy}`).toBeNull();
      expect(res.editableSpan, `blank-sep row ${cy}`).toEqual({
        startIdx: 0,
        endIdx: 1,
        isMultiline: true,
      });
    }

    // Bare headerless/footerless choice list at row 1 stays conservative (null editableSpan).
    const bareList = makeRows(["❯ 1. Staging", "  2. Production"]);
    expect(
      analyzeLiveViewportMenu(bareList, {
        ...baseOpts,
        cursorRawY: 1,
        cursorX: 10,
        isTopClipped: false,
      }).editableSpan,
    ).toBeNull();
  });

  it("distinguishes edited multiline drafts ending in literal widget copy above an independent composer footer from genuine flat menus", () => {
    const baseOpts = {
      topRawIdx: 0,
      isWorkingLine: isWorkingStub,
      isBorderedCancelFooter: () => false,
    };

    // 1. Edited multiline drafts ending with literal widget/control lines above an independent
    //    model/cwd status bar stay ordinary editable drafts without firing flat-menu false positives.
    for (const [literal, testRowsAbove] of [
      ["? for shortcuts", false],
      ["• Working (2s • esc to interrupt)", false],
      ["Question 1/1", true],
      ["Press Enter to confirm", true],
      ["› This is quoted UI text.", true],
      ["↑/↓ to navigate · Enter to select", true],
    ] as const) {
      const lines = [
        "› Update the documentation:",
        "  Keep this wording exact.",
        `  ${literal}`,
        "  gpt-5-codex · ~/fixture",
      ];
      const rows = makeRows(lines);
      const caretPositions: Array<[number, number]> = [
        ...(testRowsAbove ? ([[0, 5], [1, 5]] as Array<[number, number]>) : []),
        [2, 2],
        [2, Math.min(9, lines[2]!.length)],
        [2, lines[2]!.length],
      ];
      for (const [cy, cx] of caretPositions) {
        const res = analyzeLiveViewportMenu(rows, {
          ...baseOpts,
          cursorRawY: cy,
          cursorX: cx,
          isTopClipped: false,
        });
        expect(res.menu, `${literal} [${cy},${cx}]`).toBeNull();
        expect(res.editableSpan, `${literal} [${cy},${cx}]`).toEqual({
          startIdx: 0,
          endIdx: 2,
          isMultiline: true,
        });
      }
    }

    // Boxed multiline draft quoting literal confirmation text above an independent status bar
    // also stays editable, while a boxed menu footer aligned at single-space box margin stays a menu.
    const boxedDraft = makeRows([
      "╭────────────────────────────────────────────╮",
      "│ › Update the documentation:                │",
      "│   Keep this wording exact.                 │",
      "│   Press Enter to confirm                   │",
      "╰────────────────────────────────────────────╯",
      "  gpt-5-codex · ~/fixture",
    ]);
    const boxedDraftRes = analyzeLiveViewportMenu(boxedDraft, {
      ...baseOpts,
      cursorRawY: 3,
      cursorX: 26,
      isTopClipped: false,
    });
    expect(boxedDraftRes.menu).toBeNull();
    expect(boxedDraftRes.editableSpan).toEqual({ startIdx: 1, endIdx: 3, isMultiline: true });

    // 2. Matched positive controls: genuine flat choice/approval menus still win.
    // 2a. Headerless flat menu with indented footer and no independent composer footer below.
    const bulletIndented = makeRows([
      "• Which language should we use?",
      "",
      "› English",
      "  Danish",
      "  ↑/↓ to navigate · Enter to select",
    ]);
    for (const [cy, cx] of [[2, 3], [3, 2], [4, 24]] as const) {
      const res = analyzeLiveViewportMenu(bulletIndented, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
        isTopClipped: false,
      });
      expect(res.editableSpan, `bullet-indented [${cy},${cx}]`).toBeNull();
      expect(res.menu, `bullet-indented [${cy},${cx}]`).toEqual({
        startIdx: 1,
        endIdx: 3,
        hasHeader: false,
        hasQuestionCounter: false,
      });
    }

    // 2b. Headerless flat menu with col-0 footer even above a passive model/cwd status bar.
    const bulletCol0AboveStatus = makeRows([
      "• Which language should we use?",
      "",
      "› English",
      "  Danish",
      "↑/↓ to navigate · Enter to select",
      "  gpt-5-codex · ~/fixture",
    ]);
    for (const [cy, cx] of [[2, 3], [3, 2], [4, 10]] as const) {
      const res = analyzeLiveViewportMenu(bulletCol0AboveStatus, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
        isTopClipped: false,
      });
      expect(res.editableSpan, `bullet-col0-status [${cy},${cx}]`).toBeNull();
      expect(res.menu, `bullet-col0-status [${cy},${cx}]`).toEqual({
        startIdx: 1,
        endIdx: 3,
        hasHeader: false,
        hasQuestionCounter: false,
      });
    }

    // 2c. Explicit-header flat menu with indented footer even above a passive model/cwd status bar.
    const explicitHeaderAboveStatus = makeRows([
      "Select a language:",
      "› English",
      "  Danish",
      "  ↑/↓ to navigate · Enter to select",
      "  gpt-5-codex · ~/fixture",
    ]);
    for (const [cy, cx] of [[1, 3], [2, 2], [3, 20]] as const) {
      const res = analyzeLiveViewportMenu(explicitHeaderAboveStatus, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
        isTopClipped: false,
      });
      expect(res.editableSpan, `explicit-header-status [${cy},${cx}]`).toBeNull();
      expect(res.menu, `explicit-header-status [${cy},${cx}]`).toEqual({
        startIdx: 0,
        endIdx: 3,
        hasHeader: true,
        hasQuestionCounter: false,
      });
    }
  });

  it("excludes hard-rendered passive status bar continuations from ordinary editable spans while preserving authored prose and quoted status lines (P13 Root G)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: () => false,
      isBorderedCancelFooter: () => false,
    };

    // 1. Hard-rendered passive status bar continuation beneath empty Codex prompt.
    const hardWrappedStatus = makeRows([
      "› ",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
    ]);
    expect(
      isPassiveStatusBarContinuationLine(hardWrappedStatus[1]!, hardWrappedStatus[2]!, false),
    ).toBe(true);
    const idleHardWrapped = analyzeLiveViewportMenu(hardWrappedStatus, {
      ...baseOpts,
      cursorRawY: 0,
      cursorX: 2,
    });
    expect(idleHardWrapped.menu).toBeNull();
    expect(idleHardWrapped.editableSpan).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

    // 2. Two-line hard-rendered continuation stops cleanly; non-adjacent blank-separated row does not match.
    const twoLineStatus = makeRows([
      "› ",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\",
      "  worktree",
    ]);
    const idleTwoLine = analyzeLiveViewportMenu(twoLineStatus, {
      ...baseOpts,
      cursorRawY: 0,
      cursorX: 2,
    });
    expect(idleTwoLine.editableSpan).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });
    expect(
      isPassiveStatusBarContinuationLine(
        { startRawIdx: 1, endRawIdx: 1, startsWrapped: false, text: "  gpt-5.4 · 100% left · C:\\Demo" },
        { startRawIdx: 3, endRawIdx: 3, startsWrapped: false, text: "  worktree" },
        false,
      ),
    ).toBe(false);

    // 3. Authored indented path continuation BEFORE the passive status bar remains inside editableSpan.
    const authoredPathAboveStatus = makeRows([
      "› Inspect path",
      "  fixture\\worktree",
      "  gpt-5.4 high · 100% left · C:\\Demo",
    ]);
    const authoredRes = analyzeLiveViewportMenu(authoredPathAboveStatus, {
      ...baseOpts,
      cursorRawY: 1,
      cursorX: 18,
    });
    expect(authoredRes.menu).toBeNull();
    expect(authoredRes.editableSpan).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });

    // 4. Quoted passive status line enclosed above an independent closing footer remains editable.
    const quotedStatusAboveFooter = makeRows([
      "› Quote this status line:",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "? for shortcuts",
    ]);
    const quotedRes = analyzeLiveViewportMenu(quotedStatusAboveFooter, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 18,
    });
    expect(quotedRes.menu).toBeNull();
    expect(quotedRes.editableSpan).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });

    // 5. A newer prompt row beneath a passive status bar is never misclassified as a continuation.
    expect(
      isPassiveStatusBarContinuationLine(
        { startRawIdx: 1, endRawIdx: 1, startsWrapped: false, text: "  gpt-5.4 · 100% left · C:\\Demo" },
        { startRawIdx: 2, endRawIdx: 2, startsWrapped: false, text: "› next prompt" },
        false,
      ),
    ).toBe(false);

    // 6. Hard-rendered passive status detail beneath `100% context left` and above `? for shortcuts`
    //    stays outside an empty editor while an authored continuation above the status bar stays inside.
    const statusDetailRows = makeRows([
      "› ",
      "",
      "  100% context left                                        public pane",
      "  Public workflow details",
      "  ? for shortcuts",
    ]);
    const statusDetailRes = analyzeLiveViewportMenu(statusDetailRows, {
      ...baseOpts,
      cursorRawY: 0,
      cursorX: 2,
    });
    expect(statusDetailRes.menu).toBeNull();
    expect(statusDetailRes.editableSpan).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

    const realDraftAboveStatus = makeRows([
      "› ",
      "  An authored continuation",
      "  100% context left                                        public pane",
      "  Public workflow details",
      "  ? for shortcuts",
    ]);
    const realDraftRes = analyzeLiveViewportMenu(realDraftAboveStatus, {
      ...baseOpts,
      cursorRawY: 0,
      cursorX: 2,
    });
    expect(realDraftRes.menu).toBeNull();
    expect(realDraftRes.editableSpan).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });
  });

  it("anchors standalone idle composer footers and preserves enclosed framed/quoted draft lines at head, middle, and end carets (P14 Cause B)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: (line: string) => /working\s*\(\d+s/i.test(line),
      isBorderedCancelFooter: () => false,
    };

    // 1. Anchored standalone footer cues vs mixed/ordinary prose containing cue segments.
    for (const validFooter of [
      "? for shortcuts",
      "  ? for shortcuts",
      "? for shortcuts · 98% context left",
      "? for shortcuts · 64% context left",
      "? for shortcuts                                                       64% context left",
      "  ⏸ manual mode",
      "⏸ manual mode · ? for shortcuts",
      "manual mode on · ? for shortcuts · ← for agents",
      "⏵⏵ accept edits on (shift+tab to cycle)",
      "⏵⏵ bypass permissions on (shift+tab to cycle)",
      "← for agents · ? for shortcuts",
      "← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view",
      "  fixture default · ~\\workspace  ← for agents · ? for shortcuts",
      "  type /help for commands",
      "? for shortcuts                                      plan · Gemini 3.1 Pro · l",
      "? for shortcuts                                      plan · Gemini 3.1 Pro ·",
      "? for shortcuts                                      plan · Gemini 3.",
    ]) {
      expect(isStandaloneIdleComposerFooter(validFooter), `valid: ${validFooter}`).toBe(true);
    }
    expect(
      isCertifiedPassiveStatusRow(
        "  100% context left                                        public pane",
      ),
    ).toBe(true);
    expect(
      isStandaloneIdleComposerFooter(
        "  100% context left                                        public pane",
      ),
    ).toBe(false);
    for (const ordinaryProse of [
      "  Fix plan mode bug",
      "  Document /help output",
      "  Discuss bypass permissions handling",
      "  Why accept edits failed",
      "  Check for shortcuts in docs",
      "  How much context left in budget",
      "  Review notes · plan mode",
      "  Review public notes · ? for shortcuts",
      "  ? for shortcuts · Review public notes",
      "Review public notes · ? for shortcuts",
      "? for shortcuts · Review public notes",
      "  Review public notes  ? for shortcuts",
      "  ? for shortcuts  Review public notes",
      "  ? for shortcuts                                         Review public notes",
      "  Review public notes · 64% context left",
      "  64% context left · Review public notes",
      "  64% context left   Review public notes",
      "  ? for shortcuts · 64% context left · Review public notes",
      "  ⏸ manual mode · Review public notes",
      "  codex review notes · ? for shortcuts",
      "  · ? for shortcuts",
      "  ? for shortcuts ·",
      "  Run /help for details",
      "› Plan mode: research & plan only",
      "• See ? for shortcuts",
    ]) {
      expect(isStandaloneIdleComposerFooter(ordinaryProse), `prose: ${ordinaryProse}`).toBe(false);
      expect(isCertifiedPassiveStatusRow(ordinaryProse), `passive-prose: ${ordinaryProse}`).toBe(
        false,
      );
    }

    // 2. Framed horizontal-rule and closed-box drafts quoting model/path rows and `? for shortcuts`
    //    preserve the full enclosed span identically at head, middle, and end caret positions.
    const rule = "─".repeat(55);
    const framedModelRows = makeRows([
      rule,
      "› First public row",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      rule,
      "  codex high · 80% left · C:\\Public",
      "? for shortcuts",
    ]);
    for (const [cy, cx] of [
      [1, 2],
      [2, 10],
      [3, 18],
    ] as const) {
      const res = analyzeLiveViewportMenu(framedModelRows, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: cx,
      });
      expect(res.menu).toBeNull();
      expect(res.editableSpan).toEqual({ startIdx: 1, endIdx: 3, isMultiline: true });
    }

    // Genuine outside model/path footer strictly below the closing rule stays outside editableSpan.
    const externalLowerFooterRows = makeRows([
      rule,
      "› First public row",
      rule,
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "? for shortcuts",
    ]);
    const externalRes = analyzeLiveViewportMenu(externalLowerFooterRows, {
      ...baseOpts,
      cursorRawY: 1,
      cursorX: 2,
    });
    expect(externalRes.menu).toBeNull();
    expect(externalRes.editableSpan).toEqual({ startIdx: 1, endIdx: 1, isMultiline: false });

    // Closed box with blank row 1 + quoted `? for shortcuts` or quoted model/path keeps rows inside.
    const boxedQuotedShortcuts = makeRows([
      "╭────────────────────────────────────────────╮",
      "│ ›                                          │",
      "│   ? for shortcuts                          │",
      "╰────────────────────────────────────────────╯",
      "  gpt-5.4 high · 100% left · C:\\Demo",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(boxedQuotedShortcuts, { ...baseOpts, cursorRawY: 1, cursorX: 4 })
        .editableSpan,
    ).toEqual({ startIdx: 1, endIdx: 2, isMultiline: true });

    // 3. Unboxed blank row 1 + cue prose or duplicated external footer keeps authored lines inside
    //    while leaving the single real external footer stack strictly outside.
    const unboxedCueRows = makeRows([
      "› ",
      "  Fix plan mode bug",
      "",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(unboxedCueRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
        .editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });

    const unboxedQuotedShortcutsAboveReal = makeRows([
      "› ",
      "  ? for shortcuts",
      "",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(unboxedQuotedShortcutsAboveReal, {
        ...baseOpts,
        cursorRawY: 0,
        cursorX: 2,
      }).editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });

    const unboxedQuotedModelAboveReal = makeRows([
      "› ",
      "  gpt-5.4 high · 100% left · C:\\Demo\\",
      "  fixture\\worktree",
      "",
      "  codex high · 80% left · C:\\Public",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(unboxedQuotedModelAboveReal, {
        ...baseOpts,
        cursorRawY: 0,
        cursorX: 2,
      }).editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 2, isMultiline: true });

    // Genuine single unboxed external footer (including mode + shortcuts, passive-only, and wide
    // shortcuts + context) stays outside while mixed prose+cue rows remain inside editableSpan.
    const singleModeAndShortcuts = makeRows(["› ", "  ⏸ manual mode", "  ? for shortcuts"]);
    expect(
      analyzeLiveViewportMenu(singleModeAndShortcuts, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
        .editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

    const wideExternalShortcuts = makeRows([
      "› ",
      "",
      "? for shortcuts                                                       64% context left",
    ]);
    expect(
      analyzeLiveViewportMenu(wideExternalShortcuts, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
        .editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

    for (const mixedSecondRow of [
      "  Review public notes · ? for shortcuts",
      "  ? for shortcuts · Review public notes",
      "  Review public notes · 64% context left",
      "  64% context left · Review public notes",
    ]) {
      const passiveOnlyRows = makeRows([
        "› ",
        mixedSecondRow,
        "",
        "  gpt-5.4 high · 100% left · C:\\Demo\\",
        "  fixture\\worktree",
      ]);
      expect(
        analyzeLiveViewportMenu(passiveOnlyRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
          .editableSpan,
        `passive-only keeps mixed row: ${mixedSecondRow}`,
      ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });
    }
  });

  it("corroborates aligned right-hand context labels, enclosed boxed quotes/cues, and linear suffix scanning (P15 R12-02, R12-04, R12-05, R12-07)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: (line: string) => /working\s*\(\d+s/i.test(line),
      isBorderedCancelFooter: () => false,
    };

    // 1. R12-02: Ordinary, Unicode, path, punctuation, and >6-word right-hand context-status
    //    labels corroborated by detached external shortcuts topology stay outside an empty editor,
    //    while adjacent authored rows (even with a lower shortcuts footer) and acknowledged
    //    interior-blank multiline drafts stay inside the field.
    for (const label of [
      "public pane",
      "public design notes",
      "OTerm @ Home",
      "Sales & Support",
      "Public notes for the North Star launch",
      "Café Notes",
      "C:\\Demo",
    ]) {
      const statusRow = `${"  100% context left".padEnd(119 - label.length)}${label}`;
      expect(isCertifiedPassiveStatusRow(statusRow), `certified: ${label}`).toBe(true);
      const compactRows = makeRows(["› ", "", statusRow, "", "  ? for shortcuts"]);
      expect(
        analyzeLiveViewportMenu(compactRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
          .editableSpan,
        `compact: ${label}`,
      ).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

      const hardRows = makeRows([
        "› ",
        "",
        statusRow,
        "  Public workflow details",
        "  ? for shortcuts",
      ]);
      expect(
        analyzeLiveViewportMenu(hardRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 }).editableSpan,
        `hard: ${label}`,
      ).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

      const realDraftRows = makeRows([
        "› Ask about public wording",
        "  An authored continuation",
        statusRow,
        "  Public workflow details",
        "  ? for shortcuts",
      ]);
      expect(
        analyzeLiveViewportMenu(realDraftRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
          .editableSpan,
        `real-draft: ${label}`,
      ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });
    }
    const authoredAdjacentWithLowerShortcuts = makeRows([
      "› ",
      "  100% context left           Review public notes",
      "",
      "? for shortcuts",
    ]);
    expect(
      analyzeLiveViewportMenu(authoredAdjacentWithLowerShortcuts, {
        ...baseOpts,
        cursorRawY: 0,
        cursorX: 2,
      }).editableSpan,
    ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });

    // Acknowledged multiline draft with empty first line and genuine authored interior blank line
    // keeps ownership across caret at head and caret on the interior blank line.
    const authoredBlankSeparated = makeRows([
      "› ",
      "",
      "  100% context left           Review public notes",
      "",
      "? for shortcuts",
    ]);
    for (const cy of [0, 1] as const) {
      const ackRes = analyzeLiveViewportMenu(authoredBlankSeparated, {
        ...baseOpts,
        cursorRawY: cy,
        cursorX: 2,
        acknowledgedDraftLines: ["", "", "100% context left           Review public notes"],
      });
      expect(ackRes.matchedAcknowledgedDraft, `ack cy=${cy}`).toBe(true);
      expect(ackRes.editableSpan, `ack span cy=${cy}`).toEqual({
        startIdx: 0,
        endIdx: 1,
        isMultiline: true,
      });
    }

    // Bounded physical wrap-seam classification rejects prompts/overlong strings in O(1) while
    // retaining external passive/context component provenance for real wrapped seams.
    expect(classifyWrappedExternalComponent("› public narrative item ".repeat(15))).toBe("none");
    expect(
      classifyWrappedExternalComponent("  gpt-5.4 high · 100% left · C:\\Demo\\worktree"),
    ).toBe("passive_status");
    expect(
      classifyWrappedExternalComponent(
        "  100% context left                 Public notes for the North Star launch",
      ),
    ).toBe("context_status");
    expect(
      shouldBreakWrappedExternalFooterRow(
        "passive_status",
        "← for agents · ? for shortcuts   ⚠ 1 warning · F2 to view",
        null,
      ),
    ).toBe(true);
    expect(
      shouldBreakWrappedExternalFooterRow(
        "context_status",
        "  Public workflow details",
        "  ? for shortcuts",
      ),
    ).toBe(true);
    expect(
      shouldBreakWrappedExternalFooterRow(
        "none",
        "← for agents · ? for shortcuts",
        null,
      ),
    ).toBe(false);

    // 2. R12-04 & R12-05: Boxed interior blockquotes, quoted selectors, and picker/question cue
    //    prose belong to the enclosed editor at both head and tail carets, while real boxed picker
    //    footers aligned with the prompt glyph column remain protected.
    const edge = 60;
    for (const interior of [
      "> Review the public excerpt",
      "› Review the public excerpt",
      "Enter to submit",
      "Question 1/1",
      "Explain the Enter to submit shortcut",
      "Review Question 1/1 from the examples",
    ]) {
      const boxedRows = makeRows([
        `╭${"─".repeat(edge - 1)}╮`,
        `${"│ › ".padEnd(edge)}│`,
        `${`│   ${interior}`.padEnd(edge)}│`,
        `╰${"─".repeat(edge - 1)}╯`,
        "",
        "  gpt-5.4 high · 100% left · C:\\Demo\\",
        "  fixture\\worktree",
        "? for shortcuts",
      ]);
      for (const [cy, cx] of [
        [1, 4],
        [2, 4 + interior.length],
      ] as const) {
        const res = analyzeLiveViewportMenu(boxedRows, {
          ...baseOpts,
          cursorRawY: cy,
          cursorX: cx,
        });
        expect(res.menu, `${interior} @ ${cy}`).toBeNull();
        expect(res.editableSpan, `${interior} @ ${cy}`).toEqual({
          startIdx: 1,
          endIdx: 2,
          isMultiline: true,
        });
      }
    }

    // Real boxed picker with footer aligned at 1 space after `│` (< boxBodyIndent 3) stays protected.
    const realBoxedPicker = makeRows([
      `╭${"─".repeat(edge - 1)}╮`,
      `${"│ Question 1/1: Select an option".padEnd(edge)}│`,
      `${"│ ❯ 1. English".padEnd(edge)}│`,
      `${"│   2. Danish".padEnd(edge)}│`,
      `${"│ ↑/↓ to navigate · Enter to select".padEnd(edge)}│`,
      `╰${"─".repeat(edge - 1)}╯`,
    ]);
    const pickerRes = analyzeLiveViewportMenu(realBoxedPicker, {
      ...baseOpts,
      cursorRawY: 2,
      cursorX: 4,
    });
    expect(pickerRes.menu).not.toBeNull();
    expect(pickerRes.editableSpan).toBeNull();

    // 3. R12-07: Repeated footer-shaped authored rows scale linearly (no O(N^2) suffix rescan).
    const measureCueChecks = (n: number) => {
      const authored = "  plan mode";
      const lines = ["› "];
      for (let i = 0; i < n; i += 1) lines.push(authored, "");
      lines.push("? for shortcuts");
      const rows = makeRows(lines);
      const origTest = RegExp.prototype.test;
      let checks = 0;
      let res: ReturnType<typeof analyzeLiveViewportMenu>;
      RegExp.prototype.test = function patchedTest(value: string) {
        if (value === authored || value === authored.trim()) checks += 1;
        return origTest.call(this, value);
      };
      try {
        res = analyzeLiveViewportMenu(rows, { ...baseOpts, cursorRawY: 0, cursorX: 2 });
      } finally {
        RegExp.prototype.test = origTest;
      }
      expect(res.editableSpan).toEqual({ startIdx: 0, endIdx: n, isMultiline: true });
      return checks;
    };
    const c40 = measureCueChecks(40);
    const c80 = measureCueChecks(80);
    const c120 = measureCueChecks(120);
    expect(c80).toBeLessThanOrEqual(2.4 * c40);
    expect(c120).toBeLessThanOrEqual(3.4 * c40);
  });

  it("bounds semantic footer/status content independently of horizontal alignment width up to 1,000 cols (P16 R13-02/R13-03)", () => {
    const baseOpts = {
      topRawIdx: 0,
      isTopClipped: false,
      isWorkingLine: () => false,
      isBorderedCancelFooter: () => false,
    };

    const alignTwo = (cols: number, left: string, right: string) =>
      `${left}${" ".repeat(Math.max(2, cols - left.length - right.length))}${right}`;

    // R13-02: Wide right-aligned shortcuts/warning footers & wrapped passive status bars across
    // all supported widths (107, 223, 224, 238, 260, 261, 288, 1000 cols).
    for (const cols of [107, 223, 224, 238, 260, 261, 288, 1000]) {
      const wideFooter = alignTwo(
        cols,
        "← for agents · ? for shortcuts",
        "⚠ 1 warning · F2 to view",
      );
      expect(isStandaloneIdleComposerFooter(wideFooter), `wide-footer:${cols}`).toBe(true);
      const boxedWideFooter = `│ ${alignTwo(
        Math.max(70, cols - 4),
        "← for agents · ? for shortcuts",
        "⚠ 1 warning · F2 to view",
      )} │`;
      expect(isStandaloneIdleComposerFooter(boxedWideFooter), `boxed-footer:${cols}`).toBe(true);

      const paddedStatus = "  gpt-5.4 high · 100% left · C:\\Demo\\worktree".padEnd(cols, " ");
      expect(classifyWrappedExternalComponent(paddedStatus), `status:${cols}`).toBe(
        "passive_status",
      );
      expect(
        shouldBreakWrappedExternalFooterRow("passive_status", wideFooter, null),
        `wrap-break:${cols}`,
      ).toBe(true);
    }

    // R13-02 negative controls: mixed authored prose at 1,000 cols, overlong semantic footer,
    // and wide wrapped prompt stay rejected.
    const mixedProse1000 = alignTwo(
      1000,
      "← for agents · ? for shortcuts",
      "Review all public notes",
    );
    expect(isStandaloneIdleComposerFooter(mixedProse1000)).toBe(false);
    expect(shouldBreakWrappedExternalFooterRow("passive_status", mixedProse1000, null)).toBe(false);
    expect(
      isStandaloneIdleComposerFooter(
        `? for shortcuts   ${"plan · ".repeat(35)}high`,
      ),
    ).toBe(false);
    expect(classifyWrappedExternalComponent(`› ${"public narrative ".repeat(60)}`)).toBe("none");

    // R13-03: Right-aligned context-status labels at 260/261/288/1,000 cols stay external across
    // detached layouts (including wide aligned detail rows), while authored/overlong rows do not.
    for (const cols of [260, 261, 288, 1000]) {
      for (const label of ["Café Notes", "C:\\Demo", "Public notes for the North Star launch"]) {
        const ctxRow = alignTwo(cols, "  100% context left", label);
        expect(isCertifiedContextStatusWithRightLabel(ctxRow), `ctx:${cols}:${label}`).toBe(true);
        expect(classifyWrappedExternalComponent(ctxRow), `comp:${cols}:${label}`).toBe(
          "context_status",
        );

        const wideDetail = alignTwo(cols, "  branch: main", "workspace");
        expect(
          shouldBreakWrappedExternalFooterRow("context_status", wideDetail, "  ? for shortcuts"),
          `detail-break:${cols}:${label}`,
        ).toBe(true);

        const detachedRows = makeRows(["› ", "", ctxRow, wideDetail, "  ? for shortcuts"]);
        expect(
          analyzeLiveViewportMenu(detachedRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
            .editableSpan,
          `detached:${cols}:${label}`,
        ).toEqual({ startIdx: 0, endIdx: 0, isMultiline: false });

        // Opposite controls at wide width: adjacent authored row & uncorroborated row stay owned.
        const adjacentRows = makeRows(["› ", ctxRow, "", "  ? for shortcuts"]);
        expect(
          analyzeLiveViewportMenu(adjacentRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
            .editableSpan,
          `adjacent:${cols}:${label}`,
        ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });

        const noShortcutsRows = makeRows(["› ", "", ctxRow]);
        expect(
          analyzeLiveViewportMenu(noShortcutsRows, { ...baseOpts, cursorRawY: 0, cursorX: 2 })
            .editableSpan,
          `no-shortcuts:${cols}:${label}`,
        ).toEqual({ startIdx: 0, endIdx: 1, isMultiline: true });
      }
    }
    expect(
      isCertifiedContextStatusWithRightLabel(`  100% context left${" ".repeat(20)}${"a".repeat(201)}`),
    ).toBe(false);
  });
});
