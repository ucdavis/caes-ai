export class ToolFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

interface ToolIdentity {
  toolCallId: string;
  toolName: string;
  risk: string;
}

export interface ToolAttempt extends ToolIdentity {
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
}

// Start before argument validation. Only known tools with a call ID reach here.
export async function observeToolCall<T>(
  identity: ToolIdentity,
  record: ((details: ToolAttempt) => void | Promise<void>) | undefined,
  execute: () => Promise<T>,
): Promise<T> {
  const startedAt = new Date();
  const start = performance.now();
  let errorCode: string | undefined;
  try {
    return await execute();
  } catch (error) {
    errorCode = error instanceof ToolFailure ? error.code : "tool_execution_failed";
    throw error;
  } finally {
    try {
      await record?.({
        toolCallId: identity.toolCallId,
        toolName: identity.toolName,
        risk: identity.risk,
        startedAt,
        completedAt: new Date(),
        durationMs: Math.round(performance.now() - start),
        ok: errorCode === undefined,
        ...(errorCode ? { errorCode } : {}),
      });
    } catch {
      // A recording failure cannot replace the tool result or its original error.
    }
  }
}
