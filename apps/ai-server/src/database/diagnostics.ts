import pg from "pg";

const connectionCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "ENETUNREACH", "EHOSTUNREACH",
  "ERR_TLS_CERT_ALTNAME_INVALID", "HOSTNAME_MISMATCH", "CERT_NOT_YET_VALID", "CERT_HAS_EXPIRED",
  "CRL_NOT_YET_VALID", "CRL_HAS_EXPIRED", "CERT_REVOKED", "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_CHAIN_TOO_LONG", "UNABLE_TO_GET_CRL", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_UNTRUSTED",
  "INVALID_CA", "PATH_LENGTH_EXCEEDED", "INVALID_PURPOSE", "CERT_REJECTED", "CERT_SIGNATURE_FAILURE",
  "CRL_SIGNATURE_FAILURE", "ERROR_IN_CERT_NOT_BEFORE_FIELD", "ERROR_IN_CERT_NOT_AFTER_FIELD",
  "ERROR_IN_CRL_LAST_UPDATE_FIELD", "ERROR_IN_CRL_NEXT_UPDATE_FIELD", "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
  "UNABLE_TO_DECRYPT_CRL_SIGNATURE", "UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
]);

function databaseCode(error: unknown): string {
  // Drizzle wraps driver errors in an exception containing the SQL and parameters.
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && (connectionCodes.has(code) ||
        (error instanceof pg.DatabaseError && /^[0-9A-Z]{5}$/.test(code)))) return code;
    // pg-pool does not assign a code to checkout or connection timeouts.
    if (error.message === "timeout exceeded when trying to connect") return "POOL_CHECKOUT_TIMEOUT";
    if (error.message === "Connection terminated due to connection timeout") return "ETIMEDOUT";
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
