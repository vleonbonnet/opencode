import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { InteractionSettlement } from "@opencode/core/session/interaction-settlement"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"

// The permission service of the upstream Permission tests: each test asks, then checks what the replied events say.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      PermissionSaved.node,
      Agent.node,
      PluginHooks.node,
      Permission.node,
    ]),
    [
      Location.node.replace(
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
      ),
    ],
  ),
)

const sessionID = Session.ID.make("ses_test")

// The test Session, whose agent asks for every shell command.
const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: "/project",
      title: "test",
      version: "test",
      agent: Agent.ID.make("test"),
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("test"), (agent) => {
      agent.permissions = [{ action: "shell", resource: "*", effect: "ask" }]
    }),
  )
  const bus = yield* Bus.Service
  const replies: unknown[] = []
  const unsubscribe = yield* bus.listen((event) =>
    Effect.sync(() => {
      if (event.type === Permission.Event.Replied.type) replies.push(event.data)
    }),
  )
  yield* Effect.addFinalizer(() => unsubscribe)
  return { service: yield* Permission.Service, replies }
})

// Asks for COMMAND in a call of assistant message MESSAGE, as a tool does, and waits until the request is pending.
const assert = (id: string, command: string, message = "msg_one") =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const bus = yield* Bus.Service
    const asked = yield* Deferred.make<void>()
    const unsubscribe = yield* bus.listen((event) =>
      event.type === Permission.Event.Asked.type && (event.data as Permission.Request).id === id
        ? Deferred.succeed(asked, undefined).pipe(Effect.asVoid)
        : Effect.void,
    )
    const fiber = yield* service
      .assert({
        id: Permission.ID.make(id),
        sessionID,
        action: "shell",
        resources: [command],
        save: [`${command} *`],
        source: { type: "tool", messageID: message, id: `call_${id}` },
      })
      .pipe(Effect.forkScoped)
    yield* Deferred.await(asked)
    yield* unsubscribe
    return fiber
  })

const declined = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError)

const cancelled = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.CancelledError)

describe("what gave a permission request its reply", () => {
  it.effect("the user, for each reply a client gives", () =>
    Effect.gen(function* () {
      const { service, replies } = yield* setup
      const once = yield* assert("per_once", "ls")
      yield* service.reply({ requestID: Permission.ID.make("per_once"), reply: "once" })
      yield* Fiber.join(once)
      const rejected = yield* assert("per_reject", "rm x")
      yield* service.reply({ requestID: Permission.ID.make("per_reject"), reply: "reject" })
      expect(declined(yield* Fiber.await(rejected))).toBe(true)
      const always = yield* assert("per_always", "pwd")
      yield* service.reply({ requestID: Permission.ID.make("per_always"), reply: "always" })
      yield* Fiber.join(always)
      expect(replies).toEqual([
        { sessionID, requestID: "per_once", cause: "user", reply: "once" },
        { sessionID, requestID: "per_reject", cause: "user", reply: "reject" },
        { sessionID, requestID: "per_always", cause: "user", reply: "always" },
      ])
    }),
  )

  it.effect("a rejection of another request of the same message, for the rest of its batch", () =>
    Effect.gen(function* () {
      const { service, replies } = yield* setup
      const first = yield* assert("per_first", "ls")
      const sibling = yield* assert("per_sibling", "pwd")
      const other = yield* assert("per_other", "date", "msg_two")
      yield* service.reply({ requestID: Permission.ID.make("per_first"), reply: "reject" })
      expect(declined(yield* Fiber.await(first))).toBe(true)
      expect(declined(yield* Fiber.await(sibling))).toBe(true)
      expect(replies).toEqual([
        { sessionID, requestID: "per_first", cause: "user", reply: "reject" },
        { sessionID, requestID: "per_sibling", cause: "batch", reply: "reject" },
      ])
      yield* service.reply({ requestID: Permission.ID.make("per_other"), reply: "once" })
      yield* Fiber.join(other)
    }),
  )

  it.effect("an approval another request's always reply saved, for the requests it covers", () =>
    Effect.gen(function* () {
      const { service, replies } = yield* setup
      const first = yield* assert("per_first", "ls")
      const covered = yield* assert("per_covered", "ls", "msg_two")
      const other = yield* assert("per_other", "pwd", "msg_three")
      yield* service.reply({ requestID: Permission.ID.make("per_first"), reply: "always" })
      yield* Fiber.join(first)
      yield* Fiber.join(covered)
      expect(replies).toEqual([
        { sessionID, requestID: "per_first", cause: "user", reply: "always" },
        { sessionID, requestID: "per_covered", cause: "saved", reply: "always" },
      ])
      yield* service.reply({ requestID: Permission.ID.make("per_other"), reply: "once" })
      yield* Fiber.join(other)
    }),
  )

  it.effect("the Location closing, for every request still pending, which the user never answered", () =>
    Effect.gen(function* () {
      const { service, replies } = yield* setup
      const first = yield* assert("per_first", "ls")
      const sibling = yield* assert("per_sibling", "pwd")
      const other = yield* assert("per_other", "date", "msg_two")
      yield* service.close
      for (const fiber of [first, sibling, other]) expect(cancelled(yield* Fiber.await(fiber))).toBe(true)
      expect(replies).toEqual([
        { sessionID, requestID: "per_first", cause: "closed", reply: "reject" },
        { sessionID, requestID: "per_sibling", cause: "closed", reply: "reject" },
        { sessionID, requestID: "per_other", cause: "closed", reply: "reject" },
      ])
    }),
  )

  it.effect("the Session's deletion, for each of its requests, those of one message included", () =>
    Effect.gen(function* () {
      const { replies } = yield* setup
      const first = yield* assert("per_first", "ls")
      const sibling = yield* assert("per_sibling", "pwd")
      const other = yield* assert("per_other", "date", "msg_two")
      yield* (yield* Bus.Service).publish(SessionEvent.Deleted, { sessionID })
      for (const fiber of [first, sibling, other]) expect(declined(yield* Fiber.await(fiber))).toBe(true)
      expect(replies).toEqual([
        { sessionID, requestID: "per_first", cause: "deleted", reply: "reject" },
        { sessionID, requestID: "per_sibling", cause: "deleted", reply: "reject" },
        { sessionID, requestID: "per_other", cause: "deleted", reply: "reject" },
      ])
    }),
  )

  it.effect("the Session's move to another Location, for each of its requests", () =>
    Effect.gen(function* () {
      const { service, replies } = yield* setup
      const first = yield* assert("per_first", "ls")
      const other = yield* assert("per_other", "date", "msg_two")
      yield* InteractionSettlement.settle({ sessionID, cause: "moved", permission: service })
      for (const fiber of [first, other]) expect(declined(yield* Fiber.await(fiber))).toBe(true)
      expect(replies).toEqual([
        { sessionID, requestID: "per_first", cause: "moved", reply: "reject" },
        { sessionID, requestID: "per_other", cause: "moved", reply: "reject" },
      ])
    }),
  )
})
