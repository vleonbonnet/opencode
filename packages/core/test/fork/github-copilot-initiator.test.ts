import { describe, expect } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/core/session"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { GithubCopilotPlugin } from "@opencode/core/plugin/provider/github-copilot"
import { Provider } from "@opencode/core/provider"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)

/** The `x-initiator` Copilot gets for a native Anthropic request whose body holds MESSAGES. */
const initiator = (messages: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    yield* GithubCopilotPlugin.effect(yield* PluginHost.make(plugin, "test"))
    const hooks = yield* PluginHooks.Service
    const event = yield* hooks.trigger("session", "http.request", {
      sessionID: Session.ID.make("ses_test"),
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ providerID: Provider.ID.githubCopilot, id: Model.ID.make("claude-opus-5.5") }),
      kind: "primary",
      request: new Request("https://api.githubcopilot.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": "token" },
        body: JSON.stringify({ messages }),
      }),
    })
    return event.request.headers.get("x-initiator")
  })

const toolChange = {
  role: "system",
  content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "question" } } }],
}

describe("GitHub Copilot initiator (fork)", () => {
  it.effect("keeps a user's turn the user's when a tool change follows the user's message", () =>
    Effect.gen(function* () {
      expect(yield* initiator([{ role: "user", content: [{ type: "text", text: "hello" }] }, toolChange])).toBe("user")
    }),
  )

  it.effect("keeps a tool result's turn the agent's when a tool change follows it", () =>
    Effect.gen(function* () {
      expect(
        yield* initiator([
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "done" }] },
          toolChange,
        ]),
      ).toBe("agent")
    }),
  )
})
