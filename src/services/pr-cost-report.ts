/**
 * Estimated AI cost per pull request (BOFF-23756).
 *
 * Pure functions: parse a repository address, estimate a session's cost
 * from its logged token counts, and join sessions to the pull requests
 * opened from the branches they worked on. The route in
 * `routes/reports.ts` collects the inputs; everything that decides a
 * number lives here so it can be tested on its own.
 *
 * Rules (also written in the docs):
 * - A session is linked to every pull request whose head branch is one of
 *   the branches the session worked on, in the same repository.
 * - A session linked to several pull requests has its cost split equally
 *   between them, so no cost is counted twice.
 * - Several sessions on one pull request are added together; the pull
 *   request itself is counted once, in each row and in the totals.
 * - Amounts are estimates from token counts and the provider's list
 *   prices. A session with no token counts, or a model with no list
 *   price, is "unknown": it is counted, never shown as zero.
 * - Only the user's own provider keys and subscriptions are covered.
 *   VibeControls AI credits are not part of agent sessions and are never
 *   added in.
 * - Rows are by harness and model. There is no per-person row.
 */

export type GitHost = "github" | "gitlab" | "bitbucket" | "azdevops";

export interface RepoRef {
  provider: GitHost;
  /** owner/repo, group/sub/project, or org/project/repo for Azure DevOps. */
  fqn: string;
}

const strip = (s: string) => s.replace(/\.git$/i, "").replace(/\/+$/, "");

/** Host and path of an https/ssh URL or an scp-like "user@host:path". */
function locate(value: string): { host: string; path: string } | null {
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(value);
  if (scp && !value.includes("://")) {
    return { host: scp[1] ?? "", path: scp[2] ?? "" };
  }
  try {
    const url = new URL(value);
    return { host: url.hostname, path: decodeURIComponent(url.pathname) };
  } catch {
    return null;
  }
}

/**
 * Map a git remote address to its hosting service and repository name.
 * Returns null for self-hosted or unknown hosts.
 */
export function parseRemote(remote: string | null | undefined): RepoRef | null {
  if (!remote) return null;
  const value = remote.trim();
  const located = locate(value);
  if (!located) return null;
  const host = located.host.toLowerCase();
  const path = located.path;
  const parts = strip(path).replace(/^\/+/, "").split("/").filter(Boolean);
  if (host === "github.com" && parts.length === 2) {
    return { provider: "github", fqn: parts.join("/") };
  }
  if (host === "gitlab.com" && parts.length >= 2) {
    return { provider: "gitlab", fqn: parts.join("/") };
  }
  if (host === "bitbucket.org" && parts.length === 2) {
    return { provider: "bitbucket", fqn: parts.join("/") };
  }
  if (host === "ssh.dev.azure.com" && parts[0] === "v3" && parts.length === 4) {
    return { provider: "azdevops", fqn: parts.slice(1).join("/") };
  }
  if (host === "dev.azure.com" && parts.length === 4 && parts[2] === "_git") {
    return {
      provider: "azdevops",
      fqn: `${parts[0]}/${parts[1]}/${parts[3]}`,
    };
  }
  const vs = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(host);
  if (vs && parts.length === 3 && parts[1] === "_git") {
    return { provider: "azdevops", fqn: `${vs[1]}/${parts[0]}/${parts[2]}` };
  }
  return null;
}

// ── Usage and cost ────────────────────────────────────────────────────

export interface ModelPrice {
  inputPerMToken: number;
  outputPerMToken: number;
}

export interface UsageLog {
  type: string;
  tokenCount: number | null;
  model: string | null;
}

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Null when the model has no list price. */
  costUsd: number | null;
}

export interface SessionUsage {
  models: ModelUsage[];
  /** False when no log of the session carries a token count. */
  hasUsage: boolean;
}

export const UNKNOWN_MODEL = "unknown";

/**
 * Add up a session's logged tokens per model and price them. Logs without
 * a model are counted under the session's configured model.
 */
export function estimateSessionUsage(
  logs: UsageLog[],
  sessionModel: string | null,
  priceOf: (model: string) => ModelPrice | undefined,
): SessionUsage {
  const byModel = new Map<string, { input: number; output: number }>();
  for (const log of logs) {
    const tokens = log.tokenCount ?? 0;
    if (!(tokens > 0)) continue;
    if (log.type !== "input" && log.type !== "output") continue;
    const model = log.model || sessionModel || UNKNOWN_MODEL;
    const cur = byModel.get(model) ?? { input: 0, output: 0 };
    if (log.type === "input") cur.input += tokens;
    else cur.output += tokens;
    byModel.set(model, cur);
  }
  const models: ModelUsage[] = [];
  for (const [model, t] of byModel) {
    const price = model === UNKNOWN_MODEL ? undefined : priceOf(model);
    const costUsd = price
      ? (t.input / 1_000_000) * price.inputPerMToken +
        (t.output / 1_000_000) * price.outputPerMToken
      : null;
    models.push({
      model,
      inputTokens: t.input,
      outputTokens: t.output,
      costUsd,
    });
  }
  models.sort((a, b) => a.model.localeCompare(b.model));
  return { models, hasUsage: models.length > 0 };
}

