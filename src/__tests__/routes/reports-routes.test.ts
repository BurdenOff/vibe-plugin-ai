/**
 * BOFF-23756: GET /reports/pr-cost joins sessions to pull requests through
 * the GitOps provider registered on the agent.
 */
import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import os from "node:os";

import { LogDatabase } from "../../db/logs.js";
import { SessionGitDatabase } from "../../db/session-git.js";
import { SessionDatabase } from "../../db/sessions.js";
import {
  computePrCostReport,
  createReportRoutes,
  type GitOpsPullRequestSource,
  type ReportRouteDeps,
} from "../../routes/reports.js";
import type { GitRunner } from "../../services/lanes.js";
import type { GitHost } from "../../services/pr-cost-report.js";
import { SessionGitTracker } from "../../services/session-git.js";
import { createMockStorage } from "../helpers/mock-storage.js";

type Pr = Awaited<
  ReturnType<GitOpsPullRequestSource["listPullRequests"]>
>[number];

const pr = (n: number, branch: string, state: Pr["state"]): Pr => ({
  number: n,
  title: `PR ${n}`,
  url: `https://github.com/o/r/pull/${n}`,
  state,
  createdAt: "2026-12-20T00:00:00Z",
  headBranch: branch,
});

async function setup(opts: {
  prs?: Pr[];
  gitops?: Partial<Record<GitHost, GitOpsPullRequestSource>>;
  priceThrows?: boolean;
  run?: GitRunner;
}) {
  const sessionDb = new SessionDatabase(createMockStorage());
  const logDb = new LogDatabase(createMockStorage());
  const gitDb = new SessionGitDatabase(createMockStorage());
  const tracker = new SessionGitTracker({ sessionDb, gitDb, run: opts.run });
  const calls: Array<{ fqn: string; head?: string }> = [];
  const github: GitOpsPullRequestSource = {
    listPullRequests: async (fqn, o) => {
      calls.push({ fqn, head: o?.headBranch });
      return opts.prs ?? [];
    },
  };
  const deps: ReportRouteDeps = {
    sessionDb,
    logDb,
    gitDb,
    tracker,
    getAIProvider: (harness) =>
      harness === "claude"
        ? {
            listModels: async () => {
              if (opts.priceThrows) throw new Error("offline");
              return [
                {
                  id: "sonnet",
                  name: "Sonnet",
                  provider: "claude",
                  contextWindow: 1,
                  maxOutputTokens: 1,
                  supportsVision: false,
                  supportsStreaming: true,
                  inputPricePerMToken: 3,
                  outputPricePerMToken: 15,
                },
              ];
            },
          }
        : undefined,
    getGitOpsProvider: (host) =>
      opts.gitops ? opts.gitops[host] : host === "github" ? github : undefined,
    now: () => new Date("2026-12-26T00:00:00Z"),
  };
  return { deps, sessionDb, logDb, gitDb, calls, tracker };
}

async function session(
  t: Awaited<ReturnType<typeof setup>>,
  harness: string,
  opts: {
    vibeId?: string;
    remote?: string | null;
    branches?: string[];
    tokens?: number;
  },
) {
  const s = await t.sessionDb.create({
    name: "s",
    agentType: harness,
    config: {
      model: "sonnet",
      ...(opts.vibeId ? { vibeId: opts.vibeId } : {}),
    },
  });
  for (const b of opts.branches ?? []) {
    t.gitDb.record(s.id, {
      repoRoot: "/repo",
      remote:
        opts.remote === undefined ? "git@github.com:o/r.git" : opts.remote,
      branch: b,
      headSha: null,
    });
  }
  if (opts.tokens) {
    t.logDb.append({
      sessionId: s.id,
      type: "input",
      content: "",
      tokenCount: opts.tokens,
    });
    t.logDb.append({
      sessionId: s.id,
      type: "output",
      content: "",
      tokenCount: opts.tokens,
    });
  }
  return s;
}

