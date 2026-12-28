/**
 * Lane tracking (BOFF-23752, BOFF-23758): overlap warnings between lanes and
 * commit-to-session links.
 *
 * Three parts, each safe to run without the others:
 *
 *  1. {@link LocalOverlapService}: compares the agent's own active lanes of
 *     the same repository. Always on; nothing leaves the machine.
 *
 *  2. {@link LaneTracker} overlap reports (opt-in per vibe, "Warn about
 *     overlaps with other machines"): while a lane is active, the agent
 *     sends the workspace service the lane id, a salted repository key, the
 *     base commit and up to 500 changed paths, only when that set changes
 *     plus a heartbeat every 60 seconds. Lock files, generated folders and
 *     the vibe's ignore list are left out. No file contents, diffs or the
 *     remote URL are sent.
 *
 *  3. {@link LaneTracker} commit traces (opt-in per vibe, "Link commits to AI
 *     sessions"): the agent polls each lane's HEAD (never a Git hook, so
 *     tracing can never block a commit), writes a Git note under
 *     `refs/notes/vibecontrols` for each new commit and reports the ids to
 *     the service. Notes are never pushed unless the user asks for it.
 *
 * Whether a vibe opted in is decided by the service (the vibe owner or an
 * agent admin turns it on). The agent asks before it sends anything, and an
 * answer that is missing or not understood means "off".
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { LaneDatabase, LaneRecord } from "../db/lanes.js";
import type { SessionDatabase } from "../db/sessions.js";
import {
  TRACE_NOTES_REF,
  formatTraceNote,
  parseTraceNote,
} from "./commit-trace-format.js";
import {
  DEFAULT_OVERLAP_IGNORE,
  OVERLAP_IGNORE_FILE,
  OVERLAP_LIMITS,
  type OverlapReportLane,
  compileIgnore,
  computeOverlaps,
  fitReport,
  normaliseRemoteUrl,
  parseIgnoreFile,
  pathSetFingerprint,
  prepareOverlapPaths,
  repoKeyFor,
} from "./lane-overlaps.js";
import { type GitRunner, runGit } from "./lanes.js";

// ── Bridge contract ───────────────────────────────────────────────────

/** Commands the agent forwards to the workspace service for this plugin. */
export const TRACKING_COMMANDS = {
  settings: "lane.tracking.settings",
  overlapReport: "lane.overlap.report",
  commitReport: "commit.trace.report",
} as const;

export type TrackingCommand =
  (typeof TRACKING_COMMANDS)[keyof typeof TRACKING_COMMANDS];

export type TrackingResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message?: string } };

/**
 * What the agent's `agent/bridge` service offers for lane tracking (added
 * with this feature). Older agents lack `trackingRequest`; their lanes are
 * then compared on this machine only and never traced.
 */
export interface TrackingBridge {
  isConnected(): boolean;
  trackingRequest(
    command: TrackingCommand,
    payload: unknown,
  ): Promise<TrackingResponse>;
}

export function isTrackingBridge(value: unknown): value is TrackingBridge {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<TrackingBridge>;
  return (
    typeof v.isConnected === "function" &&
    typeof v.trackingRequest === "function"
  );
}

/** One vibe's choices, as the service answers them. */
export interface VibeTrackingSettings {
  overlapSharing: boolean;
  commitTrace: boolean;
  /** The vibe's own overlap ignore patterns. */
  ignore: string[];
}

export interface TrackingSettings {
  /** Salt of the repository key: names the workspace, same on all agents. */
  salt: string;
  /** The agent's id as the service knows it, written into notes. */
  agentId: string | null;
  vibes: Record<string, VibeTrackingSettings>;
}

/** Read the service's settings answer; null when it is not understood. */
export function parseTrackingSettings(value: unknown): TrackingSettings | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v["salt"] !== "string" || v["salt"].length < 8) return null;
  const vibesIn = v["vibes"];
  if (typeof vibesIn !== "object" || vibesIn === null) return null;
  const vibes: Record<string, VibeTrackingSettings> = {};
  for (const [id, s] of Object.entries(vibesIn as Record<string, unknown>)) {
    if (typeof s !== "object" || s === null) continue;
    const r = s as Record<string, unknown>;
    vibes[id] = {
      overlapSharing: r["overlapSharing"] === true,
      commitTrace: r["commitTrace"] === true,
      ignore: Array.isArray(r["ignore"])
        ? r["ignore"]
            .filter((p): p is string => typeof p === "string")
            .slice(0, 200)
        : [],
    };
  }
  const agentId =
    typeof v["agentId"] === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(v["agentId"])
      ? v["agentId"]
      : null;
  return { salt: v["salt"], agentId, vibes };
}

