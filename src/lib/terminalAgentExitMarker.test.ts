import { describe, expect, it } from "vitest";
import {
  buildAgentExitMarkerSuffix,
  formatAgentExitMarker,
  parseAgentExitMarkers,
  planShellCommandExitMarker,
  planTypedEnterExitMarker,
  processAgentExitMarkerChunk,
  splitAgentExitMarkerCarry,
  stripAgentExitMarkers,
  supportsAgentExitMarker,
} from "./terminalAgentExitMarker";

describe("buildAgentExitMarkerSuffix", () => {
  it("builds unix-style suffixes", () => {
    expect(buildAgentExitMarkerSuffix("bash")).toContain("printf");
    expect(buildAgentExitMarkerSuffix("zsh")).toContain("$?");
    expect(buildAgentExitMarkerSuffix("fish")).toContain("$status");
  });

  it("builds PowerShell suffixes", () => {
    const pwsh = buildAgentExitMarkerSuffix("pwsh");
    expect(pwsh).toContain("$LASTEXITCODE");
    expect(pwsh).toContain("$?");
    expect(buildAgentExitMarkerSuffix("powershell")).toContain("Write-Host");
  });

  it("returns null for unsupported shells", () => {
    expect(buildAgentExitMarkerSuffix("cmd")).toBeNull();
    expect(supportsAgentExitMarker("cmd")).toBe(false);
  });
});

describe("parseAgentExitMarkers", () => {
  it("parses one or more markers in a chunk", () => {
    const marker0 = formatAgentExitMarker(0);
    const marker2 = formatAgentExitMarker(2);
    const data = `done${marker0}tail${marker2}`;
    expect(parseAgentExitMarkers(data)).toEqual([
      { exitCode: 0 },
      { exitCode: 2 },
    ]);
  });

  it("parses negative exit codes and treats empty/malformed markers as null (never 0)", () => {
    const data =
      `err\x1b]OTermAgentExit;code=-1073741510\x1b\\` +
      `blank\x1b]OTermAgentExit;code=\x1b\\` +
      `bad\x1b]OTermAgentExit;code=abc\x1b\\tail`;
    expect(parseAgentExitMarkers(data)).toEqual([
      { exitCode: -1073741510 },
      { exitCode: null },
      { exitCode: null },
    ]);
    expect(stripAgentExitMarkers(data)).toBe("errblankbadtail");
  });

  it("strips markers without touching surrounding output", () => {
    const marker = formatAgentExitMarker(137);
    const data = `before${marker}after`;
    expect(stripAgentExitMarkers(data)).toBe("beforeafter");
  });
});

describe("splitAgentExitMarkerCarry", () => {
  it("holds incomplete marker prefixes across chunks", () => {
    const marker = formatAgentExitMarker(9);
    const splitAt = marker.indexOf("code=9");
    const first = `output${marker.slice(0, splitAt)}`;
    const second = `${marker.slice(splitAt)}done`;

    const firstPass = splitAgentExitMarkerCarry(first);
    expect(firstPass.processable).toBe("output");
    expect(firstPass.carry.length).toBeGreaterThan(0);

    const secondPass = processAgentExitMarkerChunk(firstPass.carry, second);
    expect(secondPass.markers).toEqual([{ exitCode: 9 }]);
    expect(secondPass.stripped).toBe("done");
    expect(secondPass.carry).toBe("");
  });
});

describe("planTypedEnterExitMarker & planShellCommandExitMarker (R1-04 & Clarification #4)", () => {
  it("injects exit marker on typed PowerShell/POSIX agent launches when preWriteAgentId is null, never inside an active agent", () => {
    const typedPwsh = planTypedEnterExitMarker({
      data: "\r",
      commandLine: "claude",
      shellId: "pwsh",
      preWriteAgentId: null,
      isSshSession: false,
    });
    expect(typedPwsh.armedAgentId).toBe("claude");
    expect(typedPwsh.payload).toContain("OTermAgentExit;code=");
    expect(typedPwsh.payload.endsWith("\r")).toBe(true);

    // Already inside an active agent: a prompt mentioning another CLI MUST NOT inject or switch
    const insideAgent = planTypedEnterExitMarker({
      data: "\r",
      commandLine: "codex failed to start",
      shellId: "pwsh",
      preWriteAgentId: "claude",
      isSshSession: false,
    });
    expect(insideAgent).toEqual({ payload: "\r", armedAgentId: null });

    // Unsupported shell (cmd) or SSH does not inject
    expect(
      planTypedEnterExitMarker({
        data: "\r",
        commandLine: "codex",
        shellId: "cmd",
        preWriteAgentId: null,
        isSshSession: false,
      }),
    ).toEqual({ payload: "\r", armedAgentId: null });

    // R2-09: standalone \r, \n, \r\n augment cleanly, while combined text+newline chunks pass through verbatim
    for (const eol of ["\r", "\n", "\r\n"] as const) {
      const standalone = planTypedEnterExitMarker({
        data: eol,
        commandLine: "codex",
        shellId: "bash",
        preWriteAgentId: null,
        isSshSession: false,
      });
      expect(standalone.armedAgentId).toBe("codex");
      expect(standalone.payload.endsWith(eol)).toBe(true);
    }

    for (const chunk of [" --help\r", " followup\n", " followup text\r\n", "codex\r", "\x1b[200~codex\r\x1b[201~"]) {
      expect(
        planTypedEnterExitMarker({
          data: chunk,
          commandLine: "codex",
          shellId: "pwsh",
          preWriteAgentId: null,
          isSshSession: false,
        }),
        chunk,
      ).toEqual({ payload: chunk, armedAgentId: null });
    }

    // P4 editor: retire optional exit-marker augmentation whenever effective EOL is unconfirmed
    expect(
      planTypedEnterExitMarker({
        data: "\r",
        commandLine: "codex",
        shellId: "pwsh",
        preWriteAgentId: null,
        isSshSession: false,
        cursorAtEol: false,
      }),
    ).toEqual({ payload: "\r", armedAgentId: null });
  });

  it("shares exit-marker arming across GUI launcher, history rerun, and shell-mode composer commands", () => {
    const guiCodex = planShellCommandExitMarker({
      command: "& 'C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe' --no-daemon",
      shellId: "pwsh",
      preWriteAgentId: null,
      isSshSession: false,
    });
    expect(guiCodex.launchedAgentId).toBe("codex");
    expect(guiCodex.armedExitMarker).toBe(true);
    expect(guiCodex.commandToWrite).toContain("OTermAgentExit;code=");

    const bashClaude = planShellCommandExitMarker({
      command: "claude --model sonnet",
      shellId: "bash",
      preWriteAgentId: null,
      isSshSession: false,
    });
    expect(bashClaude.launchedAgentId).toBe("claude");
    expect(bashClaude.armedExitMarker).toBe(true);
    expect(bashClaude.commandToWrite).toContain("printf");

    // Non-agent shell command or active-agent prompt does not arm
    expect(
      planShellCommandExitMarker({
        command: "git status",
        shellId: "pwsh",
        preWriteAgentId: null,
        isSshSession: false,
      }),
    ).toEqual({ commandToWrite: "git status", launchedAgentId: null, armedExitMarker: false });
    expect(
      planShellCommandExitMarker({
        command: "codex failed to start",
        shellId: "pwsh",
        preWriteAgentId: "claude",
        isSshSession: false,
      }),
    ).toEqual({
      commandToWrite: "codex failed to start",
      launchedAgentId: null,
      armedExitMarker: false,
    });
  });
});
