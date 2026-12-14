import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import type {
  ApplicationToolManifest,
  EffectiveModelPolicy,
  McpServerName,
  ReasoningEffort,
  SessionCreationRequest,
} from "@ucdavis/caes-ai-protocol";
import { compileToolSchema } from "@ucdavis/caes-ai-protocol";
import type { FastifyBaseLogger } from "fastify";

import type { ApplicationRegistry, RegisteredApplication } from "./applications/registry.js";
import { defaultMaximumCachedTools, type ServerConfig } from "./config.js";
import { databaseFailure, databaseOperation } from "./database/diagnostics.js";
import { githubToolNames } from "./mcp/github.js";
import type { ModelProvider } from "./providers/model-provider.js";
import {
  InMemorySessionRepository,
  type SessionRepository,
  type StoredSession,
} from "./persistence/session-repository.js";

const effortOrder: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface CompiledTool {
  manifest: ApplicationToolManifest;
  validateInput: (value: unknown) => boolean;
  validateData: (value: unknown) => boolean;
}

export interface SessionRecord {
  id: string;
  application: RegisteredApplication;
  tokenHash: Buffer;
  userReferenceHash: string;
  contextToken: string;
  instructions: string;
  tools: readonly CompiledTool[];
  toolManifestHash: string;
  mcpServers: McpServerName[];
  modelPolicy: EffectiveModelPolicy;
  allowPerTurnOverride: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface CreatedSession {
  record: SessionRecord;
  accessToken: string;
}

function hashSecret(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }

  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

export function hashManifest(tools: ApplicationToolManifest[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(tools)))
    .digest("hex");
}

export function compareEffort(left: ReasoningEffort, right: ReasoningEffort): number {
  return effortOrder.indexOf(left) - effortOrder.indexOf(right);
}

export class SessionStore {
  readonly #compiledManifests = new Map<string, readonly CompiledTool[]>();
  #cachedToolCount = 0;

  constructor(
    private readonly config: ServerConfig,
    private readonly modelProvider: Pick<ModelProvider, "supportedReasoningEfforts">,
    private readonly now: () => Date = () => new Date(),
    private readonly repository: SessionRepository = new InMemorySessionRepository(),
  ) {}

  async create(
    application: RegisteredApplication,
    request: SessionCreationRequest,
    log?: FastifyBaseLogger,
  ): Promise<CreatedSession> {
    const serializedManifest = JSON.stringify(request.tools);
    if (Buffer.byteLength(serializedManifest) > 64 * 1_024) {
      throw new SessionPolicyError(
        "invalid_tool_manifest",
        "The tool manifest exceeds 64 KiB.",
      );
    }

    const mcpServers = request.mcpServers ?? [];
    if (mcpServers.includes("github")) {
      if (!this.config.githubMcpToken) {
        throw new SessionPolicyError(
          "mcp_server_not_configured",
          "The GitHub MCP server is not configured.",
        );
      }
      const collision = request.tools.find((tool) => githubToolNames.includes(tool.name));
      if (collision) {
        throw new SessionPolicyError(
          "invalid_tool_manifest",
          `The tool name ${collision.name} is reserved for GitHub MCP tools.`,
        );
      }
    }

    const modelPolicy = this.#resolveModelPolicy(application, request);
    const toolManifestHash = hashManifest(request.tools);
    const tools = this.#compiledTools(application.id, toolManifestHash, request.tools, log);

    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + this.config.sessionTtlMs);
    const accessToken = randomBytes(32).toString("base64url");
    const stored: StoredSession = {
      id: randomUUID(),
      application,
      tokenHash: hashSecret(accessToken),
      userReferenceHash: createHash("sha256")
        .update(request.userReference)
        .digest("hex"),
      contextToken: request.contextToken,
      instructions: request.instructions,
      tools: tools.map((tool) => tool.manifest),
      toolManifestHash,
      mcpServers,
      modelPolicy,
      allowPerTurnOverride: request.modelPolicy.allowPerTurnOverride,
      createdAt,
      expiresAt,
    };

