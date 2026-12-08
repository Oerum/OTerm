import agyLogo from "../assets/cli-agents/agy.svg";
import ampLogo from "../assets/cli-agents/amp.svg";
import auggieLogo from "../assets/cli-agents/auggie.svg";
import claudeLogo from "../assets/cli-agents/claude.svg";
import copilotLogo from "../assets/cli-agents/copilot.svg";
import cursorLogo from "../assets/cli-agents/cursor.svg";
import droidLogo from "../assets/cli-agents/droid.svg";
import geminiLogo from "../assets/cli-agents/gemini_cli.svg";
import gooseLogo from "../assets/cli-agents/goose.svg";
import openaiLogo from "../assets/cli-agents/openai.svg";
import opencodeLogo from "../assets/cli-agents/opencode.svg";
import piLogo from "../assets/cli-agents/pi.svg";

export type CliAgentId =
  | "claude"
  | "gemini"
  | "codex"
  | "opencode"
  | "copilot"
  | "cursor"
  | "amp"
  | "droid"
  | "pi"
  | "auggie"
  | "goose"
  | "hermes"
  | "vibe"
  | "agy"
  | "cline"
  | "aider"
  | "kilo"
  | "kimi"
  | "kiro"
  | "qwen"
  | "continue"
  | "codebuff"
  | "crush"
  | "rovodev"
  | "omp";

export interface CliAgentDefinition {
  id: CliAgentId;
  commandPrefixes: readonly string[];
  displayName: string;
  brandColor: string;
  logoFile: string | null;
  launchCommand?: string;
  docsUrl?: string;
  /** Exact package names for supported package runners. */
  packageHints: readonly string[];
}

