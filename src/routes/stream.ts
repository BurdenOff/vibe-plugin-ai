/**
 * AI Streaming REST API Routes
 *
 * SSE streaming endpoint for AI responses. Sends prompt to provider
 * and streams back chunks via Server-Sent Events.
 * Mounted at /api/ai/sessions by the plugin system (alongside session routes).
 */

import { Elysia, t } from "elysia";
import { CancelLog, recordIncompleteReply } from "../services/partial-reply.js";
import type { SessionDatabase } from "../db/sessions.js";
import type { LogDatabase } from "../db/logs.js";
import type { ProviderMode } from "../provider.js";
import {
  checkRemoteFullAutoGate,
  isValidPermissionMode,
  resolveProviderSupportedPermissionModes,
  type PermissionAwareProvider,
  type RemoteGateHostServices,
} from "./permission-guard.js";
import type { FileDatabase } from "../db/files.js";
import {
  resolveAttachmentContexts,
  sanitizeClientContexts,
} from "../services/attachments.js";
import {
  applySessionMcpSelection,
  providerSessionConfig,
} from "../services/session-mcp.js";
import {
  sessionAttentionFields,
  trackActivity,
  type ActivityReporter,
} from "../services/activity-events.js";

interface StreamChunk {
  type: string;
  content: string;
}

/**
 * The two shapes of `streamPrompt` the route accepts. Every released provider
 * plugin implements the plugin SDK's callback form, which resolves with the
 * full response and reports chunks through `onChunk`; the route used to call
 * only the older iterator form, so `POST /sessions/:id/stream` ended with
 * "iterable should have an iterator symbol" for every provider (BOFF-33913).
 */
export type ProviderStreamPrompt = (
  sessionId: string,
  prompt: string,
  contexts?: unknown[],
  onChunk?: (chunk: StreamChunk) => void,
) => AsyncIterable<StreamChunk> | Promise<unknown>;

function isAsyncIterable(value: unknown): value is AsyncIterable<StreamChunk> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === "function"
  );
}

/**
 * Run one provider stream in either shape, forwarding text chunks as they
 * arrive. Returns the full reply. `done` and `error` chunks are not
 * forwarded: the route sends its own `done` event, and a failed stream
 * rejects, which the route reports as one `error` event.
 */
export async function runProviderStream(
  streamPrompt: ProviderStreamPrompt,
  sessionId: string,
  prompt: string,
  contexts: unknown[] | undefined,
  forward: (chunk: StreamChunk) => void,
): Promise<string> {
  const { content } = await runProviderStreamWithResult(
    streamPrompt,
    sessionId,
    prompt,
    contexts,
    forward,
  );
  return content;
}

/**
 * Same as `runProviderStream`, but also hands back the provider's whole
 * answer (tokens, model, duration) when the callback form resolves with one.
 * Used by background chat turns (BOFF-36183), which save that answer in the
 * session log.
 */
export async function runProviderStreamWithResult(
  streamPrompt: ProviderStreamPrompt,
  sessionId: string,
  prompt: string,
  contexts: unknown[] | undefined,
  forward: (chunk: StreamChunk) => void,
): Promise<{ content: string; response: Record<string, unknown> }> {
  const collected: string[] = [];
  const onChunk = (chunk: StreamChunk) => {
    if (!chunk || chunk.type === "done" || chunk.type === "error") return;
    if (typeof chunk.content === "string" && chunk.type === "text") {
      collected.push(chunk.content);
    }
    forward(chunk);
  };
  const result = streamPrompt(sessionId, prompt, contexts, onChunk);
  if (isAsyncIterable(result)) {
    for await (const chunk of result) {
      if (chunk.type === "done" || chunk.type === "error") continue;
      collected.push(chunk.content);
      forward(chunk);
    }
    const content = collected.join("");
    return { content, response: { content } };
  }
  const response = await result;
  const answer =
    response !== null && typeof response === "object"
      ? (response as Record<string, unknown>)
      : {};
  const streamed = collected.join("");
  const content = streamed
    ? streamed
    : typeof answer.content === "string"
      ? answer.content
      : "";
  return { content, response: { ...answer, content } };
}

export interface StreamRouteDeps {
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  fileDb?: FileDatabase;
  getAIProvider: (agentType: string) => unknown | undefined;
  hostServices?: RemoteGateHostServices | null;
  /** Reports task.started / completed / failed to the workspace. */
  activity?: ActivityReporter;
  /** When sessions were asked to stop (BOFF-37032), shared with the cancel route. */
  cancelLog?: CancelLog;
}

