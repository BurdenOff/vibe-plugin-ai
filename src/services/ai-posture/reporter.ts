/**
 * Sends the AI tool posture report to the workspace (BOFF-23757).
 *
 * Order matters: the reporter first asks the workspace whether the agent's
 * owner shares posture (`agentAiPostureSharing`) and reads nothing while the
 * answer is no. It runs when the agent starts, every six hours, and on
 * "Check now" (at most once every five minutes). The last payload sent is kept
 * in memory and written to the agent log, so the owner can see exactly what
 * left the machine.
 */
import {
  type AiPostureReport,
  collectAiPosture,
  type CollectOptions,
  type ScanTarget,
} from "./collect.js";

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CHECK_NOW_MIN_INTERVAL_MS = 5 * 60 * 1000;

const SHARING_QUERY = `
  query AgentAiPostureSharing($agentId: ID!) {
    agentAiPostureSharing(agentId: $agentId) {
      sharingEnabled
      scanTargets { vibeId path }
    }
  }
`;

const REPORT_MUTATION = `
  mutation ReportAgentAiPosture($input: ReportAgentAiPostureInput!) {
    reportAgentAiPosture(input: $input) {
      sharingEnabled
      collectedAt
    }
  }
`;

type WorkspaceQuery = <T>(
  query: string,
  variables?: Record<string, unknown>,
) => Promise<{ data?: T; errors?: Array<{ message: string }> }>;

export interface PostureHost {
  workspaceQuery?: WorkspaceQuery;
  getAgentRecordId?(): Promise<string | null>;
  getAgentVersion?(): string;
  logger?: {
    info?(source: string, message: string): void;
    warn?(source: string, message: string): void;
  };
}

export type PostureOutcome =
  "sent" | "sharing_off" | "not_connected" | "throttled" | "busy" | "failed";

export interface PostureStatus {
  lastOutcome: PostureOutcome | null;
  lastAttemptAt: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  /** Exactly what the last successful check sent. */
  lastPayload: (AiPostureReport & { agentId: string }) | null;
  nextCheckAt: string | null;
}

const LOG_SOURCE = "ai-posture";

export class AiPostureReporter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastManualAt = 0;
  private status: PostureStatus = {
    lastOutcome: null,
    lastAttemptAt: null,
    lastSentAt: null,
    lastError: null,
    lastPayload: null,
    nextCheckAt: null,
  };

  constructor(
    private readonly host: PostureHost,
    private readonly collectOptions: Omit<CollectOptions, "targets"> = {},
    private readonly clock: () => number = () => Date.now(),
  ) {}

  getStatus(): PostureStatus {
    return { ...this.status };
  }

  start(): void {
    this.stop();
    void this.check("schedule");
    this.timer = setInterval(
      () => void this.check("schedule"),
      CHECK_INTERVAL_MS,
    );
    this.timer.unref?.();
    this.status.nextCheckAt = new Date(
      this.clock() + CHECK_INTERVAL_MS,
    ).toISOString();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Seconds until "Check now" is allowed again; 0 when it is. */
  retryAfterSeconds(): number {
    const wait = this.lastManualAt + CHECK_NOW_MIN_INTERVAL_MS - this.clock();
    return wait > 0 ? Math.ceil(wait / 1000) : 0;
  }

  async check(reason: "schedule" | "manual"): Promise<PostureOutcome> {
    if (reason === "manual") {
      if (this.retryAfterSeconds() > 0) return "throttled";
      this.lastManualAt = this.clock();
    }
    if (this.running) return "busy";
    this.running = true;
    try {
      const outcome = await this.run();
      this.status.lastOutcome = outcome;
      if (outcome !== "failed") this.status.lastError = null;
      if (reason === "schedule")
        this.status.nextCheckAt = new Date(
          this.clock() + CHECK_INTERVAL_MS,
        ).toISOString();
      return outcome;
    } catch (err) {
      this.status.lastOutcome = "failed";
      this.status.lastError = err instanceof Error ? err.message : String(err);
      this.host.logger?.warn?.(
        LOG_SOURCE,
        `AI tool posture check failed: ${this.status.lastError}`,
      );
      return "failed";
    } finally {
      this.status.lastAttemptAt = new Date(this.clock()).toISOString();
      this.running = false;
    }
  }

  private async run(): Promise<PostureOutcome> {
    const query = this.host.workspaceQuery;
    const agentId = await this.host.getAgentRecordId?.();
    if (!query || !agentId) return "not_connected";

    const sharing = await query<{
      agentAiPostureSharing: {
        sharingEnabled: boolean;
        scanTargets: ScanTarget[];
      };
    }>(SHARING_QUERY, { agentId });
    if (sharing.errors?.length)
      throw new Error(sharing.errors.map((e) => e.message).join("; "));
    const state = sharing.data?.agentAiPostureSharing;
    if (!state?.sharingEnabled) {
      // Sharing is off: read nothing, keep nothing.
      this.status.lastPayload = null;
      return "sharing_off";
    }

    const report = await collectAiPosture({
      ...this.collectOptions,
      targets: state.scanTargets ?? [],
    });
    const payload = { agentId, ...report };
    const sent = await query<{
      reportAgentAiPosture: { sharingEnabled: boolean };
    }>(REPORT_MUTATION, {
      input: {
        ...payload,
        agentVersion: this.host.getAgentVersion?.() ?? null,
      },
    });
    if (sent.errors?.length)
      throw new Error(sent.errors.map((e) => e.message).join("; "));
    this.status.lastPayload = payload;
    this.status.lastSentAt = new Date(this.clock()).toISOString();
    this.host.logger?.info?.(
      LOG_SOURCE,
      `AI tool posture sent (${report.harnesses.length} harnesses, ${report.servers.length} MCP servers): ${JSON.stringify(payload)}`,
    );
    return "sent";
  }
}
