import pg from "pg";

const connectionCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "ENETUNREACH", "EHOSTUNREACH",
]);

function databaseCode(error: unknown): string {
  // Drizzle wraps driver errors in an exception containing the SQL and parameters.
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && (connectionCodes.has(code) ||
        (error instanceof pg.DatabaseError && /^[0-9A-Z]{5}$/.test(code)))) return code;
    // pg-pool does not assign a code to checkout or connection timeouts.
    if (error.message === "timeout exceeded when trying to connect" ||
        error.message === "Connection terminated due to connection timeout") return "ETIMEDOUT";
    if (error.message === "Connection terminated unexpectedly") return "CONNECTION_TERMINATED";
  }
  return "unknown";
}

export function databaseFailure(operation: string, error: unknown) {
  return { operation, databaseCode: databaseCode(error) };
}

export class DatabaseOperationError extends Error {
  readonly fields: ReturnType<typeof databaseFailure>;

  constructor(operation: string, error: unknown) {
    super("Database operation failed.");
    this.fields = databaseFailure(operation, error);
  }
}

export async function databaseOperation<T>(operation: string, result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    throw new DatabaseOperationError(operation, error);
  }
}
