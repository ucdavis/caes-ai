import { randomBytes, randomUUID } from "node:crypto";

import { Writable } from "node:stream";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";
import { StaticApplicationRegistry } from "./helpers/static-application-registry.js";
import { ApplicationAdminService } from "../src/applications/admin.js";
import { bootstrapApplication } from "../scripts/dev/application-bootstrap.js";
import { PostgresApplicationRegistry } from "../src/applications/registry.js";
import {
  closeDatabase,
  createDatabase,
  migrateDatabase,
} from "../src/database/client.js";
import { applicationApiKeys, applications } from "../src/database/schema.js";
import {
  assistantRuns,
  assistantSessions,
  assistantToolCalls,
} from "../src/database/schema.js";
import {
  PostgresSessionRepository,
} from "../src/persistence/session-repository.js";
import { PostgresOperationalStore } from "../src/persistence/operational-store.js";
import { startLocalMcpServer } from "./helpers/local-mcp-server.js";
import { scriptedModelProvider } from "./helpers/scripted-model-provider.js";
import type { ServerConfig } from "../src/config.js";
import { caesAiProtocolVersionHeader, currentProtocolVersion, type SessionCreationResponse } from "@ucdavis/caes-ai-protocol";

const databaseUrl = process.env.CAES_AI_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("Set CAES_AI_TEST_DATABASE_URL to an isolated test database. See README.md verification instructions.");
}
const database = createDatabase(databaseUrl);
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  publicBaseUrl: "https://caes-ai.test",
  sessionTtlMs: 60_000,
  sessionSweepIntervalMs: 60_000,
  maximumActiveSessions: 100,
  maximumSessionsPerApplication: 10,
  defaultModel: "test-model",
  modelProfiles: { default: "test-model" },
  allowedModels: ["test-model"],
  maximumReasoningEffort: "high",
  openAiApiKey: "unused",
  toolTimeoutMs: 5_000,
  maximumToolResponseBytes: 256 * 1_024,
  callbackIssuer: "https://caes-ai.test",
  callbackTokenTtlMs: 60_000,
  providerRetryAttempts: 2,
  providerRetryBaseDelayMs: 0,
  databaseUrl,
  githubMcpToken: "synthetic-github-token",
};
const createdApplicationIds: string[] = [];

function uniqueApplicationId(): string {
  return `test-${randomBytes(6).toString("hex")}`;
}

