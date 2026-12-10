import { $ } from "bun"
import { describe, expect } from "bun:test"
import { realpathSync } from "node:fs"
import fs from "fs/promises"
import path from "path"
import { Effect, Exit } from "effect"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { Permission } from "@opencode/core/permission"
import { Shell } from "@opencode/core/shell"
import { ID } from "@opencode/schema/shell"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import type { Tool } from "@opencode/core/tool"
import type { FileDiff } from "@opencode/schema/file-diff"
import { initGit } from "../../fixture/git"
import { withTempDir } from "../../fixture/tmpdir"
import { executeTool, toolIdentity } from "../../lib/tool"

// The upstream layers provide what these effects need. Their service types are local to the upstream file, so the
// hand-off leaves the requirements unchecked, and a missing service fails the test when it runs.
// oxlint-disable-next-line typescript-eslint/no-explicit-any
type Provided = any
type Live = (name: string, body: () => Effect.Effect<unknown, unknown, Provided>, opts?: number) => void
interface Suite {
  readonly live: Live & { readonly skip: Live }
}

/** The shell tool harness of the upstream ShellTool tests, which host these. */
export interface Harness {
  readonly it: Suite
  readonly permissionIt: Suite
  readonly reset: () => void
  readonly assertions: ReadonlyArray<Permission.AssertInput>
  readonly call: (input: typeof ShellTool.Input.Type, id?: string) => Parameters<Tool.Snapshot["execute"]>[0]
  readonly withSession: <A, E, R>(
    directory: string,
    body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, unknown, unknown>
  readonly withScanner: <A, E, R>(
    body: (registry: Tool.Interface, fixture: { active: string; outside: string }) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, unknown, unknown>
  readonly runPermissionCommand: (
    registry: Tool.Interface,
    command: string,
    marker: string,
    replies: ReadonlyArray<Permission.Reply>,
  ) => Effect.Effect<
    { readonly exit: Exit.Exit<unknown, unknown>; readonly requests: ReadonlyArray<Permission.Request> },
    unknown,
    unknown
  >
}

const isWindows = process.platform === "win32"
const idleCommand = isWindows ? "Start-Sleep -Seconds 60" : "sleep 60"

export const forkTests = (harness: Harness) => {
  const { it, permissionIt, reset, assertions, call, withSession, withScanner, runPermissionCommand } = harness

  describe("ShellTool scanner permissions (fork)", () => {
    const test = process.platform === "win32" || !Bun.which("sh") ? permissionIt.live.skip : permissionIt.live

    test("a denial reaches the command behind runners and an option cluster", () =>
      withScanner((registry, fixture) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "rm -r *", effect: "deny" },
              ]
            }),
          )
          const victim = path.join(fixture.active, "victim")
          yield* Effect.promise(() => fs.mkdir(victim))
          const result = yield* runPermissionCommand(registry, "env nice -n 5 rm -rf victim", victim, [])
          expect(result.requests).toEqual([])
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
          })
          expect(yield* Effect.promise(() => fs.stat(victim).then((stat) => stat.isDirectory()))).toBe(true)
        }),
      ))

    test("a rule on heredoc text applies to bodies a shell runs, not to data", () =>
      withScanner((registry, fixture) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "*kanopy-oidc*", effect: "deny" },
              ]
            }),
          )
          const notes = path.join(fixture.active, "notes")
          const data = yield* runPermissionCommand(registry, "cat > notes <<'EOF'\nkanopy-oidc\nEOF", notes, [])
          expect(data.requests).toEqual([])
          expect(data.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
          expect(yield* Effect.promise(() => Bun.file(notes).text())).toBe("kanopy-oidc\n")

          const marker = path.join(fixture.active, "marker")
          const script = yield* runPermissionCommand(
            registry,
            "sh <<'EOF'\nprintf kanopy-oidc > marker\nEOF",
            marker,
            [],
          )
          expect(script.requests).toEqual([])
          expect(script.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }),
      ))

    test("a command runs with its agent's environment", () =>
      withScanner((registry, fixture) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [{ action: "shell", resource: "*", effect: "allow" }]
              agent.environment = { FORK_AGENT_VARIABLE: "agent-value" }
            }),
          )
          const marker = path.join(fixture.active, "marker")
          const result = yield* runPermissionCommand(registry, 'printf "$FORK_AGENT_VARIABLE" > marker', marker, [])
          expect(result.requests).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("agent-value")
        }),
      ))

    // The agent's KUBECONFIG names the cluster a write reaches; kubectl itself reads the file, so the test needs it.
    const kube =
      process.platform === "win32" || !Bun.which("sh") || !Bun.which("kubectl")
        ? permissionIt.live.skip
        : permissionIt.live
    kube("a Kubernetes write asks or is denied by the API server it reaches", () =>
      withScanner((registry, fixture) =>
        Effect.gen(function* () {
          const server = "https://api.prod.fork.test"
          const kubeconfig = path.join(fixture.outside, "kubeconfig")
          yield* Effect.promise(() =>
            fs.writeFile(
              kubeconfig,
              `current-context: c\ncontexts:\n- name: c\n  context: {cluster: k}\nclusters:\n- name: k\n  cluster: {server: "${server}/"}\n`,
            ),
          )
          const agents = yield* Agent.Service
          const rules = (effect: Permission.Rule["effect"]) =>
            agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [
                  { action: "shell", resource: "*", effect: "allow" },
                  { action: "kube.write", resource: "*", effect: "allow" },
                  { action: "kube.write", resource: `${server}*`, effect },
                ]
                agent.environment = { KUBECONFIG: kubeconfig }
              }),
            )
          const marker = path.join(fixture.active, "marker")
          yield* rules("ask")
          const asked = yield* runPermissionCommand(registry, "kubectl delete pod x; printf done > marker", marker, [
            "reject",
          ])
          expect(asked.requests).toMatchObject([
            {
              action: "kube.write",
              resources: [server],
              metadata: { writes: [{ command: "kubectl delete pod x", servers: [server] }] },
            },
          ])
          yield* rules("deny")
          const denied = yield* runPermissionCommand(registry, "kubectl delete pod x; printf done > marker", marker, [])
          expect(denied.requests).toEqual([])
          expect(denied.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: kube.write") } },
          })
          const read = yield* runPermissionCommand(
            registry,
            "printf done > marker; kubectl version --client >/dev/null",
            marker,
            [],
          )
          expect(read.requests).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("done")
        }),
      ),
    )
  })

  describe("ShellTool (fork)", () => {
    it.live(
      "names the command, directory, shell and timeout of a permission request",
      () =>
        withTempDir((tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: "printf one && printf two" }, "call-compound")),
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                expect(assertions).toHaveLength(1)
                expect(assertions[0]).toMatchObject({
                  resources: ["printf one", "printf two"],
                  metadata: {
                    command: "printf one && printf two",
                    cwd: realpathSync(tmp.path),
                    shell: expect.any(String),
                    timeout: ShellTool.DEFAULT_TIMEOUT_MS,
                  },
                })
              }),
            ),
          )
        }),
      15_000,
    )

    it.live("tells the model to stop and rerun a timed-out command blocked on interactive input", () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call({ command: idleCommand, timeout: 10 }))
            const text = result.content?.map((item) => (item.type === "text" ? item.text : "")).join("\n") ?? ""
            expect(text).toContain("was moved to the background")
            expect(text).toMatch(
              /\nIf it is blocked on interactive input, stop it( by its PID)? and run it again so that it does not prompt\./,
            )
            // The command keeps running in the background until stopped.
            const id = ID.make(String(result.metadata?.shellID))
            expect(yield* (yield* Job.Service).cancel(id)).toMatchObject({ id, status: "cancelled" })
            expect((yield* (yield* Shell.Service).wait(id)).status).toBe("killed")
          }),
        )
      }),
    )
  })

  describe("ShellTool changed files (fork)", () => {
    it.live("reports the files a command changed, named from the Location as edits are", () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          if (isWindows) return
          reset()
          const location = path.join(tmp.path, "sub")
          yield* Effect.promise(async () => {
            await fs.mkdir(location)
            await fs.writeFile(path.join(location, "tracked.txt"), "one\n")
            await fs.writeFile(path.join(location, "gone.txt"), "gone\n")
            await initGit(tmp.path)
            await $`git add -A && git commit -qm initial`.cwd(tmp.path).quiet()
          })
          const settled = yield* withSession(location, (registry) =>
            executeTool(
              registry,
              call(
                { command: "printf 'two\\n' > tracked.txt; printf 'new\\n' > added.txt; rm gone.txt" },
                "call-changes",
              ),
            ),
          )
          expect(settled.status).toBe("completed")
          const files = (settled.metadata as { files?: FileDiff.Info[] }).files ?? []
          expect(files.map((file) => [file.file, file.status, file.additions, file.deletions]).sort()).toEqual([
            ["added.txt", "added", 1, 0],
            ["gone.txt", "deleted", 0, 1],
            ["tracked.txt", "modified", 1, 1],
          ])
          expect(files.find((file) => file.file === "tracked.txt")?.patch).toMatch(/-one\n\+two/)
          expect(settled.metadata).not.toHaveProperty("filesOmitted")
        }),
      ),
    )

    it.live("reports no files for a command that changes none, nor for a background one", () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          if (isWindows) return
          reset()
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(tmp.path, "tracked.txt"), "one\n")
            await initGit(tmp.path)
            await $`git add -A && git commit -qm initial`.cwd(tmp.path).quiet()
          })
          const [quiet, background] = yield* withSession(tmp.path, (registry) =>
            Effect.all([
              executeTool(registry, call({ command: "cat tracked.txt" }, "call-read")),
              executeTool(registry, call({ command: "printf 'two\\n' > tracked.txt", background: true }, "call-bg")),
            ]),
          )
          expect(quiet.status).toBe("completed")
          expect(quiet.metadata).not.toHaveProperty("files")
          expect(background.metadata).not.toHaveProperty("files")
        }),
      ),
    )

    it.live("keeps the diffs of the first changed files and counts the others", () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          if (isWindows) return
          reset()
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(tmp.path, "keep.txt"), "keep\n")
            await initGit(tmp.path)
            await $`git add -A && git commit -qm initial`.cwd(tmp.path).quiet()
          })
          const settled = yield* withSession(tmp.path, (registry) =>
            executeTool(
              registry,
              call({ command: 'for i in $(seq 1 53); do printf "$i\\n" > "file-$i.txt"; done' }, "call-many"),
            ),
          )
          expect((settled.metadata as { files?: FileDiff.Info[] }).files).toHaveLength(50)
          expect(settled.metadata).toMatchObject({ filesOmitted: 3 })
        }),
      ),
    )
  })
}
