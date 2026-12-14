import {
  toolDefinition,
  type AnyClientTool,
  type StreamChunk,
} from "@tanstack/ai";
import { useChat, type ConnectConnectionAdapter } from "@tanstack/ai-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import {
  createToolOutputSchema,
  compileToolSchema,
  toolOutputEnvelopeSchema,
} from "@ucdavis/caes-ai-protocol";

import { createAssistantClient } from "./client.js";
import type {
  AssistantClient,
  AssistantClientTool,
  AssistantMessage,
  AssistantProviderProps,
  AssistantRendererRegistry,
  AssistantSession,
  AssistantUiBridge,
} from "./types.js";

interface ApprovalView {
  id: string;
  toolName: string;
  args: unknown;
  status: string;
  canResolve: boolean;
  approve: () => void;
  reject: () => void;
}

interface RuntimeInterrupt {
  id: string;
  kind: string;
  status: string;
  canResolve: boolean;
  metadata?: Readonly<Record<string, unknown>>;
  toolName?: string;
  originalArgs?: unknown;
  resolveInterrupt?: (approved: boolean) => void;
}

interface AssistantContextValue {
  messages: AssistantMessage[];
  isLoading: boolean;
  error: Error | undefined;
  isOpen: boolean;
  setOpen: (open: boolean) => void;
  openWithDraft: (draft: string) => void;
  title: string;
  session: AssistantSession | undefined;
  sessionLoading: boolean;
  sessionError: Error | undefined;
  ensureSession: () => Promise<AssistantSession>;
  /** @deprecated Use AssistantProvider.chooseReasoningEffort. */
  nextEffort: "default" | "medium";
  /** @deprecated Use AssistantProvider.chooseReasoningEffort. */
  setNextEffort: (effort: "default" | "medium") => void;
  draft: string;
  setDraft: (draft: string) => void;
  send: (message: string) => Promise<void>;
  stop: () => void;
  reset: () => void;
  approvals: ApprovalView[];
  renderers: AssistantRendererRegistry;
  composerRef: RefObject<HTMLTextAreaElement | null>;
}

const AssistantContext = createContext<AssistantContextValue | undefined>(undefined);
const emptyClientTools: readonly AssistantClientTool[] = [];
const emptyRenderers: AssistantRendererRegistry = {};
const emptyUiBridge: AssistantUiBridge = {};

export function useAssistant(): AssistantContextValue {
  const value = useContext(AssistantContext);
  if (!value) throw new Error("useAssistant must be used inside AssistantProvider.");
  return value;
}

function buildTools(
  session: AssistantSession | undefined,
  clientTools: readonly AssistantClientTool[],
): AnyClientTool[] {
  const implementations = new Map(clientTools.map((tool) => [tool.name, tool]));
  const tools = new Map<string, AnyClientTool>();
  for (const descriptor of session?.tools ?? []) {
    const definition = toolDefinition({
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      outputSchema: descriptor.execution === "server"
        ? createToolOutputSchema(descriptor.dataSchema)
        : descriptor.dataSchema,
      needsApproval: descriptor.needsApproval,
    });
    const implementation = implementations.get(descriptor.name);
    const validateInput = descriptor.execution === "client" ? compileToolSchema(descriptor.inputSchema) : undefined;
    const validateData = descriptor.execution === "client" ? compileToolSchema(descriptor.dataSchema) : undefined;
    tools.set(descriptor.name, descriptor.execution === "client"
      ? definition.client(async (args) => {
          if (!implementation) {
            throw new Error(`No client implementation was registered for ${descriptor.name}.`);
          }
          if (!validateInput?.(args)) throw new Error("Client tool arguments do not match the accepted schema.");
          const result = await implementation.execute(args);
          if (!validateData?.(result)) throw new Error("Client tool result does not match the accepted schema.");
          return result;
        })
      : definition.client());
  }
  return [...tools.values()];
}

function applyEffects(
  messages: AssistantMessage[],
  bridge: AssistantUiBridge,
  processed: Set<string>,
): void {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool-call" || part.output === undefined || processed.has(part.id)) {
        continue;
      }
      const parsed = toolOutputEnvelopeSchema.safeParse(part.output);
      if (!parsed.success) continue;
      processed.add(part.id);
      for (const effect of parsed.data.uiEffects) {
        if (effect.type === "invalidate-query") {
          void bridge.invalidateQuery?.(effect.key);
        } else {
          bridge.showToast?.(effect.level, effect.message);
        }
      }
    }
  }
}

