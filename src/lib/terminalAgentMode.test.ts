import { submitStrategyForAgent } from "./agentComposerSubmit";
import parityCases from "./terminalAgentMode.fixtures.json";
import { describe, expect, it, vi } from "vitest";
import {
  CLI_AGENTS,
  buildAgentLaunchCommand,
  commandHasAgentPromptArg,
  formatShellExecutableInvocation,
  needsCodexNoDaemonProbe,
  resolveAgentLaunchCommand,
  supportsUnslothRuntime,
  detectCliAgent,
  isAgentExitCommand,
  isAgentLaunchCommand,
  readAgyLaunchLiteral,
  type CliAgentId,
} from "./terminalAgentMode";
import { parseCodexMcpLaunchInfo } from "./terminalMcpApi";
import { inheritTabGroupMembership } from "./terminalGroupScope";

const oterm_AGENT_IDS: CliAgentId[] = [
  "claude",
  "gemini",
  "codex",
  "opencode",
  "copilot",
  "cursor",
  "amp",
  "droid",
  "pi",
  "auggie",
  "goose",
  "hermes",
  "vibe",
];

describe("detectCliAgent", () => {
  it("recognizes every registered CLI agent by direct command", () => {
    for (const agent of CLI_AGENTS) {
      for (const prefix of agent.commandPrefixes) {
        expect(detectCliAgent(prefix)).toBe(agent.id);
        expect(detectCliAgent(`  ${prefix}  --help`)).toBe(agent.id);
      }
    }
  });

  it("covers all oterm agents plus agy", () => {
    const ids = new Set(CLI_AGENTS.map((agent) => agent.id));
    for (const id of oterm_AGENT_IDS) {
      expect(ids.has(id)).toBe(true);
    }
    expect(ids.has("agy")).toBe(true);
    expect(ids.size).toBe(25);
  });

  it("maps vibe-acp to vibe", () => {
    expect(detectCliAgent("vibe-acp")).toBe("vibe");
    expect(detectCliAgent("vibe-acp run")).toBe("vibe");
  });

  it("maps Cursor CLI agent command to cursor", () => {
    expect(detectCliAgent("agent")).toBe("cursor");
    expect(detectCliAgent("agent --resume")).toBe("cursor");
  });

  it("detects package runner invocations", () => {
    expect(detectCliAgent("npx @anthropic-ai/claude-code")).toBe("claude");
    expect(detectCliAgent("npx @openai/codex")).toBe("codex");
    expect(detectCliAgent("pnpm dlx opencode")).toBe("opencode");
    expect(detectCliAgent("bunx @sourcegraph/amp")).toBe("amp");
    expect(detectCliAgent("bun agy")).toBe("agy");
  });

  it("prefers the launched package over later provider/model flags", () => {
    expect(detectCliAgent("bun agy --model gemini")).toBe("agy");
    expect(detectCliAgent("npx agy run --provider gemini")).toBe("agy");
  });

  it("returns null for normal shell commands", () => {
    expect(detectCliAgent("git status")).toBeNull();
    expect(detectCliAgent("npm install")).toBeNull();
    expect(detectCliAgent("echo hello")).toBeNull();
    expect(detectCliAgent("")).toBeNull();
  });

  it("keeps isAgentLaunchCommand in sync with detectCliAgent", () => {
    expect(isAgentLaunchCommand("claude")).toBe(true);
    expect(isAgentLaunchCommand("ls")).toBe(false);
    expect(isAgentLaunchCommand("npx codex")).toBe(true);
  });

  it("assigns logo files for oterm agents with bundled assets", () => {
    const withLogo = [
      "claude",
      "gemini",
      "codex",
      "opencode",
      "copilot",
      "cursor",
      "amp",
      "droid",
      "pi",
      "auggie",
      "goose",
      "agy",
    ] as const;
    for (const id of withLogo) {
      const agent = CLI_AGENTS.find((entry) => entry.id === id);
      expect(agent?.logoFile).toBeTruthy();
    }
  });

  it("uses initial fallback for agents without bundled logos", () => {
    for (const id of ["hermes", "vibe"] as const) {
      const agent = CLI_AGENTS.find((entry) => entry.id === id);
      expect(agent?.logoFile).toBeNull();
    }
  });
});