describe("computePrCostReport", () => {
  it("links sessions to the PR of their branch and counts it once", async () => {
    const t = await setup({
      prs: [pr(7, "lane/a", "merged"), pr(8, "other", "open")],
    });
    await session(t, "claude", {
      vibeId: "v1",
      branches: ["lane/a"],
      tokens: 1_000_000,
    });
    await session(t, "claude", {
      vibeId: "v1",
      branches: ["lane/a"],
      tokens: 1_000_000,
    });
    await session(t, "claude", {
      vibeId: "v2",
      branches: ["lane/z"],
      tokens: 10,
    });
    const r = await computePrCostReport(t.deps, { vibeId: "v1", minMerged: 1 });
    expect(r.vibeId).toBe("v1");
    expect(r.days).toBe(30);
    expect(t.calls).toEqual([{ fqn: "o/r", head: "lane/a" }]);
    expect(r.totals.prsOpened).toBe(1);
    expect(r.totals.prsMerged).toBe(1);
    expect(r.pullRequests.map((p) => p.number)).toEqual([7]);
    expect(r.rows[0]?.cost.estimatedUsd).toBe(36);
    expect(r.rows[0]?.costPerMergedPrUsd).toBe(36);
    expect(r.repos).toEqual([
      expect.objectContaining({
        provider: "github",
        fqn: "o/r",
        status: "ok",
        sessions: 2,
      }),
    ]);
  });

  it("reports an unconnected provider with the next step", async () => {
    const t = await setup({ gitops: {} });
    await session(t, "claude", { branches: ["b"], tokens: 10 });
    const r = await computePrCostReport(t.deps, {});
    expect(r.repos[0]?.status).toBe("not_connected");
    expect(r.repos[0]?.message).toContain("vibe gitops auth set gitops-github");
    expect(r.totals.unlinkedSessions).toBe(1);
  });

  it("maps an AUTH error to not_connected and other errors to error", async () => {
    const authFail: GitOpsPullRequestSource = {
      listPullRequests: async () => {
        throw Object.assign(new Error("bad token"), { code: "AUTH" });
      },
    };
    const t1 = await setup({ gitops: { github: authFail } });
    await session(t1, "claude", { branches: ["b"] });
    expect((await computePrCostReport(t1.deps, {})).repos[0]?.status).toBe(
      "not_connected",
    );

    const down: GitOpsPullRequestSource = {
      listPullRequests: async () => {
        throw new Error("503 upstream");
      },
    };
    const t2 = await setup({ gitops: { github: down } });
    await session(t2, "claude", { branches: ["b"] });
    const r2 = await computePrCostReport(t2.deps, {});
    expect(r2.repos[0]?.status).toBe("error");
    expect(r2.repos[0]?.message).toContain("503 upstream");
  });

  it("ignores PRs from other branches when a provider ignores the filter", async () => {
    const t = await setup({ prs: [pr(1, "not-mine", "merged")] });
    await session(t, "claude", { branches: ["mine"], tokens: 5 });
    const r = await computePrCostReport(t.deps, {});
    expect(r.totals.prsOpened).toBe(0);
    expect(r.totals.unlinkedSessions).toBe(1);
  });

  it("shows unknown cost for unpriced harnesses and price-list failures", async () => {
    const t = await setup({ prs: [pr(1, "b", "merged")], priceThrows: true });
    await session(t, "claude", { branches: ["b"], tokens: 100 });
    await session(t, "codex", { branches: ["b"], tokens: 100 });
    await session(t, "codex", { branches: ["b"] });
    const r = await computePrCostReport(t.deps, {});
    expect(r.totals.linkedCost.estimatedUsd).toBeNull();
    expect(r.totals.linkedCost.unknownSessions).toBe(3);
    expect(r.totals.prsOpened).toBe(1);
  });

  it("explains repositories without a remote or on an unsupported host", async () => {
    const t = await setup({});
    await session(t, "claude", { remote: null, branches: ["x"] });
    await session(t, "claude", {
      remote: "https://git.example.com/o/r.git",
      branches: ["x"],
    });
    const r = await computePrCostReport(t.deps, {});
    expect(r.repos.map((x) => x.status).sort()).toEqual([
      "no_remote",
      "unsupported_host",
    ]);
    expect(t.calls).toHaveLength(0);
  });

  it("leaves out sessions older than the window and clamps days", async () => {
    const t = await setup({});
    const old = await session(t, "claude", { branches: ["b"] });
    t.sessionDb.store.put({ ...old, updatedAt: "2026-01-01T00:00:00Z" });
    const r = await computePrCostReport(t.deps, { days: 9999 });
    expect(r.days).toBe(180);
    expect(r.totals.sessions).toBe(0);
  });
});

