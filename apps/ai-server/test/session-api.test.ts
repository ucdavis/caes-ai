import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@tanstack/ai";
import { Writable } from "node:stream";
import * as protocol from "@ucdavis/caes-ai-protocol";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { InMemorySessionRepository } from "../src/persistence/session-repository.js";
import { trace } from "@opentelemetry/api";
import { tracing } from "@opentelemetry/sdk-node";
import { NoopOperationalStore } from "../src/persistence/operational-store.js";
import { OpenAIResponsesProvider } from "../src/providers/model-provider.js";

import {
  caesAiProtocolVersionHeader,
  currentProtocolVersion,
  chatStreamEventSchema,
} from "@ucdavis/caes-ai-protocol";

import { loadConfig } from "../src/config.js";
import { buildApp, type ServerConfig } from "../src/app.js";
import {
  scriptedModelProvider,
  throwingModelProvider,
} from "./helpers/scripted-model-provider.js";
import { stubServerEnvironment } from "./helpers/server-environment.js";
import { StaticApplicationRegistry } from "./helpers/static-application-registry.js";

const applicationKey = "application-secret-that-is-long-enough";

const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  publicBaseUrl: "http://localhost:4310",
  sessionTtlMs: 30 * 60 * 1_000,
  sessionSweepIntervalMs: 60_000,
  defaultModel: "test-model",
  allowedModels: ["test-model"],
  maximumReasoningEffort: "high",
  openAiApiKey: "unused-test-key",
  toolTimeoutMs: 5_000,
  maximumToolResponseBytes: 256 * 1_024,
  callbackIssuer: "http://localhost:4310",
  callbackTokenTtlMs: 60_000,
  providerRetryAttempts: 2,
  providerRetryBaseDelayMs: 0,
  databaseUrl: "postgresql://unused.test/caes-ai",
  allowInsecureCallbacks: true,
};

const applicationRegistry = new StaticApplicationRegistry([{
  id: "sample-app",
  apiKey: applicationKey,
  toolCallbackUrl: "http://sample-app.test/api/ai/tools/execute",
  allowedOrigins: ["http://localhost:5173"],
  allowedModels: ["test-model"],
  maximumReasoningEffort: "medium",
}, {
  id: "other-app",
  apiKey: "other-application-secret",
  toolCallbackUrl: "https://other-app.test/api/ai/tools/execute",
  allowedOrigins: ["https://other-app.test"],
  allowedModels: ["test-model"],
  maximumReasoningEffort: "medium",
}]);

const sessionRequest = {
  protocolVersion: currentProtocolVersion,
  userReference: "opaque-user",
  contextToken: "signed-context-token",
  instructions: "Use tools for current data.",
  modelPolicy: {
    requestedModel: null,
    defaultReasoningEffort: "low",
    maximumReasoningEffort: "medium",
    allowPerTurnOverride: true,
  },
  tools: [
    {
      name: "list_todos",
      description: "Read the current Todos.",
      execution: "server",
      risk: "read",
      needsApproval: false,
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string" },
          resultView: { type: "string", enum: ["list", "none"] },
        },
        additionalProperties: false,
      },
      dataSchema: {
        type: "object",
        properties: {
          items: { type: "array", items: { type: "object" } },
        },
        required: ["items"],
        additionalProperties: false,
      },
    },
  ],
};