// ── Reading a lane ────────────────────────────────────────────────────

/** Git reads of one lane's worktree, shared by the local and remote checks. */
export class LaneInspector {
  constructor(private readonly git: GitRunner = runGit) {}

  /**
   * Every path the lane changed against the commit it started from:
   * committed, staged, unstaged and new files. Null when Git cannot tell.
   */
  async changedPaths(lane: LaneRecord): Promise<string[] | null> {
    if (lane.status !== "active" || !existsSync(lane.worktreePath)) return null;
    const out = new Set<string>();
    const base = lane.baseSha ?? "HEAD";
    // The working tree and the index are read separately: a file that is
    // staged but restored on disk differs from the base only in the index.
    for (const extra of [[], ["--cached"]]) {
      const diff = await this.git(
        ["diff", ...extra, "--name-only", "-z", "--no-renames", base],
        lane.worktreePath,
      );
      if (diff.code !== 0) return null;
      for (const p of diff.stdout.split("\0")) if (p) out.add(p);
    }
    const untracked = await this.git(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      lane.worktreePath,
    );
    if (untracked.code !== 0) return null;
    for (const p of untracked.stdout.split("\0")) if (p) out.add(p);
    return [...out];
  }

  /** The `origin` remote of the lane's repository, normalised; or null. */
  async normalisedRemote(lane: LaneRecord): Promise<string | null> {
    const r = await this.git(
      ["config", "--get", "remote.origin.url"],
      lane.worktreePath,
    );
    return r.code === 0 ? normaliseRemoteUrl(r.stdout) : null;
  }

  /** Patterns of the repository's `.vibe-overlap-ignore`, if it has one. */
  repoIgnore(lane: LaneRecord): string[] {
    for (const dir of [lane.worktreePath, lane.repoRoot]) {
      const file = path.join(dir, OVERLAP_IGNORE_FILE);
      try {
        if (existsSync(file))
          return parseIgnoreFile(readFileSync(file, "utf8"));
      } catch {
        // An unreadable ignore file is the same as none.
      }
    }
    return [];
  }

  async head(lane: LaneRecord): Promise<string | null> {
    const r = await this.git(["rev-parse", "HEAD"], lane.worktreePath);
    const sha = r.stdout.trim();
    return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  }
}

// ── Step 1: lanes of this agent ───────────────────────────────────────

export interface LocalOverlap {
  laneId: string;
  name: string;
  branch: string;
  sessionId: string | null;
  vibeId: string | null;
  paths: string[];
  count: number;
}

export interface LocalOverlapResult {
  /** "ok" when every active lane could be read. */
  state: "ok" | "partial" | "unavailable";
  byLane: Record<string, LocalOverlap[]>;
  /** Lanes whose path list was cut at the limit. */
  partialLanes: string[];
  checkedAt: string;
}

/** How long one local comparison is reused. */
const LOCAL_CACHE_MS = 5_000;

export class LocalOverlapService {
  private cache: { at: number; result: LocalOverlapResult } | null = null;
  private inflight: Promise<LocalOverlapResult> | null = null;

