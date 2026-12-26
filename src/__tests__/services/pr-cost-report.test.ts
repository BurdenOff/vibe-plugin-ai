/**
 * BOFF-23756: matching and de-duplication rules of the PR cost report.
 */
import { describe, expect, it } from "bun:test";

import {
  buildPrCostReport,
  estimateSessionUsage,
  parseRemote,
  prKey,
  type ReportPullRequest,
  type ReportSessionInput,
  type SessionUsage,
} from "../../services/pr-cost-report.js";

describe("parseRemote", () => {
  it("maps the four hosted services in https, ssh and scp forms", () => {
    expect(parseRemote("https://github.com/o/r.git")).toEqual({
      provider: "github",
      fqn: "o/r",
    });
    expect(parseRemote("git@github.com:o/r.git")).toEqual({
      provider: "github",
      fqn: "o/r",
    });
    expect(parseRemote("ssh://git@github.com/o/r")).toEqual({
      provider: "github",
      fqn: "o/r",
    });
    expect(parseRemote("https://gitlab.com/g/sub/p.git")).toEqual({
      provider: "gitlab",
      fqn: "g/sub/p",
    });
    expect(parseRemote("git@bitbucket.org:w/r.git")).toEqual({
      provider: "bitbucket",
      fqn: "w/r",
    });
    expect(parseRemote("https://dev.azure.com/org/proj/_git/repo")).toEqual({
      provider: "azdevops",
      fqn: "org/proj/repo",
    });
    expect(parseRemote("git@ssh.dev.azure.com:v3/org/proj/repo")).toEqual({
      provider: "azdevops",
      fqn: "org/proj/repo",
    });
    expect(parseRemote("https://org.visualstudio.com/proj/_git/repo")).toEqual({
      provider: "azdevops",
      fqn: "org/proj/repo",
    });
    expect(parseRemote("https://dev.azure.com/my%20org/p/_git/r")).toEqual({
      provider: "azdevops",
      fqn: "my org/p/r",
    });
  });

  it("returns null for self-hosted, malformed and empty addresses", () => {
    expect(parseRemote("https://git.example.com/o/r.git")).toBeNull();
    expect(parseRemote("https://github.com/only-owner")).toBeNull();
    expect(parseRemote("not a url")).toBeNull();
    expect(parseRemote("")).toBeNull();
    expect(parseRemote(null)).toBeNull();
    expect(parseRemote("/local/path/repo")).toBeNull();
  });
});

describe("estimateSessionUsage", () => {
  const price = (m: string) =>
    m === "m-priced" ? { inputPerMToken: 3, outputPerMToken: 15 } : undefined;

  it("adds tokens per model and prices them", () => {
    const usage = estimateSessionUsage(
      [
        { type: "input", tokenCount: 1_000_000, model: "m-priced" },
        { type: "output", tokenCount: 100_000, model: "m-priced" },
        { type: "output", tokenCount: 50, model: null },
        { type: "system", tokenCount: 999, model: "m-priced" },
        { type: "input", tokenCount: 0, model: "m-priced" },
        { type: "input", tokenCount: null, model: "m-priced" },
      ],
      "m-config",
      price,
    );
    expect(usage.hasUsage).toBe(true);
    expect(usage.models).toEqual([
      { model: "m-config", inputTokens: 0, outputTokens: 50, costUsd: null },
      {
        model: "m-priced",
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        costUsd: 4.5,
      },
    ]);
  });

  it("has no usage without token counts, and uses 'unknown' with no model", () => {
    expect(estimateSessionUsage([], null, price)).toEqual({
      models: [],
      hasUsage: false,
    });
    const u = estimateSessionUsage(
      [{ type: "input", tokenCount: 10, model: null }],
      null,
      price,
    );
    expect(u.models[0]?.model).toBe("unknown");
    expect(u.models[0]?.costUsd).toBeNull();
  });
});

const usage = (model: string, costUsd: number | null): SessionUsage => ({
  models: [{ model, inputTokens: 1, outputTokens: 1, costUsd }],
  hasUsage: true,
});

const pr = (
  n: number,
  state: ReportPullRequest["state"],
  branch = `b${n}`,
): ReportPullRequest => ({
  key: prKey("github", "o/r", n),
  provider: "github",
  fqn: "o/r",
  number: n,
  title: `PR ${n}`,
  url: `https://github.com/o/r/pull/${n}`,
  state,
  headBranch: branch,
  createdAt: `2026-12-${String(10 + n).padStart(2, "0")}T00:00:00Z`,
});

const s = (
  id: string,
  harness: string,
  u: SessionUsage,
  prKeys: string[],
): ReportSessionInput => ({ sessionId: id, harness, usage: u, prKeys });