// ── Report ────────────────────────────────────────────────────────────

export type PrState = "open" | "closed" | "merged";

export interface ReportPullRequest {
  /** provider:fqn#number */
  key: string;
  provider: GitHost;
  fqn: string;
  number: number;
  title: string;
  url: string;
  state: PrState;
  headBranch: string;
  createdAt: string;
  mergedAt?: string;
  closedAt?: string;
}

export interface ReportSessionInput {
  sessionId: string;
  /** Coding tool, e.g. "claude", "codex". */
  harness: string;
  usage: SessionUsage;
  /** Keys of the pull requests the session is linked to. */
  prKeys: string[];
}

export interface CostCell {
  /** Sum of the known estimates, or null when nothing is known. */
  estimatedUsd: number | null;
  /** Sessions (or session/model parts) whose cost is unknown. */
  unknownSessions: number;
  /** True when every contributing session has a known estimate. */
  complete: boolean;
}

export interface PrCostRow {
  harness: string;
  model: string;
  sessions: number;
  prsOpened: number;
  prsMerged: number;
  prsClosed: number;
  prsStillOpen: number;
  cost: CostCell;
  /**
   * Estimated cost per merged pull request. Null when fewer than the
   * minimum merged pull requests, or when part of the cost is unknown.
   */
  costPerMergedPrUsd: number | null;
  costPerMergedPrNote: "ok" | "too_few_merged" | "cost_unknown";
}

export interface UnlinkedRow {
  harness: string;
  model: string;
  sessions: number;
  cost: CostCell;
}

export interface PrCostPullRequestRow extends ReportPullRequest {
  sessions: number;
  harnesses: string[];
  models: string[];
  cost: CostCell;
}

export interface PrCostReport {
  currency: "USD";
  isEstimate: true;
  basis: "provider_list_prices_own_keys";
  minMergedForAverage: number;
  totals: {
    sessions: number;
    linkedSessions: number;
    unlinkedSessions: number;
    prsOpened: number;
    prsMerged: number;
    prsClosed: number;
    prsStillOpen: number;
    linkedCost: CostCell;
    unlinkedCost: CostCell;
    costPerMergedPrUsd: number | null;
    costPerMergedPrNote: PrCostRow["costPerMergedPrNote"];
  };
  rows: PrCostRow[];
  unlinked: UnlinkedRow[];
  pullRequests: PrCostPullRequestRow[];
}

export const DEFAULT_MIN_MERGED_FOR_AVERAGE = 3;

class CostAcc {
  private known = 0;
  private anyKnown = false;
  private readonly unknown = new Set<string>();

  addKnown(usd: number): void {
    this.known += usd;
    this.anyKnown = true;
  }

  addUnknown(id: string): void {
    this.unknown.add(id);
  }

  cell(): CostCell {
    return {
      estimatedUsd: this.anyKnown ? roundUsd(this.known) : null,
      unknownSessions: this.unknown.size,
      complete: this.unknown.size === 0 && this.anyKnown,
    };
  }
}

