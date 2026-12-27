import { describe, expect, it } from "bun:test";

import {
  packageOf,
  parseClaudeProjectMcp,
  parseClaudeSettings,
  parseClaudeUserState,
  parseCodexConfig,
  parseCopilotConfig,
  parseCopilotMcp,
  parseGeminiSettings,
  PostureParseError,
} from "../../../services/ai-posture/parse.js";

describe("packageOf", () => {
  it("reads npx packages and whether they are pinned", () => {
    expect(
      packageOf("npx", [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/tmp",
      ]),
    ).toEqual({
      packageName: "@modelcontextprotocol/server-filesystem",
      pinned: false,
    });
    expect(packageOf("npx", ["-y", "@scope/pkg@1.2.3"])).toEqual({
      packageName: "@scope/pkg",
      pinned: true,
    });
    expect(packageOf("npx", ["pkg@latest"])).toEqual({
      packageName: "pkg",
      pinned: false,
    });
    expect(packageOf("npx", ["pkg@^1.0.0"])).toEqual({
      packageName: "pkg",
      pinned: false,
    });
    expect(packageOf("npx", ["--package=tool@2.0.0", "tool-bin"])).toEqual({
      packageName: "tool",
      pinned: true,
    });
  });

  it("handles Windows wrappers, bunx, pnpm dlx and uvx", () => {
    expect(packageOf("cmd", ["/c", "npx", "-y", "pkg@1.0.0"])).toEqual({
      packageName: "pkg",
      pinned: true,
    });
    expect(packageOf("C:\\nodejs\\npx.cmd", ["pkg"])).toEqual({
      packageName: "pkg",
      pinned: false,
    });
    expect(packageOf("bunx", ["pkg@1.0.0"])).toEqual({
      packageName: "pkg",
      pinned: true,
    });
    expect(packageOf("pnpm", ["dlx", "pkg"])).toEqual({
      packageName: "pkg",
      pinned: false,
    });
    expect(packageOf("uvx", ["mcp-server-git==0.6.2"])).toEqual({
      packageName: "mcp-server-git",
      pinned: true,
    });
    expect(packageOf("uvx", ["mcp-server-fetch"])).toEqual({
      packageName: "mcp-server-fetch",
      pinned: false,
    });
    expect(packageOf("uvx", ["--from", "pkg>=1.0", "cmd"])).toEqual({
      packageName: "pkg",
      pinned: false,
    });
  });

  it("never describes local scripts, binaries or invalid names", () => {
    expect(packageOf("node", ["/home/me/server.js"])).toEqual({
      packageName: null,
      pinned: null,
    });
    expect(packageOf("docker", ["run", "image"])).toEqual({
      packageName: null,
      pinned: null,
    });
    expect(packageOf("npx", ["./local.js"])).toEqual({
      packageName: null,
      pinned: null,
    });
    expect(packageOf("npx", ["https://example.test/pkg.tgz"])).toEqual({
      packageName: null,
      pinned: null,
    });
    expect(packageOf("npx", [])).toEqual({ packageName: null, pinned: null });
    expect(packageOf(42, [])).toEqual({ packageName: null, pinned: null });
  });
});

describe("Claude Code", () => {
  it("reads user and project servers without commands, args or env", () => {
    const text = JSON.stringify({
      mcpServers: {
        fs: {
          command: "npx",
          args: ["-y", "fs-mcp"],
          env: { TOKEN: ["sk", "ant-secret-value-123456789"].join("-") },
        },
        remote: {
          type: "http",
          url: "https://mcp.example.test/mcp",
          headers: { Authorization: "Bearer x" },
        },
        events: { type: "sse", url: "https://mcp.example.test/sse" },
        off: { command: "x", disabled: true },
      },
      projects: { "/somewhere": { mcpServers: { hidden: { command: "y" } } } },
    });
    const parsed = parseClaudeUserState(text);
    expect(parsed.servers).toEqual([
      { name: "fs", transport: "STDIO", packageName: "fs-mcp", pinned: false },
      { name: "remote", transport: "HTTP", packageName: null, pinned: null },
      { name: "events", transport: "SSE", packageName: null, pinned: null },
    ]);
    expect(JSON.stringify(parsed)).not.toContain("secret");
    expect(JSON.stringify(parsed)).not.toContain("example.test");
    expect(parseClaudeProjectMcp(text).servers).toHaveLength(3);
  });

  it("maps permissions.defaultMode to autonomy", () => {
    const mode = (m: string) =>
      parseClaudeSettings(JSON.stringify({ permissions: { defaultMode: m } }))
        .autonomy;
    expect(mode("bypassPermissions")).toBe("FULL");
    expect(mode("acceptEdits")).toBe("EDITS");
    expect(mode("default")).toBe("ASK");
    expect(mode("plan")).toBe("ASK");
    expect(mode("somethingNew")).toBe("UNKNOWN");
    expect(parseClaudeSettings("{}").autonomy).toBeNull();
  });

  it("throws a parse error for malformed files", () => {
    expect(() => parseClaudeSettings("{ not json")).toThrow(PostureParseError);
    expect(() => parseClaudeSettings("[]")).toThrow(PostureParseError);
    expect(() =>
      parseClaudeProjectMcp(JSON.stringify({ mcpServers: [] })),
    ).toThrow(PostureParseError);
  });

  it("accepts a byte order mark", () => {
    expect(parseClaudeSettings("\uFEFF{}").autonomy).toBeNull();
  });
});

