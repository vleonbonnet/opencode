import { describe, expect } from "bun:test"
import { Document, Info } from "@opencode/schema/config"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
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
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"

// The permission service of the upstream Permission tests, with the config policies each test sets.
const current = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
)
const configTest = Config.testLayer()
const it = testEffect(
  Layer.merge(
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
      [Location.node.replace(current), Config.node.replace(configTest)],
    ),
    configTest,
  ),
)

const decode = Schema.decodeUnknownSync(Info)
const policy = (action: ConfigPolicy.Action, effect: ConfigPolicy.Effect, resource: string): ConfigPolicy.Info => ({
  action,
  resource,
  effect,
})

// A Session whose agent allows everything, under POLICIES.
const setup = (...policies: ConfigPolicy.Info[]) =>
  Effect.gen(function* () {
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
        id: Session.ID.make("ses_test"),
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
        agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
      }),
    )
    const config = yield* Config.Test
    yield* config.setEntries([new Document({ type: "document", info: decode({ policies }) })])
  })

// A quoted command, which the shell scanner also spells unquoted.
const command = (alternates?: string[][]): Permission.AssertInput => ({
  sessionID: Session.ID.make("ses_test"),
  action: "shell",
  resources: [`kubectl "delete" pod x`],
  ...(alternates ? { alternates } : {}),
})

describe("managed policy", () => {
  it.live("denies a resource when a tool.use policy denies any of its spellings", () =>
    Effect.gen(function* () {
      yield* setup(policy("tool.use", "allow", "shell:*"), policy("tool.use", "deny", "shell:kubectl delete *"))
      const permission = yield* Permission.Service
      expect((yield* permission.ask(command())).effect).toBe("allow")
      expect((yield* permission.ask(command([["kubectl delete pod x"]]))).effect).toBe("deny")
    }),
  )

  it.live("requires a fresh decision when experimental.tool.auto denies any spelling", () =>
    Effect.gen(function* () {
      yield* setup(policy("experimental.tool.auto", "deny", "shell:kubectl delete *"))
      const permission = yield* Permission.Service
      expect((yield* permission.ask(command())).effect).toBe("allow")
      const asked = yield* permission.ask(command([["kubectl delete pod x"]]))
      expect(asked.effect).toBe("ask")
      expect((yield* permission.get(asked.id))?.metadata?.required).toBe(true)
    }),
  )
})