export function AssistantProvider({
  children,
  createSession,
  eager = false,
  chooseReasoningEffort,
  clientTools = emptyClientTools,
  renderers = emptyRenderers,
  uiBridge = emptyUiBridge,
  client,
  title = "CAES AI Assistant",
}: AssistantProviderProps) {
  const [session, setSession] = useState<AssistantSession>();
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<Error>();
  const [isOpen, setOpen] = useState(false);
  const [nextEffort, setNextEffort] = useState<"default" | "medium">("default");
  const [draft, setDraft] = useState("");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const processedEffects = useRef(new Set<string>());
  const wasLoading = useRef(false);
  const threadId = useId();

  const assistantClient = useMemo<AssistantClient>(() => {
    if (client) return client;
    return createAssistantClient({ createSession, onSession: setSession });
  }, [client, createSession]);

  const ensureSession = useCallback(async () => {
    setSessionLoading(true);
    try {
      const created = await assistantClient.ensureSession();
      setSession(created);
      setSessionError(undefined);
      return created;
    } catch (error: unknown) {
      const sessionFailure = error instanceof Error ? error : new Error(String(error));
      setSessionError(sessionFailure);
      throw sessionFailure;
    } finally {
      setSessionLoading(false);
    }
  }, [assistantClient]);

  useEffect(() => {
    if (eager || isOpen) void ensureSession().catch(() => undefined);
  }, [eager, ensureSession, isOpen]);

  const tools = useMemo(
    () => buildTools(session, clientTools),
    [session, clientTools],
  );
  // A browser tool can resume the same turn in a separate HTTP request.
  const turnEffort = useRef<AssistantSession["modelPolicy"]["defaultReasoningEffort"] | undefined>(undefined);
  const connection = useMemo<ConnectConnectionAdapter>(() => ({
    async *connect(messages, data, abortSignal, runContext) {
      for await (const event of assistantClient.connection.connect(
        messages,
        turnEffort.current ? { ...data, reasoningEffort: turnEffort.current } : data,
        abortSignal, runContext ? { ...runContext } : undefined,
      )) {
        // Keep the validated wire event public, but omit its transport version
        // from TanStack's replayable message and tool-call metadata.
        const metadata: Record<string, unknown> = { ...event.metadata };
        delete metadata.caesAi;
        yield { ...event, metadata } as StreamChunk;
      }
    },
  }), [assistantClient]);
  const chat = useChat({
    connection,
    threadId,
    tools,
  });

  useEffect(() => {
    applyEffects(
      chat.messages as unknown as AssistantMessage[],
      uiBridge,
      processedEffects.current,
    );
  }, [chat.messages, uiBridge]);

  useEffect(() => {
    if (wasLoading.current && !chat.isLoading) composerRef.current?.focus();
    wasLoading.current = chat.isLoading;
  }, [chat.isLoading]);

  useEffect(() => {
    if (isOpen && !sessionLoading) composerRef.current?.focus();
  }, [isOpen, sessionLoading]);

  const openWithDraft = useCallback((message: string) => {
    setDraft(message);
    setOpen(true);
  }, []);

  // Claim the send before session setup, while the chat runtime still reports idle.
  const activeSend = useRef<symbol | undefined>(undefined);
  const send = useCallback(
    async (message: string) => {
      const content = message.trim();
      if (!content || chat.isLoading || activeSend.current) return;
      const sendId = Symbol();
      activeSend.current = sendId;
      try {
        const policy = chooseReasoningEffort || nextEffort === "medium"
          ? (await ensureSession()).modelPolicy
          : undefined;
        // Stop or reset may have cleared this send or allowed a new one to take its place.
        if (activeSend.current !== sendId) return;
        const choice = chooseReasoningEffort && policy
          ? chooseReasoningEffort(content, policy)
          : nextEffort === "medium" ? "medium" : undefined;
        turnEffort.current = choice && choice !== policy?.defaultReasoningEffort &&
          policy?.allowedReasoningEfforts.includes(choice) ? choice : undefined;
        setNextEffort("default");
        await chat.sendMessage(content);
      } finally {
        if (activeSend.current === sendId) activeSend.current = undefined;
      }
    },
    [chat, chooseReasoningEffort, ensureSession, nextEffort],
  );

  const approvals = useMemo<ApprovalView[]>(
    () =>
      (chat.interrupts as readonly RuntimeInterrupt[]).map((interrupt) => {
        if (
          interrupt.kind === "tool-approval" &&
          interrupt.toolName &&
          interrupt.resolveInterrupt
        ) {
          const resolve = interrupt.resolveInterrupt;
          return {
            id: interrupt.id,
            toolName: interrupt.toolName,
            args: interrupt.originalArgs,
            status: interrupt.status,
            canResolve: interrupt.canResolve,
            approve: () => resolve(true),
            reject: () => resolve(false),
          };
        }
        return {
          id: interrupt.id,
          toolName: "Unavailable approval",
          args: interrupt.metadata ?? {},
          status: interrupt.status,
          canResolve: false,
          approve: () => undefined,
          reject: () => undefined,
        };
      }),
    [chat.interrupts],
  );

  const value = useMemo<AssistantContextValue>(
    () => ({
      messages: chat.messages as unknown as AssistantMessage[],
      isLoading: chat.isLoading,
      error: chat.error,
      isOpen,
      setOpen,
      openWithDraft,
      title,
      session,
      sessionLoading,
      sessionError,
      ensureSession,
      nextEffort,
      setNextEffort,
      draft,
      setDraft,
      send,
      stop: () => {
        activeSend.current = undefined;
        chat.stop();
      },
      reset: () => {
        activeSend.current = undefined;
        turnEffort.current = undefined;
        setNextEffort("default");
        processedEffects.current.clear();
        setDraft("");
        chat.clear();
      },
      approvals,
      renderers,
      composerRef,
    }),
    [
      approvals,
      chat,
      draft,
      isOpen,
      nextEffort,
      openWithDraft,
      renderers,
      send,
      session,
      sessionError,
      sessionLoading,
      ensureSession,
      title,
    ],
  );

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useComposerSubmit() {
  const assistant = useAssistant();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (assistant.isLoading) return;
    const message = assistant.draft;
    assistant.setDraft("");
    // Session and chat errors are displayed by the panel.
    void assistant.send(message).catch(() => undefined);
  };
  return {
    assistant,
    value: assistant.draft,
    setValue: assistant.setDraft,
    submit,
  };
}

export type { ApprovalView, AssistantContextValue };