function roundUsd(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** The model parts of a session; a session without usage is one unknown part. */
function sessionParts(
  s: ReportSessionInput,
): Array<{ model: string; costUsd: number | null }> {
  if (!s.usage.hasUsage) return [{ model: UNKNOWN_MODEL, costUsd: null }];
  return s.usage.models.map((m) => ({ model: m.model, costUsd: m.costUsd }));
}

function perMerged(
  cost: CostCell,
  merged: number,
  min: number,
): { value: number | null; note: PrCostRow["costPerMergedPrNote"] } {
  if (merged < min || merged === 0) {
    return { value: null, note: "too_few_merged" };
  }
  if (!cost.complete || cost.estimatedUsd === null) {
    return { value: null, note: "cost_unknown" };
  }
  return { value: roundUsd(cost.estimatedUsd / merged), note: "ok" };
}

function countStates(
  keys: Iterable<string>,
  prs: Map<string, ReportPullRequest>,
) {
  let opened = 0;
  let merged = 0;
  let closed = 0;
  let open = 0;
  for (const key of keys) {
    const pr = prs.get(key);
    if (!pr) continue;
    opened += 1;
    if (pr.state === "merged") merged += 1;
    else if (pr.state === "closed") closed += 1;
    else open += 1;
  }
  return { opened, merged, closed, open };
}

/** Join sessions to pull requests and build the report. */
export function buildPrCostReport(input: {
  sessions: ReportSessionInput[];
  pullRequests: ReportPullRequest[];
  minMergedForAverage?: number;
}): PrCostReport {
  const min = Math.max(
    1,
    input.minMergedForAverage ?? DEFAULT_MIN_MERGED_FOR_AVERAGE,
  );
  const prs = new Map(input.pullRequests.map((p) => [p.key, p]));

  type RowAcc = {
    harness: string;
    model: string;
    sessions: Set<string>;
    prKeys: Set<string>;
    cost: CostAcc;
  };
  const rows = new Map<string, RowAcc>();
  const unlinked = new Map<string, RowAcc>();
  type PrAcc = {
    sessions: Set<string>;
    harnesses: Set<string>;
    models: Set<string>;
    cost: CostAcc;
  };
  const perPr = new Map<string, PrAcc>();
  const linkedPrKeys = new Set<string>();
  const linkedCost = new CostAcc();
  const unlinkedCost = new CostAcc();
  let linkedSessions = 0;

  const rowFor = (map: Map<string, RowAcc>, harness: string, model: string) => {
    const key = `${harness}\u0000${model}`;
    let row = map.get(key);
    if (!row) {
      row = {
        harness,
        model,
        sessions: new Set(),
        prKeys: new Set(),
        cost: new CostAcc(),
      };
      map.set(key, row);
    }
    return row;
  };

  for (const s of input.sessions) {
    const keys = [...new Set(s.prKeys)].filter((k) => prs.has(k));
    const parts = sessionParts(s);
    if (keys.length === 0) {
      for (const part of parts) {
        const row = rowFor(unlinked, s.harness, part.model);
        row.sessions.add(s.sessionId);
        const id = `${s.sessionId}\u0000${part.model}`;
        if (part.costUsd === null) {
          row.cost.addUnknown(id);
          unlinkedCost.addUnknown(id);
        } else {
          row.cost.addKnown(part.costUsd);
          unlinkedCost.addKnown(part.costUsd);
        }
      }
      continue;
    }
    linkedSessions += 1;
    const share = 1 / keys.length;
    for (const part of parts) {
      const row = rowFor(rows, s.harness, part.model);
      row.sessions.add(s.sessionId);
      const id = `${s.sessionId}\u0000${part.model}`;
      for (const k of keys) row.prKeys.add(k);
      if (part.costUsd === null) {
        row.cost.addUnknown(id);
        linkedCost.addUnknown(id);
      } else {
        row.cost.addKnown(part.costUsd);
        linkedCost.addKnown(part.costUsd);
      }
      for (const k of keys) {
        linkedPrKeys.add(k);
        let acc = perPr.get(k);
        if (!acc) {
          acc = {
            sessions: new Set(),
            harnesses: new Set(),
            models: new Set(),
            cost: new CostAcc(),
          };
          perPr.set(k, acc);
        }
        acc.sessions.add(s.sessionId);
        acc.harnesses.add(s.harness);
        acc.models.add(part.model);
        if (part.costUsd === null) acc.cost.addUnknown(id);
        else acc.cost.addKnown(part.costUsd * share);
      }
    }
  }

  const byName = (
    a: { harness: string; model: string },
    b: { harness: string; model: string },
  ) => a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model);

  const outRows: PrCostRow[] = [...rows.values()]
    .map((r) => {
      // Each model part of a session belongs to exactly one row, so the
      // row carries that part's full cost; only per-PR costs are split.
      const counts = countStates(r.prKeys, prs);
      const cost = r.cost.cell();
      const avg = perMerged(cost, counts.merged, min);
      return {
        harness: r.harness,
        model: r.model,
        sessions: r.sessions.size,
        prsOpened: counts.opened,
        prsMerged: counts.merged,
        prsClosed: counts.closed,
        prsStillOpen: counts.open,
        cost,
        costPerMergedPrUsd: avg.value,
        costPerMergedPrNote: avg.note,
      };
    })
    .sort(byName);

  const outUnlinked: UnlinkedRow[] = [...unlinked.values()]
    .map((r) => ({
      harness: r.harness,
      model: r.model,
      sessions: r.sessions.size,
      cost: r.cost.cell(),
    }))
    .sort(byName);

  const outPrs: PrCostPullRequestRow[] = [...linkedPrKeys]
    .map((k) => {
      const pr = prs.get(k) as ReportPullRequest; // keys were filtered to known PRs above
      const acc = perPr.get(k);
      return {
        ...pr,
        sessions: acc?.sessions.size ?? 0,
        harnesses: [...(acc?.harnesses ?? [])].sort(),
        models: [...(acc?.models ?? [])].sort(),
        cost: acc?.cost.cell() ?? new CostAcc().cell(),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const totalCounts = countStates(linkedPrKeys, prs);
  const linkedCell = linkedCost.cell();
  const totalAvg = perMerged(linkedCell, totalCounts.merged, min);

  return {
    currency: "USD",
    isEstimate: true,
    basis: "provider_list_prices_own_keys",
    minMergedForAverage: min,
    totals: {
      sessions: input.sessions.length,
      linkedSessions,
      unlinkedSessions: input.sessions.length - linkedSessions,
      prsOpened: totalCounts.opened,
      prsMerged: totalCounts.merged,
      prsClosed: totalCounts.closed,
      prsStillOpen: totalCounts.open,
      linkedCost: linkedCell,
      unlinkedCost: unlinkedCost.cell(),
      costPerMergedPrUsd: totalAvg.value,
      costPerMergedPrNote: totalAvg.note,
    },
    rows: outRows,
    unlinked: outUnlinked,
    pullRequests: outPrs,
  };
}

/** Stable key of a pull request in the report. */
export function prKey(provider: GitHost, fqn: string, number: number): string {
  return `${provider}:${fqn}#${number}`;
}
