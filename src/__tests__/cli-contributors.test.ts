/**
 * BOFF-33912: the AI status line and doctor check call the agent through the
 * agent's authenticated `agentFetch` when it provides one.
 */
import { afterEach, describe, expect, it } from "bun:test";

import { callAgent } from "../index.js";

const savedFetch = globalThis.fetch;
const savedUrl = process.env.AGENT_URL;

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedUrl === undefined) delete process.env.AGENT_URL;
  else process.env.AGENT_URL = savedUrl;
});

describe("callAgent", () => {
  it("uses the agent's agentFetch when present", async () => {
    const paths: string[] = [];
    const res = await callAgent(
      {
        agentUrl: "http://127.0.0.1:3205",
        agentFetch: async (path) => {
          paths.push(path);
          return new Response("[]");
        },
      },
      "/api/ai/providers",
    );
    expect(res.status).toBe(200);
    expect(paths).toEqual(["/api/ai/providers"]);
  });

  it("falls back to a plain request for older agents", async () => {
    const urls: string[] = [];
    // Bun's `typeof fetch` also carries `preconnect`; the double only needs
    // the call signature, hence the cast below.
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("[]");
    }) as typeof fetch;
    await callAgent({ agentUrl: "http://127.0.0.1:3205/" }, "/api/ai/sessions");
    delete process.env.AGENT_URL;
    await callAgent(undefined, "/health");
    process.env.AGENT_URL = "http://127.0.0.1:3300";
    await callAgent(undefined, "/api/ai/providers");
    expect(urls).toEqual([
      "http://127.0.0.1:3205/api/ai/sessions",
      "http://localhost:3005/health",
      "http://127.0.0.1:3300/api/ai/providers",
    ]);
  });
});