export const CLI_AGENTS: readonly CliAgentDefinition[] = [
  {
    id: "claude",
    commandPrefixes: ["claude"],
    displayName: "Claude Code",
    brandColor: "#D97757",
    logoFile: claudeLogo,
    packageHints: ["claude", "@anthropic-ai/claude-code"],
  },
  {
    id: "gemini",
    commandPrefixes: ["gemini"],
    displayName: "Gemini",
    brandColor: "#4285F4",
    logoFile: geminiLogo,
    packageHints: ["gemini", "@google/gemini-cli"],
  },
  {
    id: "agy",
    commandPrefixes: ["agy"],
    displayName: "Agy",
    brandColor: "#00D4AA",
    logoFile: agyLogo,
    packageHints: ["agy"],
  },
  {
    id: "codex",
    commandPrefixes: ["codex"],
    displayName: "Codex",
    brandColor: "#000000",
    logoFile: openaiLogo,
    packageHints: ["codex", "@openai/codex"],
  },
  {
    id: "opencode",
    commandPrefixes: ["opencode"],
    displayName: "OpenCode",
    brandColor: "#808080",
    logoFile: opencodeLogo,
    packageHints: ["opencode", "opencode-ai"],
  },
  {
    id: "copilot",
    commandPrefixes: ["copilot"],
    displayName: "Copilot",
    brandColor: "#8534F3",
    logoFile: copilotLogo,
    packageHints: ["copilot", "@github/copilot"],
  },
  {
    id: "cursor",
    commandPrefixes: ["agent"],
    displayName: "Cursor",
    brandColor: "#26251E",
    logoFile: cursorLogo,
    packageHints: ["cursor"],
  },
  {
    id: "amp",
    commandPrefixes: ["amp"],
    displayName: "Amp",
    brandColor: "#F34E3F",
    logoFile: ampLogo,
    packageHints: ["amp", "@sourcegraph/amp"],
  },
  {
    id: "droid",
    commandPrefixes: ["droid"],
    displayName: "Droid",
    brandColor: "#FFFFFF",
    logoFile: droidLogo,
    packageHints: ["droid"],
  },
  {
    id: "pi",
    commandPrefixes: ["pi"],
    displayName: "Pi",
    brandColor: "#FFFFFF",
    logoFile: piLogo,
    packageHints: ["pi", "@mariozechner/pi-coding-agent", "@earendil-works/pi-coding-agent"],
  },
  {
    id: "auggie",
    commandPrefixes: ["auggie"],
    displayName: "Auggie",
    brandColor: "#FFFFFF",
    logoFile: auggieLogo,
    packageHints: ["auggie", "@augmentcode/auggie"],
  },
  {
    id: "goose",
    commandPrefixes: ["goose"],
    displayName: "Goose",
    brandColor: "#101010",
    logoFile: gooseLogo,
    packageHints: ["goose"],
  },
  {
    id: "hermes",
    commandPrefixes: ["hermes"],
    displayName: "Hermes",
    brandColor: "#7C3AED",
    logoFile: null,
    packageHints: ["hermes"],
  },
  {
    id: "vibe",
    commandPrefixes: ["vibe", "vibe-acp"],
    displayName: "Mistral Vibe",
    brandColor: "#FA520F",
    logoFile: null,
    packageHints: ["vibe"],
  },
  {
    id: "cline",
    commandPrefixes: ["cline"],
    displayName: "Cline",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["cline"],
    docsUrl: "https://docs.cline.bot/getting-started/installing-cline",
  },
  {
    id: "aider",
    commandPrefixes: ["aider"],
    displayName: "Aider",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["aider", "aider-chat"],
    docsUrl: "https://aider.chat/docs/install.html",
  },
  {
    id: "kilo",
    commandPrefixes: ["kilo"],
    displayName: "Kilo Code",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["kilo", "@kilocode/cli"],
    docsUrl: "https://kilo.ai/docs/code-with-ai/platforms/cli",
  },
  {
    id: "kimi",
    commandPrefixes: ["kimi"],
    displayName: "Kimi Code",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["kimi", "@moonshot-ai/kimi-code"],
    docsUrl: "https://moonshotai.github.io/kimi-code/en/guides/getting-started",
  },
  {
    id: "kiro",
    commandPrefixes: ["kiro-cli"],
    displayName: "Kiro CLI",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["kiro-cli"],
    docsUrl: "https://kiro.dev/docs/cli/reference/cli-commands/",
  },
  {
    id: "qwen",
    commandPrefixes: ["qwen"],
    displayName: "Qwen Code",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["qwen", "@qwen-code/qwen-code"],
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
  },
  {
    id: "continue",
    commandPrefixes: ["cn"],
    displayName: "Continue",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["cn", "@continuedev/cli"],
    docsUrl: "https://github.com/continuedev/continue/tree/main/extensions/cli",
  },
  {
    id: "codebuff",
    commandPrefixes: ["codebuff"],
    displayName: "Codebuff",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["codebuff"],
    docsUrl: "https://www.codebuff.com/docs/help/quick-start",
  },
  {
    id: "crush",
    commandPrefixes: ["crush"],
    displayName: "Crush",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["crush", "@charmland/crush"],
    docsUrl: "https://github.com/charmbracelet/crush",
  },
  {
    id: "rovodev",
    commandPrefixes: ["acli rovodev run"],
    displayName: "Rovo Dev",
    brandColor: "#808080",
    logoFile: null,
    packageHints: [],
    docsUrl: "https://developer.atlassian.com/cloud/acli/guides/how-to-get-started/",
    launchCommand: "acli rovodev run",
  },
  {
    id: "omp",
    commandPrefixes: ["omp"],
    displayName: "oh-my-pi",
    brandColor: "#808080",
    logoFile: null,
    packageHints: ["omp", "@oh-my-pi/pi-coding-agent"],
    docsUrl: "https://github.com/can1357/oh-my-pi/blob/main/docs/cli-reference.md",
  },
] as const;

const AGENT_BY_PREFIX = new Map<string, CliAgentId>(
  CLI_AGENTS.flatMap((agent) =>
    agent.commandPrefixes.map((prefix) => [prefix.toLowerCase(), agent.id] as const),
  ),
);

const AGENT_BY_ID = new Map<CliAgentId, CliAgentDefinition>(
  CLI_AGENTS.map((agent) => [agent.id, agent]),
);

export interface CodexMcpLaunchSpec {
  program: string;
  supportsNoDaemon: boolean;
}

export type AgentLaunchRequest = {
  agentId: CliAgentId;
  runtime?: "native" | "unsloth";
  codexLaunch?: CodexMcpLaunchSpec | null;
  shellId?: string | null;
};

const UNSLOTH_TARGETS = new Set<CliAgentId>(["claude", "codex", "opencode", "hermes", "pi"]);
const UNSLOTH_PERSIST = new Set<CliAgentId>(["codex", "hermes", "pi"]);