    await databaseOperation("sessions.insert", this.repository.insert(stored));
    const record: SessionRecord = { ...stored, tools };
    return { record, accessToken };
  }

  async authenticate(
    sessionId: string,
    accessToken: string,
  ): Promise<StoredSession | undefined> {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) return undefined;
    const stored = await databaseOperation("sessions.find", this.repository.find(sessionId));
    if (!stored || stored.expiresAt <= this.now()) {
      return undefined;
    }

    const candidate = hashSecret(accessToken);
    return timingSafeEqual(candidate, stored.tokenHash) ? stored : undefined;
  }

  async authorizeChat(
    sessionId: string,
    accessToken: string | undefined,
    origin: string | undefined,
    registry: Pick<ApplicationRegistry, "isApplicationEnabled">,
    log: FastifyBaseLogger,
  ): Promise<SessionRecord | "invalid_session_token" | "origin_not_allowed" | "application_registry_unavailable"> {
    const stored = accessToken ? await this.authenticate(sessionId, accessToken) : undefined;
    if (!stored) return "invalid_session_token";
    if (origin && !stored.application.allowedOrigins.includes(origin)) return "origin_not_allowed";
    try {
      if (!await registry.isApplicationEnabled(stored.application.id)) return "invalid_session_token";
    } catch (error) {
      log.warn(databaseFailure("applications.isApplicationEnabled", error), "Application registry lookup failed during chat");
      return "application_registry_unavailable";
    }

    // Even a cache hit changes eviction order. Only authorized requests may touch it.
    return {
      ...stored,
      application: deepFreeze(structuredClone(stored.application)),
      tools: this.#compiledTools(stored.application.id, stored.toolManifestHash, stored.tools, log),
      modelPolicy: deepFreeze(structuredClone(stored.modelPolicy)),
    };
  }

  async removeExpired(): Promise<void> {
    await this.repository.removeExpired(this.now());
  }

  resolveTurnEffort(
    session: SessionRecord,
    requested: ReasoningEffort | undefined,
  ): ReasoningEffort {
    const effort = requested ?? session.modelPolicy.defaultReasoningEffort;
    if (requested && !session.allowPerTurnOverride) {
      throw new SessionPolicyError(
        "reasoning_effort_not_allowed",
        "This session does not allow per-turn reasoning overrides.",
      );
    }
    if (!session.modelPolicy.allowedReasoningEfforts.includes(effort)) {
      throw new SessionPolicyError(
        "reasoning_effort_not_allowed",
        "The requested reasoning effort is not allowed for this session.",
      );
    }
    return effort;
  }

  #resolveModelPolicy(
    application: RegisteredApplication,
    request: SessionCreationRequest,
  ): EffectiveModelPolicy {
    const selector = request.modelPolicy.requestedModel || "default";
    const model = this.config.modelProfiles?.[
      selector as keyof NonNullable<ServerConfig["modelProfiles"]>
    ] || (selector === "default" ? this.config.defaultModel : selector);
    if (
      !this.config.allowedModels.includes(model) ||
      !application.allowedModels.includes(model)
    ) {
      throw new SessionPolicyError(
        "model_not_allowed",
        "The requested model is not allowed for this application.",
      );
    }

    const requestedMaximum = request.modelPolicy.maximumReasoningEffort;
    if (
      compareEffort(requestedMaximum, application.maximumReasoningEffort) > 0 ||
      compareEffort(requestedMaximum, this.config.maximumReasoningEffort) > 0 ||
      compareEffort(
        request.modelPolicy.defaultReasoningEffort,
        requestedMaximum,
      ) > 0
    ) {
      throw new SessionPolicyError(
        "reasoning_effort_not_allowed",
        "The requested reasoning policy exceeds an allowed maximum.",
      );
    }

    const supported = this.modelProvider.supportedReasoningEfforts(model);
    const allowedReasoningEfforts = supported.filter(
      (effort) => compareEffort(effort, requestedMaximum) <= 0,
    );
    if (!allowedReasoningEfforts.includes(request.modelPolicy.defaultReasoningEffort)) {
      throw new SessionPolicyError(
        "reasoning_effort_not_allowed",
        "The model does not support the requested default reasoning effort.",
      );
    }

    return {
      model,
      defaultReasoningEffort: request.modelPolicy.defaultReasoningEffort,
      maximumReasoningEffort: requestedMaximum,
      allowedReasoningEfforts: request.modelPolicy.allowPerTurnOverride
        ? allowedReasoningEfforts
        : [request.modelPolicy.defaultReasoningEffort],
    };
  }

  #compiledTools(
    applicationId: string,
    hash: string,
    manifests: ApplicationToolManifest[],
    log?: FastifyBaseLogger,
  ): readonly CompiledTool[] {
    if (manifests.length === 0) return [];
    const key = `${applicationId}:${hash}`;
    const cached = this.#compiledManifests.get(key);
    if (cached) {
      this.#compiledManifests.delete(key);
      this.#compiledManifests.set(key, cached);
      return cached;
    }

    const tools = manifests.map((source) => {
      const manifest = deepFreeze(structuredClone(source));
      try {
        return Object.freeze({
          manifest,
          // Each root schema owns its ID namespace and its compiler lifetime.
          validateInput: compileToolSchema(manifest.inputSchema),
          validateData: compileToolSchema(manifest.dataSchema),
        });
      } catch {
        throw new SessionPolicyError(
          "invalid_tool_manifest",
          `The schema for tool ${manifest.name} is invalid.`,
        );
      }
    });
    Object.freeze(tools);
    const maximumCachedTools = this.config.maximumCachedTools ?? defaultMaximumCachedTools;
    if (tools.length <= maximumCachedTools) {
      for (const [oldest, entry] of this.#compiledManifests) {
        if (this.#cachedToolCount + tools.length <= maximumCachedTools) break;
        this.#compiledManifests.delete(oldest);
        this.#cachedToolCount -= entry.length;
      }
      this.#compiledManifests.set(key, tools);
      this.#cachedToolCount += tools.length;
    }
    log?.info({ applicationId, toolManifestHash: hash }, "Tool manifest compiled");
    return tools;
  }
}

export class SessionPolicyError extends Error {
  constructor(
    readonly code:
      | "invalid_tool_manifest"
      | "mcp_server_not_configured"
      | "model_not_allowed"
      | "reasoning_effort_not_allowed",
    message: string,
  ) {
    super(message);
  }
}
