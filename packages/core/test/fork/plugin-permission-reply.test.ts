import { expect } from "bun:test"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/schema/session"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "../plugin/fixture"

const requestID = Permission.ID.make("per_plugin_reply")
const requests = new Map<Permission.ID, Permission.Request>()
const replies: Permission.ReplyInput[] = []

// The pending requests the test adds, whose replies are kept.
const permission = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: (input) => Effect.sync(() => void replies.push(input)),
    ceilings: () => Effect.succeed([]),
    get: (id) => Effect.succeed(requests.get(id)),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

const it = testEffect(makePluginTestLayer(permission))

it.live("a plugin's reply to a permission request is the plugin's, not the user's", () =>
  Effect.gen(function* () {
    const host = yield* PluginHost.make(yield* Plugin.Service, "test")
    const sessionID = Session.ID.make((yield* host.session.create({ title: "Plugin reply" })).id)
    requests.set(requestID, { id: requestID, sessionID, action: "shell", resources: ["ls"] })
    yield* host.permission.reply({ sessionID, requestID, decision: "once" })
    expect(replies).toEqual([{ requestID, reply: "once", message: undefined, cause: "plugin" }])
  }),
)
