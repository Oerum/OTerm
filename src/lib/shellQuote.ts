const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018-\u201b]/g;

export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_.-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quoteSanitizedForShell(sanitized: string, shellId?: string): string {
  if (shellId === "cmd") {
    // CMD does not support single quotes, it only supports double quotes.
    return `"${sanitized.replace(/"/g, "")}"`;
  }
  if (shellId === "pwsh" || shellId === "powershell") {
    // PowerShell treats ASCII ' and Unicode single quotes (U+2018..U+201B) as string delimiters;
    // doubling each delimiter preserves it literally inside '...'.
    return `'${sanitized.replace(POWERSHELL_SINGLE_QUOTE_RE, "$&$&")}'`;
  }
  if (shellId === "elvish") {
    // Elvish single quotes escape only ASCII '' (smart quotes are ordinary characters).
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
 * Safely quotes a value for use in a shell command string, adapting to the target shell.
 * Use this when interpolating identifiers or user input into `pendingTerminalCommands.set`.
 */
export function quoteForShell(value: string, shellId?: string): string {
  // Strip ASCII control characters (including CR/LF) so quoted values cannot break out of a PTY line.
  return quoteSanitizedForShell(value.replace(CONTROL_CHARS_RE, ""), shellId);
}

/**
 * Safely formats dropped file paths before inserting them into terminal PTY input.
 */
export function formatTerminalDroppedPaths(paths: string[], shellId?: string): string {
  const formatted: string[] = [];
  for (const path of paths) {
    const sanitized = path.replace(CONTROL_CHARS_RE, "");
    if (sanitized.length === 0) continue;
    formatted.push(quoteSanitizedForShell(sanitized, shellId));
  }
  return formatted.join(" ");
}
