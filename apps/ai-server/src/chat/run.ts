import { randomUUID } from "node:crypto";

import { EventType, type StreamChunk } from "@tanstack/ai";
import type { FastifyBaseLogger } from "fastify";

import { databaseFailure } from "../database/diagnostics.js";
import type { OperationalStore, RunStarted } from "../persistence/operational-store.js";
import { normalizeTokenUsage, type NormalizedTokenUsage } from "../providers/model-provider.js";
import { ChatStreamProtocolError, publicRunError, toChatWireEvent } from "./wire-events.js";

export async function startChatRun(
  stream: AsyncIterable<StreamChunk>,
  details: Omit<RunStarted, "id" | "startedAt">,
  store: OperationalStore,
  log: FastifyBaseLogger,
  signal: AbortSignal,
): Promise<AsyncIterable<StreamChunk> | undefined> {
  const startedAt = performance.now();
  const id = randomUUID();
  const { applicationId, sessionId, clientRunId: runId, provider, transport, model, reasoningEffort } = details;
  const context = { applicationId, sessionId, runId, provider, transport, model };
  let usage: NormalizedTokenUsage | undefined;
  let outcome = "complete";
  let errorCode: string | undefined;

  try {
    await store.startRun({ ...details, id, startedAt: new Date() });
  } catch (error) {
    log.warn({ errorCode: "run_metadata_failed", ...databaseFailure("runs.start", error) }, "Chat run metadata could not be started");
  }

  async function finish() {
    if (signal.aborted) {
      outcome = "cancelled";
      errorCode = "run_cancelled";
    }
    const durationMs = Math.round(performance.now() - startedAt);
    log.info({ ...context, reasoningEffort, durationMs, usage, outcome }, "Chat run completed");
    try {
      await store.finishRun({
        id,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        durationMs,
        ...(usage ? { usage } : {}),
        completedAt: new Date(),
      });
    } catch (error) {
      log.warn({ errorCode: "run_metadata_failed", ...databaseFailure("runs.finish", error) }, "Chat run metadata could not be persisted");
    }
  }

  async function* observe(): AsyncIterable<StreamChunk> {
    try {
      for await (const raw of stream) {
        if (signal.aborted) return;
        const chunk = toChatWireEvent(raw);
        if (!chunk) continue;
        if (chunk.type === EventType.RUN_ERROR) {
          outcome = "error";
          errorCode = "provider_error";
          log.warn({ ...context, providerCode: errorCode }, "Chat provider run failed");
          yield chunk;
          return;
        }
        if (chunk.type === EventType.RUN_FINISHED) {
          usage = normalizeTokenUsage(chunk.usage);
          outcome = chunk.outcome?.type ?? "complete";
        }
        yield chunk;
      }
    } catch (error) {
      if (signal.aborted) return;
      outcome = "error";
      const protocolFailure = error instanceof ChatStreamProtocolError;
      errorCode = protocolFailure ? "stream_protocol_error" : "provider_error";
      log.warn({
        ...context,
        providerCode: errorCode,
        ...(protocolFailure ? { eventType: error.eventType, fieldPaths: error.fieldPaths } : {}),
      }, protocolFailure ? "Chat stream contract failed" : "Chat provider stream failed");
      yield publicRunError();
    } finally {
      await finish();
    }
  }

  // A disconnect during startRun means the lazy iterator will never enter its finally block.
  if (signal.aborted) {
    await finish();
    return undefined;
  }
  return observe();
}