const LAUNCH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const POWERSHELL_SMART_QUOTE_RE = /[\u2018-\u201b]/;
const CMD_AMBIGUOUS_CHAR_RE = /[%!"^&|<>()`;,=$]/;
const SAFE_STATIC_ARG_RE = /^[A-Za-z0-9_./:-]+$/;

export function supportsUnslothRuntime(agentId: CliAgentId): boolean {
  return UNSLOTH_TARGETS.has(agentId);
}

export function needsCodexNoDaemonProbe(
  request: AgentLaunchRequest,
  terminalMcpEnabled: boolean,
): boolean {
  return (
    terminalMcpEnabled &&
    request.agentId === "codex" &&
    (request.runtime ?? "native") === "native"
  );
}

/**
 * Safely format an absolute trusted executable path and static flags for the target shell.
 * Returns `null` for unsupported shells, ambiguous interpolation (e.g. cmd `%`), or invalid paths
 * so callers retain the ordinary launch command without executing unverified strings.
 */
export function formatShellExecutableInvocation(
  program: string,
  shellId: string | null | undefined,
  args: readonly string[] = [],
): string | null {
  if (!program || LAUNCH_CONTROL_CHAR_RE.test(program)) return null;
  if (program.startsWith("\\\\?\\") || program.startsWith("\\\\.\\")) return null;
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(program);
  const isPosixAbs = program.startsWith("/");
  if (!isWindowsDrive && !isPosixAbs) return null;

  for (const arg of args) {
    if (!SAFE_STATIC_ARG_RE.test(arg)) return null;
  }
  const argSuffix = args.length > 0 ? ` ${args.join(" ")}` : "";

  switch (shellId) {
    case "pwsh":
    case "powershell": {
      if (POWERSHELL_SMART_QUOTE_RE.test(program)) return null;
      const escaped = program.replace(/'/g, "''");
      return `& '${escaped}'${argSuffix}`;
    }
    case "bash":
    case "zsh":
    case "sh": {
      const escaped = program.replace(/'/g, "'\\''");
      return `'${escaped}'${argSuffix}`;
    }
    case "fish": {
      const escaped = program.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      return `'${escaped}'${argSuffix}`;
    }
    case "nu": {
      if (program.includes("'")) return null;
      return `^'${program}'${argSuffix}`;
    }
    case "cmd": {
      if (!isWindowsDrive || CMD_AMBIGUOUS_CHAR_RE.test(program)) return null;
      return `"${program}"${argSuffix}`;
    }
    default:
      return null;
  }
}

export function buildAgentLaunchCommand(request: AgentLaunchRequest): string {
  const agent = AGENT_BY_ID.get(request.agentId);
  if (!agent) throw new Error("Unknown CLI agent");
  if (request.runtime === "unsloth") {
    if (!supportsUnslothRuntime(agent.id)) throw new Error("Unsupported Unsloth agent");
    return `unsloth start ${agent.id}${UNSLOTH_PERSIST.has(agent.id) ? " --persist" : ""}`;
  }
  if (request.runtime && request.runtime !== "native") throw new Error("Unknown agent runtime");
  const base = agent.launchCommand ?? agent.commandPrefixes[0]!;
  if (agent.id === "codex" && request.codexLaunch) {
    const args = request.codexLaunch.supportsNoDaemon ? ["--no-daemon"] : [];
    const formatted = formatShellExecutableInvocation(
      request.codexLaunch.program,
      request.shellId,
      args,
    );
    if (formatted) return formatted;
  }
  return base;
}

export async function resolveAgentLaunchCommand(
  request: AgentLaunchRequest,
  opts: {
    terminalMcpEnabled: boolean;
    shellId?: string | null;
    probeCodexLaunch: () => Promise<CodexMcpLaunchSpec | null>;
  },
): Promise<string> {
  const shellId = opts.shellId ?? request.shellId ?? null;
  if (!needsCodexNoDaemonProbe(request, opts.terminalMcpEnabled)) {
    return buildAgentLaunchCommand({ ...request, codexLaunch: null, shellId });
  }
  const codexLaunch = await opts.probeCodexLaunch().catch(() => null);
  return buildAgentLaunchCommand({ ...request, codexLaunch, shellId });
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (ch === "\r" || ch === "\n") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      quote = null;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        // Handle PowerShell doubled single quotes ('O''Brien')
        if (command[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quote = null;
        }
      } else if (ch === "\\" && (command[i + 1] === "'" || command[i + 1] === "\\")) {
        // Handle fish single-quote escapes when followed by quote or backslash
        if (command[i + 1] === "'" && command[i - 1] !== "'") {
          current += "'";
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && command[i + 1] === "'") {
      current += "'";
      inToken = true;
      i += 1;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function executableStem(token: string): string {
  const stripped = token.startsWith("^") && token.length > 1 ? token.slice(1) : token;
  return (stripped.split(/[\\/]/).pop() ?? stripped).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

function packageAgent(token: string): CliAgentId | null {
  const packageName = token.toLowerCase().replace(/^(?:(@[^/]+\/[^@/]+)|([^@/]+))@.+$/, "$1$2");
  return CLI_AGENTS.find((agent) => agent.packageHints.includes(packageName))?.id ?? null;
}

function scriptAgent(token: string): CliAgentId | null {
  const path = token.toLowerCase().replace(/\\/g, "/");
  const parts = path.split("/");
  const base = parts[parts.length - 1] ?? "";
  const direct = AGENT_BY_PREFIX.get(executableStem(base).replace(/\.(?:[cm]?js|py)$/, ""));
  if (direct) return direct;
  const moduleIndex = parts.lastIndexOf("node_modules");
  if (moduleIndex >= 0) {
    const root = parts[moduleIndex + 1] ?? "";
    const name = root.startsWith("@") ? `${root}/${parts[moduleIndex + 2] ?? ""}` : root;
    return packageAgent(name);
  }
  const scopeIndex = parts.findIndex((part) => part.startsWith("@"));
  if (scopeIndex >= 0) return packageAgent(`${parts[scopeIndex]}/${parts[scopeIndex + 1] ?? ""}`);
  const directory = parts[parts.length - 2] ?? "";
  if (directory === "agy" && base === "cli.js") return "agy";
  return directory === "aider" && base === "__main__.py" ? "aider" : null;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface DetectedAgentInvocation {
  agentId: CliAgentId;
  args: string[];
}

function extractAgentInvocation(rawTokens: string[]): DetectedAgentInvocation | null {
  const tokens = [...rawTokens];
  if (tokens[0] === "&") tokens.shift();
  while (tokens.length > 0 && ENV_ASSIGNMENT_RE.test(tokens[0]!)) {
    tokens.shift();
  }
  if (tokens.length === 0) return null;

  const first = executableStem(tokens[0] ?? "");
  if (first === "unsloth") {
    const id = tokens[2] as CliAgentId;
    if (tokens[1] === "start" && supportsUnslothRuntime(id)) {
      let idx = 3;
      while (tokens[idx] === "--persist") idx += 1;
      return { agentId: id, args: tokens.slice(idx) };
    }
    return null;
  }
  if (first === "acli") {
    if (tokens[1] === "rovodev" && tokens[2] === "run") {
      return { agentId: "rovodev", args: tokens.slice(3) };
    }
    return null;
  }
  const direct = AGENT_BY_PREFIX.get(first);
  if (direct) return { agentId: direct, args: tokens.slice(1) };

  if (["npx", "bunx"].includes(first)) {
    let index = 1;
    while (["-y", "--yes", "--no-install", "--"].includes(tokens[index] ?? "")) index++;
    const pkg = packageAgent(tokens[index] ?? "");
    return pkg ? { agentId: pkg, args: tokens.slice(index + 1) } : null;
  }
  if (first === "pnpm" || first === "npm") {
    const action = tokens[1];
    if (first === "pnpm" && action === "dlx") {
      const pkg = packageAgent(tokens[2] ?? "");
      return pkg ? { agentId: pkg, args: tokens.slice(3) } : null;
    }
    if (action === "exec") {
      const pkgIdx = tokens[2] === "--" ? 3 : 2;
      const pkg = packageAgent(tokens[pkgIdx] ?? "");
      return pkg ? { agentId: pkg, args: tokens.slice(pkgIdx + 1) } : null;
    }
    return null;
  }
  if (["node", "nodejs", "bun", "deno"].includes(first)) {
    let index = 1;
    if (["run", "--"].includes(tokens[index] ?? "")) index++;
    while (["--require", "-r", "--import", "--loader"].includes(tokens[index] ?? "")) index += 2;
    const id = scriptAgent(tokens[index] ?? "") ?? (first === "bun" ? packageAgent(tokens[index] ?? "") : null);
    return id ? { agentId: id, args: tokens.slice(index + 1) } : null;
  }
  if (/^python(?:3(?:\.\d+)?)?$/.test(first)) {
    if (tokens[1] === "-m") {
      const id = packageAgent(tokens[2] ?? "");
      return id ? { agentId: id, args: tokens.slice(3) } : null;
    }
    const id = scriptAgent(tokens[1] ?? "");
    return id ? { agentId: id, args: tokens.slice(2) } : null;
  }
  return null;
}

type CliOptionArity = "flag" | "value" | "optional" | "many" | "help" | "promptValue";

const CODEX_NON_PROMPT_SUBCOMMANDS = new Set([
  "agents", "review", "login", "logout", "mcp", "mcp-server", "plugin",
  "app-server", "app-server-daemon", "remote-control", "app", "completion",
  "update", "doctor", "sandbox", "debug", "apply", "a", "queue", "archive",
  "delete", "unarchive", "migrate-rollouts", "migrate-nfs-db", "cloud",
  "cloud-tasks", "exec-server", "features", "tcp-tunnel",
  "responses-api-proxy", "help",
]);

const CODEX_OPTIONS = new Map<string, CliOptionArity>([
  ["-h", "help"], ["--help", "help"], ["-V", "help"], ["--version", "help"],
  ["-c", "value"], ["--config", "value"], ["--enable", "value"], ["--disable", "value"],
  ["-m", "value"], ["--model", "value"], ["--local-provider", "value"],
  ["-p", "value"], ["--profile", "value"], ["-s", "value"], ["--sandbox", "value"],
  ["-C", "value"], ["--cd", "value"], ["--add-dir", "value"],
  ["-a", "value"], ["--ask-for-approval", "value"], ["--color", "value"],
  ["-o", "value"], ["--output-last-message", "value"], ["--output-schema", "value"],
  ["--oss-provider", "value"],
  ["-i", "many"], ["--image", "many"],
  ["--strict-config", "flag"], ["--oss", "flag"], ["--approve-for-me", "flag"],
  ["--dangerously-bypass-approvals-and-sandbox", "flag"],
  ["--dangerously-bypass-hook-trust", "flag"], ["--worktree", "flag"],
  ["--search", "flag"], ["--no-alt-screen", "flag"], ["--no-daemon", "flag"],
  ["--last", "flag"], ["--all", "flag"], ["--include-non-interactive", "flag"],
  ["--skip-git-repo-check", "flag"], ["--full-auto", "flag"],
  ["--json", "flag"], ["--ephemeral", "flag"],
]);

const CLAUDE_NON_PROMPT_SUBCOMMANDS = new Set([
  "agents", "auth", "auto-mode", "config", "doctor", "gateway", "help",
  "install", "login", "logout", "mcp", "migrate-installer", "plugin",
  "plugins", "project", "rc", "remote-control", "setup-token",
  "ultrareview", "update", "upgrade",
]);

const CLAUDE_OPTIONS = new Map<string, CliOptionArity>([
  ["-h", "help"], ["--help", "help"], ["-v", "help"], ["--version", "help"],
  ["--agent", "value"], ["--agents", "value"],
  ["--append-system-prompt", "value"], ["--append-system-prompt-file", "value"],
  ["--debug-file", "value"], ["--effort", "value"], ["--fallback-model", "value"],
  ["--input-format", "value"], ["--json-schema", "value"],
  ["--max-budget-usd", "value"], ["--max-turns", "value"],
  ["-m", "value"], ["--model", "value"], ["-n", "value"], ["--name", "value"],
  ["--output-format", "value"], ["--permission-mode", "value"],
  ["--plugin-dir", "value"], ["--plugin-url", "value"],
  ["--remote-control-session-name-prefix", "value"], ["--session-id", "value"],
  ["--setting-sources", "value"], ["--settings", "value"],
  ["--system-prompt", "value"], ["--system-prompt-file", "value"],
  ["--add-dir", "many"], ["--allowedTools", "many"], ["--allowed-tools", "many"],
  ["--allowedtools", "many"], ["--betas", "many"],
  ["--disallowedTools", "many"], ["--disallowed-tools", "many"],
  ["--disallowedtools", "many"], ["--file", "many"],
  ["--mcp-config", "many"], ["--tools", "many"],
  ["-d", "optional"], ["--debug", "optional"], ["--from-pr", "optional"],
  ["--remote-control", "optional"], ["-r", "optional"], ["--resume", "optional"],
  ["--prompt-suggestions", "optional"], ["-w", "optional"], ["--worktree", "optional"],
  ["-p", "flag"], ["--print", "flag"], ["-c", "flag"], ["--continue", "flag"],
  ["--allow-dangerously-skip-permissions", "flag"], ["--ax-screen-reader", "flag"],
  ["--brief", "flag"], ["--chrome", "flag"],
  ["--dangerously-skip-permissions", "flag"], ["--disable-slash-commands", "flag"],
  ["--exclude-dynamic-system-prompt-sections", "flag"], ["--fork-session", "flag"],
  ["--ide", "flag"], ["--include-partial-messages", "flag"], ["--no-chrome", "flag"],
  ["--no-session-persistence", "flag"], ["--replay-user-messages", "flag"],
  ["--safe-mode", "flag"], ["--strict-mcp-config", "flag"], ["--verbose", "flag"],
]);

const AGY_NON_PROMPT_SUBCOMMANDS = new Set([
  "acp", "agent", "agents", "auth", "changelog", "config", "conversations",
  "daemon", "doctor", "extensions", "help", "install", "login", "logout",
  "mcp", "mic-serve", "models", "plugin", "plugins", "remote-agent",
  "remote-control", "update",
]);

const AGY_OPTIONS = new Map<string, CliOptionArity>([
  ["-h", "help"], ["--help", "help"], ["-v", "help"], ["--version", "help"],
  ["-i", "promptValue"], ["--prompt-interactive", "promptValue"],
  ["-p", "promptValue"], ["--prompt", "promptValue"],
  ["--add-dir", "value"], ["--agent", "value"], ["--allowed-mcp-server-names", "value"],
  ["--approval-mode", "value"], ["--base-url", "value"], ["--config", "value"],
  ["--conversation", "value"], ["--cwd", "value"], ["--dir", "value"],
  ["-e", "value"], ["--extensions", "value"], ["--effort", "value"],
  ["--include-directories", "value"], ["--log-file", "value"],
  ["-m", "value"], ["--model", "value"], ["--mode", "value"],
  ["--output-format", "value"], ["--policy", "value"], ["--profile", "value"],
  ["--project", "value"], ["--proxy", "value"],
  ["-r", "value"], ["--resume", "value"], ["--session", "value"],
  ["--settings", "value"], ["--theme", "value"],
  ["-c", "flag"], ["--continue", "flag"], ["--checkpointing", "flag"],
  ["-d", "flag"], ["--debug", "flag"], ["--dangerously-skip-permissions", "flag"],
  ["--list-sessions", "flag"], ["--new-project", "flag"], ["--no-color", "flag"],
  ["--remote-control", "flag"], ["--sandbox", "flag"], ["--screen-reader", "flag"],
  ["-y", "flag"], ["--yolo", "flag"],
]);

const GENERIC_NON_PROMPT_SUBCOMMANDS = new Set([
  "help", "login", "logout", "auth", "config", "mcp", "update", "doctor",
  "version", "serve", "server", "daemon", "acp", "resume", "fork", "run",
  "start", "attach", "connect", "remote-control",
]);

function splitFlagToken(token: string): { flag: string; hasInlineValue: boolean; inlineValue: string } {
  const eq = token.indexOf("=");
  if (eq === -1) return { flag: token, hasInlineValue: false, inlineValue: "" };
  return {
    flag: token.slice(0, eq),
    hasInlineValue: true,
    inlineValue: token.slice(eq + 1),
  };
}

function lookupOptionArity(
  table: ReadonlyMap<string, CliOptionArity>,
  token: string,
  caseInsensitiveLong: boolean,
): { arity: CliOptionArity; flag: string; hasInlineValue: boolean; inlineValue: string } | null {
  const { flag, hasInlineValue, inlineValue } = splitFlagToken(token);
  let arity = table.get(flag);
  if (!arity && caseInsensitiveLong && flag.startsWith("--")) {
    arity = table.get(flag.toLowerCase());
  }
  if (arity) {
    return { arity, flag, hasInlineValue, inlineValue };
  }
  // Support single joined short value/optional option (e.g. `-mo3`, `-ihello`); reject flag clusters.
  if (!flag.startsWith("--") && flag.startsWith("-") && flag.length > 2) {
    const shortFlag = flag.slice(0, 2);
    const shortArity = table.get(shortFlag);
    if (shortArity === "value" || shortArity === "optional" || shortArity === "promptValue") {
      return {
        arity: shortArity,
        flag: shortFlag,
        hasInlineValue: true,
        inlineValue: token.slice(2),
      };
    }
  }
  return null;
}

function isOptionValueToken(token: string | undefined): token is string {
  return token !== undefined && !token.startsWith("-");
}

function hasCodexPromptArg(args: string[]): boolean {
  let subcommand: "resume" | "fork" | "exec" | null = null;
  let resumeUsedLast = false;
  let resumePositionals = 0;
  let sawPrompt = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
      const parsed = lookupOptionArity(CODEX_OPTIONS, token, false);
      if (!parsed) return false;
      if (parsed.arity === "help") return false;
      if (parsed.hasInlineValue) {
        if (parsed.arity === "flag") return false;
        continue;
      }
      if (parsed.arity === "flag") {
        if (parsed.flag === "--last") resumeUsedLast = true;
        continue;
      }
      if (parsed.arity === "value") {
        if (!isOptionValueToken(args[i + 1])) return false;
        i += 1;
        continue;
      }
      if (parsed.arity === "many") {
        let consumed = false;
        while (isOptionValueToken(args[i + 1])) {
          if (CODEX_NON_PROMPT_SUBCOMMANDS.has(args[i + 1]!.toLowerCase())) return false;
          i += 1;
          consumed = true;
        }
        if (!consumed) return false;
        continue;
      }
      continue;
    }

    const lower = token.toLowerCase();
    if (!afterDoubleDash && subcommand === null && !sawPrompt) {
      if (CODEX_NON_PROMPT_SUBCOMMANDS.has(lower)) return false;
      if (lower === "resume" || lower === "fork") {
        subcommand = lower;
        continue;
      }
      if (lower === "exec" || lower === "e") {
        subcommand = "exec";
        continue;
      }
    }

    if (subcommand === "resume" || subcommand === "fork") {
      if (token.trim().length > 0 && token !== "-") {
        resumePositionals += 1;
      }
      continue;
    }

    if (token.trim().length > 0 && token !== "-") {
      sawPrompt = true;
    }
  }

  if (subcommand === "resume" || subcommand === "fork") {
    return resumeUsedLast ? resumePositionals >= 1 : resumePositionals >= 2;
  }
  return sawPrompt;
}

function hasClaudePromptArg(args: string[]): boolean {
  let afterDoubleDash = false;
  let sawSubcommandCheck = false;
  let sawPrompt = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
      const parsed = lookupOptionArity(CLAUDE_OPTIONS, token, true);
      if (!parsed) return false;
      if (parsed.arity === "help") return false;
      if (parsed.hasInlineValue) {
        if (parsed.arity === "flag") return false;
        continue;
      }
      if (parsed.arity === "flag") {
        continue;
      }
      if (parsed.arity === "value") {
        if (!isOptionValueToken(args[i + 1])) return false;
        i += 1;
        continue;
      }
      if (parsed.arity === "optional") {
        const next = args[i + 1];
        if (isOptionValueToken(next) && !CLAUDE_NON_PROMPT_SUBCOMMANDS.has(next.toLowerCase())) {
          i += 1;
        }
        continue;
      }
      if (parsed.arity === "many") {
        let consumed = false;
        while (isOptionValueToken(args[i + 1])) {
          if (CLAUDE_NON_PROMPT_SUBCOMMANDS.has(args[i + 1]!.toLowerCase())) return false;
          i += 1;
          consumed = true;
        }
        if (!consumed) return false;
        continue;
      }
      continue;
    }

    if (!afterDoubleDash && !sawSubcommandCheck) {
      sawSubcommandCheck = true;
      if (CLAUDE_NON_PROMPT_SUBCOMMANDS.has(token.toLowerCase())) {
        return false;
      }
    }

    if (token.trim().length > 0 && token !== "-") {
      sawPrompt = true;
    }
  }

  return sawPrompt;
}

function inspectAgyPromptArgs(args: string[]): { hasPrompt: boolean; literal: string | null } | null {
  let afterDoubleDash = false;
  let sawPrompt = false;
  const prompts: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
      const parsed = lookupOptionArity(AGY_OPTIONS, token, true);
      if (!parsed || parsed.arity === "help") return null;
      if (parsed.arity === "promptValue") {
        if (parsed.hasInlineValue) {
          if (parsed.inlineValue.trim().length > 0) sawPrompt = true;
          prompts.push(parsed.inlineValue);
          continue;
        }
        const next = args[i + 1];
        if (!isOptionValueToken(next)) return null;
        if (next.trim().length > 0) sawPrompt = true;
        prompts.push(next);
        i += 1;
        continue;
      }
      if (parsed.hasInlineValue) {
        if (parsed.arity === "flag") return null;
        continue;
      }
      if (parsed.arity === "flag") {
        continue;
      }
      if (parsed.arity === "value") {
        if (!isOptionValueToken(args[i + 1])) return null;
        i += 1;
        continue;
      }
      continue;
    }

    // Bare positional tokens before `--` are subcommands/management commands in Agy;
    // explicit initial prompts use `-i`/`--prompt-interactive` or `-p`/`--prompt`.
    if (!afterDoubleDash) {
      if (AGY_NON_PROMPT_SUBCOMMANDS.has(token.toLowerCase())) {
        return null;
      }
      return null;
    }
    return null;
  }

  return { hasPrompt: sawPrompt, literal: sawPrompt && prompts.length === 1 ? prompts[0]! : null };
}

function hasGenericAgentPromptArg(args: string[]): boolean {
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
      const { flag, hasInlineValue, inlineValue } = splitFlagToken(token);
      const lowerFlag = flag.toLowerCase();
      if (lowerFlag === "-p" || lowerFlag === "--prompt" || lowerFlag === "-i" || lowerFlag === "--prompt-interactive") {
        if (hasInlineValue) return inlineValue.trim().length > 0;
        const next = args[i + 1];
        return Boolean(next && !next.startsWith("-") && next.trim().length > 0);
      }
      if (lowerFlag === "-h" || lowerFlag === "--help" || lowerFlag === "-v" || lowerFlag === "--version") {
        return false;
      }
      // Defer unknown flags for generic providers to live rendered evidence.
      return false;
    }

    if (!afterDoubleDash && GENERIC_NON_PROMPT_SUBCOMMANDS.has(token.toLowerCase())) {
      return false;
    }

    return token.trim().length > 0 && token !== "-";
  }

  return false;
}

