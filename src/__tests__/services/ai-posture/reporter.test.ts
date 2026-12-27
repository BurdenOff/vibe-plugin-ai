import { describe, expect, it, mock } from "bun:test";

import {
  AiPostureReporter,
  CHECK_NOW_MIN_INTERVAL_MS,
} from "../../../services/ai-posture/reporter.js";
import { createPostureRoutes } from "../../../routes/posture.js";

function host(sharing: boolean, reportErrors?: Array<{ message: string }>) {
  const workspaceQuery = mock(async (query: string) => {
    if (query.includes("agentAiPostureSharing")) {
      return {
        data: {
          agentAiPostureSharing: { sharingEnabled: sharing, scanTargets: [] },
        },
      };
    }
    return reportErrors
      ? { errors: reportErrors }
      : { data: { reportAgentAiPosture: { sharingEnabled: true } } };
  });
  const info = mock(() => {});
  return {
    workspaceQuery,
    info,
    host: {
      workspaceQuery: workspaceQuery as never,
      getAgentRecordId: async () => "agent-1",
      getAgentVersion: () => "2026.1227.1",
      logger: { info, warn: () => {} },
    },
  };
}

const emptyHome = {
  home: "/nonexistent-home-for-tests",
  env: {},
  versionOf: async () => null,
};

describe("AiPostureReporter", () => {
  it("reads and sends nothing while sharing is off", async () => {
    const h = host(false);
    const reporter = new AiPostureReporter(h.host, emptyHome);
    expect(await reporter.check("schedule")).toBe("sharing_off");
    expect(h.workspaceQuery).toHaveBeenCalledTimes(1);
    expect(reporter.getStatus().lastPayload).toBeNull();
  });

  it("sends the report and logs exactly what it sent", async () => {
    const h = host(true);
    const reporter = new AiPostureReporter(h.host, emptyHome);
    expect(await reporter.check("schedule")).toBe("sent");
    expect(h.workspaceQuery).toHaveBeenCalledTimes(2);
    const input = (
      h.workspaceQuery.mock.calls[1] as unknown as [
        string,
        { input: Record<string, unknown> },
      ]
    )[1].input;
    expect(input.agentId).toBe("agent-1");
    expect(input.agentVersion).toBe("2026.1227.1");
    expect(Object.keys(input).sort()).toEqual([
      "agentId",
      "agentVersion",
      "collectedAt",
      "collectorVersion",
      "harnesses",
      "servers",
    ]);
    expect(reporter.getStatus().lastPayload?.agentId).toBe("agent-1");
    expect(String((h.info.mock.calls[0] as unknown[])[1])).toContain(
      '"agentId":"agent-1"',
    );
  });

  it("is not connected without a workspace or agent id", async () => {
    const reporter = new AiPostureReporter({}, emptyHome);
    expect(await reporter.check("schedule")).toBe("not_connected");
  });

  it("reports a failure with the reason", async () => {
    const h = host(true, [{ message: "AI tool posture sharing is off" }]);
    const reporter = new AiPostureReporter(h.host, emptyHome);
    expect(await reporter.check("schedule")).toBe("failed");
    expect(reporter.getStatus().lastError).toContain("sharing is off");
  });

  it("allows Check now at most once per five minutes", async () => {
    let now = 1_000_000;
    const h = host(false);
    const reporter = new AiPostureReporter(h.host, emptyHome, () => now);
    expect(await reporter.check("manual")).toBe("sharing_off");
    expect(await reporter.check("manual")).toBe("throttled");
    expect(reporter.retryAfterSeconds()).toBe(300);
    now += CHECK_NOW_MIN_INTERVAL_MS;
    expect(await reporter.check("manual")).toBe("sharing_off");
  });
});

describe("posture routes", () => {
  it("returns 503 before the plugin started", async () => {
    const app = createPostureRoutes(() => null);
    const res = await app.handle(new Request("http://local/posture"));
    expect(res.status).toBe(503);
  });

  it("runs Check now and throttles a second press", async () => {
    const reporter = new AiPostureReporter(host(true).host, emptyHome);
    const app = createPostureRoutes(() => reporter);
    const first = await app.handle(
      new Request("http://local/posture/check", { method: "POST" }),
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as { outcome: string }).outcome).toBe("sent");
    const second = await app.handle(
      new Request("http://local/posture/check", { method: "POST" }),
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("300");
    const status = (await (
      await app.handle(new Request("http://local/posture"))
    ).json()) as { lastOutcome: string };
    expect(status.lastOutcome).toBe("sent");
  });

  it("returns 502 with the reason when the check fails", async () => {
    const reporter = new AiPostureReporter(
      host(true, [{ message: "boom" }]).host,
      emptyHome,
    );
    const res = await createPostureRoutes(() => reporter).handle(
      new Request("http://local/posture/check", { method: "POST" }),
    );
    expect(res.status).toBe(502);
    expect(((await res.json()) as { lastError: string }).lastError).toBe(
      "boom",
    );
  });
});