describe("buildPrCostReport", () => {
  it("adds several sessions on one PR and counts the PR once", () => {
    const k1 = prKey("github", "o/r", 1);
    const r = buildPrCostReport({
      sessions: [
        s("a", "claude", usage("sonnet", 2), [k1]),
        s("b", "claude", usage("sonnet", 3), [k1, k1]),
      ],
      pullRequests: [pr(1, "merged")],
      minMergedForAverage: 1,
    });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.prsOpened).toBe(1);
    expect(r.rows[0]?.prsMerged).toBe(1);
    expect(r.rows[0]?.sessions).toBe(2);
    expect(r.rows[0]?.cost.estimatedUsd).toBe(5);
    expect(r.rows[0]?.costPerMergedPrUsd).toBe(5);
    expect(r.totals.prsOpened).toBe(1);
    expect(r.pullRequests[0]?.sessions).toBe(2);
    expect(r.pullRequests[0]?.cost.estimatedUsd).toBe(5);
    expect(r.isEstimate).toBe(true);
  });

  it("counts a PR once in the totals even when two harnesses worked on it", () => {
    const k1 = prKey("github", "o/r", 1);
    const r = buildPrCostReport({
      sessions: [
        s("a", "claude", usage("sonnet", 1), [k1]),
        s("b", "codex", usage("gpt", 1), [k1]),
      ],
      pullRequests: [pr(1, "merged")],
      minMergedForAverage: 1,
    });
    expect(r.rows.map((x) => `${x.harness}/${x.model}`)).toEqual([
      "claude/sonnet",
      "codex/gpt",
    ]);
    expect(r.rows.every((x) => x.prsOpened === 1)).toBe(true);
    expect(r.totals.prsOpened).toBe(1);
    expect(r.totals.prsMerged).toBe(1);
    expect(r.totals.linkedCost.estimatedUsd).toBe(2);
    expect(r.pullRequests[0]?.harnesses).toEqual(["claude", "codex"]);
  });

  it("splits one session's cost between its PRs without double counting", () => {
    const k1 = prKey("github", "o/r", 1);
    const k2 = prKey("github", "o/r", 2);
    const r = buildPrCostReport({
      sessions: [s("a", "claude", usage("sonnet", 4), [k1, k2])],
      pullRequests: [pr(1, "merged"), pr(2, "closed")],
    });
    const byNumber = new Map(r.pullRequests.map((p) => [p.number, p]));
    expect(byNumber.get(1)?.cost.estimatedUsd).toBe(2);
    expect(byNumber.get(2)?.cost.estimatedUsd).toBe(2);
    expect(r.totals.linkedCost.estimatedUsd).toBe(4);
    expect(r.rows[0]?.prsClosed).toBe(1);
  });

  it("lists sessions with no PR on their own and never as zero when unknown", () => {
    const r = buildPrCostReport({
      sessions: [
        s("a", "claude", usage("sonnet", 1.5), []),
        s("b", "codex", { models: [], hasUsage: false }, ["github:o/r#99"]),
      ],
      pullRequests: [],
    });
    expect(r.rows).toHaveLength(0);
    expect(r.totals.unlinkedSessions).toBe(2);
    expect(r.unlinked).toEqual([
      {
        harness: "claude",
        model: "sonnet",
        sessions: 1,
        cost: { estimatedUsd: 1.5, unknownSessions: 0, complete: true },
      },
      {
        harness: "codex",
        model: "unknown",
        sessions: 1,
        cost: { estimatedUsd: null, unknownSessions: 1, complete: false },
      },
    ]);
    expect(r.totals.linkedCost.estimatedUsd).toBeNull();
    expect(r.totals.costPerMergedPrNote).toBe("too_few_merged");
  });

  it("holds back the cost per merged PR below the minimum or when partly unknown", () => {
    const keys = [1, 2, 3].map((n) => prKey("github", "o/r", n));
    const few = buildPrCostReport({
      sessions: [s("a", "claude", usage("sonnet", 3), keys.slice(0, 2))],
      pullRequests: [pr(1, "merged"), pr(2, "merged")],
    });
    expect(few.minMergedForAverage).toBe(3);
    expect(few.rows[0]?.costPerMergedPrUsd).toBeNull();
    expect(few.rows[0]?.costPerMergedPrNote).toBe("too_few_merged");

    const partial = buildPrCostReport({
      sessions: [
        s("a", "claude", usage("sonnet", 3), keys),
        s("b", "claude", usage("sonnet", null), [keys[0] as string]),
      ],
      pullRequests: [pr(1, "merged"), pr(2, "merged"), pr(3, "merged")],
    });
    expect(partial.rows[0]?.cost).toEqual({
      estimatedUsd: 3,
      unknownSessions: 1,
      complete: false,
    });
    expect(partial.rows[0]?.costPerMergedPrNote).toBe("cost_unknown");
    expect(partial.totals.costPerMergedPrUsd).toBeNull();

    const ok = buildPrCostReport({
      sessions: [s("a", "claude", usage("sonnet", 3), keys)],
      pullRequests: [pr(1, "merged"), pr(2, "merged"), pr(3, "open")],
      minMergedForAverage: 2,
    });
    expect(ok.rows[0]?.costPerMergedPrUsd).toBe(1.5);
    expect(ok.rows[0]?.prsStillOpen).toBe(1);
    expect(ok.totals.costPerMergedPrUsd).toBe(1.5);
  });

  it("carries no author or person field and orders PRs newest first", () => {
    const k = [1, 2].map((n) => prKey("github", "o/r", n));
    const r = buildPrCostReport({
      sessions: [s("a", "claude", usage("sonnet", 1), k)],
      pullRequests: [pr(1, "open"), pr(2, "open")],
    });
    expect(r.pullRequests.map((p) => p.number)).toEqual([2, 1]);
    const text = JSON.stringify(r);
    expect(text).not.toContain("author");
    expect(text).not.toContain("createdBy");
  });
});