  constructor(
    private readonly db: LaneDatabase,
    private readonly inspector: LaneInspector,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Overlaps between this agent's active lanes; cached for 5 seconds. */
  async overlaps(): Promise<LocalOverlapResult> {
    const t = this.now().getTime();
    if (this.cache && t - this.cache.at < LOCAL_CACHE_MS)
      return this.cache.result;
    if (this.inflight) return this.inflight;
    this.inflight = this.compute()
      .then((result) => {
        this.cache = { at: this.now().getTime(), result };
        return result;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** Forget the cached result (a lane was created or finished). */
  invalidate(): void {
    this.cache = null;
  }

  private async compute(): Promise<LocalOverlapResult> {
    const active = this.db.open().filter((l) => l.status === "active");
    const inputs: Array<{ laneId: string; groupKey: string; paths: string[] }> =
      [];
    const partialLanes: string[] = [];
    let failed = 0;
    for (let i = 0; i < active.length; i += 4) {
      const chunk = active.slice(i, i + 4);
      const read = await Promise.all(
        chunk.map(async (lane) => {
          try {
            const [paths, remote] = await Promise.all([
              this.inspector.changedPaths(lane),
              this.inspector.normalisedRemote(lane),
            ]);
            return { lane, paths, remote };
          } catch {
            return { lane, paths: null, remote: null };
          }
        }),
      );
      for (const { lane, paths, remote } of read) {
        if (!paths) {
          failed++;
          continue;
        }
        const ignore = compileIgnore([
          ...DEFAULT_OVERLAP_IGNORE,
          ...this.inspector.repoIgnore(lane),
        ]);
        const prepared = prepareOverlapPaths(paths, ignore);
        if (prepared.partial) partialLanes.push(lane.id);
        inputs.push({
          laneId: lane.id,
          // Two clones of one remote are the same repository; without a
          // remote, lanes of the same main folder are.
          groupKey: remote
            ? `remote:${remote}`
            : `root:${path.resolve(lane.repoRoot)}`,
          paths: prepared.paths,
        });
      }
    }
    const byId = new Map(active.map((l) => [l.id, l]));
    const byLane: Record<string, LocalOverlap[]> = {};
    for (const [laneId, list] of computeOverlaps(inputs)) {
      byLane[laneId] = list.map((o) => {
        const other = byId.get(o.laneId);
        return {
          laneId: o.laneId,
          name: other?.name ?? o.laneId,
          branch: other?.branch ?? "",
          sessionId: other?.sessionId ?? null,
          vibeId: other?.vibeId ?? null,
          paths: o.paths.slice(0, 50),
          count: o.paths.length,
        };
      });
    }
    return {
      state:
        failed === 0
          ? "ok"
          : failed === active.length && active.length > 0
            ? "unavailable"
            : "partial",
      byLane,
      partialLanes,
      checkedAt: this.now().toISOString(),
    };
  }
}

// ── Steps 2 and 3: reports to the service ─────────────────────────────

/** Most commits traced per agent per UTC day; the same on every plan. */
export const COMMIT_TRACE_DAILY_LIMIT = 2_000;
/** Most new commits read from one lane per tick. */
const COMMITS_PER_TICK = 100;
/** How long the service's settings answer is reused. */
const SETTINGS_TTL_MS = 60_000;
/** How often the tracker looks at the lanes. */
export const LANE_TRACK_INTERVAL_MS = 10_000;

export type RemoteOverlapState =
  /** No vibe of an active lane turned the cross-machine check on. */
  | "off"
  | "on"
  /** The bridge or the service did not answer; nothing is shown as clear. */
  | "unavailable"
  /** This agent cannot report (an older agent). */
  | "agent-too-old";

export interface TrackerStatus {
  remoteOverlap: RemoteOverlapState;
  lastReportAt: string | null;
  /** Lanes reported to the service right now. */
  reportedLanes: string[];
  /** Reported lanes whose path list was cut at a limit. */
  partialLanes: string[];
  /**
   * Opted-in lanes whose changes Git could not read on the last pass. They
   * are not reported, so other machines cannot compare with them; the
   * overall state is then "unavailable", never "on".
   */
  unavailableLanes: string[];
  commitTrace: {
    /** Lanes whose commits are traced. */
    lanes: string[];
    tracedToday: number;
    skippedToday: number;
    lastError: string | null;
  };
}

export interface LaneTrackerOptions {
  laneDb: LaneDatabase;
  sessionDb: SessionDatabase;
  inspector?: LaneInspector;
  git?: GitRunner;
  bridge: () => unknown;
  /** Opaque agent id written into notes, when the host knows it. */
  agentId?: () => string | null;
  toolVersion?: string;
  log?: (level: "info" | "warn", msg: string) => void;
  now?: () => Date;
}

interface LaneTraceState {
  lastHead: string | null;
  rewriteRefSet: boolean;
}

export class LaneTracker {
  private readonly laneDb: LaneDatabase;
  private readonly sessionDb: SessionDatabase;
  private readonly inspector: LaneInspector;
  private readonly git: GitRunner;
  private readonly bridgeOf: () => unknown;
  private readonly agentId: () => string | null;
  private readonly toolVersion?: string;
  private readonly log: (level: "info" | "warn", msg: string) => void;
  private readonly now: () => Date;

  private settings: {
    at: number;
    key: string;
    value: TrackingSettings;
  } | null = null;
  private lastSentAt = 0;
  private readonly fingerprints = new Map<string, { fp: string; at: number }>();
  private readonly traceState = new Map<string, LaneTraceState>();
  private pendingEnded = new Set<string>();
  private day = "";
  private tracedToday = 0;
  private skippedToday = 0;
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private status: TrackerStatus = {
    remoteOverlap: "off",
    lastReportAt: null,
    reportedLanes: [],
    partialLanes: [],
    unavailableLanes: [],
    commitTrace: {
      lanes: [],
      tracedToday: 0,
      skippedToday: 0,
      lastError: null,
    },
  };

  constructor(opts: LaneTrackerOptions) {
    this.laneDb = opts.laneDb;
    this.sessionDb = opts.sessionDb;
    this.git = opts.git ?? runGit;
    this.inspector = opts.inspector ?? new LaneInspector(this.git);
    this.bridgeOf = opts.bridge;
    this.agentId = opts.agentId ?? (() => null);
    this.toolVersion = opts.toolVersion;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => new Date());
  }

  start(intervalMs = LANE_TRACK_INTERVAL_MS): void {
    this.stop();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStatus(): TrackerStatus {
    return {
      ...this.status,
      reportedLanes: [...this.status.reportedLanes],
      partialLanes: [...this.status.partialLanes],
      unavailableLanes: [...this.status.unavailableLanes],
      commitTrace: {
        ...this.status.commitTrace,
        lanes: [...this.status.commitTrace.lanes],
      },
    };
  }

  /** The vibe's settings as last answered by the service; null if unknown. */
  vibeSettings(vibeId: string): VibeTrackingSettings | null {
    return this.settings?.value.vibes[vibeId] ?? null;
  }

  /** The salted repository key of a lane; null without a remote or salt. */
  async repoKey(lane: LaneRecord): Promise<string | null> {
    const salt = this.settings?.value.salt;
    if (!salt) return null;
    const remote = await this.inspector.normalisedRemote(lane);
    return remote ? repoKeyFor(salt, remote) : null;
  }

  /** A lane was finished: clear it from the service at the next tick. */
  laneEnded(laneId: string): void {
    if (this.fingerprints.has(laneId)) this.pendingEnded.add(laneId);
    this.fingerprints.delete(laneId);
    this.traceState.delete(laneId);
  }

  /** One pass over the active lanes. Never throws; never runs twice at once. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tickUnlocked();
    } catch (err) {
      this.log("warn", `Lane tracking failed: ${String(err)}`);
      this.status.remoteOverlap =
        this.status.remoteOverlap === "on"
          ? "unavailable"
          : this.status.remoteOverlap;
    } finally {
      this.running = false;
    }
  }

  private rollDay(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.tracedToday = 0;
      this.skippedToday = 0;
    }
  }

  private async tickUnlocked(): Promise<void> {
    this.rollDay();
    const lanes = this.laneDb
      .open()
      .filter((l) => l.status === "active" && l.vibeId);
    // Lanes no longer active since the last tick are cleared.
    for (const id of this.fingerprints.keys()) {
      if (!lanes.some((l) => l.id === id)) this.laneEnded(id);
    }
    const bridgeValue = this.bridgeOf();
    if (!isTrackingBridge(bridgeValue)) {
      this.status.remoteOverlap = lanes.length > 0 ? "agent-too-old" : "off";
      this.status.reportedLanes = [];
      this.status.commitTrace.lanes = [];
      return;
    }
    const bridge = bridgeValue;
    if (lanes.length === 0 && this.pendingEnded.size === 0) {
      this.status.remoteOverlap = "off";
      this.status.reportedLanes = [];
      this.status.commitTrace.lanes = [];
      return;
    }
    if (!bridge.isConnected()) {
      this.status.remoteOverlap =
        this.status.remoteOverlap === "off" ? "off" : "unavailable";
      return;
    }
    const settings = await this.loadSettings(bridge, lanes);
    if (!settings) {
      // Unknown means off for sending, and "unavailable" for showing.
      this.status.remoteOverlap = "unavailable";
      return;
    }
    await this.reportOverlaps(bridge, settings, lanes);
    await this.traceCommits(bridge, settings, lanes);
  }

  private async loadSettings(
    bridge: TrackingBridge,
    lanes: LaneRecord[],
  ): Promise<TrackingSettings | null> {
    const vibeIds = [...new Set(lanes.map((l) => l.vibeId as string))]
      .sort()
      .slice(0, 50);
    const key = vibeIds.join(",");
    const t = this.now().getTime();
    if (
      this.settings &&
      this.settings.key === key &&
      t - this.settings.at < SETTINGS_TTL_MS
    ) {
      return this.settings.value;
    }
    const res = await bridge.trackingRequest(TRACKING_COMMANDS.settings, {
      vibeIds,
    });
    const parsed = res.ok ? parseTrackingSettings(res.result) : null;
    if (!parsed) {
      this.settings = null;
      return null;
    }
    this.settings = { at: t, key, value: parsed };
    return parsed;
  }

  private async reportOverlaps(
    bridge: TrackingBridge,
    settings: TrackingSettings,
    lanes: LaneRecord[],
  ): Promise<void> {
    const sharing = lanes.filter(
      (l) => settings.vibes[l.vibeId as string]?.overlapSharing,
    );
    // A vibe that turned sharing off clears its lanes at once.
    for (const id of [...this.fingerprints.keys()]) {
      if (!sharing.some((l) => l.id === id)) this.laneEnded(id);
    }
    if (sharing.length === 0 && this.pendingEnded.size === 0) {
      this.status.remoteOverlap = "off";
      this.status.reportedLanes = [];
      this.status.partialLanes = [];
      this.status.unavailableLanes = [];
      return;
    }
    const t = this.now().getTime();
    if (t - this.lastSentAt < OVERLAP_LIMITS.minIntervalMs) return;

    const changed: OverlapReportLane[] = [];
    const current: string[] = [];
    const unreadable: string[] = [];
    for (const lane of sharing.slice(0, OVERLAP_LIMITS.maxLanesPerAgent)) {
      const vibe = settings.vibes[lane.vibeId as string];
      const [paths, remote] = await Promise.all([
        this.inspector.changedPaths(lane),
        this.inspector.normalisedRemote(lane),
      ]);
      if (!paths) {
        // Git could not read the lane: say so instead of letting its last
        // report expire into a silent "no overlap".
        unreadable.push(lane.id);
        continue;
      }
      // Without a remote there is nothing to compare with other machines.
      if (!remote) continue;
      const ignore = compileIgnore([
        ...DEFAULT_OVERLAP_IGNORE,
        ...this.inspector.repoIgnore(lane),
        ...(vibe?.ignore ?? []),
      ]);
      const prepared = prepareOverlapPaths(paths, ignore);
      const repoKey = repoKeyFor(settings.salt, remote);
      const fp = pathSetFingerprint(repoKey, lane.baseSha, prepared.paths);
      current.push(lane.id);
      const prev = this.fingerprints.get(lane.id);
      if (prev && prev.fp === fp && t - prev.at < OVERLAP_LIMITS.heartbeatMs)
        continue;
      changed.push({
        laneId: lane.id,
        name: lane.name.slice(0, 120),
        branch: lane.branch.slice(0, 200),
        sessionId: lane.sessionId,
        vibeId: lane.vibeId as string,
        repoKey,
        baseSha: lane.baseSha,
        paths: prepared.paths,
        partial: prepared.partial,
      });
    }
    this.status.unavailableLanes = unreadable;
    const stateAfter = (): RemoteOverlapState =>
      unreadable.length > 0 ? "unavailable" : sharing.length > 0 ? "on" : "off";
    if (changed.length === 0 && this.pendingEnded.size === 0) {
      this.status.remoteOverlap = stateAfter();
      return;
    }
    const fitted = fitReport(changed, [...this.pendingEnded]);
    this.lastSentAt = t;
    const res = await bridge.trackingRequest(TRACKING_COMMANDS.overlapReport, {
      lanes: fitted.lanes,
      ended: fitted.ended,
    });
    if (!res.ok) {
      this.status.remoteOverlap = "unavailable";
      this.log("warn", `Overlap report refused: ${res.error.code}`);
      return;
    }
    for (const lane of fitted.lanes) {
      this.fingerprints.set(lane.laneId, {
        fp: pathSetFingerprint(lane.repoKey, lane.baseSha, lane.paths),
        at: t,
      });
    }
    for (const id of fitted.ended) this.pendingEnded.delete(id);
    this.status.remoteOverlap = stateAfter();
    this.status.lastReportAt = this.now().toISOString();
    this.status.reportedLanes = current;
    this.status.partialLanes = fitted.lanes
      .filter((l) => l.partial)
      .map((l) => l.laneId);
  }

  private async traceCommits(
    bridge: TrackingBridge,
    settings: TrackingSettings,
    lanes: LaneRecord[],
  ): Promise<void> {
    const tracing = lanes.filter(
      (l) => settings.vibes[l.vibeId as string]?.commitTrace,
    );
    this.status.commitTrace.lanes = tracing.map((l) => l.id);
    for (const id of [...this.traceState.keys()]) {
      if (!tracing.some((l) => l.id === id)) this.traceState.delete(id);
    }
    const reports: Array<Record<string, unknown>> = [];
    for (const lane of tracing) {
      try {
        reports.push(...(await this.traceLane(lane)));
      } catch (err) {
        // A failed note is logged; the commit itself is never touched.
        this.status.commitTrace.lastError = String(err).slice(0, 300);
        this.log(
          "warn",
          `Commit trace for lane ${lane.id} failed: ${String(err)}`,
        );
      }
    }
    this.status.commitTrace.tracedToday = this.tracedToday;
    this.status.commitTrace.skippedToday = this.skippedToday;
    if (reports.length === 0) return;
    for (let i = 0; i < reports.length; i += 200) {
      const batch = reports.slice(i, i + 200);
      let res = await bridge.trackingRequest(TRACKING_COMMANDS.commitReport, {
        commits: batch,
      });
      if (!res.ok) {
        // Retried once; the notes stay on the machine either way.
        res = await bridge.trackingRequest(TRACKING_COMMANDS.commitReport, {
          commits: batch,
        });
      }
      if (!res.ok) {
        this.status.commitTrace.lastError = `report refused: ${res.error.code}`;
        this.log("warn", `Commit trace report refused: ${res.error.code}`);
      }
    }
  }

  /** Note and report the commits made in one lane since the last look. */
  private async traceLane(
    lane: LaneRecord,
  ): Promise<Array<Record<string, unknown>>> {
    if (!lane.sessionId) return [];
    const head = await this.inspector.head(lane);
    if (!head) return [];
    let state = this.traceState.get(lane.id);
    if (!state) {
      // First look after start or opt-in: commits already in the lane since
      // its base and not yet noted are traced too.
      state = { lastHead: lane.baseSha, rewriteRefSet: false };
      this.traceState.set(lane.id, state);
    }
    if (state.lastHead === head) return [];
    if (!state.rewriteRefSet) {
      await this.ensureRewriteRef(lane);
      state.rewriteRefSet = true;
    }
    const commits = await this.laneCommits(lane, state.lastHead, head);
    if (commits === null) {
      // Git cannot list the lane's commits at all: start again from HEAD
      // so the next commits are still traced.
      state.lastHead = head;
      return [];
    }
    const session = this.sessionDb.getById(lane.sessionId);
    const harness = session?.agentType ?? "unknown";
    const modelRaw = session?.config?.["model"];
    const model = typeof modelRaw === "string" ? modelRaw : null;
    const repoKey = await this.repoKey(lane);
    const out: Array<Record<string, unknown>> = [];
    for (const c of commits) {
      if (this.tracedToday >= COMMIT_TRACE_DAILY_LIMIT) {
        this.skippedToday++;
        continue;
      }
      const note = formatTraceNote({
        sha: c.sha,
        sessionId: lane.sessionId,
        laneId: lane.id,
        agentId: this.settings?.value.agentId ?? this.agentId(),
        vibeId: lane.vibeId,
        harness,
        model,
        committedAt: c.committedAt,
        tracedAt: this.now().toISOString(),
        toolVersion: this.toolVersion,
      });
      const written = await this.writeNote(lane, c.sha, note);
      if (written === "skip") continue;
      if (written === "failed") {
        // Retried once; the commit itself is never touched.
        if ((await this.writeNote(lane, c.sha, note)) !== "written") continue;
      }
      this.tracedToday++;
      out.push({
        sha: c.sha,
        laneId: lane.id,
        sessionId: lane.sessionId,
        vibeId: lane.vibeId,
        repoKey,
        harness,
        model,
        committedAt: c.committedAt,
      });
    }
    // Commits past the per-tick limit are read on the next tick: the
    // list is oldest first, so the next look starts after the last one done.
    const last = commits.length > 0 ? commits[commits.length - 1]?.sha : null;
    state.lastHead = commits.length >= COMMITS_PER_TICK && last ? last : head;
    return out;
  }

  /**
   * The commits made in this lane since `since`, oldest first, at most
   * {@link COMMITS_PER_TICK}. Only commits on the lane's own first-parent
   * line count: merge commits, the second parents of a merge, and anything
   * reachable from another local branch, a remote-tracking branch or a tag
   * (main, a colleague's branch, commits brought in by a rebase onto main)
   * are not this session's work and are left without a trace. The lane's
   * own branch and its remote twin are kept in, so pushing the lane does
   * not hide its commits. Null when Git cannot list them.
   */
  private async laneCommits(
    lane: LaneRecord,
    since: string | null,
    head: string,
  ): Promise<Array<{ sha: string; committedAt: string }> | null> {
    const exclude = (from: string | null): string[] => [
      "--first-parent",
      "--no-merges",
      "--format=%H %cI",
      head,
      ...(from ? [`^${from}`] : []),
      "--not",
      `--exclude=${lane.branch}`,
      "--branches",
      `--exclude=*/${lane.branch}`,
      "--remotes",
      "--tags",
    ];
    let list = await this.git(
      ["rev-list", ...exclude(since)],
      lane.worktreePath,
    );
    if (list.code !== 0 && since && since !== lane.baseSha) {
      // The old head is gone (gc after a rebase or reset): look again from
      // the lane's base, where commits noted before are skipped.
      list = await this.git(
        ["rev-list", ...exclude(lane.baseSha)],
        lane.worktreePath,
      );
    }
    if (list.code !== 0) return null;
    const all = list.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[0-9a-f]{40,64} \S+$/.test(l))
      .map((l) => {
        const [sha, committedAt] = l.split(" ");
        return { sha: sha as string, committedAt: committedAt as string };
      });
    // rev-list lists newest first; `--reverse` with `--max-count` would
    // keep the newest commits, so the oldest are taken here instead.
    all.reverse();
    if (!since && !lane.baseSha) return all.slice(-1);
    return all.slice(0, COMMITS_PER_TICK);
  }

  /**
   * Write the trace note of one commit.
   *
   * - A commit without a note gets one ("written").
   * - A note this plugin wrote for the same commit means it was traced
   *   before: left alone and not reported again ("skip").
   * - A note that names another commit was copied by Git's notes rewrite
   *   (amend or rebase of a traced commit). It is replaced by a note for
   *   the new commit, which is then reported ("written").
   * - A note someone else wrote is never overwritten ("skip").
   */
  private async writeNote(
    lane: LaneRecord,
    sha: string,
    note: string,
  ): Promise<"written" | "skip" | "failed"> {
    const add = await this.git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "add", "-m", note, sha],
      lane.worktreePath,
    );
    if (add.code === 0) return "written";
    // Git says "Found existing notes for object ..." (older versions:
    // "... already exists").
    if (!/existing notes|already exist/i.test(add.stderr)) {
      this.status.commitTrace.lastError = add.stderr.trim().slice(0, 300);
      return "failed";
    }
    const shown = await this.git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "show", sha],
      lane.worktreePath,
    );
    const existing = shown.code === 0 ? parseTraceNote(shown.stdout) : null;
    if (!existing || existing.sha === sha) return "skip";
    const force = await this.git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "add", "-f", "-m", note, sha],
      lane.worktreePath,
    );
    if (force.code === 0) return "written";
    this.status.commitTrace.lastError = force.stderr.trim().slice(0, 300);
    return "failed";
  }

  /**
   * Let local amend and rebase carry notes along: add the trace ref to
   * `notes.rewriteRef` of the repository once (Git copies notes of
   * rewritten commits only for refs listed there).
   */
  private async ensureRewriteRef(lane: LaneRecord): Promise<void> {
    const cur = await this.git(
      ["config", "--get-all", "notes.rewriteRef"],
      lane.worktreePath,
    );
    const refs =
      cur.code === 0 ? cur.stdout.split("\n").map((s) => s.trim()) : [];
    if (refs.includes(TRACE_NOTES_REF)) return;
    await this.git(
      ["config", "--add", "notes.rewriteRef", TRACE_NOTES_REF],
      lane.worktreePath,
    );
  }
}
