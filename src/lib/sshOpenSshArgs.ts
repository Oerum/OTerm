import {
  endpointAuthMethod,
  endpointDisplayLabel,
  endpointKeyPath,
  type SshEndpoint,
  type SshSftpLibrary,
} from "../types/sshSftp";
import { shellQuote, quoteForShell } from "./shellQuote";

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]/g;

function assertValidHostname(host: string, label: string = "Hostname"): void {
  const trimmed = host.trim();
  if (!trimmed || trimmed.startsWith("-") || !/^[\w.:\[\]%-]+$/.test(trimmed)) {
    throw new Error(`Invalid characters in ${label} to prevent shell injection.`);
  }
}

function assertSafeArgValue(value: string, label: string): string {
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error(`Invalid control characters in ${label}.`);
  }
  return value;
}

function assertValidPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}.`);
  }
}

function resolveJumpHost(endpoint: SshEndpoint, library: SshSftpLibrary): string | null {
  if (!endpoint.jumpHostId) return null;
  const jump = library.endpoints.find((item) => item.id === endpoint.jumpHostId);
  if (!jump) return null;
  assertValidHostname(jump.host, "jump host");
  assertValidPort(jump.port, "jump host port");
  if (CONTROL_CHARS_RE.test(jump.username) || /[,\s@]/.test(jump.username)) {
    throw new Error("Invalid characters in jump host username.");
  }
  const port = jump.port === 22 ? "" : `:${jump.port}`;
  const userPrefix = jump.username ? `${jump.username}@` : "";
  return `${userPrefix}${jump.host.trim()}${port}`;
}

function backspaceSnippet(mode: SshEndpoint["backspace"]): string | null {
  if (mode === "ctrl-h") return "stty erase ^H";
  if (mode === "del") return "stty erase ^?";
  return null;
}

function encodingEnv(encoding: SshEndpoint["encoding"]): Record<string, string> {
  if (encoding === "latin1") return { LANG: "C", LC_ALL: "C" };
  if (encoding === "ascii") return { LANG: "C", LC_CTYPE: "C" };
  return { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
}

const VALID_ENV_KEY = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function buildOpenSshOptions(endpoint: SshEndpoint, library: SshSftpLibrary): string[] {
  const args: string[] = [];
  assertValidPort(endpoint.port, "target port");
  if (endpoint.port !== 22) args.push("-p", String(endpoint.port));
  if (endpoint.agentForwarding) args.push("-A");

  const jump = resolveJumpHost(endpoint, library);
  if (jump) args.push("-J", jump);

  if (endpoint.proxy.type !== "none" && endpoint.proxy.host.trim()) {
    assertValidHostname(endpoint.proxy.host, "proxy host");
    // Escape '%' as '%%' so OpenSSH does not expand tokens like '%r' inside ProxyCommand.
    const proxyHost = endpoint.proxy.host.trim().replace(/%/g, "%%");
    if (proxyHost) {
      const parsedPort = Number(endpoint.proxy.port);
      const proxyPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : (endpoint.proxy.type === "http" ? 8080 : 1080);
      if (endpoint.proxy.type === "socks5") {
        args.push("-o", `ProxyCommand=connect -S ${proxyHost}:${proxyPort} %h %p`);
      } else {
        args.push("-o", `ProxyCommand=nc -X connect -x ${proxyHost}:${proxyPort} %h %p`);
      }
    }
  }

  const env = { ...encodingEnv(endpoint.encoding), ...endpoint.environment };
  // SendEnv passes the environment variable through to the remote host. We only send valid names.
  const validEnvKeys = Object.keys(env).filter((key) => VALID_ENV_KEY.test(key));
  for (const key of validEnvKeys) {
    args.push("-o", `SendEnv=${key}`);
  }

  const auth = endpointAuthMethod(endpoint);
  const keyPath = endpointKeyPath(endpoint, library.identities)?.trim();
  if (auth !== "password" && auth !== "agent" && keyPath) {
    assertSafeArgValue(keyPath, "identity key path");
    args.push("-i", keyPath);
  }
  if (auth === "fido2" && keyPath) {
    args.push("-o", "IdentitiesOnly=yes");
  }

  return args;
}

function buildEnvPrefix(
  env: Record<string, string>,
  shellId?: string,
): string {
  const usePowerShell = shellId === "pwsh" || shellId === "powershell";

  // Sanitize keys and strip control chars from values to prevent command injection in terminal payloads
  const validEntries = Object.entries(env)
    .filter(([key]) => VALID_ENV_KEY.test(key))
    .map(([key, value]) => [key, value.replace(CONTROL_CHARS_GLOBAL_RE, "")] as const);

  if (usePowerShell) {
    const parts = validEntries.map(
      ([key, value]) => `$env:${key}=${quoteForShell(value, "pwsh")}`,
    );
    return parts.length ? `${parts.join("; ")}; ` : "";
  }
  if (shellId === "cmd") {
    const parts = validEntries.map(
      ([key, value]) => `set "${key}=${value.replace(/"/g, "")}"`,
    );
    return parts.length ? `${parts.join(" && ")} && ` : "";
  }
  const parts = validEntries.map(
    ([key, value]) => `${key}=${quoteForShell(value, shellId)}`,
  );
  return parts.length ? `${parts.join(" ")} ` : "";
}

