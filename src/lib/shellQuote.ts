const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_.-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Safely quotes a value for use in a shell command string, adapting to the target shell.
 * Use this when interpolating identifiers or user input into `pendingTerminalCommands.set`.
 */
export function quoteForShell(value: string, shellId?: string): string {
  // Strip ASCII control characters (including CR/LF) so quoted values cannot break out of a PTY line.
  const sanitized = value.replace(CONTROL_CHARS_RE, "");
  if (shellId === "cmd") {
    // CMD does not support single quotes, it only supports double quotes.
    return `"${sanitized.replace(/"/g, "")}"`;
  }
  if (shellId === "pwsh" || shellId === "powershell" || shellId === "elvish") {
    // PowerShell and Elvish support single quotes, where '' escapes a single quote.
    return `'${sanitized.replace(/'/g, "''")}'`;
  }
  if (shellId === "fish") {
    // Fish interprets \\ and \' inside single quotes; escape backslashes before quotes.
    return `'${sanitized.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (shellId === "nu") {
    // Nushell single quotes have no escapes; plain "..." (without leading $) disables interpolation.
    if (!sanitized.includes("'")) return `'${sanitized}'`;
    return `"${sanitized.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  // POSIX shells (bash, zsh, sh, etc)
  return shellQuote(sanitized);
}

/**
 * Safely formats dropped file paths before inserting them into terminal PTY input.
 */
export function formatTerminalDroppedPaths(paths: string[], shellId?: string): string {
  return paths
    .filter((path) => path.length > 0)
    .map((path) => quoteForShell(path, shellId))
    .join(" ");
}
