import { describe, expect, it } from "vitest";
import { diffWords } from "./wordDiff";

describe("diffWords", () => {
  it("should match identical strings", () => {
    const oldStr = "const foo = 42;";
    const newStr = "const foo = 42;";
    const { oldChunks, newChunks } = diffWords(oldStr, newStr);

    expect(oldChunks).toEqual([
      { type: "common", text: "const" },
      { type: "common", text: " " },
      { type: "common", text: "foo" },
      { type: "common", text: " " },
      { type: "common", text: "=" },
      { type: "common", text: " " },
      { type: "common", text: "42" },
      { type: "common", text: ";" },
    ]);
    expect(newChunks).toEqual(oldChunks);
  });

  it("should identify word updates", () => {
    const oldStr = "let countCollapsed = ref(false);";
    const newStr = "let countCollapse = ref(true);";
    const { oldChunks, newChunks } = diffWords(oldStr, newStr);

    // Checks old chunks
    const removedCount = oldChunks.filter((c) => c.type === "removed");
    const addedInOld = oldChunks.filter((c) => c.type === "added");
    expect(removedCount.map((c) => c.text)).toEqual(["countCollapsed", "false"]);
    expect(addedInOld).toHaveLength(0);

    // Checks new chunks
    const addedCount = newChunks.filter((c) => c.type === "added");
    const removedInNew = newChunks.filter((c) => c.type === "removed");
    expect(addedCount.map((c) => c.text)).toEqual(["countCollapse", "true"]);
    expect(removedInNew).toHaveLength(0);
  });

  it("handles empty inputs", () => {
    expect(diffWords("", "")).toEqual({ oldChunks: [], newChunks: [] });
    expect(diffWords("", "hello world")).toEqual({
      oldChunks: [],
      newChunks: [
        { type: "added", text: "hello" },
        { type: "added", text: " " },
        { type: "added", text: "world" },
      ],
    });
    expect(diffWords("hello world", "")).toEqual({
      oldChunks: [
        { type: "removed", text: "hello" },
        { type: "removed", text: " " },
        { type: "removed", text: "world" },
      ],
      newChunks: [],
    });
  });

  it("returns distinct chunk objects for identical strings", () => {
    const { oldChunks, newChunks } = diffWords("a b", "a b");
    expect(oldChunks).toEqual(newChunks);
    expect(oldChunks[0]).not.toBe(newChunks[0]);
  });

  it("preserves whole-token boundaries when trimming prefix and suffix", () => {
    const { oldChunks, newChunks } = diffWords("fooBar", "fooBaz");
    expect(oldChunks).toEqual([{ type: "removed", text: "fooBar" }]);
    expect(newChunks).toEqual([{ type: "added", text: "fooBaz" }]);
  });

  it("does not overlap trimmed prefix and suffix on repeated tokens", () => {
    const cases: [string, string, string[]][] = [
      ["a a", "a", ["a"]],
      ["a", "a a", ["a"]],
      ["a a a", "a a", ["a", " ", "a"]],
      ["a b a", "a a", ["a", " ", "a"]],
    ];
    for (const [oldStr, newStr, expectedCommon] of cases) {
      const { oldChunks, newChunks } = diffWords(oldStr, newStr);
      expect(oldChunks.map((c) => c.text).join("")).toBe(oldStr);
      expect(newChunks.map((c) => c.text).join("")).toBe(newStr);
      const oldCommon = oldChunks.filter((c) => c.type === "common").map((c) => c.text);
      const newCommon = newChunks.filter((c) => c.type === "common").map((c) => c.text);
      expect(oldCommon).toEqual(expectedCommon);
      expect(newCommon).toEqual(expectedCommon);
    }
  });

  it("handles pure insertion, deletion, and single-token replacement", () => {
    expect(diffWords("a b c", "a b x y c")).toEqual({
      oldChunks: [
        { type: "common", text: "a" },
        { type: "common", text: " " },
        { type: "common", text: "b" },
        { type: "common", text: " " },
        { type: "common", text: "c" },
      ],
      newChunks: [
        { type: "common", text: "a" },
        { type: "common", text: " " },
        { type: "common", text: "b" },
        { type: "common", text: " " },
        { type: "added", text: "x" },
        { type: "added", text: " " },
        { type: "added", text: "y" },
        { type: "added", text: " " },
        { type: "common", text: "c" },
      ],
    });
    expect(diffWords("a b x y c", "a b c")).toEqual({
      oldChunks: [
        { type: "common", text: "a" },
        { type: "common", text: " " },
        { type: "common", text: "b" },
        { type: "common", text: " " },
        { type: "removed", text: "x" },
        { type: "removed", text: " " },
        { type: "removed", text: "y" },
        { type: "removed", text: " " },
        { type: "common", text: "c" },
      ],
      newChunks: [
        { type: "common", text: "a" },
        { type: "common", text: " " },
        { type: "common", text: "b" },
        { type: "common", text: " " },
        { type: "common", text: "c" },
      ],
    });
    expect(diffWords("let x = oldName;", "let x = newName;").oldChunks.filter((c) => c.type === "removed")).toEqual([
      { type: "removed", text: "oldName" },
    ]);
    expect(diffWords("let x = oldName;", "let x = newName;").newChunks.filter((c) => c.type === "added")).toEqual([
      { type: "added", text: "newName" },
    ]);
  });

  it("handles multi-token edits inside shared prefix and suffix", () => {
    const oldStr = "const a = foo(1, 2);";
    const newStr = "const a = bar(3, 2);";
    const { oldChunks, newChunks } = diffWords(oldStr, newStr);
    expect(oldChunks.map((c) => c.text).join("")).toBe(oldStr);
    expect(newChunks.map((c) => c.text).join("")).toBe(newStr);
    expect(oldChunks.filter((c) => c.type === "removed").map((c) => c.text)).toEqual(["foo", "1"]);
    expect(newChunks.filter((c) => c.type === "added").map((c) => c.text)).toEqual(["bar", "3"]);
  });

  it("reconstructs large lines with a small middle edit", () => {
    const prefix = Array.from({ length: 400 }, (_, i) => `tok${i}`).join(" ");
    const suffix = Array.from({ length: 400 }, (_, i) => `end${i}`).join(" ");
    const oldStr = `${prefix} oldValue ${suffix}`;
    const newStr = `${prefix} newValue ${suffix}`;
    const { oldChunks, newChunks } = diffWords(oldStr, newStr);
    expect(oldChunks.map((c) => c.text).join("")).toBe(oldStr);
    expect(newChunks.map((c) => c.text).join("")).toBe(newStr);
    expect(oldChunks.filter((c) => c.type === "removed").map((c) => c.text)).toEqual(["oldValue"]);
    expect(newChunks.filter((c) => c.type === "added").map((c) => c.text)).toEqual(["newValue"]);
  });
});