describe("isAgentExitCommand", () => {
  it("recognizes slash-prefixed quit commands", () => {
    expect(isAgentExitCommand("/quit")).toBe(true);
    expect(isAgentExitCommand("quit")).toBe(true);
    expect(isAgentExitCommand("exit")).toBe(true);
    expect(isAgentExitCommand("agy")).toBe(false);
  });
});

interface SharedAgentFixtureCase {
  command: string;
  argv: string[];
  expected: CliAgentId | null;
  hasInitialPrompt?: boolean;
  nativeForeground?: boolean;
}

const typedParityCases = parityCases as readonly SharedAgentFixtureCase[];

describe("shared native/frontend command detection", () => {
  it.each(typedParityCases)("$command -> $expected", ({ command, expected, hasInitialPrompt }) => {
    expect(detectCliAgent(command)).toBe(expected);
    if (hasInitialPrompt !== undefined) {
      expect(commandHasAgentPromptArg(command)).toBe(hasInitialPrompt);
    }
  });
  it("builds fixed commands for all 25 agents and supported runtimes", () => {
    for (const agent of CLI_AGENTS) {
      expect(detectCliAgent(buildAgentLaunchCommand({ agentId: agent.id }))).toBe(agent.id);
      if (supportsUnslothRuntime(agent.id)) {
        const command = buildAgentLaunchCommand({ agentId: agent.id, runtime: "unsloth" });
        expect(detectCliAgent(command)).toBe(agent.id);
        expect(command.endsWith(" --persist")).toBe(["codex", "hermes", "pi"].includes(agent.id));
      } else {
        expect(() => buildAgentLaunchCommand({ agentId: agent.id, runtime: "unsloth" })).toThrow();
      }
    }
  });
});

it("new agents retain the existing default submit strategy", () => {
  for (const id of ["cline", "aider", "kilo", "kimi", "kiro", "qwen", "continue", "codebuff", "crush", "rovodev", "omp"] as const) {
    expect(submitStrategyForAgent(id)).toBe("inline");
  }
});

