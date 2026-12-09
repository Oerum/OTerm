import { describe, expect, it } from "vitest";
import { buildTerminalLaunchCommand } from "./sshOpenSshArgs";
import { defaultSshEndpoint, type SshSftpLibrary } from "../types/sshSftp";

const mockLibrary: SshSftpLibrary = {
  schemaVersion: 2,
  groups: [],
  endpoints: [],
  identities: [],
};

describe("buildTerminalLaunchCommand", () => {
  it("quotes environment variables with special shell characters safely", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-1",
      label: "Test Server",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      environment: {
        MALICIOUS: "foo; rm -rf /",
        SAFE: "simple_val",
      },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("MALICIOUS='foo; rm -rf /'");
    expect(cmd).toContain("SAFE=simple_val");
  });

  it("handles single quotes inside environment values correctly", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-1",
      label: "Test Server",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      environment: {
        QUOTE: "it's working",
      },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("QUOTE='it'\\''s working'");
  });

  it("sanitizes environment variable keys to prevent command injection", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-inj",
      label: "Test Injection",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      environment: {
        "EVIL; calc": "value",
        "INVALID-KEY": "value",
        "$ANOTHER": "value",
        "GOOD_KEY": "good\r\nmalicious",
      },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).not.toContain("EVIL; calc");
    expect(cmd).not.toContain("INVALID-KEY");
    expect(cmd).not.toContain("$ANOTHER");
    expect(cmd).toContain("GOOD_KEY=goodmalicious");
  });

  it("throws when proxy host contains shell injection characters", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-inj",
      label: "Test Injection",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      proxy: {
        type: "socks5",
        host: "evil.com; calc",
        port: 1080,
      },
    });
    expect(() => buildTerminalLaunchCommand(endpoint, mockLibrary)).toThrow(
      "Invalid characters in proxy host",
    );
  });

  it("throws when target host contains shell injection characters", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-inj",
      label: "Test Injection",
      host: "example.com; calc",
      username: "root",
      auth: { method: "agent" },
    });
    expect(() => buildTerminalLaunchCommand(endpoint, mockLibrary)).toThrow(
      "Invalid characters in target host",
    );
  });

  it("throws when jump host contains shell injection characters", () => {
    const jump = defaultSshEndpoint({
      id: "jump-1",
      host: "example.com; calc",
      username: "root",
      auth: { method: "agent" },
    });
    const endpoint = defaultSshEndpoint({
      id: "test-inj",
      label: "Test Injection",
      host: "example.com",
      username: "root",
      jumpHostId: "jump-1",
      auth: { method: "agent" },
    });
    const libraryWithJump = { ...mockLibrary, endpoints: [jump] };
    expect(() => buildTerminalLaunchCommand(endpoint, libraryWithJump)).toThrow(
      "Invalid characters in jump host",
    );
  });

  it("allows valid IPv6 target, jump, and proxy hosts with brackets and zone IDs", () => {
    const jump = defaultSshEndpoint({
      id: "jump-v6",
      host: "[2001:db8::1]",
      username: "admin",
      auth: { method: "agent" },
    });
    const endpoint = defaultSshEndpoint({
      id: "test-v6",
      label: "IPv6 Server",
      host: "fe80::1%eth0",
      username: "root",
      jumpHostId: "jump-v6",
      auth: { method: "agent" },
      proxy: {
        type: "socks5",
        host: "[::1]",
        port: 1080,
      },
    });
    const library = { ...mockLibrary, endpoints: [jump] };
    const cmd = buildTerminalLaunchCommand(endpoint, library);
    expect(cmd).toContain("ProxyCommand=connect -S [::1]:1080 %h %p");
    expect(cmd).toContain("-J 'admin@[2001:db8::1]'");
    expect(cmd).toContain("-- 'root@fe80::1%eth0'");
  });

  it("trims whitespace from host and destination", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-trim",
      label: "Trim Test",
      host: "   example.com   ",
      username: "root",
      auth: { method: "agent" },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("-- 'root@example.com'");
  });

  it("throws when target host is empty or only whitespace", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-empty",
      label: "Empty Host",
      host: "   ",
      username: "root",
      auth: { method: "agent" },
    });
    expect(() => buildTerminalLaunchCommand(endpoint, mockLibrary)).toThrow(
      "Invalid characters in target host",
    );
  });

  it("formats environment variables and quotes arguments for PowerShell", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-pwsh",
      label: "PWSH Server",
      host: "example.com",
      username: "root",
      port: 2222,
      auth: { method: "agent" },
      environment: {
        VAR_ONE: "val'1",
      },
      startupSnippet: "echo hello",
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary, "pwsh");
    expect(cmd).toContain("$env:VAR_ONE='val''1'; ");
    expect(cmd).toContain("ssh '-p' '2222'");
    expect(cmd).toContain("'-t' '--' 'root@example.com' 'bash -lc ''echo hello'''");
  });

  it("quotes arguments and formats environment variables for cmd.exe", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-cmd",
      label: "CMD Server",
      host: "example.com",
      username: "root",
      port: 2222,
      auth: { method: "agent" },
      environment: {
        VAR_CMD: 'test"value',
      },
      startupSnippet: "echo hello",
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary, "cmd");
    expect(cmd).toContain('set "VAR_CMD=testvalue" && ');
    expect(cmd).toContain('ssh "-p" "2222"');
    expect(cmd).toContain('"-t" "--" "root@example.com" "bash -lc \'echo hello\'"');
  });

  it("places -- before destination to prevent command-line option injection", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-inj",
      label: "Option Injection",
      host: "example.com",
      username: "-oProxyCommand=calc",
      auth: { method: "agent" },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("-- '-oProxyCommand=calc@example.com'");
  });

  it("places -t before -- when remote snippets exist so OpenSSH allocates a tty", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-snippet",
      label: "Snippet Test",
      host: "example.com",
      username: "-oProxyCommand=calc",
      startupSnippet: "echo injected",
      auth: { method: "agent" },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("-t -- '-oProxyCommand=calc@example.com' 'bash -lc");
  });

  it("formats mosh launch command with -- before destination and clean --ssh options", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-mosh",
      label: "Mosh Server",
      connectionType: "mosh",
      host: "example.com",
      username: "-oProxyCommand=calc",
      port: 2222,
      auth: { method: "agent" },
    });
    const cmd = buildTerminalLaunchCommand(endpoint, mockLibrary);
    expect(cmd).toContain("mosh --ssh=");
    expect(cmd).toContain("-p 2222");
    expect(cmd).not.toContain("-p 2222 --");
    expect(cmd).toContain("-- '-oProxyCommand=calc@example.com'");
  });

  it("escapes percent tokens in proxy host to prevent ProxyCommand expansion while preserving IPv6 zone IDs", () => {
    const socksEndpoint = defaultSshEndpoint({
      id: "proxy-pct-socks",
      host: "example.com",
      username: ";echo injected;",
      auth: { method: "agent" },
      proxy: {
        type: "socks5",
        host: "fe80::1%eth0%r",
        port: 1080,
      },
    });
    const httpEndpoint = defaultSshEndpoint({
      id: "proxy-pct-http",
      host: "example.com",
      username: "alice",
      auth: { method: "agent" },
      proxy: {
        type: "http",
        host: "127.0.0.1%r",
        port: 8080,
      },
    });
    expect(buildTerminalLaunchCommand(socksEndpoint, mockLibrary)).toContain(
      "ProxyCommand=connect -S fe80::1%%eth0%%r:1080 %h %p",
    );
    expect(buildTerminalLaunchCommand(httpEndpoint, mockLibrary)).toContain(
      "ProxyCommand=nc -X connect -x 127.0.0.1%%r:8080 %h %p",
    );
  });

  it("rejects leading hyphens in target, jump, and proxy hostnames", () => {
    const targetLeadDash = defaultSshEndpoint({
      id: "dash-target",
      host: "-oProxyCommand=calc",
      username: "root",
      auth: { method: "agent" },
    });
    expect(() => buildTerminalLaunchCommand(targetLeadDash, mockLibrary)).toThrow(
      "Invalid characters in target host",
    );

    const proxyLeadDash = defaultSshEndpoint({
      id: "dash-proxy",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      proxy: { type: "socks5", host: "-evil", port: 1080 },
    });
    expect(() => buildTerminalLaunchCommand(proxyLeadDash, mockLibrary)).toThrow(
      "Invalid characters in proxy host",
    );

    const jump = defaultSshEndpoint({
      id: "jump-dash",
      host: "-evil",
      username: "",
      auth: { method: "agent" },
    });
    const viaJump = defaultSshEndpoint({
      id: "via-jump-dash",
      host: "example.com",
      username: "root",
      jumpHostId: "jump-dash",
      auth: { method: "agent" },
    });
    expect(() =>
      buildTerminalLaunchCommand(viaJump, { ...mockLibrary, endpoints: [jump] }),
    ).toThrow("Invalid characters in jump host");
  });

  it("rejects newlines and control characters in username, jump username, keyPath, and startupSnippet", () => {
    for (const shellId of ["bash", "pwsh", "cmd"]) {
      const badUser = defaultSshEndpoint({
        id: "bad-user",
        host: "example.com",
        username: "root'\nid\n'",
        auth: { method: "agent" },
      });
      expect(() => buildTerminalLaunchCommand(badUser, mockLibrary, shellId)).toThrow(
        "Invalid control characters in username",
      );

      const badMoshUser = defaultSshEndpoint({
        id: "bad-mosh-user",
        connectionType: "mosh",
        host: "example.com",
        username: "root\rcalc",
        auth: { method: "agent" },
      });
      expect(() => buildTerminalLaunchCommand(badMoshUser, mockLibrary, shellId)).toThrow(
        "Invalid control characters in username",
      );

      const badKey = defaultSshEndpoint({
        id: "bad-key",
        host: "example.com",
        username: "root",
        auth: { method: "publicKey", keyPath: "/tmp/id\nid" },
      });
      expect(() => buildTerminalLaunchCommand(badKey, mockLibrary, shellId)).toThrow(
        "Invalid control characters in identity key path",
      );

      const badSnippet = defaultSshEndpoint({
        id: "bad-snippet",
        host: "example.com",
        username: "root",
        auth: { method: "agent" },
        startupSnippet: "echo ok\nid",
      });
      expect(() => buildTerminalLaunchCommand(badSnippet, mockLibrary, shellId)).toThrow(
        "Invalid control characters in startup snippet",
      );
    }

    const badJump = defaultSshEndpoint({
      id: "jump-bad-user",
      host: "bastion.example.com",
      username: "admin,evil",
      auth: { method: "agent" },
    });
    const viaBadJump = defaultSshEndpoint({
      id: "via-bad-jump",
      host: "example.com",
      username: "root",
      jumpHostId: "jump-bad-user",
      auth: { method: "agent" },
    });
    expect(() =>
      buildTerminalLaunchCommand(viaBadJump, { ...mockLibrary, endpoints: [badJump] }),
    ).toThrow("Invalid characters in jump host username");
  });

  it("rejects invalid target and jump ports and strips non-newline control chars in env values", () => {
    const badPort = defaultSshEndpoint({
      id: "bad-port",
      host: "example.com",
      port: 70000,
      username: "root",
      auth: { method: "agent" },
    });
    expect(() => buildTerminalLaunchCommand(badPort, mockLibrary)).toThrow(
      "Invalid target port",
    );

    const badEnv = defaultSshEndpoint({
      id: "bad-env",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      environment: {
        TOKEN: "abc\x03\x1bdef",
      },
    });
    const cmd = buildTerminalLaunchCommand(badEnv, mockLibrary);
    expect(cmd).toContain("TOKEN=abcdef");
  });

  it("quotes SSH command arguments safely for fish, elvish, and nu shells", () => {
    const endpoint = defaultSshEndpoint({
      id: "test-shells",
      label: "Shell Quoting",
      host: "example.com",
      username: "root",
      auth: { method: "agent" },
      startupSnippet: "echo o\\'brien",
    });

    const fishCmd = buildTerminalLaunchCommand(endpoint, mockLibrary, "fish");
    expect(fishCmd).toContain("'--' 'root@example.com'");
    expect(fishCmd).toContain("'bash -lc \\'echo o\\\\\\'\\\\\\'\\'brien");

    const elvishCmd = buildTerminalLaunchCommand(endpoint, mockLibrary, "elvish");
    expect(elvishCmd).toContain("'--' 'root@example.com'");
    expect(elvishCmd).toContain("'bash -lc ''echo o\\''\\''''brien");

    const nuCmd = buildTerminalLaunchCommand(endpoint, mockLibrary, "nu");
    expect(nuCmd).toContain("'--' 'root@example.com'");
    expect(nuCmd).toContain(String.raw`"bash -lc 'echo o\\'\\''brien`);
  });
});
