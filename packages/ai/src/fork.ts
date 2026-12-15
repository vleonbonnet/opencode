// Fork: what the fork's prompt-cache ledger and request shaping in core read of this package's internals. Upstream keeps
// them private since it made Api internals private (#68193) and deleted Route (#68123), so the fork exports them here
// instead of from upstream's own entry points.

import { internal, isCustom } from "./api-internal.js"
import type { LanguageModel } from "./schema/index.js"

export { AnthropicMessages } from "./protocols/anthropic-messages.js"
export { BedrockConverse } from "./protocols/bedrock-converse.js"
export { BedrockCache } from "./protocols/utils/bedrock-cache.js"
export { claudeVersion } from "./protocols/utils/claude-model.js"
export { compileHttpRequest } from "./route/http-request.js"
export type { HttpMiddleware, WebSocketChannelExecutor } from "./route/transport/index.js"
export { WebSocketPool } from "./route/transport/websocket-pool.js"
export { mergeJsonRecords, mergeNativeOptions, mergeTransport } from "./schema/index.js"
export { foldTools, planToolUpdates, toolUpdateKinds, toolsUpdate } from "./tool-updates.js"

/** The wire protocol MODEL's API speaks, such as "anthropic-messages", or undefined for an API that runs itself. */
export const protocolOf = (model: LanguageModel) => {
  const api = internal(model.api)
  return isCustom(api) ? undefined : api.protocol.id
}
