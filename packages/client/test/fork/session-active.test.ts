import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OpenCode } from "../../src/effect/index"

test("session.active decodes the mark of a session that only waits on a question", async () => {
  // One session working, and one that only waits for the user's answer to a question.
  const data = {
    ses_working: { type: "running" },
    ses_asking: { type: "running", experimental: { waiting: "question" } },
  }
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data }))),
  )
  const result = await Effect.gen(function* () {
    const client = yield* OpenCode.make({ baseUrl: "http://localhost:3000" })
    return yield* client.session.active()
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.runPromise)
  expect(result).toEqual(data)
})
