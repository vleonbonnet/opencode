// Fork: the HTTP form of a request, for the prompt-cache ledger in core to account for and to capture in a dry run.

import { Effect } from "effect"
import { internal, isCustom } from "../api-internal.js"
import * as ProviderShared from "../protocols/shared.js"
import type { TextRequest } from "../schema/index.js"
import { Auth } from "./auth.js"
import { endpoint, label, prepareRequest, requireBaseURL } from "./client.js"
import { resolve } from "./credential.js"
import { Protocol } from "./protocol.js"
import { Send } from "./send.js"

/**
 * The HTTP request a model's API builds for `request`, without sending it: the URL, the headers after authentication,
 * and the body text after `http.body` overlays, uncompressed. WebSocket transports carry the same body in their frames,
 * so this is the HTTP-equivalent form of a request that never crosses HTTP. With `authenticate: false` the API's auth
 * does not run: no credential is loaded, refreshed or signed with, and the headers carry none, so a request can be
 * rendered for accounting as often as needed. An API that runs itself has no HTTP form and fails.
 */
export const compileHttpRequest = Effect.fn("LLM.compileHttpRequest")(function* (
  request: TextRequest,
  options?: { readonly authenticate?: boolean },
) {
  const api = internal(request.model.api)
  if (isCustom(api)) return yield* ProviderShared.invalidRequest(`${label(request.model)} sends no HTTP request`)
  const resolved = prepareRequest(yield* requireBaseURL(request))
  const body = Protocol.withNative(api.protocol, resolved, yield* api.protocol.body.from(resolved))
  const parts = yield* Send.jsonParts({
    body,
    request: resolved,
    endpoint: endpoint(api),
    auth: options?.authenticate === false ? Auth.none : resolve(api.auth, resolved.model.auth, resolved.apiKey),
    encodeBody: ProviderShared.encodeJson,
  })
  const headers: Record<string, string> = Object.fromEntries(
    Object.entries(parts.headers).map(([name, value]) => [name, String(value)]),
  )
  return { url: parts.url, headers, body: parts.bodyText() }
})
