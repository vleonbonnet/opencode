export * as McpLasting from "./lasting.js"

import { SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client"

// Fork: which connect failures retrying can't fix. Kept apart from McpRetry, which loads at startup, because it needs
// the MCP SDK, which loads only when connecting.

/**
 * The server refused these credentials or this client's access, so it refuses every retry the same way until the
 * config or the credentials change. A failed auto probe wraps the error it hit.
 */
export function refused(error: unknown): boolean {
  if (error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed && error.cause !== undefined)
    return refused(error.cause)
  return error instanceof SdkHttpError && (error.status === 401 || error.status === 403)
}
