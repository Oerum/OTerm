# <p align="center"><img src="./public/app-icon.svg" alt="OTerm Logo" width="120" height="120"><br>OTerm</p>

<p align="center">
  <strong>The AI-Powered Developer Workspace for Terminal-Native Workflows.</strong>
</p>

<p align="center">
  <a href="https://github.com/Oerum/OTerm/releases/latest"><img src="https://img.shields.io/github/v/release/Oerum/OTerm?color=brightgreen&label=release" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue.svg" alt="Platforms">
  <img src="https://img.shields.io/badge/Framework-Tauri%202%20%2B%20Vue%203-orange.svg" alt="Framework">
  <a href="https://github.com/Oerum/OTerm/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-AGPL%20v3-red.svg" alt="License: AGPL v3"></a>
</p>

---

OTerm is a high-performance terminal emulator that bridges the gap between CLI efficiency and GUI convenience. Built on **Tauri 2** and **Vue 3**, it embeds rich, visual, Rust-powered developer tools directly into your terminal workspace. 

No more breaking your flow state by context-switching between separate applications. Stage files, monitor containers, browse remote servers, and query local AI models—**all from a single, unified terminal workspace.**

---

## Demo & Overview

![OTerm Dashboard](./public/oterm.png)

*To see OTerm in action, check out our [Visual Walkthrough](#key-features).*

---

## Table of Contents
- [Key Features](#key-features)
- [Installation](#installation)
- [Agent terminal MCP](#agent-terminal-mcp)
- [Tech Stack Overview](#tech-stack-overview)
- [Contributing & Development](#contributing--development)
- [License](#license)

---

## Key Features

OTerm consolidates your development utility belt directly into your terminal panes:

| **Local Dictation (Whisper)** | **Integrated AI Assistant** |
| :--- | :--- |
| Compose prompts or commit messages with your voice using fully offline, local speech-to-text powered by `whisper-rs`. Native GPU acceleration supports Metal (macOS), Vulkan, and CUDA. | Zero-config LM Studio integration, Copilot OAuth token auto-loading, and compatibility with any OpenAI-compliant API endpoint for autocomplete and conversational agents. |
| **The Visual Git Suite** | **Direct Docker Dashboard** |
| Ditch separate Git clients. Visualize history with an interactive commit graph, view side-by-side diffs, stage specific lines/hunks, and manage branches directly from the workspace. | Monitor container status, stream logs in real-time, trigger container lifecycle events, and inspect volumes/images without leaving your current workspace. |
| **Secure SSH & SFTP Connection Hub** | **High Performance** |
| Connect to remote servers with multi-session SSH terminal panes alongside a dual-panel graphical SFTP file browser featuring drag-and-drop file transfers. | Built on Rust and Tauri 2 with a vertical-slice architecture to ensure rapid startup times and low resource consumption. |

---

## Installation

OTerm runs natively on **Windows**, **macOS**, and **Linux**.

### Desktop Installers
Download the latest installer or executable for your platform from the [Releases Page](https://github.com/Oerum/OTerm/releases/latest):

*   **macOS**: `.dmg` (Universal, Apple Silicon, and Intel)
*   **Windows**: `.msi` (Bundled GPU-accelerated dependencies)
*   **Linux**: `.AppImage` / `.deb`

On Linux, file and folder dialogs use XDG Desktop Portal with a FileChooser backend such as GNOME, KDE, or GTK. Install the portal, a compatible backend, and Zenity on the host when using the AppImage. Zenity provides message dialogs and a fallback file chooser. [Linux dialog requirements](https://docs.rs/rfd/0.17.2/rfd/#xdg-desktop-portal-backend)


---

## Agent terminal MCP

Open **Settings → About → Terminal MCP** and turn on **Enable Terminal MCP** to let supported local CLI agents inspect and control local terminal panes. It is off by default. **Allow agents to control terminals** is on by default when Terminal MCP is enabled; uncheck it to restrict agents to read-only `list_terminals` and `read_terminal` access. Under **Set up an agent**, copy the prompt for Codex, Claude Code, or Antigravity and paste it into that CLI in a local OTerm pane. The prompt includes the running installation’s helper path when available, or instructions for locating the helper before registration. Restart the CLI after registration and ask it to call `list_terminals` and `read_terminal` to verify access to its own pane.

Use the helper’s absolute path in the registration command. On Windows, find **oterm-terminal-mcp.exe** next to **oterm.exe** in the install directory. On macOS the helper is at **/Applications/OTerm.app/Contents/MacOS/oterm-terminal-mcp** for a standard installation. On Linux use **/usr/bin/oterm-terminal-mcp** for a standard package install. AppImage users can extract the AppImage into a stable directory and use its **AppRun** and **usr/bin/oterm-terminal-mcp** from that directory.

Set the path in PowerShell before running the registration command for your client.

```powershell
$helper = 'C:\path\to\oterm-terminal-mcp.exe'
codex mcp add oterm-terminals -- "$helper"
claude mcp add --transport stdio --scope user oterm-terminals -- "$helper"
agy mcp add --type stdio oterm-terminals "$helper"
```

In bash or zsh, use the same registration commands after assigning the appropriate path with `helper='/path/to/oterm-terminal-mcp'`. Register once per client.

- `list_terminals()` returns the handles, titles, agent names and statuses of live panes available to the caller.
- `read_terminal()` reads the caller’s displayed viewport. Pass a handle from the list to read another permitted viewport.
- `create_terminal()` opens a new local terminal in the caller’s exact group scope (in the background by default so it does not steal focus). Optional arguments: `cwd`, `shell`, `title`, `command`, `focus`, and `split` (`"horizontal"` or `"vertical"` on the caller’s 1-pane tab).
- `move_terminal()` reorders a permitted terminal tab within its existing group (`position`, `direction`, `before`, or `after` — never changes group membership) and/or changes a 2-pane split tab’s orientation (`split`) or pane order (`swapPanes`).
- `write_terminal()` sends sanitized single-line `text` (with optional `submit`, defaulting to `true`) or an allowlisted control `key` (`"ctrl+c"`, `"ctrl+d"`, `"ctrl+z"`, `"enter"`, `"escape"`) to another permitted local (non-SSH) terminal.

An agent can access its category and Ungrouped panes in its OTerm instance. An Ungrouped agent can access Ungrouped panes. Moving a pane to Ungrouped, including by deleting its category, shares the pane with every connected agent in that instance. Any text already visible in an eligible pane can be included in the result. Terminal contents are untrusted data.

OTerm verifies the helper’s ancestry back to a supported local CLI installation and its live terminal session. Use a local pane with a standard shell and an interactive client.

- **Codex** supports a local interactive session, including an interactive resume or fork. For a manual launch, use `codex --no-daemon` if `codex --help` advertises it. With Terminal MCP enabled, OTerm checks the installed Codex executable and uses that same executable with `--no-daemon` when the selected shell can pass its path safely. Older local foreground clients can use their normal command.
- **Claude Code** supports local interactive sessions, including continue and resume. Use an installed native Claude Code executable. The Windows npm launcher works when it starts its packaged native executable.
- **Antigravity CLI** supports local interactive sessions, including an initial prompt passed with `agy -i`. A supported single-session Remote Control mirror of a local Claude or Antigravity conversation keeps the local pane’s access.

OTerm checks standard install locations, including Windows standalone, WinGet and supported npm layouts, Unix system and Homebrew bin directories, and supported per-user native installs. Custom installations, shells or wrappers may still show agent status but receive no terminal MCP access when OTerm cannot verify their origin. Standalone Codex app-server processes (including stdio), shared daemons, headless or service modes, nested agents, and clients started remotely through SSH or WSL cannot use this connection. Switch off **Enable Terminal MCP** to revoke screen access.

### Optional provider status hooks

Codex, Claude Code, and Antigravity CLI (`agy`) can send OTerm status observations from a local interactive pane. This works with Terminal MCP switched off. The helper exits silently (or prints `{}` for Antigravity CLI) and leaves the provider's approval and continuation decisions to the provider.

For a project where you want these observations, merge the following `hooks` entries into **.codex/hooks.json**. Use the absolute path to the installed helper and keep the `--agent-hook codex` argument. Review and trust the entries in Codex's **/hooks** screen. [Codex hooks](https://developers.openai.com/codex/hooks)

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{
      "type": "command", "timeout": 1,
      "command": "\"/usr/bin/oterm-terminal-mcp\" --agent-hook codex",
      "commandWindows": "& 'C:/Program Files/OTerm/oterm-terminal-mcp.exe' --agent-hook codex"
    }] }],
    "PermissionRequest": [{ "hooks": [{
      "type": "command", "timeout": 1,
      "command": "\"/usr/bin/oterm-terminal-mcp\" --agent-hook codex",
      "commandWindows": "& 'C:/Program Files/OTerm/oterm-terminal-mcp.exe' --agent-hook codex"
    }] }],
    "Stop": [{ "hooks": [{
      "type": "command", "timeout": 1,
      "command": "\"/usr/bin/oterm-terminal-mcp\" --agent-hook codex",
      "commandWindows": "& 'C:/Program Files/OTerm/oterm-terminal-mcp.exe' --agent-hook codex"
    }] }]
  }
}
```

For Claude Code, merge the same three entries into **.claude/settings.local.json** and change each invocation to `--agent-hook claude`. On Windows use the PowerShell invocation shown above as the `command` and set `"shell": "powershell"` inside each hook. Remove `commandWindows` from the Claude entries. [Claude Code hooks](https://code.claude.com/docs/en/hooks)

For Antigravity CLI (`agy`), merge the following entry into **~/.gemini/config/hooks.json** (global) or **.agents/hooks.json** (workspace), replacing the helper path with your installed executable (on Windows, use `"\"C:\\Program Files\\OTerm\\oterm-terminal-mcp.exe\" --agent-hook agy"` since `agy` invokes hook commands via `cmd /c`):

```json
{
  "oterm-status": {
    "PreInvocation": [
      {
        "type": "command",
        "command": "\"/usr/bin/oterm-terminal-mcp\" --agent-hook agy",
        "timeout": 2
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "\"/usr/bin/oterm-terminal-mcp\" --agent-hook agy",
        "timeout": 2
      }
    ]
  }
}
```

These hooks report prompt submissions, permission requests, and Stop observations from a verified foreground process. OTerm uses opaque identifiers to associate an observation with its session and turn when the provider supplies those identifiers. Rendered terminal controls cover questions, observations without enough correlation, and providers without these hooks.

---

## Tech Stack Overview

OTerm combines front-end design flexibility with native Rust performance:
-   **Frontend**: Vue 3 + TypeScript + Vite + Tailwind CSS v4. Terminal rendering is powered by `@xterm/xterm` with the `@xterm/addon-fit` addon.
-   **Desktop Wrapper**: Tauri 2 provides the secure native bridge, window management, and native system APIs.
-   **Backend (Rust)**: High-performance Rust modules handle multi-threaded SSH sessions, local audio capture for dictation, direct Docker socket communication, and Git IPC.

---

## Contributing & Development

We welcome contributions from the developer community! 

If you are looking to build OTerm from source, run local tests, or contribute code, please refer to our [Contributing Guide](CONTRIBUTING.md).

*Note: For AI-assisted code contributions, please include the `Co-Authored-By` metadata in your commits as detailed in [CONTRIBUTING.md](CONTRIBUTING.md).*

---

## License

This project is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (AGPL-3.0).