describe("Codex CLI", () => {
  it("reads TOML servers and autonomy", () => {
    const parsed = parseCodexConfig(`
approval_policy = "never"
sandbox_mode = "danger-full-access"

[mcp_servers.docs]
command = "npx"
args = ["-y", "docs-mcp@1.0.0"]
env = { API_KEY = "placeholder-value" }

[mcp_servers.remote]
url = "https://mcp.example.test/mcp"
`);
    expect(parsed.autonomy).toBe("FULL");
    expect(parsed.servers).toEqual([
      {
        name: "docs",
        transport: "STDIO",
        packageName: "docs-mcp",
        pinned: true,
      },
      { name: "remote", transport: "HTTP", packageName: null, pinned: null },
    ]);
  });

  it("classifies the approval and sandbox combinations", () => {
    expect(parseCodexConfig('approval_policy = "on-request"').autonomy).toBe(
      "ASK",
    );
    expect(
      parseCodexConfig(
        'approval_policy = "never"\nsandbox_mode = "workspace-write"',
      ).autonomy,
    ).toBe("EDITS");
    expect(parseCodexConfig('sandbox_mode = "read-only"').autonomy).toBe("ASK");
    expect(parseCodexConfig("").autonomy).toBeNull();
  });

  it("throws a parse error for malformed TOML", () => {
    expect(() => parseCodexConfig("[mcp_servers.x\ncommand = ")).toThrow(
      PostureParseError,
    );
  });
});

describe("Gemini CLI", () => {
  it("reads servers and approval modes", () => {
    const parsed = parseGeminiSettings(
      JSON.stringify({
        general: { defaultApprovalMode: "yolo" },
        mcpServers: {
          web: { httpUrl: "https://x.test/mcp" },
          local: { command: "uvx", args: ["mcp-x"] },
        },
      }),
    );
    expect(parsed.autonomy).toBe("FULL");
    expect(
      parsed.servers.map((s) => [s.name, s.transport, s.packageName]),
    ).toEqual([
      ["web", "HTTP", null],
      ["local", "STDIO", "mcp-x"],
    ]);
    expect(
      parseGeminiSettings(JSON.stringify({ tools: { autoAccept: true } }))
        .autonomy,
    ).toBe("EDITS");
    expect(
      parseGeminiSettings(JSON.stringify({ defaultApprovalMode: "auto_edit" }))
        .autonomy,
    ).toBe("EDITS");
    expect(
      parseGeminiSettings(JSON.stringify({ defaultApprovalMode: "default" }))
        .autonomy,
    ).toBe("ASK");
    expect(parseGeminiSettings("{}").autonomy).toBeNull();
  });
});

describe("GitHub Copilot CLI", () => {
  it("reads the MCP config and the allow-all switch", () => {
    const servers = parseCopilotMcp(
      JSON.stringify({
        mcpServers: {
          gh: { type: "local", command: "npx", args: ["gh-mcp@0.1.0"] },
        },
      }),
    ).servers;
    expect(servers).toEqual([
      { name: "gh", transport: "STDIO", packageName: "gh-mcp", pinned: true },
    ]);
    expect(
      parseCopilotConfig(JSON.stringify({ allow_all_tools: true })).autonomy,
    ).toBe("FULL");
    expect(parseCopilotConfig("{}").autonomy).toBeNull();
  });
});