describe("Codex MCP-aware launch resolution and safe cross-shell quoting", () => {
  it("validates terminal_mcp_codex_launch payloads and rejects relative, extended, or malformed paths", () => {
    expect(
      parseCodexMcpLaunchInfo({
        program: "C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe",
        supportsNoDaemon: true,
      }),
    ).toEqual({
      program: "C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe",
      supportsNoDaemon: true,
    });
    expect(parseCodexMcpLaunchInfo({ program: "/usr/local/bin/codex", supportsNoDaemon: false })).toEqual({
      program: "/usr/local/bin/codex",
      supportsNoDaemon: false,
    });
    expect(parseCodexMcpLaunchInfo(null)).toBeNull();
    expect(parseCodexMcpLaunchInfo({ program: "codex.exe", supportsNoDaemon: true })).toBeNull();
    expect(
      parseCodexMcpLaunchInfo({ program: "\\\\?\\C:\\codex\\codex.exe", supportsNoDaemon: true }),
    ).toBeNull();
    expect(
      parseCodexMcpLaunchInfo({ program: "/usr/bin/codex\nrm -rf /", supportsNoDaemon: true }),
    ).toBeNull();
    expect(parseCodexMcpLaunchInfo({ program: "/usr/bin/codex", supportsNoDaemon: "yes" })).toBeNull();
  });

  it("quotes trusted absolute Codex paths per shell and retains ordinary launch on ambiguous/unsupported shells", async () => {
    const winProgram = "C:\\Program Files\\OpenAI\\O'Brien\\codex.exe";
    const posixProgram = "/opt/my tools/o'brien/codex";

    expect(formatShellExecutableInvocation(winProgram, "pwsh", ["--no-daemon"])).toBe(
      "& 'C:\\Program Files\\OpenAI\\O''Brien\\codex.exe' --no-daemon",
    );
    expect(formatShellExecutableInvocation(winProgram, "powershell", ["--no-daemon"])).toBe(
      "& 'C:\\Program Files\\OpenAI\\O''Brien\\codex.exe' --no-daemon",
    );
    expect(formatShellExecutableInvocation(posixProgram, "bash", ["--no-daemon"])).toBe(
      "'/opt/my tools/o'\\''brien/codex' --no-daemon",
    );
    expect(formatShellExecutableInvocation(posixProgram, "zsh", [])).toBe(
      "'/opt/my tools/o'\\''brien/codex'",
    );
    expect(formatShellExecutableInvocation(posixProgram, "fish", ["--no-daemon"])).toBe(
      "'/opt/my tools/o\\'brien/codex' --no-daemon",
    );
    expect(formatShellExecutableInvocation("/usr/local/bin/codex", "nu", ["--no-daemon"])).toBe(
      "^'/usr/local/bin/codex' --no-daemon",
    );
    expect(formatShellExecutableInvocation(posixProgram, "nu", ["--no-daemon"])).toBeNull();
    expect(
      formatShellExecutableInvocation("C:\\Program Files\\OpenAI\\codex.exe", "cmd", ["--no-daemon"]),
    ).toBe('"C:\\Program Files\\OpenAI\\codex.exe" --no-daemon');
    // Ambiguous cmd interpolation (%VAR%, !, ^) and unsupported shells (wsl, elvish) fail safe to null.
    expect(
      formatShellExecutableInvocation("C:\\Users\\100%dev\\codex.exe", "cmd", ["--no-daemon"]),
    ).toBeNull();
    expect(formatShellExecutableInvocation(winProgram, "wsl", ["--no-daemon"])).toBeNull();
    expect(formatShellExecutableInvocation(winProgram, "elvish", ["--no-daemon"])).toBeNull();

    // Every safely formatted command still detects as codex with zero false prompt args.
    for (const formatted of [
      formatShellExecutableInvocation(winProgram, "pwsh", ["--no-daemon"])!,
      formatShellExecutableInvocation(posixProgram, "bash", ["--no-daemon"])!,
      formatShellExecutableInvocation(posixProgram, "fish", ["--no-daemon"])!,
      formatShellExecutableInvocation("/usr/local/bin/codex", "nu", ["--no-daemon"])!,
      formatShellExecutableInvocation("C:\\Program Files\\OpenAI\\codex.exe", "cmd", ["--no-daemon"])!,
    ]) {
      expect(detectCliAgent(formatted)).toBe("codex");
      expect(commandHasAgentPromptArg(formatted)).toBe(false);
    }

    const probeFound = vi.fn(async () => ({
      program: "C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe",
      supportsNoDaemon: true,
    }));
    const probeNoFlag = vi.fn(async () => ({
      program: "/usr/local/bin/codex",
      supportsNoDaemon: false,
    }));
    const probeNull = vi.fn(async () => null);
    const probeErr = vi.fn(async () => {
      throw new Error("probe failed");
    });

    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        { terminalMcpEnabled: true, shellId: "pwsh", probeCodexLaunch: probeFound },
      ),
    ).toBe("& 'C:\\Program Files\\OpenAI\\Codex\\bin\\codex.exe' --no-daemon");
    expect(probeFound).toHaveBeenCalledTimes(1);

    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        { terminalMcpEnabled: true, shellId: "bash", probeCodexLaunch: probeNoFlag },
      ),
    ).toBe("'/usr/local/bin/codex'");

    // Ambiguous cmd path or missing/errored probe retains ordinary `codex` without `--no-daemon`.
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        {
          terminalMcpEnabled: true,
          shellId: "cmd",
          probeCodexLaunch: async () => ({ program: "C:\\Users\\100%dev\\codex.exe", supportsNoDaemon: true }),
        },
      ),
    ).toBe("codex");
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        { terminalMcpEnabled: true, shellId: "pwsh", probeCodexLaunch: probeNull },
      ),
    ).toBe("codex");
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        { terminalMcpEnabled: true, shellId: "pwsh", probeCodexLaunch: probeErr },
      ),
    ).toBe("codex");

    // Disabled MCP, Unsloth runtime, and non-Codex agents NEVER call the probe.
    const unusedProbe = vi.fn(async () => ({ program: "/usr/local/bin/codex", supportsNoDaemon: true }));
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "native" },
        { terminalMcpEnabled: false, shellId: "pwsh", probeCodexLaunch: unusedProbe },
      ),
    ).toBe("codex");
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "codex", runtime: "unsloth" },
        { terminalMcpEnabled: true, shellId: "pwsh", probeCodexLaunch: unusedProbe },
      ),
    ).toBe("unsloth start codex --persist");
    expect(
      await resolveAgentLaunchCommand(
        { agentId: "claude", runtime: "native" },
        { terminalMcpEnabled: true, shellId: "pwsh", probeCodexLaunch: unusedProbe },
      ),
    ).toBe("claude");
    expect(unusedProbe).not.toHaveBeenCalled();

    expect(needsCodexNoDaemonProbe({ agentId: "codex", runtime: "native" }, true)).toBe(true);
    expect(needsCodexNoDaemonProbe({ agentId: "codex", runtime: "unsloth" }, true)).toBe(false);
    expect(needsCodexNoDaemonProbe({ agentId: "claude", runtime: "native" }, true)).toBe(false);
    expect(needsCodexNoDaemonProbe({ agentId: "codex", runtime: "native" }, false)).toBe(false);

    // Originating tab category snapshotted before async probe stays intact if user switches tabs,
    // and fails closed to unresolved if its group is deleted mid-probe.
    const groups = [{ id: "g1" }, { id: "g2" }];
    const snapshot = inheritTabGroupMembership({ groupId: "g1", groupScope: "group" }, groups);
    expect(inheritTabGroupMembership(snapshot, groups)).toEqual({ groupId: "g1", groupScope: "group" });
    expect(inheritTabGroupMembership(snapshot, [{ id: "g2" }])).toEqual({
      groupId: null,
      groupScope: "unresolved",
    });
  });
});

