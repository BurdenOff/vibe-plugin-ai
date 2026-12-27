import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  capReport,
  collectAiPosture,
  MAX_REPORT_BYTES,
  MAX_SERVERS,
  parseVersionOutput,
  REDACTED,
  scrub,
  scrubReport,
  type AiPostureReport,
} from "../../../services/ai-posture/collect.js";

// Credential-shaped fixtures are assembled at runtime so secret scanners do not flag the test file.
const fake = (prefix: string, body: string) => `${prefix}${body}`;

const SECRETS = [
  fake("sk-", "ant-api03-SEEDEDSECRETvalue1234567890"),
  fake("ghp", "_SeededGithubToken000000000000000"),
  "https://user:pass@internal.example.test/mcp",
  fake("--api-key=", "Seeded9Secret8Value7Here6"),
];

let root: string;
let home: string;
let repo: string;

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ai-posture-"));
  home = join(root, "home");
  repo = join(root, "repo");
  write(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_TOKEN: SECRETS[1] },
        },
      },
    }),
  );
  write(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
  );
  write(join(home, ".codex", "config.toml"), "[mcp_servers.broken\n");
  write(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "repo-tool": {
          command: "npx",
          args: ["-y", "repo-mcp", SECRETS[3]],
          env: { KEY: SECRETS[0] },
        },
        remote: {
          type: "http",
          url: SECRETS[2],
          headers: { Authorization: `Bearer ${SECRETS[0]}` },
        },
      },
    }),
  );
  write(
    join(repo, ".claude", "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

async function collect() {
  return collectAiPosture({
    home,
    env: {},
    targets: [{ vibeId: "vibe-1", path: repo }],
    versionOf: async (h) => (h === "CLAUDE_CODE" ? "2.1.0" : null),
    now: () => new Date("2026-12-27T12:00:00Z"),
  });
}

describe("collectAiPosture", () => {
  it("reports every harness with an honest status", async () => {
    const report = await collect();
    const byHarness = Object.fromEntries(
      report.harnesses.map((h) => [h.harness, h]),
    );
    expect(byHarness.CLAUDE_CODE).toEqual({
      harness: "CLAUDE_CODE",
      version: "2.1.0",
      status: "CHECKED",
      defaultAutonomy: "FULL",
    });
    // A broken file is PARSE_ERROR with UNKNOWN autonomy, never clean.
    expect(byHarness.CODEX_CLI).toEqual({
      harness: "CODEX_CLI",
      version: null,
      status: "PARSE_ERROR",
      defaultAutonomy: "UNKNOWN",
    });
    expect(byHarness.GEMINI_CLI!.status).toBe("NOT_INSTALLED");
    expect(byHarness.COPILOT_CLI!.status).toBe("NOT_INSTALLED");
  });

  it("lists user and repository servers with only the allowed fields", async () => {
    const report = await collect();
    expect(report.servers).toEqual([
      {
        harness: "CLAUDE_CODE",
        name: "github",
        transport: "STDIO",
        packageName: "@modelcontextprotocol/server-github",
        pinned: false,
        source: "USER_FILE",
        repoPath: null,
        vibeId: null,
      },
      {
        harness: "CLAUDE_CODE",
        name: "repo-tool",
        transport: "STDIO",
        packageName: "repo-mcp",
        pinned: false,
        source: "REPOSITORY_FILE",
        repoPath: ".mcp.json",
        vibeId: "vibe-1",
      },
      {
        harness: "CLAUDE_CODE",
        name: "remote",
        transport: "HTTP",
        packageName: null,
        pinned: null,
        source: "REPOSITORY_FILE",
        repoPath: ".mcp.json",
        vibeId: "vibe-1",
      },
    ]);
  });

  it("never sends a seeded secret, URL, argument or path outside the repository", async () => {
    const payload = JSON.stringify(await collect());
    for (const secret of SECRETS) expect(payload).not.toContain(secret);
    expect(payload).not.toContain("internal.example.test");
    expect(payload).not.toContain(root);
  });

  it("uses the user autonomy when no repository raises it", async () => {
    const report = await collectAiPosture({
      home,
      env: {},
      versionOf: async () => null,
    });
    expect(
      report.harnesses.find((h) => h.harness === "CLAUDE_CODE")!
        .defaultAutonomy,
    ).toBe("EDITS");
  });

  it("honours CODEX_HOME", async () => {
    const codexHome = join(root, "codex-home");
    write(join(codexHome, "config.toml"), 'approval_policy = "on-request"');
    const report = await collectAiPosture({
      home,
      env: { CODEX_HOME: codexHome },
      versionOf: async () => null,
    });
    expect(report.harnesses.find((h) => h.harness === "CODEX_CLI")).toEqual({
      harness: "CODEX_CLI",
      version: null,
      status: "CHECKED",
      defaultAutonomy: "ASK",
    });
  });
});

describe("scrub", () => {
  it("replaces credential shapes and known values", () => {
    expect(scrub(fake("ghp", "_abcdefghijklmnopqrstuvwxyz012345"))).toBe(
      REDACTED,
    );
    expect(scrub(fake("server-Abcdefghijklmnop", "1234567890ABCDEF"))).toBe(
      REDACTED,
    );
    expect(scrub("my-plain-server-name")).toBe("my-plain-server-name");
    expect(scrub("prefix-knownvalue1-suffix", ["knownvalue1"])).toBe(
      `prefix-${REDACTED}-suffix`,
    );
  });

  it("drops servers whose name was a credential and clears secret package names", () => {
    const report: AiPostureReport = {
      collectorVersion: 1,
      collectedAt: "x",
      harnesses: [],
      servers: [
        {
          harness: "CLAUDE_CODE",
          name: fake("sk-", "abcdefghijklmnopqrstuvwx"),
          transport: "STDIO",
          packageName: null,
          pinned: null,
          source: "USER_FILE",
          repoPath: null,
          vibeId: null,
        },
        {
          harness: "CLAUDE_CODE",
          name: "ok",
          transport: "STDIO",
          packageName: "pkg-knownsecretvalue",
          pinned: true,
          source: "USER_FILE",
          repoPath: null,
          vibeId: null,
        },
      ],
    };
    const scrubbed = scrubReport(report, ["knownsecretvalue"]);
    expect(scrubbed.servers).toHaveLength(1);
    expect(scrubbed.servers[0]!.packageName).toBeNull();
    expect(scrubbed.servers[0]!.pinned).toBeNull();
  });
});

describe("capReport", () => {
  it("caps the server count and the size", () => {
    const servers = Array.from({ length: MAX_SERVERS + 50 }, (_, i) => ({
      harness: "CLAUDE_CODE" as const,
      name: `server-${i}-${"x".repeat(300)}`,
      transport: "STDIO" as const,
      packageName: null,
      pinned: null,
      source: "USER_FILE" as const,
      repoPath: null,
      vibeId: null,
    }));
    const capped = capReport({
      collectorVersion: 1,
      collectedAt: "x",
      harnesses: [],
      servers,
    });
    expect(capped.servers.length).toBeLessThanOrEqual(MAX_SERVERS);
    expect(
      Buffer.byteLength(
        JSON.stringify({ harnesses: [], servers: capped.servers }),
      ),
    ).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  });
});

describe("parseVersionOutput", () => {
  it("extracts a version", () => {
    expect(parseVersionOutput("2.1.0 (Claude Code)")).toBe("2.1.0");
    expect(parseVersionOutput("codex-cli 0.77.0")).toBe("0.77.0");
    expect(parseVersionOutput("nothing")).toBeNull();
  });
});
