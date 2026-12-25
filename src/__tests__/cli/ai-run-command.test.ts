/**
 * BOFF-33909: `vibe ai run` / `vibe ai sdk` ask the agent (which has the AI
 * providers and the session manager) and print its answer. They used to
 * print nothing and exit 0: commander refused to register them on the
 * agent's program, and the CLI process has no provider registry anyway.
 */
import { describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Command } from "commander";
import type { HostServices } from "@vibecontrols/plugin-sdk";

import { createPlugin } from "../../index.js";
import {
  runAiRunViaAgent,
  runAiSdkViaAgent,
} from "../../cli/ai-run-command.js";

interface Seen {
  url: string;
  init: RequestInit;
}

function agent(
  status: number,
  body: unknown,
): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = mock((url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Promise.resolve(
      new Response(body === undefined ? "" : JSON.stringify(body), { status }),
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function output() {
  const out = {
    log: [] as string[],
    err: [] as string[],
    exitCode: null as number | null,
  };
  return {
    out,
    deps: {
      log: (s: string) => out.log.push(s),
      err: (s: string) => out.err.push(s),
      write: (s: string) => out.log.push(s),
      exit: (c: number) => {
        out.exitCode = c;
      },
    },
  };
}

// The agent client reads only these two host services.
const host = {
  getAgentBaseUrl: () => "http://localhost:3205",
  getConfig: async (key: string) =>
    key === "static-api-key:http://localhost:3205" ? "key-3205" : undefined,
} as unknown as HostServices;

describe("vibe ai run through the agent", () => {
  it("lists the agent's harnesses without a harness argument", async () => {
    const { fetchImpl, seen } = agent(200, {
      ok: true,
      harnesses: [
        { name: "claude", displayName: "Claude Code", binary: "claude" },
      ],
    });
    const { out, deps } = output();
    await runAiRunViaAgent(undefined, [], {}, { ...deps, host, fetchImpl });
    expect(seen[0]?.url).toBe(
      "http://localhost:3205/api/profiles/default/ai/run/harnesses",
    );
    expect(seen[0]?.init.headers).toEqual({ "x-agent-api-key": "key-3205" });
    expect(out.log.join("\n")).toContain("claude");
    expect(out.log.join("\n")).toContain("Usage: vibe ai run <harness>");
    expect(out.exitCode).toBeNull();
  });

  it("--list-harnesses --json prints the list as JSON", async () => {
    const { fetchImpl } = agent(200, { ok: true, harnesses: [] });
    const { out, deps } = output();
    await runAiRunViaAgent(
      undefined,
      [],
      { listHarnesses: true, json: true },
      {
        ...deps,
        host,
        fetchImpl,
      },
    );
    expect(JSON.parse(out.log[0] ?? "{}")).toEqual({ ok: true, harnesses: [] });
  });

  it("starts a harness and says how to reach it", async () => {
    const { fetchImpl, seen } = agent(201, {
      ok: true,
      action: "create",
      session: { id: "s1", name: "lp-test" },
      harness: "claude",
      command: "claude --resume",
    });
    const { out, deps } = output();
    await runAiRunViaAgent(
      "claude",
      ["--resume"],
      { session: "lp-test" },
      {
        ...deps,
        host,
        fetchImpl,
      },
    );
    expect(seen[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      harness: "claude",
      harnessArgs: ["--resume"],
      session: "lp-test",
    });
    expect(out.log.join("\n")).toContain("vibe session attach lp-test");
    expect(out.exitCode).toBeNull();
  });

  it("exits 2 with the agent's message when the session runs another harness", async () => {
    const { fetchImpl } = agent(409, {
      ok: false,
      code: "SESSION_BUSY",
      error:
        "session lp is currently running codex; kill it first with 'vibe session kill lp'",
    });
    const { out, deps } = output();
    await runAiRunViaAgent(
      "claude",
      [],
      { session: "lp" },
      { ...deps, host, fetchImpl },
    );
    expect(out.exitCode).toBe(2);
    expect(out.err.join("\n")).toContain("vibe session kill lp");
  });

  it("exits 1 naming the harnesses for an unknown one", async () => {
    const { fetchImpl } = agent(404, {
      ok: false,
      code: "UNKNOWN_HARNESS",
      error: "unknown harness 'x'. This agent can run: claude.",
    });
    const { out, deps } = output();
    await runAiRunViaAgent("x", [], {}, { ...deps, host, fetchImpl });
    expect(out.exitCode).toBe(1);
    expect(out.err.join("\n")).toContain("This agent can run: claude");
  });

  it("says to update the plugin when the agent has no run route", async () => {
    const { fetchImpl } = agent(404, undefined);
    const { out, deps } = output();
    await runAiRunViaAgent("claude", [], {}, { ...deps, host, fetchImpl });
    expect(out.exitCode).toBe(1);
    expect(out.err.join("\n")).toContain(
      "vibe plugin install @vibecontrols/vibe-plugin-ai",
    );
  });

  it("says how to sign in when the agent refuses the key", async () => {
    const { fetchImpl } = agent(401, {});
    const { out, deps } = output();
    await runAiRunViaAgent(
      "claude",
      [],
      { json: true },
      { ...deps, host, fetchImpl },
    );
    expect(out.exitCode).toBe(1);
    expect(JSON.parse(out.err[0] ?? "{}").error).toContain(
      "vibe key show --show-secret",
    );
  });
});

describe("vibe ai sdk through the agent", () => {
  it("prints the provider's text", async () => {
    const { fetchImpl, seen } = agent(200, {
      ok: true,
      provider: "claude",
      model: null,
      text: "hello",
      usage: null,
    });
    const { out, deps } = output();
    await runAiSdkViaAgent(
      "claude",
      ["--prompt", "hi"],
      {},
      { ...deps, host, fetchImpl },
    );
    expect(seen[0]?.url).toBe(
      "http://localhost:3205/api/profiles/default/ai/run/sdk",
    );
    expect(out.log.join("")).toBe("hello\n");
  });

  it("prints the agent's error for a missing prompt", async () => {
    const { fetchImpl } = agent(400, {
      ok: false,
      code: "MISSING_PROMPT",
      error: "missing --prompt <text>",
    });
    const { out, deps } = output();
    await runAiSdkViaAgent("claude", [], {}, { ...deps, host, fetchImpl });
    expect(out.exitCode).toBe(1);
    expect(out.err.join("\n")).toContain("missing --prompt");
  });
});

describe("registration on the agent's program", () => {
  it("registers run and sdk with actions although the host program has no positional options", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vibe-plugin-ai-run-"));
    try {
      const program = new Command("vibe");
      program.exitOverride();
      // The agent's program does not call enablePositionalOptions().
      createPlugin({ name: "default", dataDir }).onCliSetup?.(program, host);
      const ai = program.commands.find((c) => c.name() === "ai");
      const run = ai?.commands.find((c) => c.name() === "run");
      const sdk = ai?.commands.find((c) => c.name() === "sdk");
      expect(run).toBeDefined();
      expect(sdk).toBeDefined();
      expect(run?.options.map((o) => o.long)).toContain("--agent-url");
      expect(sdk?.options.map((o) => o.long)).toContain("--agent-url");
      expect(run?.registeredArguments[0]?.required).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
