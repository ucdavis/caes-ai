import { createServer, type Server } from "node:http";

import { chatStreamEventSchema, type ChatRequestEnvelope } from "@ucdavis/caes-ai-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp, type ServerConfig } from "../src/app.js";
import type { OperationalStore } from "../src/persistence/operational-store.js";
import { OpenAIResponsesProvider } from "../src/providers/model-provider.js";
import { StaticApplicationRegistry } from "./helpers/static-application-registry.js";

const config: ServerConfig = {
  host: "127.0.0.1", port: 0, publicBaseUrl: "http://localhost:4310",
  sessionTtlMs: 60_000, sessionSweepIntervalMs: 60_000,
  maximumActiveSessions: 100, maximumSessionsPerApplication: 10,
  defaultModel: "test-model", allowedModels: ["test-model"], maximumReasoningEffort: "medium",
  openAiApiKey: "unused-test-key", toolTimeoutMs: 1_000, maximumToolResponseBytes: 2_048,
  callbackIssuer: "http://caes-ai.test", callbackTokenTtlMs: 60_000,
  providerRetryAttempts: 1, providerRetryBaseDelayMs: 0,
  databaseUrl: "postgresql://unused.test/caes-ai", allowInsecureCallbacks: true,
};
const applicationKey = "synthetic-reasoning-test-key";
const encryptedReasoning = "synthetic-encrypted-reasoning";
const toolResult = JSON.stringify({ protocolVersion: 1, ok: true, output: { data: {}, uiEffects: [] } });
const apps: ReturnType<typeof buildApp>[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

type InputItem = Record<string, unknown>;

function sse(events: Record<string, unknown>[]): string {
  return events.map((event, index) =>
    `event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join("");
}

const reasoningItem = { type: "reasoning", id: "rs_test", summary: [], encrypted_content: encryptedReasoning };
const functionCall = { type: "function_call", id: "fc_test", call_id: "call_test", name: "work", arguments: "{}", status: "completed" };
const response = (output: unknown[], status = "completed") =>
  ({ id: "resp_test", object: "response", model: "test-model", status, output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });

const toolCallTurn = sse([
  { type: "response.created", response: response([], "in_progress") },
  { type: "response.output_item.added", output_index: 0, item: { ...reasoningItem, encrypted_content: undefined } },
  { type: "response.output_item.done", output_index: 0, item: reasoningItem },
  { type: "response.output_item.added", output_index: 1, item: { ...functionCall, arguments: "", status: "in_progress" } },
  { type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_test", arguments: "{}" },
  { type: "response.output_item.done", output_index: 1, item: functionCall },
  { type: "response.completed", response: response([reasoningItem, functionCall]) },
]);

const answerTurn = sse([
  { type: "response.created", response: response([], "in_progress") },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_test", delta: "Done." },
  { type: "response.completed", response: response([{ type: "message", id: "msg_test", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] }]) },
]);

// OpenAI rejects a function_call that names its item id without the reasoning item it followed.
function missingReasoning(input: InputItem[]): string | undefined {
  const callIndex = input.findIndex((item) => item.type === "function_call" && item.id === "fc_test");
  if (callIndex < 0) return undefined;
  const replayed = input.slice(0, callIndex).some((item) => item.type === "reasoning" && item.id === "rs_test");
  return replayed ? undefined
    : "Item 'fc_test' of type 'function_call' was provided without its required 'reasoning' item: 'rs_test'.";
}

async function fakeResponsesApi(requests: InputItem[][]): Promise<string> {
  const server = createServer((request, reply) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const input = (JSON.parse(body) as { input: InputItem[] }).input;
      requests.push(input);
      const rejection = missingReasoning(input);
      if (rejection) {
        reply.writeHead(400, { "content-type": "application/json" });
        reply.end(JSON.stringify({ error: { message: rejection, type: "invalid_request_error", param: "input", code: null } }));
        return;
      }
      reply.writeHead(200, { "content-type": "text/event-stream" });
      reply.end(input.some((item) => item.type === "function_call_output") ? answerTurn : toolCallTurn);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
  return `http://127.0.0.1:${address.port}/v1`;
}

async function chatWithLowReasoning(): Promise<string> {
  const store = {
    startRun: vi.fn<OperationalStore["startRun"]>(async () => {}),
    finishRun: vi.fn<OperationalStore["finishRun"]>(async () => {}),
    recordToolCall: vi.fn<OperationalStore["recordToolCall"]>(async () => {}),
  };
  const app = buildApp({
    config,
    applicationRegistry: new StaticApplicationRegistry([{
      id: "sample", apiKey: applicationKey, toolCallbackUrl: "http://callback.test/tools", allowedOrigins: [],
      allowedModels: ["test-model"], maximumReasoningEffort: "medium",
    }]),
    modelProvider: new OpenAIResponsesProvider(config),
    operationalStore: store,
    fetchImplementation: async () => new Response(toolResult),
  });
  apps.push(app);
  const created = await app.inject({
    method: "POST", url: "/v1/sessions", headers: { authorization: `ApiKey ${applicationKey}` },
    payload: {
      protocolVersion: 1, userReference: "user", contextToken: "synthetic-context-token",
      instructions: "Use tools.",
      modelPolicy: { requestedModel: null, defaultReasoningEffort: "low", maximumReasoningEffort: "medium", allowPerTurnOverride: true },
      tools: [{ name: "work", description: "Perform the test operation.", execution: "server", risk: "read",
        needsApproval: false, inputSchema: { type: "object" }, dataSchema: { type: "object" } }],
    },
  });
  expect(created.statusCode).toBe(201);
  const session = created.json();
  const body: ChatRequestEnvelope = {
    protocolVersion: 1, runId: "run-work", threadId: "thread-work", tools: [], context: [],
    messages: [{ id: "message-user", role: "user", content: "Perform the operation." }],
  };
  const chat = await app.inject({
    method: "POST", url: `/v1/sessions/${session.sessionId}/chat`,
    headers: { authorization: `Bearer ${session.accessToken}`, "x-caes-ai-protocol-version": "1" },
    payload: body,
  });
  expect(chat.statusCode).toBe(200);
  return chat.body;
}

function wireEvents(stream: string) {
  return stream.split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => chatStreamEventSchema.parse(JSON.parse(line.slice(6))));
}

describe("OpenAI Responses tool follow-up with reasoning", () => {
  it("replays the reasoning item before the tool call it preceded", async () => {
    const requests: InputItem[][] = [];
    vi.stubEnv("OPENAI_BASE_URL", await fakeResponsesApi(requests));

    const stream = await chatWithLowReasoning();

    expect(requests).toHaveLength(2);
    const followUp = requests[1]!.map((item) => `${String(item.type)}:${String(item.id ?? "")}`);
    expect(followUp.indexOf("reasoning:rs_test")).toBeGreaterThanOrEqual(0);
    expect(followUp.indexOf("reasoning:rs_test")).toBeLessThan(followUp.indexOf("function_call:fc_test"));
    const events = wireEvents(stream).map((event) => event.type);
    expect(events).not.toContain("RUN_ERROR");
    expect(events.at(-1)).toBe("RUN_FINISHED");
    expect(stream).toContain("Done.");
  });

  it("keeps encrypted reasoning out of the browser stream", async () => {
    vi.stubEnv("OPENAI_BASE_URL", await fakeResponsesApi([]));

    const stream = await chatWithLowReasoning();

    expect(stream).toContain("Done.");
    expect(stream).not.toContain(encryptedReasoning);
  });
});