export function createStreamRoutes(deps: StreamRouteDeps) {
  const { sessionDb, logDb, fileDb, getAIProvider, hostServices, activity } =
    deps;
  const cancelLog = deps.cancelLog ?? new CancelLog();

  return (
    new Elysia()
      // ── POST /sessions/:id/stream — Stream AI response via SSE ───────
      .post(
        "/sessions/:id/stream",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }
          if (session.status === "terminated") {
            set.status = 400;
            return { error: "Session is terminated" };
          }

          const provider = getAIProvider(session.agentType) as
            | (PermissionAwareProvider & {
                streamPrompt?: ProviderStreamPrompt;
                sendPrompt?: (
                  sessionId: string,
                  prompt: string,
                  contexts?: unknown[],
                ) => Promise<unknown>;
                createSession?: (
                  config: Record<string, unknown>,
                ) => Promise<unknown>;
              })
            | undefined;

          if (!provider) {
            set.status = 500;
            return { error: `Provider '${session.agentType}' not available` };
          }

          // Files attached to this message (BOFF-25851).
          const attachments = resolveAttachmentContexts(
            fileDb,
            params.id,
            body.attachmentIds,
          );
          if (!attachments.ok) {
            set.status = 400;
            return { error: attachments.error, missing: attachments.missing };
          }
          const messageContexts: unknown[] = [
            ...sanitizeClientContexts(body.contexts),
            ...attachments.contexts,
          ];

          // Enforce autonomy/permission-mode invariants on streaming path too (BOFF-25846).
          const storedPermissionMode = (
            session.config as Record<string, unknown> | undefined
          )?.["permissionMode"];
          if (isValidPermissionMode(storedPermissionMode)) {
            const rawMode = (
              session.config as Record<string, unknown> | undefined
            )?.["mode"];
            const execMode: ProviderMode =
              rawMode === "sdk" || rawMode === "cli"
                ? rawMode
                : (provider.getMode?.() ?? "cli");
            if (storedPermissionMode === "plan") {
              const supported = resolveProviderSupportedPermissionModes(
                provider,
                execMode,
              );
              if (!supported.includes("plan")) {
                set.status = 400;
                return {
                  error: `Provider '${session.agentType}' does not support permissionMode 'plan' in '${execMode}' mode`,
                  supportedPermissionModes: supported,
                };
              }
            }
            if (storedPermissionMode === "fullAuto") {
              const denied = await checkRemoteFullAutoGate(hostServices);
              if (denied) {
                hostServices?.audit?.emit?.("ai.permission.full_auto_denied", {
                  route: "POST /sessions/:id/stream",
                  sessionId: params.id,
                  agentType: session.agentType,
                });
                set.status = 403;
                return {
                  error: "Forbidden",
                  code: "REMOTE_FULL_AUTO_DENIED",
                  message: denied,
                };
              }
            }
          }

          sessionDb.update(params.id, { status: "processing" });

          // Log input
          logDb.append({
            sessionId: params.id,
            type: "input",
            content: body.prompt,
            tokenCount: body.prompt.length,
          });

          // MCP servers chosen for this session (BOFF-25852).
          const createConfig = providerSessionConfig(
            provider,
            session.config as Record<string, unknown> | undefined,
          );
          await applySessionMcpSelection(
            provider,
            params.id,
            session.config as Record<string, unknown> | undefined,
          );

          const finishActivity = trackActivity(activity, {
            agentType: session.agentType,
            sessionId: params.id,
            sessionName: session.name,
            origin: "stream",
            model: (session.config as Record<string, unknown> | undefined)
              ?.model as string | undefined,
            ...sessionAttentionFields(
              session.config as Record<string, unknown> | undefined,
            ),
          });

          // Helper: ensure provider session exists
          const ensureProviderSession = async () => {
            if (provider.createSession) {
              try {
                await provider.createSession({
                  ...createConfig,
                  name: session.name,
                  agentType: session.agentType,
                  providerConfig: {
                    ...((session.config?.providerConfig as Record<
                      string,
                      unknown
                    >) || {}),
                    sessionId: params.id,
                  },
                });
              } catch {
                // Already exists or creation failed — proceed anyway
              }
            }
          };

          // If provider supports streaming, use it
          if (provider.streamPrompt) {
            const streamPrompt = provider.streamPrompt.bind(provider);
            const sessionId = params.id;
            const prompt = body.prompt;
            const contexts = messageContexts;

            set.headers["content-type"] = "text/event-stream";
            set.headers["cache-control"] = "no-cache";
            set.headers["connection"] = "keep-alive";

            const startedAt = Date.now();
            const stream = new ReadableStream({
              async start(controller) {
                const encoder = new TextEncoder();

                const sendEvent = (event: string, data: unknown) => {
                  controller.enqueue(
                    encoder.encode(
                      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
                    ),
                  );
                };

                // Text already sent, saved if the reply does not finish.
                let written = "";
                try {
                  const forward = (chunk: StreamChunk) => {
                    if (chunk.type === "text") written += chunk.content;
                    sendEvent("chunk", {
                      type: chunk.type,
                      content: chunk.content,
                    });
                  };
                  let fullContent: string;
                  let forwarded = false;
                  const forwardOnce = (chunk: StreamChunk) => {
                    forwarded = true;
                    forward(chunk);
                  };
                  try {
                    fullContent = await runProviderStream(
                      streamPrompt,
                      sessionId,
                      prompt,
                      contexts,
                      forwardOnce,
                    );
                  } catch (firstErr) {
                    const errMsg =
                      firstErr instanceof Error ? firstErr.message : "";
                    // A provider that lost its in-memory session (agent
                    // restart) says "not found": recreate it and try once
                    // more, unless part of the reply was already sent.
                    if (
                      !forwarded &&
                      (errMsg.includes("not found") ||
                        errMsg.includes("Not found"))
                    ) {
                      await ensureProviderSession();
                      fullContent = await runProviderStream(
                        streamPrompt,
                        sessionId,
                        prompt,
                        contexts,
                        forward,
                      );
                    } else {
                      throw firstErr;
                    }
                  }

                  sessionDb.update(sessionId, { status: "active" });

                  logDb.append({
                    sessionId,
                    type: "output",
                    content: fullContent,
                  });

                  sendEvent("done", { content: fullContent });
                  finishActivity({ response: {} });
                } catch (err) {
                  finishActivity({ error: err });
                  const errorMessage =
                    err instanceof Error
                      ? err.message
                      : "Unknown streaming error";
                  // A reply that ended early keeps the text it had
                  // (BOFF-37032); one the user stopped is not a failure.
                  const cancelled = cancelLog.since(sessionId, startedAt);
                  recordIncompleteReply(logDb, {
                    sessionId,
                    text: written,
                    reason: cancelled ? "cancelled" : "error",
                  });
                  if (cancelled) {
                    sessionDb.update(sessionId, { status: "active" });
                  } else {
                    sessionDb.update(sessionId, { status: "error" });
                    logDb.append({
                      sessionId,
                      type: "error",
                      content: errorMessage,
                    });
                  }

                  sendEvent("error", { error: errorMessage });
                } finally {
                  controller.close();
                }
              },
            });

            return stream;
          }

          // Fallback to non-streaming sendPrompt
          if (provider.sendPrompt) {
            try {
              let response: unknown;
              try {
                response = await provider.sendPrompt(
                  params.id,
                  body.prompt,
                  messageContexts,
                );
              } catch (firstErr) {
                const errMsg =
                  firstErr instanceof Error ? firstErr.message : "";
                if (
                  errMsg.includes("not found") ||
                  errMsg.includes("Not found")
                ) {
                  await ensureProviderSession();
                  response = await provider.sendPrompt(
                    params.id,
                    body.prompt,
                    messageContexts,
                  );
                } else {
                  throw firstErr;
                }
              }

              sessionDb.update(params.id, { status: "active" });
              finishActivity({ response });

              const resp = response as Record<string, unknown>;
              const content =
                typeof resp.content === "string"
                  ? resp.content
                  : JSON.stringify(resp);

              logDb.append({
                sessionId: params.id,
                type: "output",
                content,
                tokenCount: (resp.outputTokens as number) || undefined,
                model: (resp.model as string) || undefined,
                durationMs: (resp.durationMs as number) || undefined,
              });

              set.headers["content-type"] = "text/event-stream";
              set.headers["cache-control"] = "no-cache";
              set.headers["connection"] = "keep-alive";

              const encoder = new TextEncoder();
              return new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    encoder.encode(
                      `event: chunk\ndata: ${JSON.stringify({ type: "text", content })}\n\n`,
                    ),
                  );
                  controller.enqueue(
                    encoder.encode(
                      `event: done\ndata: ${JSON.stringify({ content })}\n\n`,
                    ),
                  );
                  controller.close();
                },
              });
            } catch (err) {
              finishActivity({ error: err });
              sessionDb.update(params.id, { status: "error" });

              logDb.append({
                sessionId: params.id,
                type: "error",
                content: err instanceof Error ? err.message : "Unknown error",
              });

              set.status = 500;
              return {
                error:
                  err instanceof Error ? err.message : "Failed to send prompt",
              };
            }
          }

          const noMethodError = `Provider '${session.agentType}' has no sendPrompt or streamPrompt`;
          finishActivity({ error: new Error(noMethodError) });
          set.status = 500;
          return {
            error: noMethodError,
          };
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            prompt: t.String({ minLength: 1 }),
            contexts: t.Optional(t.Array(t.Unknown())),
            attachmentIds: t.Optional(
              t.Array(t.String({ minLength: 1, maxLength: 128 }), {
                maxItems: 20,
              }),
            ),
          }),
        },
      )
  );
}