describe("computePrCostReport for sessions from before link tracking", () => {
  // Every folder is a repository whose HEAD is now on feature/b.
  const folder = os.tmpdir();
  function fakeGit(log: string[]): GitRunner {
    return async (args) => {
      const cmd = args.filter((a) => !a.startsWith("-") && !a.includes("="));
      log.push(cmd.join(" "));
      if (cmd[0] === "rev-parse" && args.includes("--show-toplevel"))
        return { code: 0, stdout: `${folder}\n`, stderr: "" };
      if (cmd[0] === "symbolic-ref")
        return { code: 0, stdout: "feature/b\n", stderr: "" };
      if (cmd[0] === "remote" && cmd[1] === "get-url")
        return { code: 0, stdout: "git@github.com:o/r.git\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
  }

  it("links a lane to its own branch only and leaves other sessions unlinked", async () => {
    const log: string[] = [];
    const t = await setup({
      prs: [pr(1, "lane/a", "merged"), pr(2, "feature/b", "open")],
      run: fakeGit(log),
    });
    const plain = await t.sessionDb.create({
      name: "plain",
      agentType: "claude",
      config: { model: "sonnet", workingDirectory: folder },
    });
    const lane = await t.sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: {
        model: "sonnet",
        workingDirectory: `${folder}/removed-worktree`,
        lane: { id: "l1", branch: "lane/a", repoRoot: folder },
      },
    });
    for (const id of [plain.id, lane.id]) {
      t.logDb.append({
        sessionId: id,
        type: "output",
        content: "",
        tokenCount: 1_000_000,
      });
    }

    const r = await computePrCostReport(t.deps, {});
    // The folder's current branch (feature/b) is never used for old sessions.
    expect(t.calls).toEqual([{ fqn: "o/r", head: "lane/a" }]);
    expect(r.pullRequests.map((p) => p.number)).toEqual([1]);
    expect(t.gitDb.get(lane.id)?.branches).toEqual(["lane/a"]);
    expect(t.gitDb.get(plain.id)).toBeNull();
    // Only the lane's repository is read (root, branch, HEAD, remote); a
    // session that is not a lane never costs a git call in a report.
    expect(log).toHaveLength(4);

    const before = log.length;
    await computePrCostReport(t.deps, {});
    expect(log.length).toBe(before);
  });

  it("remembers a lane whose repository is gone and does not read it again", async () => {
    const log: string[] = [];
    const t = await setup({
      run: async (args) => {
        log.push(args.join(" "));
        return { code: 128, stdout: "", stderr: "not a git repository" };
      },
    });
    const lane = await t.sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: { lane: { branch: "lane/x", repoRoot: folder } },
    });
    await computePrCostReport(t.deps, {});
    const first = log.length;
    expect(first).toBeGreaterThan(0);
    expect(t.tracker.isUnlinked(lane.id)).toBe(true);
    await computePrCostReport(t.deps, {});
    expect(log.length).toBe(first);
  });
});

describe("GET /reports/pr-cost", () => {
  it("validates days and minMerged with an example", async () => {
    const t = await setup({});
    const app = new Elysia().use(createReportRoutes(t.deps));
    const bad = await app.handle(
      new Request("http://local/reports/pr-cost?days=abc"),
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain(
      "days=30",
    );
    const badMin = await app.handle(
      new Request("http://local/reports/pr-cost?minMerged=0"),
    );
    expect(badMin.status).toBe(400);
    const ok = await app.handle(
      new Request("http://local/reports/pr-cost?days=7&minMerged=2&vibeId=v"),
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      days: number;
      minMergedForAverage: number;
      isEstimate: boolean;
    };
    expect(body.days).toBe(7);
    expect(body.minMergedForAverage).toBe(2);
    expect(body.isEstimate).toBe(true);
  });
});