describe("PostgreSQL application registry", () => {
  beforeAll(async () => migrateDatabase(database), 30_000);

  afterAll(async () => {
    for (const id of createdApplicationIds) {
      await database.db.delete(assistantToolCalls)
        .where(eq(assistantToolCalls.applicationId, id));
      await database.db.delete(assistantRuns)
        .where(eq(assistantRuns.applicationId, id));
      await database.db.delete(assistantSessions)
        .where(eq(assistantSessions.applicationId, id));
      await database.db.delete(applications).where(eq(applications.id, id));
    }
    await closeDatabase(database);
  });

  it("persists an application and stores only its API-key hash", async () => {
    const id = uniqueApplicationId();
    createdApplicationIds.push(id);
    const admin = new ApplicationAdminService(database);
    const created = await admin.create({
      id,
      displayName: "Database test",
      toolCallbackUrl: "https://example.test/ai/tools",
      allowedOrigins: ["https://example.test"],
      allowedModels: ["test-model"],
      maximumReasoningEffort: "medium",
    });

    const [stored] = await database.db
      .select()
      .from(applicationApiKeys)
      .where(eq(applicationApiKeys.keyId, created.keyId));
    const registry = new PostgresApplicationRegistry(database);
    const authenticated = await registry.authenticate(created.apiKey);
    const [usedKey] = await database.db
      .select({ lastUsedAt: applicationApiKeys.lastUsedAt })
      .from(applicationApiKeys)
      .where(eq(applicationApiKeys.keyId, created.keyId));

    expect(created.apiKey).toMatch(/^caesai_app_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(stored?.keyHash).toBeInstanceOf(Buffer);
    expect(stored?.keyHash.toString("utf8")).not.toContain(created.apiKey);
    expect(usedKey?.lastUsedAt).toBeInstanceOf(Date);
    expect(authenticated).toMatchObject({
      id,
      toolCallbackUrl: "https://example.test/ai/tools",
      allowedOrigins: ["https://example.test"],
      allowedModels: ["test-model"],
      maximumReasoningEffort: "medium",
    });
    expect(await registry.isOriginAllowed("https://example.test")).toBe(true);
    await expect(registry.checkHealth()).resolves.toBeUndefined();

    await admin.update(id, {
      toolCallbackUrl: "https://example.test/v2/ai/tools",
      allowedOrigins: ["https://updated.example.test"],
      allowedModels: ["test-model", "second-model"],
    });
    expect(await registry.authenticate(created.apiKey)).toMatchObject({
      toolCallbackUrl: "https://example.test/v2/ai/tools",
      allowedModels: ["test-model", "second-model"],
    });
    expect(await registry.isOriginAllowed("https://example.test")).toBe(false);
    expect(await registry.isOriginAllowed("https://updated.example.test")).toBe(true);
  });

  it("supports overlap rotation, revocation, and application disablement", async () => {
    const id = uniqueApplicationId();
    createdApplicationIds.push(id);
    const admin = new ApplicationAdminService(database);
    const original = await admin.create({
      id,
      displayName: "Rotation test",
      toolCallbackUrl: "https://rotation.test/ai/tools",
      allowedOrigins: ["https://rotation.test"],
      allowedModels: ["test-model"],
      maximumReasoningEffort: "low",
    });
    const rotated = await admin.rotateKey(id, "replacement");
    const registry = new PostgresApplicationRegistry(database);

    expect((await registry.authenticate(original.apiKey))?.id).toBe(id);
    expect((await registry.authenticate(rotated.apiKey))?.id).toBe(id);

    await admin.revokeKey(id, original.keyId);
    expect(await registry.authenticate(original.apiKey)).toBeUndefined();
    expect((await registry.authenticate(rotated.apiKey))?.id).toBe(id);

    await admin.setEnabled(id, false);
    expect(await registry.authenticate(rotated.apiKey)).toBeUndefined();
    expect(await registry.isOriginAllowed("https://rotation.test")).toBe(false);
    expect(await registry.isApplicationEnabled(id)).toBe(false);

    await admin.setEnabled(id, true);
    expect((await registry.authenticate(rotated.apiKey))?.id).toBe(id);
    expect(await registry.isApplicationEnabled(id)).toBe(true);
  });

  it("refuses to reassign a bootstrap key ID to another credential", async () => {
    const firstId = uniqueApplicationId();
    const secondId = uniqueApplicationId();
    createdApplicationIds.push(firstId, secondId);
    const keyId = randomBytes(8).toString("hex");
    const firstKey = `caesai_app_${keyId}_${"A".repeat(43)}`;
    const conflictingKey = `caesai_app_${keyId}_${"B".repeat(43)}`;
    const application = {
      displayName: "Bootstrap collision test",
      toolCallbackUrl: "https://bootstrap.test/ai/tools",
      allowedOrigins: ["https://bootstrap.test"],
      allowedModels: ["test-model"],
      maximumReasoningEffort: "low" as const,
    };

    await bootstrapApplication(database, { id: firstId, ...application }, firstKey);
    await expect(bootstrapApplication(
      database,
      { id: secondId, ...application },
      conflictingKey,
    ))
      .rejects.toThrow(`Application key ID ${keyId} is already in use.`);

    const registry = new PostgresApplicationRegistry(database);
    expect((await registry.authenticate(firstKey))?.id).toBe(firstId);
    expect(await registry.authenticate(conflictingKey)).toBeUndefined();
    expect(await registry.isApplicationEnabled(secondId)).toBe(false);
  });

  it("correlates a PostgreSQL insert failure to its request without exposing query parameters", async () => {
    // The static registry accepts the key, but the isolated database has no matching parent row.
    const registry = new StaticApplicationRegistry([{ id: uniqueApplicationId(), apiKey: "PRIVATE_API_KEY",
      toolCallbackUrl: "https://app.test/tools", allowedOrigins: [], allowedModels: ["test-model"],
      maximumReasoningEffort: "medium" }]);
    const logs: string[] = [];
    const app = buildApp({ config, applicationRegistry: registry, modelProvider: scriptedModelProvider,
      sessionRepository: new PostgresSessionRepository(database),
      logger: { stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } }) },
    });
    try {
      const response = await app.inject({ method: "POST", url: "/v1/sessions",
        headers: { authorization: "ApiKey PRIVATE_API_KEY", "x-caes-ai-request-id": "db-check-01" },
        payload: { protocolVersion: 1, userReference: "PRIVATE_USER", contextToken: "PRIVATE_CONTEXT_TOKEN",
          instructions: "PRIVATE_PROMPT with PRIVATE_PURCHASE_DATA", tools: [],
          modelPolicy: { requestedModel: null, defaultReasoningEffort: "low", maximumReasoningEffort: "medium",
            allowPerTurnOverride: false } },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json().error.code).toBe("internal_error");
      const entries = logs.join("").trim().split("\n").map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        reqId: "db-check-01", operation: "sessions.insert", databaseCode: "23503",
      }));
      expect(response.body + logs.join("")).not.toMatch(/PRIVATE_|insert into|assistant_sessions|postgresql:\/\//i);
    } finally {
      await app.close();
    }
  });

  it("persists restart-safe sessions and content-free operational metadata", async () => {
    const id = uniqueApplicationId();
    createdApplicationIds.push(id);
    const admin = new ApplicationAdminService(database);
    const key = await admin.create({
      id,
      displayName: "Durability test",
      toolCallbackUrl: "https://durability.test/ai/tools",
      allowedOrigins: ["https://durability.test"],
      allowedModels: ["test-model"],
      maximumReasoningEffort: "medium",
    });
    const repository = new PostgresSessionRepository(database);
    const options = { config, applicationRegistry: new PostgresApplicationRegistry(database),
      sessionRepository: repository, modelProvider: scriptedModelProvider };
    const firstProcess = buildApp(options);
    const request = {
      protocolVersion: currentProtocolVersion,
      userReference: "person-123",
      contextToken: "signed-context-token",
      instructions: "Use only registered tools.",
      modelPolicy: {
        requestedModel: "default",
        defaultReasoningEffort: "low",
        maximumReasoningEffort: "medium",
        allowPerTurnOverride: true,
      },
      tools: [{
        name: "read_items", description: "Read items.", execution: "client", risk: "read", needsApproval: false,
        inputSchema: { $id: "https://schemas.test/restart", type: "object" },
        dataSchema: { $id: "https://schemas.test/restart", type: "object" },
      }],
      mcpServers: ["github"],
    };
    let session: SessionCreationResponse;
    try {
      const response = await firstProcess.inject({ method: "POST", url: "/v1/sessions",
        headers: { authorization: `ApiKey ${key.apiKey}` }, payload: request });
      expect(response.statusCode).toBe(201);
      session = response.json<SessionCreationResponse>();
    } finally {
      await firstProcess.close();
    }
    const restored = await repository.find(session.sessionId);
    expect(restored?.mcpServers).toEqual(["github"]);
    expect(restored?.userReferenceHash).toMatch(/^[a-f0-9]{64}$/);

    const github = await startLocalMcpServer();
    const secondProcess = buildApp({ ...options, githubMcpUrl: github.url });
    try {
      for (const [args, data, status] of [["[]", "{}", 400], ["{}", "[]", 400], ["{}", "{}", 200]] as const) {
        const response = await secondProcess.inject({ method: "POST", url: `/v1/sessions/${session.sessionId}/chat`,
          headers: { authorization: `Bearer ${session.accessToken}`, [caesAiProtocolVersionHeader]: "1" },
          payload: { protocolVersion: 1, threadId: "restart-thread", runId: "restart-run", tools: [], context: [],
            messages: [
              { id: "call", role: "assistant", toolCalls: [{ id: "read", type: "function",
                function: { name: "read_items", arguments: args } }] },
              { id: "result", role: "tool", toolCallId: "read", content: data },
            ] },
        });
        expect(response.statusCode).toBe(status);
        if (status === 400) expect(response.json().error.code).toBe("invalid_chat_request");
        else expect(response.body).toContain("RUN_FINISHED");
      }
    } finally {
      await secondProcess.close();
      await github.close();
    }

    const operations = new PostgresOperationalStore(database);
    const runId = randomUUID();
    await operations.startRun({
      id: runId,
      applicationId: id,
      sessionId: session.sessionId,
      clientRunId: "client-run-1",
      threadId: "thread-1",
      provider: "test",
      transport: "responses",
      model: "test-model",
      reasoningEffort: "low",
      startedAt: new Date(),
    });
    await operations.finishRun({
      id: runId,
      outcome: "complete",
      durationMs: 12,
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      completedAt: new Date(),
    });
    await operations.recordToolCall({
      id: randomUUID(),
      applicationId: id,
      sessionId: session.sessionId,
      runId: "client-run-1",
      toolCallId: "tool-call-1",
      toolName: "read_items",
      risk: "read",
      outcome: "complete",
      durationMs: 3,
      startedAt: new Date(),
      completedAt: new Date(),
    });

    const [storedRun] = await database.db.select().from(assistantRuns)
      .where(eq(assistantRuns.id, runId));
    const [storedTool] = await database.db.select().from(assistantToolCalls)
      .where(eq(assistantToolCalls.sessionId, session.sessionId));
    expect(storedRun).toMatchObject({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      outcome: "complete",
    });
    expect(storedTool).toMatchObject({
      toolName: "read_items",
      outcome: "complete",
    });
    expect(storedRun).not.toHaveProperty("messages");
    expect(storedTool).not.toHaveProperty("arguments");
    expect(storedTool).not.toHaveProperty("output");
  });
});