describe("commandHasAgentPromptArg (R1-05 provider-aware CLI parser)", () => {
  it("does not treat flags, option values, resume/fork IDs, or runner wrappers as initial prompts", () => {
    for (const cmd of [
      "codex",
      "codex --no-daemon",
      "codex --no-daemon resume --last",
      "codex resume 0194abc-123",
      "codex fork 0194abc-123",
      "codex -m o3 -C /tmp/work",
      "codex --unknown-option value",
      "codex agents",
      "codex doctor",
      "codex review --uncommitted",
      "codex update",
      "codex plugin list",
      "codex -i a.png b.png",
      "codex --model review fork conversation-id",
      'codex "hello" --help',
      "claude",
      "claude --model sonnet",
      "claude -r sess-42",
      "claude --resume",
      "claude --permission-mode plan",
      "claude remote-control",
      "claude agents",
      "claude --allowedTools Read Edit",
      "claude --disallowedTools Bash Edit",
      "claude --mcp-config a.json b.json --strict-mcp-config",
      "claude --add-dir /tmp/a /tmp/b",
      "claude --worktree feature-branch",
      "claude --remote-control my-session",
      'claude -cp "hello"',
      "claude --worktree --tmux",
      "unsloth start codex --persist",
      "unsloth start claude",
      "npx -y @openai/codex",
      "pnpm dlx @anthropic-ai/claude-code",
      "agy",
      "agy --theme dark",
      "agy --sandbox",
      "agy acp",
      "agy agents",
      "agy models",
      "agy daemon",
      'agy -i "hello" --help',
      "acli rovodev run",
    ]) {
      expect(commandHasAgentPromptArg(cmd), cmd).toBe(false);
    }
  });

  it("detects genuine explicit initial prompt arguments across Codex, Claude, Agy, and wrappers", () => {
    for (const cmd of [
      "codex Hello",
      'codex "fix failing tests"',
      'codex --no-daemon "fix failing tests"',
      'codex -m o3 "fix failing tests"',
      'codex -mo3 "fix failing tests"',
      'codex -i a.png -- "describe image"',
      'codex -- agents',
      'codex exec "summarize diff"',
      'codex resume --last "continue fixing"',
      'codex resume 0194abc "continue fixing"',
      'claude "explain this error"',
      'claude --model sonnet "explain this error"',
      'claude -p "summarize git status"',
      'claude -r sess-42 "continue work"',
      'claude --allowedTools Read Edit -- "fix tests"',
      'claude --allowedTools Read Edit -m sonnet "fix tests"',
      'claude -- agents',
      'agy -i "hello from interactive"',
      'agy --sandbox -i "hello from interactive"',
      'agy --prompt-interactive "hello from interactive"',
      'agy -p "one shot prompt"',
      'agy --prompt="inline prompt"',
      'npx -y @openai/codex "fix bug"',
    ]) {
      expect(commandHasAgentPromptArg(cmd), cmd).toBe(true);
    }
  });

  it("extracts only unambiguous Agy and Gemini launch literals and preserves their exact whitespace", () => {
    expect(readAgyLaunchLiteral('agy --sandbox --prompt-interactive="Echo  this."')).toBe("Echo  this.");
    expect(readAgyLaunchLiteral("agy -i 'Echo this.'")).toBe("Echo this.");
    expect(readAgyLaunchLiteral('gemini "Echo this."')).toBe("Echo this.");
    expect(readAgyLaunchLiteral('gemini -i "Echo this."')).toBe("Echo this.");
    for (const command of [
      'agy -i "Echo this.',
      'agy -i "A""B"',
      'agy -i "A"suffix',
      'agy -i "$variable"',
      'agy -i "one" --prompt-interactive="two"',
      'npx @google/antigravity -i "Echo this."',
      'agy --unknown -i "Echo this."',
      'agy -i "trailing "',
      'gemini -i "one" -i "two"',
    ]) expect(readAgyLaunchLiteral(command), command).toBeNull();
    expect(commandHasAgentPromptArg('agy -i "one" --prompt-interactive="two"')).toBe(true);
  });

  it.each(["?", "[]", "&", "*", "#", "~", "{}", "()", "<>", ";", "|", "^", "^&"])(
    "keeps %s literal inside a closed double-quoted Agy prompt only", (punctuation) => {
      expect(readAgyLaunchLiteral(`agy -i "Keep  ${punctuation} unchanged."`)).toBe(`Keep  ${punctuation} unchanged.`);
      expect(readAgyLaunchLiteral(`agy -i ${punctuation}`)).toBeNull();
      expect(readAgyLaunchLiteral(`agy -i 'Keep ${punctuation} unchanged.'`)).toBeNull();
    },
  );

  it.each(['$variable', '%PROMPT%', '!PROMPT!', '`literal', '\\literal', '"embedded"'])(
    "fails closed on expansion or quote ambiguity inside a double-quoted Agy prompt: %s", (text) => {
      expect(readAgyLaunchLiteral(`agy -i "Ask ${text}?"`)).toBeNull();
    },
  );

  it.each(["agy", "gemini"])("rejects raw PowerShell splats without changing %s literal or launch detection", (agent) => {
    const command = `${agent} -i @FixturePrompt`;
    expect(commandHasAgentPromptArg(command)).toBe(true);
    expect(readAgyLaunchLiteral(command)).toBeNull();
    expect(readAgyLaunchLiteral(`${agent} -i "@FixturePrompt"`)).toBe("@FixturePrompt");
    expect(readAgyLaunchLiteral(`${agent} -i mail@name`)).toBe("mail@name");
    expect(readAgyLaunchLiteral(`${agent} --prompt=@FixturePrompt`)).toBe("@FixturePrompt");
    expect(readAgyLaunchLiteral(`${agent} --prompt="@FixturePrompt"`)).toBe("@FixturePrompt");
  });
});