/**
 * Provider-aware check for whether a shell launch command passes an explicit initial prompt.
 * Unwraps runners (`unsloth`, `npx`, `node`, etc.), respects option arity and subcommands
 * (Codex resume/fork IDs, Claude optional resume value, Agy `-i`/`-p`), and defers ambiguous
 * flags to live rendered evidence (`false`).
 */
export function commandHasAgentPromptArg(command: string): boolean {
  const invocation = extractAgentInvocation(tokenizeShellCommand(command));
  if (!invocation || invocation.args.length === 0) return false;

  switch (invocation.agentId) {
    case "codex":
      return hasCodexPromptArg(invocation.args);
    case "claude":
      return hasClaudePromptArg(invocation.args);
    case "agy":
      return inspectAgyPromptArgs(invocation.args)?.hasPrompt ?? false;
    default:
      return hasGenericAgentPromptArg(invocation.args);
  }
}

/** A conservative literal subset of the existing shell invocation and prompt-argument grammar. */
export function readAgyLaunchLiteral(command: string): string | null {
  // Avoid shell expansion/escaped quoting and require closed, non-nested quotes. The invocation
  // parser still decides whether the first token names this provider and which option owns a value.
  const bare = /(?!@[\p{L}\p{N}_])[^\s"'$`\\^!%&|;()<>*?{}\[\]#~\x00-\x1f]+/u.source;
  const quoted = /"[^"'$`\\!%\x00-\x1f]*"|'[^"'$`\\^!%&|;()<>*?{}\[\]#~\x00-\x1f]*'/u.source;
  const argument = `(?:${bare}|(?:--[a-z-]+=)?(?:${quoted}))`;
  if (!new RegExp(`^${argument}(?: +${argument})*$`, "iu").test(command)) {
    return null;
  }
  const tokens = tokenizeShellCommand(command);
  const invocation = extractAgentInvocation(tokens);
  if (!invocation || AGENT_BY_PREFIX.get(executableStem(tokens[0] ?? "")) !== invocation.agentId) return null;
  const { agentId, args } = invocation;
  let prompt: string | null = null;
  if (agentId === "agy") {
    prompt = inspectAgyPromptArgs(args)?.literal ?? null;
  } else if (agentId === "gemini" && hasGenericAgentPromptArg(args)) {
    if (args.length === 1) {
      const { flag, hasInlineValue, inlineValue } = splitFlagToken(args[0]!);
      prompt = hasInlineValue && /^(?:-i|-p|--prompt(?:-interactive)?)$/i.test(flag)
        ? inlineValue : !args[0]!.startsWith("-") ? args[0]! : null;
    } else if (args.length === 2 && /^(?:-i|-p|--prompt(?:-interactive)?)$/i.test(args[0]!)) {
      prompt = args[1]!;
    }
  }
  return prompt && prompt.trim() === prompt ? prompt : null;
}

export function getCliAgentDefinition(id: CliAgentId): CliAgentDefinition {
  return AGENT_BY_ID.get(id)!;
}

export function detectCliAgent(command: string): CliAgentId | null {
  // Only executable/package positions matter; prompt arguments never identify an agent.
  return extractAgentInvocation(tokenizeShellCommand(command))?.agentId ?? null;
}

export function isAgentLaunchCommand(command: string): boolean {
  return detectCliAgent(command) !== null;
}

export function isAgentExitCommand(command: string): boolean {
  const t = command.trim().toLowerCase().replace(/^\/+/, "");
  return t === "exit" || t === "quit" || t === "logout";
}
