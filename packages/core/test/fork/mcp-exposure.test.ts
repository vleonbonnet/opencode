import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import type { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Session } from "@opencode/core/session"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { McpTool } from "@opencode/core/tool/mcp"
import { testEffect } from "../lib/effect"
import { codeModeListings, toolIdentity } from "../lib/tool"
import { serve } from "../mcp/fixture/http"
import { remote, world } from "../mcp/harness"

// Fork: a Session's selectable agents share one tool exposure, and each call still answers to the acting agent.

const it = testEffect(Layer.empty)

describe("MCP tools (fork)", () => {
  it.live("lists MCP tools another selectable agent allows and refuses them to an agent that disables them", () =>
    Effect.gen(function* () {
      const server = yield* serve({ era: "modern" })
      const place = yield* (yield* world).open({
        servers: { demo: remote(server.url), direct: remote(server.url, { codemode: false }) },
      })
      yield* place.settled("demo")
      yield* place.settled("direct")
      yield* place.mcpTool.flush
      const build: Permission.Ruleset = [{ action: "*", resource: "*", effect: "allow" }]
      const plan: Permission.Ruleset = [
        ...build,
        { action: McpTool.name("direct", "echo"), resource: "*", effect: "deny" },
        { action: McpTool.name("demo", "echo"), resource: "*", effect: "deny" },
      ]
      const planned = yield* place.tools.snapshot(PermissionPolicy.fromRules(plan), { exposure: [plan, build] })

      // Alone, plan would leave both tools out; build's rules keep them listed for plan too.
      expect(
        (yield* place.tools.snapshot(PermissionPolicy.fromRules(plan))).definitions.map((tool) => tool.name),
      ).not.toContain("direct_echo")
      expect(planned.definitions.map((tool) => tool.name)).toContain("direct_echo")
      expect(codeModeListings(planned.codeModeCatalog!).map((tool) => tool.path)).toContain("demo.echo")

      const asPlan = { sessionID: Session.ID.make("ses_mcp_plan"), ...toolIdentity, agent: Agent.ID.make("plan") }
      const direct = yield* planned
        .execute({ ...asPlan, call: { type: "tool-call", id: "call_plan_echo", name: "direct_echo", input: {} } })
        .pipe(Effect.flip)
      expect(toSessionError(direct)).toEqual({
        type: "permission.rejected",
        message: "The plan agent is not permitted to use direct_echo.",
      })
      const script = yield* planned.execute({
        ...asPlan,
        call: {
          type: "tool-call",
          id: "call_plan_script",
          name: "execute",
          input: { code: "return await tools.demo.echo({})" },
        },
      })
      expect(JSON.stringify(script.content)).toContain("The plan agent is not permitted to use demo_echo")
      expect(server.seen.calls).toEqual([])
    }),
  )
})
