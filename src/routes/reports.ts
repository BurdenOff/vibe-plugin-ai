/**
 * Report routes (BOFF-23756). Mounted under /api/ai.
 *
 *   GET /reports/pr-cost?vibeId=&days=30&minMerged=3
 *
 * Estimated AI cost per pull request for the sessions on this agent,
 * optionally only those of one vibe. Sessions are linked to pull requests
 * through the branches they worked on (see services/session-git.ts) and
 * the GitOps provider plugins on this agent. The numbers are built by the
 * pure functions in services/pr-cost-report.ts.
 *
 * Nothing here sends usage anywhere: the report is computed on request
 * from the agent's own records and the user's connected Git provider. No
 * message text, file name or person is part of the answer.
 */

import { Elysia, t } from "elysia";

import type { LogDatabase } from "../db/logs.js";
import type { SessionGitDatabase } from "../db/session-git.js";
import type { AISessionRecord, SessionDatabase } from "../db/sessions.js";
import type { AIModelInfo } from "../provider.js";
import {
  buildPrCostReport,
  estimateSessionUsage,
  parseRemote,
  prKey,
  type GitHost,
  type ModelPrice,
  type PrCostReport,
  type ReportPullRequest,
  type ReportSessionInput,
  type UsageLog,
} from "../services/pr-cost-report.js";
import type { SessionGitTracker } from "../services/session-git.js";

export const DEFAULT_REPORT_DAYS = 30;
export const MAX_REPORT_DAYS = 180;
/** Sessions read per report; older ones beyond this are left out. */
export const MAX_REPORT_SESSIONS = 1000;
/** Distinct repository branches looked up per report. */
export const MAX_BRANCH_LOOKUPS = 150;
const LOOKUP_CONCURRENCY = 4;
/** Git reads at a time when linking sessions that ran before tracking. */
const BACKFILL_CONCURRENCY = 4;

/** The part of a GitOps provider this report uses. */
export interface GitOpsPullRequestSource {
  listPullRequests(
    fqn: string,
    opts?: {
      state?: "open" | "closed" | "all";
      limit?: number;
      headBranch?: string;
    },
  ): Promise<
    Array<{
      number: number;
      title: string;
      url: string;
      state: "open" | "closed" | "merged";
      createdAt: string;
      mergedAt?: string;
      closedAt?: string;
      headBranch?: string;
    }>
  >;
}

export type RepoStatus =
  "ok" | "not_connected" | "unsupported_host" | "no_remote" | "error";

export interface RepoStatusRow {
  provider: GitHost | null;
  fqn: string | null;
  remote: string | null;
  status: RepoStatus;
  message: string;
  sessions: number;
}

export interface PrCostReportResponse extends PrCostReport {
  vibeId: string | null;
  days: number;
  since: string;
  generatedAt: string;
  repos: RepoStatusRow[];
  truncated: { sessions: boolean; branches: boolean };
}

export interface ReportRouteDeps {
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  gitDb: SessionGitDatabase;
  tracker: SessionGitTracker;
  getAIProvider: (agentType: string) => unknown;
  getGitOpsProvider: (host: GitHost) => GitOpsPullRequestSource | undefined;
  now?: () => Date;
}

const HOST_LABEL: Record<GitHost, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  azdevops: "Azure DevOps",
};

function connectHint(host: GitHost): string {
  return `Connect ${HOST_LABEL[host]} on this agent to link pull requests: open the vibe's Git tab, or run \`vibe gitops auth set gitops-${host}\`.`;
}

function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    const message = (err as { message?: unknown }).message;
    if (code === "AUTH" || code === "FORBIDDEN") return "AUTH";
    if (typeof message === "string") return message.slice(0, 200);
  }
  return String(err).slice(0, 200);
}

async function pool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        if (index >= items.length) return;
        await fn(items[index] as T); // index < length: the slot is filled
      }
    },
  );
  await Promise.all(workers);
}

function hasListModels(
  p: unknown,
): p is { listModels: () => Promise<AIModelInfo[]> } {
  return (
    !!p &&
    typeof p === "object" &&
    typeof (p as { listModels?: unknown }).listModels === "function"
  );
}