describe("session API", () => {
  const apps: Array<ReturnType<typeof buildApp>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
    vi.restoreAllMocks();
  });

  it.each([
    ["ECONNRESET", Object.assign(new Error("PRIVATE_CAUSE_MARKER"), { code: "ECONNRESET" })],
    ["POOL_CHECKOUT_TIMEOUT", new Error("timeout exceeded when trying to connect")],
    ["ETIMEDOUT", new Error("Connection terminated due to connection timeout")],
    ["ERR_TLS_CERT_ALTNAME_INVALID", Object.assign(new Error("PRIVATE_CERTIFICATE"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })],
    ["CERT_HAS_EXPIRED", Object.assign(new Error("PRIVATE_CERTIFICATE"), { code: "CERT_HAS_EXPIRED" })],
  ] as const)("logs the safe database code %s without exposing parameters", async (databaseCode, cause) => {
    const logs: string[] = [];
    const repository = new InMemorySessionRepository();
    vi.spyOn(repository, "insert").mockRejectedValue(new DrizzleQueryError(
      "insert into sessions values ($1, $2)", ["PRIVATE_CONTEXT_MARKER", "PRIVATE_INSTRUCTION_MARKER"], cause,
    ));
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider,
      sessionRepository: repository,
      logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
    });
    apps.push(app);
    const response = await app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `ApiKey ${applicationKey}`, "x-caes-ai-request-id": "known-session-request" }, payload: sessionRequest });
    expect(response.statusCode).toBe(500);
    expect(response.headers[caesAiProtocolVersionHeader]).toBe("1");
    expect(response.json()).toEqual({ protocolVersion: 1, error: { code: "internal_error", message: "The service is temporarily unavailable.", retryable: true } });
    const entries = logs.join("").trim().split("\n").map(line => JSON.parse(line));
    expect(entries).toContainEqual(expect.objectContaining({
      reqId: "known-session-request", operation: "sessions.insert", databaseCode,
    }));
    expect(response.body + logs.join("")).not.toMatch(/PRIVATE_|insert into|signed-context-token/);
    expect(logs.join("")).not.toContain(applicationKey);
  });

  it.each([
    ["authenticate", "application_registry_unavailable"],
    ["isOriginAllowed", "origin_policy_unavailable"],
    ["isApplicationEnabled", "application_registry_unavailable"],
  ] as const)("joins %s failures to Fastify's request log", async (method, publicCode) => {
    const logs: string[] = [];
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider,
      logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
    });
    apps.push(app);
    const created = await openSession(app, []);
    expect(created.statusCode).toBe(201);
    const session = created.json<protocol.SessionCreationResponse>();
    // An unrecognized driver code must never copy arbitrary text to the log.
    vi.spyOn(applicationRegistry, method).mockRejectedValueOnce(
      Object.assign(new Error("PRIVATE_DETAIL"), { code: "PRIVATE_CODE" }),
    );
    const response = method === "isApplicationEnabled" ? await continueChat(app, session, {}) :
      await app.inject({ method: "POST", url: "/v1/sessions", payload: sessionRequest,
        headers: { authorization: `ApiKey ${applicationKey}`, origin: "http://localhost:5173" } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ code: publicCode, retryable: true });
    const entries = logs.join("").trim().split("\n").map(line => JSON.parse(line));
    const completed = entries.find(entry => entry.res?.statusCode === 503);
    expect(completed?.reqId).toEqual(expect.any(String));
    expect(entries).toContainEqual(expect.objectContaining({
      reqId: completed.reqId, operation: `applications.${method}`, databaseCode: "unknown",
    }));
    for (const marker of ["PRIVATE_", applicationKey, session.accessToken, sessionRequest.contextToken]) {
      expect(response.body + logs.join("")).not.toContain(marker);
    }
  });

  it("keeps full provider exceptions in OTEL while sanitizing the browser and console", async () => {
    const exporter = new tracing.InMemorySpanExporter();
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const app = buildApp({ config, applicationRegistry,
      modelProvider: { ...throwingModelProvider, middleware: (context) => new OpenAIResponsesProvider(config).middleware(context) },
    });
    apps.push(app);
    try {
      const created = await app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `ApiKey ${applicationKey}` }, payload: sessionRequest });
      const session = created.json();
      const response = await app.inject({ method: "POST", url: `/v1/sessions/${session.sessionId}/chat`, headers: { authorization: `Bearer ${session.accessToken}`, [caesAiProtocolVersionHeader]: "1" },
        payload: { protocolVersion: 1, threadId: "thread-error", runId: "run-error", messages: [{ id: "message", role: "user", content: "SYNTHETIC_PROMPT_MARKER" }], tools: [], context: [] },
      });
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(JSON.stringify(spans.map((span) => span.events))).toContain("Sensitive upstream failure details");
      expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("SYNTHETIC_PROMPT_MARKER");
      expect(response.body).not.toContain("Sensitive upstream failure details");
      expect(JSON.stringify([consoleError.mock.calls, consoleInfo.mock.calls])).not.toContain("Sensitive upstream failure details");
      for (const line of response.body.split("\n").filter((value) => value.startsWith("data: "))) {
        expect(chatStreamEventSchema.safeParse(JSON.parse(line.slice(6))).success).toBe(true);
      }
    } finally {
      consoleError.mockRestore(); consoleInfo.mockRestore();
      trace.disable(); await provider.shutdown();
    }
  });

  it.each(["unknown metadata", "conflicting names", "provider failure", "error followed by finish"] as const)(
    "records safe diagnostics for %s through the chat API", async (failure) => {
      const logs: string[] = [];
      const store = new NoopOperationalStore();
      const finishRun = vi.spyOn(store, "finishRun");
      const callback = vi.fn<typeof fetch>();
      const original = scriptedModelProvider.createAdapter("test-model");
      const app = buildApp({ config, applicationRegistry, operationalStore: store,
        fetchImplementation: callback,
        logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
        modelProvider: { ...scriptedModelProvider,
          // Inject both events in middleware because the runtime stops reading the adapter on RUN_ERROR.
          middleware: () => failure === "error followed by finish" ? [{
            onChunk: (_, chunk) => chunk.type === EventType.RUN_STARTED ? [
              chunk,
              { type: EventType.RUN_ERROR, code: "PRIVATE_CODE", message: "PRIVATE_PROVIDER_MARKER" },
              { type: EventType.RUN_FINISHED, runId: chunk.runId, threadId: chunk.threadId },
            ] : chunk,
          }] : [],
          createAdapter: () => ({ ...original,
            async *chatStream(options) {
              if (failure === "provider failure") throw new Error("PRIVATE_PROVIDER_MARKER");
              for await (const event of original.chatStream(options)) {
                if (failure === "unknown metadata" && event.type === "TOOL_CALL_START") {
                  yield { ...event, metadata: { PRIVATE_KEY_MARKER: "PRIVATE_VALUE_MARKER" } };
                } else if (failure === "conflicting names" && event.type === "TOOL_CALL_END") {
                  yield { ...event, toolName: "list_todos", toolCallName: "private_name_marker" };
                } else yield event;
              }
            },
          }),
        },
      });
      apps.push(app);
      const created = await app.inject({ method: "POST", url: "/v1/sessions",
        headers: { authorization: `ApiKey ${applicationKey}` }, payload: sessionRequest });
      const session = created.json();
      const response = await app.inject({ method: "POST", url: `/v1/sessions/${session.sessionId}/chat`,
        headers: { authorization: `Bearer ${session.accessToken}`, [caesAiProtocolVersionHeader]: "1" },
        payload: { protocolVersion: 1, threadId: "diagnostic-thread", runId: "diagnostic-run",
          messages: [{ id: "message", role: "user", content: "PRIVATE_PROMPT_MARKER" }], tools: [], context: [] },
      });
      expect(response.statusCode).toBe(200);
      const events = response.body.split("\n").filter(line => line.startsWith("data: "))
        .map(line => chatStreamEventSchema.parse(JSON.parse(line.slice(6))));
      expect(events.filter(event => event.type === "RUN_ERROR")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: "RUN_ERROR", code: "provider_error", message: "I couldn't finish that response. Please try again.",
      });
      expect(callback).not.toHaveBeenCalled();
      const errorCode = failure === "provider failure" || failure === "error followed by finish" ? "provider_error" : "stream_protocol_error";
      expect(finishRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", errorCode }));
      const entries = logs.join("").trim().split("\n").map(line => JSON.parse(line));
      expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({ providerCode: errorCode,
        ...(errorCode === "provider_error" ? {} : {
          eventType: failure === "unknown metadata" ? "TOOL_CALL_START" : "TOOL_CALL_END",
          fieldPaths: failure === "unknown metadata" ? ["metadata.<unknown>"] : ["toolName", "toolCallName"],
        }),
      })]));
      expect(response.body + logs.join("")).not.toMatch(/PRIVATE_|private_name_marker|signed-context-token/);
      expect(logs.join("")).not.toContain(session.accessToken);
    },
  );

  it.each([
    ["{", 400],
    [JSON.stringify({ text: "x".repeat(2_100_000) }), 413],
  ])("versions parser failures", async (payload, status) => {
    const app = buildApp({ config, applicationRegistry });
    apps.push(app);
    const response = await app.inject({ method: "POST", url: "/v1/sessions", headers: { "content-type": "application/json" }, payload });
    expect(response.statusCode).toBe(status);
    expect(response.json().protocolVersion).toBe(1);
    expect(response.headers[caesAiProtocolVersionHeader]).toBe("1");
  });

  // Every turn resends the whole conversation, so this bounds the conversation rather than one message.
  it.each([
    ["accepts", 2_097_152, 200],
    ["rejects", 2_097_153, 413],
  ])("%s a chat request body of %i bytes", async (_outcome, bytes, status) => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });
    const session = created.json<{ sessionId: string; accessToken: string }>();
    const chatBody = (content: string) => JSON.stringify({
      protocolVersion: currentProtocolVersion,
      threadId: "thread-large",
      runId: "run-large",
      messages: [{ id: "user-large", role: "user", content }],
      tools: [],
      context: [],
      forwardedProps: {},
      state: {},
    });
    const payload = chatBody("x".repeat(bytes - Buffer.byteLength(chatBody(""))));

    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.sessionId}/chat`,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        "content-type": "application/json",
        [caesAiProtocolVersionHeader]: String(currentProtocolVersion),
      },
      payload,
    });

    expect(Buffer.byteLength(payload)).toBe(bytes);
    expect(response.statusCode).toBe(status);
  });

  it("rejects GitHub MCP when the server has no token", async () => {
    const app = buildApp({ config, applicationRegistry });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: { ...sessionRequest, mcpServers: ["github"] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("mcp_server_not_configured");
  });

  it("rejects an application tool that collides with a GitHub tool", async () => {
    const app = buildApp({ config: { ...config, githubMcpToken: "synthetic-github-token" }, applicationRegistry });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: {
        ...sessionRequest,
        mcpServers: ["github"],
        tools: [{ ...sessionRequest.tools[0], name: "github_search_code" }],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_tool_manifest");
  });

  it("allows that tool name when the session did not opt in", async () => {
    const app = buildApp({ config, applicationRegistry });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: { ...sessionRequest, tools: [{ ...sessionRequest.tools[0], name: "github_search_code" }] },
    });
    expect(response.statusCode).toBe(201);
  });

  it.each([
    [{ mcpServers: ["github"] }, ["github"]],
    [{}, []],
  ])("persists the MCP opt-in %j", async (fields, expected) => {
    const repository = new InMemorySessionRepository();
    const app = buildApp({
      config: { ...config, githubMcpToken: "synthetic-github-token" },
      applicationRegistry,
      sessionRepository: repository,
    });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: { ...sessionRequest, ...fields },
    });
    expect(response.statusCode).toBe(201);
    const { sessionId } = response.json<{ sessionId: string }>();
    expect((await repository.find(sessionId))?.mcpServers).toEqual(expected);
    expect(JSON.stringify(response.json())).not.toContain("synthetic-github-token");
  });

  it("versions denied origins and rejects invalid session IDs before database lookup", async () => {
    const repository = new InMemorySessionRepository();
    const lookup = vi.spyOn(repository, "find").mockRejectedValue(new Error("database unavailable"));
    const app = buildApp({ config, applicationRegistry, sessionRepository: repository });
    apps.push(app);
    const origin = await app.inject({ method: "POST", url: "/v1/sessions", headers: { origin: "https://unknown.invalid" }, payload: sessionRequest });
    expect(origin.statusCode).toBe(403);
    expect(origin.json().protocolVersion).toBe(1);
    const response = await app.inject({ method: "POST", url: "/v1/sessions/not-a-uuid/chat", headers: { authorization: "Bearer synthetic" }, payload: {} });
    expect(response.statusCode).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  function openSession(app: ReturnType<typeof buildApp>, tools: unknown[], key = applicationKey, headers: Record<string, string> = {}) {
    return app.inject({ method: "POST", url: "/v1/sessions",
      headers: { ...headers, authorization: `ApiKey ${key}` }, payload: { ...sessionRequest, tools } });
  }

  function continueChat(app: ReturnType<typeof buildApp>, session: protocol.SessionCreationResponse, data: unknown, headers: Record<string, string> = {}) {
    return app.inject({ method: "POST", url: `/v1/sessions/${session.sessionId}/chat`,
      headers: { ...headers, authorization: `Bearer ${session.accessToken}`, [caesAiProtocolVersionHeader]: "1" },
      payload: { protocolVersion: 1, threadId: "cache-thread", runId: "cache-run", tools: [], context: [],
        messages: [
          { id: "call", role: "assistant", toolCalls: [{ id: "tool-call", type: "function",
            function: { name: "list_todos", arguments: "{}" } }] },
          { id: "result", role: "tool", toolCallId: "tool-call", content: JSON.stringify(data) },
        ] },
    });
  }

  it.each(["CAES_AI_MAX_ACTIVE_SESSIONS", "CAES_AI_MAX_SESSIONS_PER_APPLICATION"])(
    "admits sessions while others remain valid with legacy %s set to one", async (legacyLimit) => {
      stubServerEnvironment();
      vi.stubEnv("OPENAI_DEFAULT_MODEL", config.defaultModel);
      vi.stubEnv("CAES_AI_ALLOW_INSECURE_CALLBACKS", "true");
      vi.stubEnv(legacyLimit, "1");
      let now = new Date("2026-09-01T12:00:00Z");
      const app = buildApp({ config: loadConfig(), now: () => now, applicationRegistry, modelProvider: scriptedModelProvider });
      apps.push(app);
      const first = await openSession(app, []);
      expect(first.statusCode).toBe(201);
      const opened = await Promise.all([applicationKey, "other-application-secret"].map(key => openSession(app, [], key)));
      expect(opened.map(response => response.statusCode)).toEqual([201, 201]);
      const sessions = [first, ...opened].map(response => response.json<protocol.SessionCreationResponse>());
      expect(new Set(sessions.map(session => session.sessionId)).size).toBe(3);
      for (const session of sessions) {
        expect((await continueChat(app, session, {})).statusCode).toBe(200);
      }
      now = new Date("2026-09-01T12:30:00Z");
      const firstSession = first.json<protocol.SessionCreationResponse>();
      expect(firstSession.expiresAt).toBe(now.toISOString());
      const expired = await continueChat(app, firstSession, {});
      expect(expired.statusCode).toBe(401);
      expect(expired.json().error.code).toBe("invalid_session_token");
    },
  );

  it("reuses independent input and output validators across sessions and turns within one application", async () => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const base = sessionRequest.tools[0]!;
    const $id = "https://schemas.test/reused";
    const tool = { ...base, execution: "client", inputSchema: { ...base.inputSchema, $id },
      dataSchema: { ...base.dataSchema, $id } };
    for (const key of [applicationKey, applicationKey, "other-application-secret"]) {
      const created = await openSession(app, [tool], key);
      expect(created.statusCode).toBe(201);
      const session = created.json<protocol.SessionCreationResponse>();
      expect((await continueChat(app, session, { items: [] })).statusCode).toBe(200);
      expect((await continueChat(app, session, {})).statusCode).toBe(400);
      expect(compile).toHaveBeenCalledTimes(key === applicationKey ? 2 : 4);
    }

    const changed = await openSession(app, [{ ...tool, dataSchema: { type: "object", $id } }]);
    expect(changed.statusCode).toBe(201);
    expect((await continueChat(app, changed.json(), {})).statusCode).toBe(200);
    expect(compile).toHaveBeenCalledTimes(6);
    const renamed = await openSession(app, [{ ...tool, description: "A different description." }]);
    expect(renamed.statusCode).toBe(201);
    expect(compile).toHaveBeenCalledTimes(8);
  });

  it.each(["inputSchema", "dataSchema"])("retries an invalid %s on each open", async (field) => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const invalid = [{ ...sessionRequest.tools[0], [field]: { type: "object", invalidKeyword: true } }];
    for (let attempt = 0; attempt < 2; attempt++) {
      const rejected = await openSession(app, invalid);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe("invalid_tool_manifest");
    }
    expect(compile.mock.calls.filter(([schema]) => schema.invalidKeyword === true)).toHaveLength(2);
  });

  it("keeps more than one full manifest warm with the default cache budget", async () => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const tools = Array.from({ length: 32 }, (_, i) => ({ ...sessionRequest.tools[0]!, name: `tool_${i}` }));
    for (const key of [applicationKey, "other-application-secret"]) {
      expect((await openSession(app, tools, key)).statusCode).toBe(201);
    }
    compile.mockClear();
    for (const key of [applicationKey, "other-application-secret"]) {
      expect((await openSession(app, tools, key)).statusCode).toBe(201);
    }
    expect(compile).not.toHaveBeenCalled();
  });

  it("compiles both schemas on open and chat when the cache budget is zero", async () => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const app = buildApp({
      config: { ...config, maximumCachedTools: 0 }, applicationRegistry, modelProvider: scriptedModelProvider,
    });
    apps.push(app);
    const tool = { ...sessionRequest.tools[0]!, execution: "client" };
    const bothSchemas = expect.arrayContaining([[tool.inputSchema], [tool.dataSchema]]);

    const created = await openSession(app, [tool]);
    expect(created.statusCode).toBe(201);
    expect(compile.mock.calls).toEqual(bothSchemas);
    compile.mockClear();

    const chat = await continueChat(app, created.json(), { items: [] });
    expect(chat.statusCode).toBe(200);
    expect(chat.body).toContain("RUN_FINISHED");
    expect(compile.mock.calls).toEqual(bothSchemas);
  });

  it("accepts a manifest larger than the cache without evicting a cached session", async () => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const app = buildApp({ config: { ...config, maximumCachedTools: 1 }, applicationRegistry,
      modelProvider: scriptedModelProvider });
    apps.push(app);
    const tool = { ...sessionRequest.tools[0]!, execution: "client" };
    const cached = await openSession(app, [tool]);
    expect(cached.statusCode).toBe(201);
    const oversized = await openSession(app, [tool, { ...tool, name: "other_tool" }]);
    expect(oversized.statusCode).toBe(201);
    compile.mockClear();
    expect((await continueChat(app, cached.json(), { items: [] })).statusCode).toBe(200);
    expect(compile).not.toHaveBeenCalled();
    expect((await continueChat(app, oversized.json(), { items: [] })).statusCode).toBe(200);
    expect(compile).toHaveBeenCalledTimes(4);
  });

  it("refreshes only authorized manifests and logs the request that recompiles an evicted entry", async () => {
    const compile = vi.spyOn(protocol, "compileToolSchema");
    const logs: string[] = [];
    const app = buildApp({ config: { ...config, maximumCachedTools: 3 }, applicationRegistry, modelProvider: scriptedModelProvider,
      logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
    });
    apps.push(app);
    const tool = { ...sessionRequest.tools[0]!, execution: "client" };
    const first = await openSession(app, [tool]);
    expect(first.statusCode).toBe(201);
    const a = first.json<protocol.SessionCreationResponse>();
    const second = await openSession(app, [tool], "other-application-secret", { "x-caes-ai-request-id": "open-b" });
    expect(second.statusCode).toBe(201);
    const b = second.json<protocol.SessionCreationResponse>();
    const validData = { items: [] };

    async function denyAccessToB() {
      const enabled = vi.spyOn(applicationRegistry, "isApplicationEnabled").mockClear();
      expect((await continueChat(app, { ...b, accessToken: "wrong" }, validData)).statusCode).toBe(401);
      expect((await continueChat(app, b, validData, { origin: "http://localhost:5173" })).statusCode).toBe(403);
      expect(enabled).not.toHaveBeenCalled();
      enabled.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("PRIVATE_REGISTRY_DETAIL"));
      expect((await continueChat(app, b, validData)).statusCode).toBe(401);
      const unavailable = await continueChat(app, b, validData);
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json().error).toMatchObject({ code: "application_registry_unavailable", retryable: true });
      expect(unavailable.body + logs.join("")).not.toContain("PRIVATE_REGISTRY_DETAIL");
    }

    expect((await continueChat(app, a, validData)).statusCode).toBe(200);
    await denyAccessToB();
    const large = Array.from({ length: 2 }, (_, i) => ({ ...tool, name: `tool_${i}` }));
    expect((await openSession(app, large)).statusCode).toBe(201);
    compile.mockClear();
    await denyAccessToB();
    expect((await continueChat(app, a, validData)).statusCode).toBe(200);
    expect(compile).not.toHaveBeenCalled();
    expect((await continueChat(app, b, validData, { "x-caes-ai-request-id": "reload-b" })).statusCode).toBe(200);
    expect((await continueChat(app, b, {})).statusCode).toBe(400);
    expect(compile).toHaveBeenCalledTimes(2);

    const entries = logs.join("").trim().split("\n").map(line => JSON.parse(line));
    const compiled = entries.filter(entry => entry.msg === "Tool manifest compiled" && entry.applicationId === "other-app");
    expect(compiled).toEqual(["open-b", "reload-b"].map(reqId =>
      expect.objectContaining({ reqId, toolManifestHash: b.toolManifestHash })));
    for (const entry of compiled) {
      expect(JSON.stringify(entry)).not.toMatch(/list_todos|Read the current Todos|inputSchema|dataSchema/);
    }
  });

  it("publishes only public callback verification keys", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/.well-known/jwks.json" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
    expect(response.json()).toMatchObject({
      keys: [expect.objectContaining({ alg: "ES256", kty: "EC", use: "sig" })],
    });
    expect(response.json().keys[0].d).toBeUndefined();
  });

  it("reports readiness through the application registry", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/ready" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready" });
    vi.spyOn(applicationRegistry, "checkHealth").mockRejectedValueOnce(new Error("PRIVATE_DETAIL"));
    const unavailable = await app.inject({ method: "GET", url: "/ready" });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ status: "unavailable" });
  });

  it("creates a short-lived session for an authenticated application", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      protocolVersion: currentProtocolVersion,
      chatUrl: expect.stringMatching(/\/v1\/sessions\/.+\/chat$/),
      modelPolicy: {
        model: "test-model",
        defaultReasoningEffort: "low",
        maximumReasoningEffort: "medium",
        allowedReasoningEfforts: ["none", "minimal", "low", "medium"],
      },
      toolManifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      tools: sessionRequest.tools,
    });
    expect(response.json().accessToken).toHaveLength(43);
    expect(response.body).not.toContain(applicationKey);
    expect(response.body).not.toContain("callback-secret");
  });

  it.each(["low", "medium"])("advertises only the locked %s default and rejects explicit overrides", async (level) => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const created = await app.inject({
      method: "POST", url: "/v1/sessions", headers: { authorization: `ApiKey ${applicationKey}` },
      payload: { ...sessionRequest, modelPolicy: {
        ...sessionRequest.modelPolicy, defaultReasoningEffort: level, allowPerTurnOverride: false,
      } },
    });
    const session = created.json<protocol.SessionCreationResponse>();
    expect(session.modelPolicy.allowedReasoningEfforts).toEqual([level]);
    const rejected = await app.inject({
      method: "POST", url: new URL(session.chatUrl).pathname,
      headers: { authorization: `Bearer ${session.accessToken}`, "x-caes-ai-protocol-version": "1" },
      payload: { protocolVersion: 1, threadId: "thread", runId: "run",
        messages: [{ id: "first", role: "user", content: "Hello" }],
        tools: [], context: [], forwardedProps: { reasoningEffort: "medium" } },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe("reasoning_effort_not_allowed");
  });

  it("rejects an incorrect application key", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: "ApiKey definitely-wrong" },
      payload: sessionRequest,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      error: { code: "invalid_application_key" },
    });
  });

  it("rejects an unsupported protocol version with a stable error", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: { ...sessionRequest, protocolVersion: 2 },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      protocolVersion: currentProtocolVersion,
      error: { code: "unsupported_protocol_version" },
    });
  });

  it("rejects unsupported JSON Schema keywords", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const invalidRequest = {
      ...structuredClone(sessionRequest),
      tools: [{
        ...structuredClone(sessionRequest.tools[0]!),
        inputSchema: {
          type: "object",
          unknownCaesAiKeyword: true,
        },
      }],
    };

    const response = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: invalidRequest,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: "invalid_tool_manifest" },
    });
  });

  it("binds browser origins to the application that created the session", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });
    const session = created.json<{ sessionId: string; accessToken: string }>();

    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.sessionId}/chat`,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        [caesAiProtocolVersionHeader]: String(currentProtocolVersion),
        origin: "https://other-app.test",
      },
      payload: {
        protocolVersion: currentProtocolVersion,
        threadId: "thread-origin",
        runId: "run-origin",
        messages: [{ id: "user-origin", role: "user", content: "Hello" }],
        tools: [],
        context: [],
        forwardedProps: {},
        state: {},
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "origin_not_allowed" } });
  });

  it("rejects browser chat without the explicit version header and body field", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: scriptedModelProvider });
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });
    const session = created.json<{ sessionId: string; accessToken: string }>();

    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.sessionId}/chat`,
      headers: { authorization: `Bearer ${session.accessToken}` },
      payload: {
        threadId: "thread-unversioned",
        runId: "run-unversioned",
        messages: [],
        tools: [],
        context: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers[caesAiProtocolVersionHeader]).toBe("1");
    expect(response.json()).toMatchObject({
      protocolVersion: currentProtocolVersion,
      error: { code: "unsupported_protocol_version" },
    });
  });

  it.each([false, true])("streams a dynamically registered server tool through the application gateway (Responses metadata: %s)", async (includeResponsesMetadata) => {
    const gatewayRequests: unknown[] = [];
    const providerMessages: unknown[] = [];
    const adapter = scriptedModelProvider.createAdapter("test-model");
    const app = buildApp({
      config,
      applicationRegistry,
      modelProvider: {
        ...scriptedModelProvider,
        createAdapter: () => ({
          ...adapter,
          async *chatStream(options) {
            providerMessages.push(structuredClone(options.messages));
            for await (const event of adapter.chatStream(options)) {
              if (includeResponsesMetadata && event.type === "TOOL_CALL_START") {
                yield { ...event, metadata: { ...event.metadata, itemId: "fc_todo_1" } };
              } else if (includeResponsesMetadata && event.type === "TOOL_CALL_END") {
                yield { ...event, toolCallName: "list_todos", toolName: "list_todos" };
              } else {
                yield event;
              }
            }
          },
        }),
      },
      fetchImplementation: async (_input, init) => {
        gatewayRequests.push(JSON.parse(String(init?.body)));
        return Response.json({
          protocolVersion: currentProtocolVersion,
          ok: true,
          output: {
            data: { items: [{ id: "one", title: "Test the stream" }] },
            uiEffects: [],
          },
        });
      },
    });
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });
    const session = created.json<{ sessionId: string; accessToken: string }>();

    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.sessionId}/chat`,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        [caesAiProtocolVersionHeader]: String(currentProtocolVersion),
      },
      payload: {
        protocolVersion: currentProtocolVersion,
        threadId: "thread-1",
        runId: "run-1",
        messages: [{ id: "user-1", role: "user", content: "What are my Todos?" }],
        tools: [],
        context: [],
        forwardedProps: { reasoningEffort: "medium" },
        state: {},
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.headers[caesAiProtocolVersionHeader]).toBe("1");
    expect(response.body).not.toContain("RUN_ERROR");
    expect(response.body).toContain("TOOL_CALL_RESULT");
    expect(response.body).not.toContain("fc_todo_1");
    const assistantText = response.body
      .trim()
      .split("\n\n")
      .map((block) => JSON.parse(block.replace(/^data: /, "")) as {
        type: string;
        delta?: string;
      })
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => event.delta ?? "")
      .join("");
    expect(assistantText).toBe("I found 1 matching Todos.");
    for (const block of response.body.trim().split("\n\n")) {
      expect(chatStreamEventSchema.safeParse(JSON.parse(block.replace(/^data: /, ""))).success).toBe(true);
      expect(JSON.parse(block.replace(/^data: /, ""))).toMatchObject({
        metadata: {
          caesAi: { protocolVersion: currentProtocolVersion },
        },
      });
    }
    expect(gatewayRequests).toHaveLength(1);
    expect(gatewayRequests[0]).toMatchObject({
      sessionId: session.sessionId,
      toolName: "list_todos",
      toolManifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      contextToken: "signed-context-token",
      arguments: { status: "all", resultView: "list" },
    });
    if (includeResponsesMetadata) {
      expect(providerMessages.at(-1)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          toolCalls: expect.arrayContaining([
            expect.objectContaining({ metadata: expect.objectContaining({ itemId: "fc_todo_1" }) }),
          ]),
        }),
      ]));
    }
  });

  it("streams a versioned public error when the model provider throws", async () => {
    const app = buildApp({ config, applicationRegistry, modelProvider: throwingModelProvider });
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { authorization: `ApiKey ${applicationKey}` },
      payload: sessionRequest,
    });
    const session = created.json<{ sessionId: string; accessToken: string }>();

    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${session.sessionId}/chat`,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        [caesAiProtocolVersionHeader]: String(currentProtocolVersion),
      },
      payload: {
        protocolVersion: currentProtocolVersion,
        threadId: "thread-error",
        runId: "run-error",
        messages: [{ id: "user-error", role: "user", content: "Hello" }],
        tools: [],
        context: [],
        forwardedProps: {},
        state: {},
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers[caesAiProtocolVersionHeader]).toBe("1");
    const events = response.body
      .trim()
      .split("\n\n")
      .map((block) => JSON.parse(block.replace(/^data: /, "")) as {
        type: string;
        code?: string;
        message?: string;
        metadata?: { caesAi?: { protocolVersion?: number } };
      });
    expect(events.at(-1)).toMatchObject({
      type: "RUN_ERROR",
      code: "provider_error",
      message: "I couldn't finish that response. Please try again.",
      metadata: { caesAi: { protocolVersion: currentProtocolVersion } },
    });
    expect(response.body).not.toContain("Sensitive upstream failure details");
  });
});
