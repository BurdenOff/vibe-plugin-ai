/**
 * API Descriptor Routes
 *
 * Returns a JSON description of all AI plugin endpoints for the
 * frontend playground and curl command generation.
 * Mounted at /api/ai/descriptor by the plugin system.
 */

import { Elysia, t } from "elysia";

interface EndpointDescriptor {
  method: string;
  path: string;
  description: string;
  parameters?: Record<
    string,
    { type: string; required: boolean; description: string }
  >;
  body?: Record<
    string,
    { type: string; required: boolean; description: string }
  >;
}

const AI_ENDPOINTS: EndpointDescriptor[] = [
  // Tools
  {
    method: "GET",
    path: "/api/ai/tools",
    description: "List installed AI tools and their status",
  },

  // Prompt Templates
  {
    method: "GET",
    path: "/api/ai/prompts",
    description: "List prompt templates",
    parameters: {
      category: {
        type: "string",
        required: false,
        description: "Filter by category",
      },
      tags: {
        type: "string",
        required: false,
        description: "Comma-separated tags",
      },
      limit: { type: "number", required: false, description: "Max results" },
      offset: {
        type: "number",
        required: false,
        description: "Pagination offset",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/prompts/search",
    description: "Search prompt templates",
    parameters: {
      q: { type: "string", required: true, description: "Search query" },
    },
  },
  {
    method: "GET",
    path: "/api/ai/prompts/:id",
    description: "Get a prompt template by ID",
  },
  {
    method: "POST",
    path: "/api/ai/prompts",
    description: "Create a prompt template",
    body: {
      name: { type: "string", required: true, description: "Template name" },
      content: {
        type: "string",
        required: true,
        description: "Template content with {{variables}}",
      },
      category: { type: "string", required: false, description: "Category" },
      tags: { type: "string[]", required: false, description: "Tags array" },
    },
  },
  {
    method: "PUT",
    path: "/api/ai/prompts/:id",
    description: "Update a prompt template",
  },
  {
    method: "DELETE",
    path: "/api/ai/prompts/:id",
    description: "Delete a prompt template",
  },
  {
    method: "POST",
    path: "/api/ai/prompts/:id/render",
    description: "Render template with variables",
    body: {
      variables: {
        type: "object",
        required: true,
        description: "Key-value map of variable values",
      },
    },
  },

  // Contexts
  {
    method: "GET",
    path: "/api/ai/contexts",
    description: "List context pieces",
    parameters: {
      type: { type: "string", required: false, description: "Filter by type" },
      tags: {
        type: "string",
        required: false,
        description: "Comma-separated tags",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/contexts/:id",
    description: "Get a context piece by ID",
  },
  {
    method: "POST",
    path: "/api/ai/contexts",
    description: "Create a context piece",
    body: {
      name: { type: "string", required: true, description: "Context name" },
      type: {
        type: "string",
        required: true,
        description:
          "Type: git_repo|api_call|markdown_doc|command|plain_text|file|url",
      },
      content: {
        type: "string",
        required: true,
        description: "Context content",
      },
      tags: { type: "string[]", required: false, description: "Tags array" },
    },
  },
  {
    method: "PUT",
    path: "/api/ai/contexts/:id",
    description: "Update a context piece",
  },
  {
    method: "DELETE",
    path: "/api/ai/contexts/:id",
    description: "Delete a context piece",
  },

  // Sessions
  {
    method: "GET",
    path: "/api/ai/sessions",
    description: "List AI sessions",
    parameters: {
      agentType: {
        type: "string",
        required: false,
        description: "Filter by agent type",
      },
      status: {
        type: "string",
        required: false,
        description: "Filter by status",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/sessions/providers",
    description:
      "List available AI providers with capability & permission metadata; slow status checks are marked statusChecking",
    parameters: {
      refresh: {
        type: "string",
        required: false,
        description: "1 or true to check every provider again",
      },
      wait: {
        type: "string",
        required: false,
        description: "Longest wait for slow status checks in ms (default 3000)",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/providers",
    description: "List available AI providers with supportedPermissionModes",
  },
  {
    method: "GET",
    path: "/api/ai/capabilities",
    description:
      "List capability and permission-mode metadata for all providers",
  },
  {
    method: "GET",
    path: "/api/ai/capabilities/:provider",
    description: "Get capability and permission-mode metadata for a provider",
  },
  {
    method: "GET",
    path: "/api/ai/sessions/:id",
    description: "Get session details",
  },
  {
    method: "POST",
    path: "/api/ai/sessions",
    description: "Create an AI session",
    body: {
      name: { type: "string", required: true, description: "Session name" },
      agentType: {
        type: "string",
        required: true,
        description: "Agent type (claude, codex, etc.)",
      },
      config: {
        type: "object",
        required: false,
        description: "Session configuration",
      },
      lane: {
        type: "object",
        required: false,
        description:
          "Start in a new lane: { repoPath, baseRef?, branch? } creates a branch and worktree for this session",
      },
    },
  },
  {
    method: "POST",
    path: "/api/ai/sessions/:id/send",
    description: "Send a prompt to a session",
    body: {
      prompt: { type: "string", required: true, description: "Prompt content" },
      contexts: {
        type: "array",
        required: false,
        description: "Context objects to include",
      },
      background: {
        type: "boolean",
        required: false,
        description:
          "Answer at once (202) with a turnId and write the reply in the background; follow it with GET /api/ai/sessions/:id/turns/:turnId",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/sessions/:id/turns/:turnId",
    description:
      "Follow a background reply: text from character `after` on, the new length, status and, when done, the whole answer",
    parameters: {
      after: {
        type: "number",
        required: false,
        description: "Characters of the reply the client already has",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/sessions/:id/turns/active",
    description:
      "The running background reply of a session, or the newest one that ended in the last 15 minutes ({ turn: null } when none)",
    parameters: {
      after: {
        type: "number",
        required: false,
        description: "Characters of the reply the client already has",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/sessions/:id/logs",
    description: "Get session logs",
    parameters: {
      types: {
        type: "string",
        required: false,
        description: "Comma-separated log types",
      },
      limit: { type: "number", required: false, description: "Max results" },
    },
  },
  {
    method: "GET",
    path: "/api/ai/sessions/:id/stats",
    description: "Get session usage stats",
  },
  {
    method: "PUT",
    path: "/api/ai/sessions/:id/config",
    description: "Update session configuration",
  },
  {
    method: "DELETE",
    path: "/api/ai/sessions/:id",
    description: "Terminate a session",
  },

  // Lanes (one Git worktree per AI session, BOFF-23750)
  {
    method: "GET",
    path: "/api/ai/lanes/repo",
    description:
      "Check whether a folder is a Git repository and list the branches a lane can start from",
    parameters: {
      path: {
        type: "string",
        required: true,
        description: "Absolute folder path on the agent",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/lanes",
    description:
      "List open lanes with branch, changed files and ahead/behind counts",
    parameters: {
      vibeId: {
        type: "string",
        required: false,
        description: "Filter by vibe",
      },
      sessionId: {
        type: "string",
        required: false,
        description: "Filter by AI session",
      },
      includeFinished: {
        type: "string",
        required: false,
        description: "Set to 1 to include finished lanes",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/lanes/:id",
    description: "Get one lane with its live Git state",
  },
  {
    method: "POST",
    path: "/api/ai/lanes",
    description: "Create a lane (branch + worktree) without starting a session",
    body: {
      repoPath: {
        type: "string",
        required: true,
        description: "Folder inside the Git repository",
      },
      baseRef: {
        type: "string",
        required: false,
        description: "Branch or commit to start from (default: current branch)",
      },
      branch: {
        type: "string",
        required: false,
        description: "New branch name (default: lane/<name>-<id>)",
      },
      name: { type: "string", required: false, description: "Lane name" },
    },
  },
  {
    method: "POST",
    path: "/api/ai/lanes/:id/finish",
    description:
      "Remove the lane's worktree and keep its branch; refuses with a confirmation code while work would be lost",
    body: {
      confirm: {
        type: "string",
        required: false,
        description: "Confirmation code from the LANE_HAS_UNSAVED_WORK refusal",
      },
      skipChecks: {
        type: "boolean",
        required: false,
        description:
          "Finish although the vibe's proof checks did not run on the current code; the checks are recorded as skipped",
      },
    },
  },
  {
    method: "POST",
    path: "/api/ai/lanes/recover",
    description:
      "Find lanes whose folder is gone and worktrees left without a record",
  },
  {
    method: "GET",
    path: "/api/ai/lanes/:id/diff",
    description:
      "The lane's changes against the point it left its base (commits, staged, unstaged and new files) as a unified diff",
    parameters: {
      maxBytes: {
        type: "string",
        required: false,
        description:
          "Cut the patch at this many bytes (default 1 MiB, max 4 MiB)",
      },
    },
  },
  {
    method: "POST",
    path: "/api/ai/lanes/:id/setup",
    description:
      "Run the repository's .vibe-worktree-setup again on an open lane (existing targets are kept)",
  },
  {
    method: "POST",
    path: "/api/ai/lanes/prune",
    description:
      "Close lanes whose folder is gone, finish idle lanes that hold no work (VIBE_AI_LANE_STALE_DAYS) and drop old finished records (VIBE_AI_LANE_HISTORY_DAYS)",
    body: {
      dryRun: {
        type: "boolean",
        required: false,
        description: "Report what would happen and change nothing",
      },
    },
  },

  // Proof packs (checks the agent runs itself on a lane, BOFF-23754)
  {
    method: "GET",
    path: "/api/ai/proof/settings",
    description:
      "Get a vibe's proof checks, how long packs are kept and whether finishing a lane needs a current pack",
    parameters: {
      vibeId: { type: "string", required: true, description: "Vibe id" },
    },
  },
  {
    method: "POST",
    path: "/api/ai/proof/settings",
    description:
      "Save a vibe's proof checks (at most 10; each a command run without a shell, with a time limit of 10 to 1800 seconds)",
    body: {
      vibeId: { type: "string", required: true, description: "Vibe id" },
      checks: {
        type: "array",
        required: true,
        description: "Checks: { name, command, timeoutSec? }",
      },
      retentionDays: {
        type: "number",
        required: false,
        description: "Days a pack is kept (1 to 365, default 30)",
      },
      requireBeforeFinish: {
        type: "boolean",
        required: false,
        description:
          "Ask for a current pack before a lane is finished (default true)",
      },
    },
  },
  {
    method: "POST",
    path: "/api/ai/proof/runs",
    description:
      "Run the vibe's checks on a lane; answers at once with the running pack",
    body: {
      laneId: { type: "string", required: true, description: "Lane id" },
    },
  },
  {
    method: "GET",
    path: "/api/ai/proof/packs",
    description: "List proof packs, newest first",
    parameters: {
      laneId: {
        type: "string",
        required: false,
        description: "Filter by lane",
      },
      vibeId: {
        type: "string",
        required: false,
        description: "Filter by vibe",
      },
      sessionId: {
        type: "string",
        required: false,
        description: "Filter by AI session",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/proof/packs/:id",
    description:
      "Get one proof pack with its checks and whether the code changed after they ran",
  },
  {
    method: "POST",
    path: "/api/ai/proof/packs/:id/cancel",
    description: "Stop a running proof pack",
  },

  // Dispatch
  {
    method: "POST",
    path: "/api/ai/dispatch/compose",
    description: "Compose a prompt from template + vars + contexts",
  },
  {
    method: "POST",
    path: "/api/ai/dispatch/send",
    description: "Dispatch a prompt to a session",
  },
  {
    method: "GET",
    path: "/api/ai/dispatch/history",
    description: "View dispatch history",
  },
  {
    method: "GET",
    path: "/api/ai/dispatch/:id",
    description: "Get dispatch details",
  },

  // Queue
  { method: "GET", path: "/api/ai/queue", description: "List queue items" },
  {
    method: "POST",
    path: "/api/ai/queue/enqueue",
    description: "Add item to queue",
  },
  { method: "GET", path: "/api/ai/queue/:id", description: "Get queue item" },
  {
    method: "POST",
    path: "/api/ai/queue/:id/cancel",
    description: "Cancel queue item",
  },
  {
    method: "POST",
    path: "/api/ai/queue/:id/retry",
    description: "Run a failed or cancelled queue item again",
  },

  // Attachments and MCP
  {
    method: "GET",
    path: "/api/ai/files/limits",
    description: "File attachment limits (count, per-file and total bytes)",
  },
  {
    method: "POST",
    path: "/api/ai/sessions/:id/files/base64",
    description: "Attach files to a session (JSON, base64 content)",
  },
  {
    method: "POST",
    path: "/api/ai/sessions/:id/mcp/selection",
    description: "Set exactly which MCP servers a session may use",
  },

  // Stats
  {
    method: "GET",
    path: "/api/ai/stats/overview",
    description: "Aggregated usage overview",
  },
  {
    method: "GET",
    path: "/api/ai/stats/sessions/:id",
    description: "Per-session stats",
  },
  {
    method: "GET",
    path: "/api/ai/stats/usage",
    description: "Usage breakdown by provider",
  },
  {
    method: "GET",
    path: "/api/ai/reports/pr-cost",
    description:
      "Estimated AI cost per pull request by harness and model (vibeId, days, minMerged)",
  },
  {
    method: "GET",
    path: "/api/ai/posture",
    description:
      "AI tool posture: outcome of the last check and exactly what it sent to the workspace",
  },
  {
    method: "POST",
    path: "/api/ai/rules/suggest/preview",
    description:
      "Suggest rules: how many of the requester's own messages in a vibe would be read, the cost estimate, runs left today and the providers that can answer",
  },
  {
    method: "POST",
    path: "/api/ai/rules/suggest",
    description:
      "Suggest rules: start a run that asks the chosen provider for up to 5 rules from the requester's own repeated corrections in a vibe (one at a time, 10 a day)",
  },
  {
    method: "POST",
    path: "/api/ai/rules/suggest/status",
    description:
      "Suggest rules: a run's state and, when done, its suggestions with their source messages (only for the person who started it)",
  },
  {
    method: "POST",
    path: "/api/ai/rules/suggest/feedback",
    description:
      "Suggest rules: record how many suggestions were accepted and dismissed (counts only)",
  },
  {
    method: "POST",
    path: "/api/ai/posture/check",
    description:
      "Check AI tool posture now (only while the owner shares it; at most once per 5 minutes)",
  },

  // Instruction Files
  {
    method: "GET",
    path: "/api/ai/instructions",
    description:
      "Read instruction files and managed manifest state for a working directory",
  },
  {
    method: "POST",
    path: "/api/ai/instructions",
    description:
      "Write or update a single instruction file with path containment and manifest conflict protection",
  },
  {
    method: "POST",
    path: "/api/ai/instructions/sync",
    description:
      "Sync instruction files using a safe KV manifest (only updates/prunes VibeControls-managed files)",
  },
  {
    method: "POST",
    path: "/api/ai/instructions/delete",
    description: "Delete a VibeControls-managed instruction file",
  },

  // Bake-offs (BOFF-23751)
  {
    method: "GET",
    path: "/api/ai/bakeoffs/limits",
    description:
      "Bake-off bounds (2 or 3 entrants, cost cap, time limit) and the agent's free lanes",
  },
  {
    method: "POST",
    path: "/api/ai/bakeoffs/estimate",
    description:
      "Expected cost per entrant and in total: median of recent sessions of the same harness and model on this agent (null means no estimate)",
    body: {
      entrants: {
        type: "array",
        required: true,
        description: "[{ harness, model? }], at most 3",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/bakeoffs",
    description: "Bake-offs on this agent, newest first",
    parameters: {
      vibeId: { type: "string", required: false, description: "Vibe filter" },
      limit: { type: "number", required: false, description: "Max results" },
      offset: {
        type: "number",
        required: false,
        description: "Pagination offset",
      },
    },
  },
  {
    method: "GET",
    path: "/api/ai/bakeoffs/:id",
    description:
      "One bake-off: per entrant status, reason, changed files, lines, proof checks, duration, tokens and estimated cost",
  },
  {
    method: "POST",
    path: "/api/ai/bakeoffs",
    description:
      "Start a bake-off: one lane and session per entrant from the same base commit, the same prompt to each",
    body: {
      prompt: { type: "string", required: true, description: "The task" },
      repoPath: {
        type: "string",
        required: true,
        description: "Repository folder on the agent",
      },
      baseRef: {
        type: "string",
        required: false,
        description: "Base branch (default: current branch)",
      },
      costCapUsd: {
        type: "number",
        required: true,
        description: "Cost cap per entrant in USD",
      },
      timeLimitMinutes: {
        type: "number",
        required: true,
        description: "Time limit per entrant in minutes",
      },
      entrants: {
        type: "array",
        required: true,
        description: "2 or 3 of { harness, model?, mode?, permissionMode? }",
      },
    },
  },
  {
    method: "POST",
    path: "/api/ai/bakeoffs/:id/cancel",
    description: "Cancel all: stop every running entrant (lanes are kept)",
  },
  {
    method: "POST",
    path: "/api/ai/bakeoffs/:id/entrants/:entrantId/stop",
    description: "Stop one entrant; the others keep running",
  },
  {
    method: "POST",
    path: "/api/ai/bakeoffs/:id/winner",
    description:
      "Keep the winner's lane and branch and finish the other lanes (branches kept). Answers BAKEOFF_CONFIRM_NEEDED with confirmation codes when uncommitted work would be discarded",
    body: {
      entrantId: { type: "string", required: true, description: "Winner" },
      confirm: {
        type: "object",
        required: false,
        description: "Lane id to confirmation code",
      },
    },
  },
];

export function createApiDescriptorRoutes() {
  return new Elysia()
    .get("/descriptor", () => {
      return {
        name: "VibeControls AI Plugin API",
        version: "3.0.0",
        baseUrl: "/api/ai",
        endpoints: AI_ENDPOINTS,
      };
    })

    .post(
      "/descriptor/curl",
      ({ body }) => {
        const { method, path, baseUrl, headers, body: reqBody } = body;
        const fullUrl = `${baseUrl || "http://localhost:3005"}${path}`;

        let curl = `curl -X ${method} '${fullUrl}'`;

        // Add headers
        const allHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          ...headers,
        };
        for (const [key, value] of Object.entries(allHeaders)) {
          curl += ` \\\n  -H '${key}: ${value}'`;
        }

        // Add body
        if (reqBody && ["POST", "PUT", "PATCH"].includes(method)) {
          curl += ` \\\n  -d '${JSON.stringify(reqBody, null, 2)}'`;
        }

        return { curl };
      },
      {
        body: t.Object({
          method: t.String(),
          path: t.String(),
          baseUrl: t.Optional(t.String()),
          headers: t.Optional(t.Record(t.String(), t.String())),
          body: t.Optional(t.Any()),
        }),
      },
    );
}