/** Build the report. Exported for tests. */
export async function computePrCostReport(
  deps: ReportRouteDeps,
  opts: { vibeId?: string; days?: number; minMerged?: number },
): Promise<PrCostReportResponse> {
  const now = deps.now?.() ?? new Date();
  const days = Math.min(
    MAX_REPORT_DAYS,
    Math.max(1, Math.floor(opts.days ?? DEFAULT_REPORT_DAYS)),
  );
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();

  const listed = deps.sessionDb.list(
    opts.vibeId ? { vibeId: opts.vibeId } : undefined,
    {
      limit: MAX_REPORT_SESSIONS,
    },
  );
  const sessions = listed.items.filter((s) => s.updatedAt >= since);

  // Sessions that ran before link tracking existed: link only what is known
  // for certain (a lane's branch). Their folder's current branch is not
  // used, because it may have moved on to another pull request since.
  await pool(
    sessions.filter(
      (s) => !deps.gitDb.get(s.id) && !deps.tracker.isUnlinked(s.id),
    ),
    BACKFILL_CONCURRENCY,
    async (s) => {
      await deps.tracker.backfill(s.id);
    },
  );

  // Usage logs of these sessions, in one pass over the log table.
  const ids = new Set(sessions.map((s) => s.id));
  const logsBySession = new Map<string, UsageLog[]>();
  for (const r of deps.logDb.store.all()) {
    if (!ids.has(r.sessionId)) continue;
    if (r.type !== "input" && r.type !== "output") continue;
    const list = logsBySession.get(r.sessionId) ?? [];
    list.push({ type: r.type, tokenCount: r.tokenCount, model: r.model });
    logsBySession.set(r.sessionId, list);
  }

  // List prices per harness, read once.
  const prices = new Map<string, Map<string, ModelPrice>>();
  for (const harness of new Set(sessions.map((s) => s.agentType))) {
    const table = new Map<string, ModelPrice>();
    const provider = deps.getAIProvider(harness);
    if (hasListModels(provider)) {
      try {
        for (const m of await provider.listModels()) {
          if (
            Number.isFinite(m.inputPricePerMToken) &&
            Number.isFinite(m.outputPricePerMToken)
          ) {
            table.set(m.id, {
              inputPerMToken: m.inputPricePerMToken,
              outputPerMToken: m.outputPricePerMToken,
            });
          }
        }
      } catch {
        // No price list: this harness's costs are reported as unknown.
      }
    }
    prices.set(harness, table);
  }

  // Repository and branches per session.
  type Link = { host: GitHost; fqn: string; branches: string[] };
  const linkBySession = new Map<string, Link>();
  const repoRows = new Map<string, RepoStatusRow>();
  const lookups = new Map<
    string,
    { host: GitHost; fqn: string; branch: string }
  >();
  const repoRowFor = (key: string, init: () => RepoStatusRow) => {
    let row = repoRows.get(key);
    if (!row) {
      row = init();
      repoRows.set(key, row);
    }
    row.sessions += 1;
    return row;
  };

  for (const s of sessions) {
    const rec = deps.gitDb.get(s.id);
    if (!rec) continue;
    if (!rec.remote) {
      repoRowFor(`local:${rec.repoRoot}`, () => ({
        provider: null,
        fqn: null,
        remote: null,
        status: "no_remote",
        message:
          "This repository has no remote, so its sessions cannot be linked to pull requests.",
        sessions: 0,
      }));
      continue;
    }
    const repo = parseRemote(rec.remote);
    if (!repo) {
      repoRowFor(`remote:${rec.remote}`, () => ({
        provider: null,
        fqn: null,
        remote: rec.remote,
        status: "unsupported_host",
        message:
          "Only github.com, gitlab.com, bitbucket.org and Azure DevOps addresses can be linked to pull requests today.",
        sessions: 0,
      }));
      continue;
    }
    repoRowFor(`${repo.provider}:${repo.fqn}`, () => ({
      provider: repo.provider,
      fqn: repo.fqn,
      remote: rec.remote,
      status: "ok",
      message: "",
      sessions: 0,
    }));
    linkBySession.set(s.id, {
      host: repo.provider,
      fqn: repo.fqn,
      branches: rec.branches,
    });
    for (const branch of rec.branches) {
      const key = `${repo.provider}:${repo.fqn}\u0000${branch}`;
      if (!lookups.has(key)) {
        lookups.set(key, { host: repo.provider, fqn: repo.fqn, branch });
      }
    }
  }

  // Pull requests per (repository, branch).
  const allLookups = [...lookups.entries()];
  const branchesTruncated = allLookups.length > MAX_BRANCH_LOOKUPS;
  const prsByBranch = new Map<string, string[]>();
  const pullRequests = new Map<string, ReportPullRequest>();
  await pool(
    allLookups.slice(0, MAX_BRANCH_LOOKUPS),
    LOOKUP_CONCURRENCY,
    async ([key, l]) => {
      const repoRow = repoRows.get(`${l.host}:${l.fqn}`);
      if (repoRow && repoRow.status !== "ok") return;
      const source = deps.getGitOpsProvider(l.host);
      if (!source) {
        if (repoRow) {
          repoRow.status = "not_connected";
          repoRow.message = connectHint(l.host);
        }
        return;
      }
      try {
        const prs = await source.listPullRequests(l.fqn, {
          state: "all",
          headBranch: l.branch,
          limit: 20,
        });
        const keys: string[] = [];
        for (const p of prs) {
          // Never trust a provider that ignored the filter.
          if (p.headBranch !== l.branch) continue;
          const k = prKey(l.host, l.fqn, p.number);
          keys.push(k);
          pullRequests.set(k, {
            key: k,
            provider: l.host,
            fqn: l.fqn,
            number: p.number,
            title: p.title,
            url: p.url,
            state: p.state,
            headBranch: l.branch,
            createdAt: p.createdAt,
            mergedAt: p.mergedAt,
            closedAt: p.closedAt,
          });
        }
        prsByBranch.set(key, keys);
      } catch (err) {
        if (!repoRow) return;
        const text = errorText(err);
        if (text === "AUTH") {
          repoRow.status = "not_connected";
          repoRow.message = connectHint(l.host);
        } else {
          repoRow.status = "error";
          repoRow.message = `${HOST_LABEL[l.host]} did not answer: ${text}. Try again in a minute.`;
        }
      }
    },
  );

  const reportSessions: ReportSessionInput[] = sessions.map(
    (s: AISessionRecord) => {
      const model =
        typeof s.config["model"] === "string"
          ? (s.config["model"] as string)
          : null;
      const table = prices.get(s.agentType) ?? new Map<string, ModelPrice>();
      const usage = estimateSessionUsage(
        logsBySession.get(s.id) ?? [],
        model,
        (m) => table.get(m),
      );
      const link = linkBySession.get(s.id);
      const prKeys = link
        ? link.branches.flatMap(
            (b) => prsByBranch.get(`${link.host}:${link.fqn}\u0000${b}`) ?? [],
          )
        : [];
      return { sessionId: s.id, harness: s.agentType, usage, prKeys };
    },
  );

  const report = buildPrCostReport({
    sessions: reportSessions,
    pullRequests: [...pullRequests.values()],
    minMergedForAverage: opts.minMerged,
  });

  return {
    ...report,
    vibeId: opts.vibeId ?? null,
    days,
    since,
    generatedAt: now.toISOString(),
    repos: [...repoRows.values()].sort((a, b) =>
      (a.fqn ?? a.remote ?? "").localeCompare(b.fqn ?? b.remote ?? ""),
    ),
    truncated: {
      sessions: listed.total > MAX_REPORT_SESSIONS,
      branches: branchesTruncated,
    },
  };
}

export function createReportRoutes(deps: ReportRouteDeps) {
  return new Elysia().get(
    "/reports/pr-cost",
    async ({ query, set }) => {
      const days = query.days === undefined ? undefined : Number(query.days);
      const minMerged =
        query.minMerged === undefined ? undefined : Number(query.minMerged);
      if (days !== undefined && !(Number.isFinite(days) && days >= 1)) {
        set.status = 400;
        return {
          error: `days must be a number from 1 to ${MAX_REPORT_DAYS}, for example days=30.`,
        };
      }
      if (
        minMerged !== undefined &&
        !(Number.isInteger(minMerged) && minMerged >= 1 && minMerged <= 100)
      ) {
        set.status = 400;
        return {
          error:
            "minMerged must be a whole number from 1 to 100, for example minMerged=3.",
        };
      }
      return computePrCostReport(deps, {
        vibeId: query.vibeId || undefined,
        days,
        minMerged,
      });
    },
    {
      query: t.Object({
        vibeId: t.Optional(t.String({ maxLength: 128 })),
        days: t.Optional(t.String({ maxLength: 4 })),
        minMerged: t.Optional(t.String({ maxLength: 3 })),
      }),
    },
  );
}
