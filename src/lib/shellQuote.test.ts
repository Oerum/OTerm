import { describe, expect, it } from "vitest";
import { formatTerminalDroppedPaths, quoteForShell, shellQuote } from "./shellQuote";

describe("shellQuote", () => {
  it("leaves safe alphanumeric strings, dots, dashes, and underscores unquoted", () => {
    expect(shellQuote("my-container_123.v1")).toBe("my-container_123.v1");
    expect(shellQuote("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });

  it("quotes strings containing spaces", () => {
    expect(shellQuote("my container")).toBe("'my container'");
  });

  it("quotes strings containing shell metacharacters safely", () => {
    expect(shellQuote("foo; rm -rf /")).toBe("'foo; rm -rf /'");
    expect(shellQuote("$(whoami)")).toBe("'$(whoami)'");
    expect(shellQuote("`id`")).toBe("'`id`'");
    expect(shellQuote("foo && bar")).toBe("'foo && bar'");
    expect(shellQuote("foo | bar")).toBe("'foo | bar'");
    expect(shellQuote("foo > bar")).toBe("'foo > bar'");
    expect(shellQuote("$VAR")).toBe("'$VAR'");
  });

  it("escapes single quotes within the string", () => {
    expect(shellQuote("it's a container")).toBe("'it'\\''s a container'");
    expect(shellQuote("'''")).toBe("''\\'''\\'''\\'''");
  });

  it("safely quotes empty strings", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("quotes strings with double quotes without escaping them inside single quotes", () => {
    expect(shellQuote('container "name"')).toBe("'container \"name\"'");
  });
});

describe("quoteForShell", () => {
  describe("cmd.exe", () => {
    it("wraps in double quotes and strips internal double quotes", () => {
      expect(quoteForShell("my container", "cmd")).toBe('"my container"');
      expect(quoteForShell('foo" && calc.exe && "', "cmd")).toBe('"foo && calc.exe && "');
      expect(quoteForShell("safe_name", "cmd")).toBe('"safe_name"');
      expect(quoteForShell("", "cmd")).toBe('""');
    });
  });

  describe("PowerShell and Elvish", () => {
    it("wraps in single quotes and doubles internal single quotes", () => {
      expect(quoteForShell("my container", "pwsh")).toBe("'my container'");
      expect(quoteForShell("it's a test", "pwsh")).toBe("'it''s a test'");
      expect(quoteForShell("my container", "powershell")).toBe("'my container'");
      expect(quoteForShell("it's a test", "powershell")).toBe("'it''s a test'");
      expect(quoteForShell("$env:PATH; rm -rf", "pwsh")).toBe("'$env:PATH; rm -rf'");
      expect(quoteForShell("", "pwsh")).toBe("''");
      expect(quoteForShell("it's\\a $(test)", "elvish")).toBe("'it''s\\a $(test)'");
    });

    it("doubles Unicode smart single quotes in PowerShell without altering them in Elvish", () => {
      const smartPayload = "a\u2018b\u2019c\u201ad\u201b; calc #";
      expect(quoteForShell(smartPayload, "pwsh")).toBe(
        "'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201b; calc #'",
      );
      expect(quoteForShell(smartPayload, "powershell")).toBe(
        "'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201b; calc #'",
      );
      expect(quoteForShell(smartPayload, "elvish")).toBe(`'${smartPayload}'`);
    });
  });

  describe("Fish", () => {
    it("escapes backslashes before single quotes inside single-quoted literals", () => {
      expect(quoteForShell("my container", "fish")).toBe("'my container'");
      expect(quoteForShell("it's a test", "fish")).toBe("'it\\'s a test'");
      expect(quoteForShell("dir\\'; echo sub", "fish")).toBe("'dir\\\\\\'; echo sub'");
      expect(quoteForShell("trailing\\", "fish")).toBe("'trailing\\\\'");
      expect(quoteForShell("$PATH; (id)", "fish")).toBe("'$PATH; (id)'");
      expect(quoteForShell("", "fish")).toBe("''");
    });
  });

  describe("Nushell", () => {
    it("uses single quotes when free of apostrophes and escaped double quotes otherwise", () => {
      expect(quoteForShell("my container", "nu")).toBe("'my container'");
      expect(quoteForShell("C:\\Users\\demo", "nu")).toBe("'C:\\Users\\demo'");
      expect(quoteForShell("$(id); $env:PATH", "nu")).toBe("'$(id); $env:PATH'");
      expect(quoteForShell("it's \"a\\b\" $(id)", "nu")).toBe('"it\'s \\"a\\\\b\\" $(id)"');
      expect(quoteForShell("", "nu")).toBe("''");
    });
  });

  describe("POSIX shells and default fallback", () => {
    it("delegates to shellQuote for bash, zsh, and undefined", () => {
      expect(quoteForShell("simple", "bash")).toBe("simple");
      expect(quoteForShell("simple")).toBe("simple");
      expect(quoteForShell("with space", "bash")).toBe("'with space'");
      expect(quoteForShell("it's", "zsh")).toBe("'it'\\''s'");
      expect(quoteForShell("")).toBe("''");
    });
  });

  describe("control character sanitization", () => {
    it("strips CR, LF, ESC, NUL, and other control characters across all shells", () => {
      const payload = "safe\r\ncalc\x03\x1b[31m\x00\x7f";
      expect(quoteForShell(payload, "cmd")).toBe('"safecalc[31m"');
      expect(quoteForShell(payload, "pwsh")).toBe("'safecalc[31m'");
      expect(quoteForShell(payload, "elvish")).toBe("'safecalc[31m'");
      expect(quoteForShell(payload, "fish")).toBe("'safecalc[31m'");
      expect(quoteForShell(payload, "nu")).toBe("'safecalc[31m'");
      expect(quoteForShell(payload, "bash")).toBe("'safecalc[31m'");
    });
  });
});

describe("formatTerminalDroppedPaths", () => {
  it("quotes each dropped path for the target shell and strips control characters", () => {
    expect(
      formatTerminalDroppedPaths(["/tmp/my file.txt", "/tmp/a\nb; $(id)"], "bash"),
    ).toBe("'/tmp/my file.txt' '/tmp/ab; $(id)'");
    expect(
      formatTerminalDroppedPaths(["/tmp/o\\'brien"], "fish"),
    ).toBe("'/tmp/o\\\\\\'brien'");
    expect(
      formatTerminalDroppedPaths(["/tmp/o'brien"], "nu"),
    ).toBe('"/tmp/o\'brien"');
    expect(
      formatTerminalDroppedPaths(["C:\\Program Files\\o'brien"], "pwsh"),
    ).toBe("'C:\\Program Files\\o''brien'");
    expect(
      formatTerminalDroppedPaths(["C:\\Users\\o\u2019brien; calc #"], "pwsh"),
    ).toBe("'C:\\Users\\o\u2019\u2019brien; calc #'");
  });

  it("ignores empty and control-character-only entries and handles empty lists", () => {
    expect(formatTerminalDroppedPaths([], "bash")).toBe("");
    expect(formatTerminalDroppedPaths(["", "\r\n\x1b", "/tmp/file.txt"], "bash")).toBe(
      "'/tmp/file.txt'",
    );
  });
});