function buildOpenSshCommand(
  endpoint: SshEndpoint,
  library: SshSftpLibrary,
  shellId?: string,
): string {
  const options = buildOpenSshOptions(endpoint, library);
  const env = { ...encodingEnv(endpoint.encoding), ...endpoint.environment };
  const envPrefix = buildEnvPrefix(env, shellId);

  const startupSnippet = endpoint.startupSnippet.trim();
  if (startupSnippet) {
    assertSafeArgValue(startupSnippet, "startup snippet");
  }
  const snippets = [
    backspaceSnippet(endpoint.backspace),
    startupSnippet || null,
  ].filter(Boolean);

  if (snippets.length) {
    options.push("-t");
  }

  const destination = `${endpoint.username}@${endpoint.host.trim()}`;
  const parts = [
    ...options.map((arg) => quoteForShell(arg, shellId)),
    quoteForShell("--", shellId),
    quoteForShell(destination, shellId),
  ];

  if (snippets.length) {
    const remoteCommand = snippets.join("; ");
    // Note: the inner shellQuote for remoteCommand remains POSIX style because it's run via bash on the remote,
    // but the outer argument provided to -t needs quoting according to the local shellId.
    parts.push(quoteForShell(`bash -lc ${shellQuote(remoteCommand)}`, shellId));
  }

  return `${envPrefix}ssh ${parts.join(" ")}`;
}

function buildMoshCommand(
  endpoint: SshEndpoint,
  library: SshSftpLibrary,
  shellId?: string,
): string {
  const sshOptions = buildOpenSshOptions(endpoint, library);
  const env = { ...encodingEnv(endpoint.encoding), ...endpoint.environment };
  const envPrefix = buildEnvPrefix(env, shellId);
  const sshParts = sshOptions.map((arg) => quoteForShell(arg, shellId));
  const sshCommand = `${envPrefix}ssh${sshParts.length ? ` ${sshParts.join(" ")}` : ""}`;
  const target = `${endpoint.username}@${endpoint.host.trim()}`;
  return `mosh --ssh=${quoteForShell(sshCommand, shellId)} -- ${quoteForShell(target, shellId)}`;
}

export function buildTerminalLaunchCommand(
  endpoint: SshEndpoint,
  library: SshSftpLibrary,
  shellId?: string,
): string {
  assertValidHostname(endpoint.host, "target host");
  assertSafeArgValue(endpoint.username, "username");
  if (endpoint.connectionType === "mosh") {
    return buildMoshCommand(endpoint, library, shellId);
  }
  return buildOpenSshCommand(endpoint, library, shellId);
}

export function terminalTabTitle(endpoint: SshEndpoint): string {
  return `ssh: ${endpointDisplayLabel(endpoint)}`;
}
