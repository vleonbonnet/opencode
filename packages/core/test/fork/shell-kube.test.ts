import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"
import type { Permission } from "@opencode/schema/permission"
import { Agent } from "@opencode/core/agent"
import { Permission as PermissionService } from "@opencode/core/permission"
import { PermissionDelegation } from "@opencode/core/permission/delegation"
import { SessionSchema } from "@opencode/core/session/schema"
import { ShellAgentEnvironment } from "@opencode/core/shell/agent-environment"
import { ShellKube } from "@opencode/core/shell/kube"
import { ShellParse } from "@opencode/core/shell/parse"
import { ShellPolicy } from "@opencode/core/shell/policy"

const home = "/home/val"
const staging = "https://api.staging.example.test"
const prod = "https://api.prod.example.test"
const view = path.join(home, ".kube", "view")
// The kubeconfigs of the tests, by the KUBECONFIG list kubectl would merge: a personal staging one, a prod one, and a
// view one holding both clusters, staging current.
const configs: Record<string, ShellKube.Config> = {
  [path.join(home, ".kube", "staging")]: {
    "current-context": "staging",
    contexts: [{ name: "staging", context: { cluster: "staging" } }],
    clusters: [{ name: "staging", cluster: { server: staging } }],
  },
  [path.join(home, ".kube", "prod")]: {
    "current-context": "prod",
    contexts: [{ name: "prod", context: { cluster: "prod" } }],
    clusters: [{ name: "prod", cluster: { server: `${prod}/` } }],
  },
  [view]: {
    "current-context": "view-staging",
    contexts: [
      { name: "view-staging", context: { cluster: "staging" } },
      { name: "view-prod", context: { cluster: "prod" } },
    ],
    clusters: [
      { name: "staging", cluster: { server: staging } },
      { name: "prod", cluster: { server: prod } },
    ],
  },
  [path.join(home, ".kube", "config")]: { "current-context": "", contexts: [], clusters: [] },
}

// kubectl's merge of a KUBECONFIG list, of the files above: the first current context, and every context and cluster.
const merged = async (list: string): Promise<ShellKube.Config | undefined> => {
  const files = list.split(path.delimiter).flatMap((file) => (configs[file] ? [configs[file]] : []))
  if (files.length === 0) return undefined
  return {
    "current-context": files.find((file) => file["current-context"])?.["current-context"] ?? "",
    contexts: files.flatMap((file) => file.contexts ?? []),
    clusters: files.flatMap((file) => file.clusters ?? []),
  }
}

const writes = async (
  command: string,
  env: Record<string, string> = { KUBECONFIG: path.join(home, ".kube", "staging") },
) => {
  const shell = "/bin/bash"
  const scanned = await Effect.runPromise(ShellParse.scan(command, shell, "/work", { home }))
  return ShellKube.writes(
    scanned.commands.map((item) => item.resource),
    {
      shell,
      cwd: "/work",
      home,
      env,
      moves: scanned.directories.length > 0,
      view: merged,
    },
  )
}
const servers = async (command: string, env?: Record<string, string>) =>
  (await writes(command, env)).flatMap((item) => item.servers)

describe("ShellKube.writes", () => {
  test.each([
    "kubectl get pods -A",
    "kubectl -n x logs pod/y",
    "kubectl describe node a",
    "kubectl rollout status deploy/x",
    "kubectl auth can-i delete pods",
    "kubectl config view --minify",
    "kubectl wait --for=condition=Ready pod/x",
    "kubectl --context view-prod get secret x",
    "helm list -A",
    "helm status release",
    "helm --kube-context view-prod history release",
    "grep -rn 'kubectl delete' docs",
    "echo kubectl apply -f x",
  ])("finds no write in %s", async (command) => {
    expect(await writes(command)).toEqual([])
  })

  test("a write reaches the current context of the kubeconfig the command inherits", async () => {
    expect(await writes("kubectl delete pod x")).toEqual([{ command: "kubectl delete pod x", servers: [staging] }])
    expect(await servers("helm upgrade release chart")).toEqual([staging])
    expect(await servers("kubectl exec pod -- ls")).toEqual([staging])
    expect(await servers("kubectl rollout restart deploy/x")).toEqual([staging])
  })

  test("a command's own kubeconfig, context, cluster or server picks the cluster", async () => {
    expect(await servers(`kubectl --kubeconfig ${view} --context view-prod delete pod x`)).toEqual([prod])
    expect(await servers(`kubectl --kubeconfig=${view} --context=view-prod -n y apply -f z`)).toEqual([prod])
    expect(await servers(`kubectl apply -f z --kubeconfig ~/.kube/view --context view-prod`)).toEqual([prod])
    expect(await servers(`kubectl --kubeconfig ${view} --cluster prod delete pod x`)).toEqual([prod])
    expect(await servers(`kubectl --server ${prod.toUpperCase()}/ delete pod x`)).toEqual([prod])
    expect(await servers(`kubectl -s ${prod} delete pod x`)).toEqual([prod])
    expect(await servers(`helm upgrade r c --kubeconfig ${view} --kube-context view-prod`)).toEqual([prod])
    expect(await servers(`helm upgrade r c --kube-apiserver ${prod}`)).toEqual([prod])
  })

  test("a KUBECONFIG the call assigns anywhere adds its clusters, however it is written", async () => {
    for (const command of [
      "KUBECONFIG=~/.kube/prod kubectl delete pod x",
      "export KUBECONFIG=$HOME/.kube/prod; kubectl delete pod x",
      "export KUBECONFIG=${HOME}/.kube/prod\nkubectl delete pod x",
      "declare -x KUBECONFIG=/home/val/.kube/prod && kubectl delete pod x",
      "KUBECONFIG='/home/val/.kube/prod'; kubectl delete pod x",
      "sudo env KUBECONFIG=~/.kube/prod kubectl delete pod x",
      "KUBECONFIG=~/.kube/prod bash -c 'kubectl delete pod x'",
      "KUBECONFIG=~/.kube/prod:~/.kube/staging kubectl delete pod x",
    ])
      expect(await servers(command), command).toContain(prod)
    expect(await servers("HELM_KUBECONTEXT=view-prod helm upgrade r c", { KUBECONFIG: view })).toEqual([prod])
  })

  test("a context the call switches to counts every context of the kubeconfig", async () => {
    const found = await writes("kubectl config use-context view-prod && kubectl delete pod x", { KUBECONFIG: view })
    expect(found.find((item) => item.command === "kubectl delete pod x")?.servers).toEqual([prod, staging])
  })

  test("unsetting KUBECONFIG adds kubectl's default kubeconfig", async () => {
    expect(await servers("env -u KUBECONFIG kubectl delete pod x", { KUBECONFIG: view })).toContain("unknown")
    expect(await servers("unset KUBECONFIG; kubectl delete pod x", { KUBECONFIG: view })).toContain("unknown")
  })

  test("a cluster the check cannot tell is unknown", async () => {
    for (const command of [
      "KUBECONFIG=$OTHER kubectl delete pod x",
      "kubectl --kubeconfig $OTHER delete pod x",
      "kubectl --server $SERVER delete pod x",
      "ssh host kubectl delete pod x",
      "cd sub && KUBECONFIG=relative kubectl delete pod x",
      "kubectl --kubeconfig ~/.kube/missing delete pod x",
      "kubectl --context nowhere delete pod x",
    ])
      expect(await servers(command), command).toContain(ShellKube.UNKNOWN)
    expect(await servers("kubectl $VERB pod x")).toEqual([staging])
    expect(await servers("kubectl --context $NAME delete pod x", { KUBECONFIG: view })).toEqual([prod, staging])
  })

  test("a command behind runners counts once", async () => {
    expect(await writes("sudo kubectl delete pod x")).toEqual([{ command: "kubectl delete pod x", servers: [staging] }])
  })

  test("another machine's command reaches an unknown cluster", async () => {
    const found = await ShellKube.writes(["kubectl delete pod x"], {
      shell: "/bin/bash",
      cwd: "/work",
      home: undefined,
      env: {},
      view: async () => {
        throw new Error("read another machine's kubeconfig")
      },
    })
    expect(found).toEqual([{ command: "kubectl delete pod x", servers: [ShellKube.UNKNOWN] }])
  })
})

describe("ShellKube.request", () => {
  test("names each server once and saves none it cannot tell", async () => {
    const request = await ShellKube.request(
      ["kubectl delete pod x", "kubectl --kubeconfig $X apply -f y"],
      {
        shell: "/bin/bash",
        cwd: "/work",
        home,
        env: { KUBECONFIG: path.join(home, ".kube", "staging") },
        view: async (list) => configs[list],
      },
      { command: "c" },
    )
    expect(request).toEqual({
      action: "kube.write",
      resources: [staging, ShellKube.UNKNOWN],
      save: [staging],
      metadata: {
        command: "c",
        writes: [
          { command: "kubectl delete pod x", servers: [staging] },
          { command: "kubectl --kubeconfig $X apply -f y", servers: [ShellKube.UNKNOWN] },
        ],
      },
    })
    expect(
      await ShellKube.request(["kubectl get pods"], {
        shell: "/bin/bash",
        cwd: "/",
        home,
        env: {},
        view: async () => undefined,
      }),
    ).toBeUndefined()
  })
})

// Real kubeconfig files read by the real kubectl, as the hooks of other agents read them.
const kubectl = Bun.which("kubectl") ? describe : describe.skip
kubectl("ShellPolicy decides Kubernetes writes by the server they reach", () => {
  const rule = (action: string, resource: string, effect: Permission.Effect, message?: string): Permission.Rule => ({
    action,
    resource,
    effect,
    ...(message === undefined ? {} : { message }),
  })
  const build = [
    rule("shell", "*", "allow"),
    rule("kube.write", "*", "allow"),
    rule("kube.write", `${prod}*`, "ask"),
    rule("kube.write", ShellKube.UNKNOWN, "ask"),
  ]
  const plan = [...build, rule("kube.write", "*", "deny", "Plan is read-only.")]
  const yaml = (server: string) =>
    [
      "apiVersion: v1",
      "kind: Config",
      "current-context: c",
      "contexts:",
      "- name: c",
      "  context: {cluster: k}",
      "clusters:",
      "- name: k",
      `  cluster: {server: "${server}"}`,
      "",
    ].join("\n")
  const decide = async (command: string, rules: Permission.Ruleset) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "shell-kube-"))
    try {
      await fs.mkdir(path.join(directory, ".kube"))
      await fs.writeFile(path.join(directory, ".kube", "staging"), yaml(staging))
      await fs.writeFile(path.join(directory, ".kube", "prod"), yaml(prod))
      return await ShellPolicy.decide({
        command,
        shell: "/bin/bash",
        cwd: directory,
        rules,
        home: directory,
        env: { PATH: process.env.PATH, KUBECONFIG: path.join(directory, ".kube", "staging") },
      })
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  }

  test("a staging write runs, a prod write asks, and plan denies both", async () => {
    expect(await decide("kubectl delete pod x", build)).toEqual({ effect: "allow" })
    expect(await decide("kubectl get pods", plan)).toEqual({ effect: "allow" })
    expect(await decide("KUBECONFIG=~/.kube/prod kubectl delete pod x", build)).toEqual({
      effect: "ask",
      resource: prod,
      rule: rule("kube.write", `${prod}*`, "ask"),
      spelling: prod,
      reason: `OpenCode rule "kube.write ${prod}*" asks before \`kubectl delete pod x\` changes ${prod}`,
      kube: { command: "kubectl delete pod x", server: prod },
    })
    expect(await decide("kubectl --kubeconfig $K delete pod x", build)).toMatchObject({
      effect: "ask",
      resource: ShellKube.UNKNOWN,
      reason: expect.stringContaining("changes a cluster it cannot tell"),
    })
    expect(await decide("kubectl delete pod x", plan)).toMatchObject({
      effect: "deny",
      reason: "Permission denied: kube.write. Plan is read-only.",
    })
  })

  test("a shell rule that asks or denies decides first", async () => {
    expect(
      await decide("KUBECONFIG=~/.kube/prod kubectl delete pod x", [
        ...build,
        rule("shell", "kubectl delete *", "ask"),
      ]),
    ).toMatchObject({
      effect: "ask",
      rule: rule("shell", "kubectl delete *", "ask"),
      spelling: "kubectl delete pod x",
    })
  })
})

describe("ShellAgentEnvironment.variables", () => {
  const session = (delegators: SessionSchema.Info["delegators"] = []) =>
    ({
      id: SessionSchema.ID.make("ses_child"),
      agent: Agent.ID.make("general"),
      delegators,
    }) as unknown as SessionSchema.Info
  const agents: Record<string, Partial<Agent.Info>> = {
    general: { environment: { KUBECONFIG: "/personal", OTHER: "general" } },
    plan: { environment: { KUBECONFIG: "/read-only" } },
    build: {},
  }
  const run = (target: SessionSchema.Info, agent?: Agent.ID) =>
    Effect.runPromise(
      ShellAgentEnvironment.variables(target, agent).pipe(
        Effect.provideService(Agent.Service, {
          get: (id: Agent.ID) => Effect.succeed(agents[id] as Agent.Info | undefined),
          resolve: (id?: string) => Effect.succeed(agents[id ?? "build"] as Agent.Info | undefined),
        } as unknown as Agent.Interface),
        Effect.provideService(PermissionService.Service, {
          ceilings: (item: SessionSchema.Info) =>
            Effect.succeed((item.delegators ?? []).map((delegator) => ({ delegator, rules: [] }))),
        } as unknown as PermissionService.Interface),
      ),
    )

  test("are the agent's own, or the session's agent's", async () => {
    expect(await run(session())).toEqual({ KUBECONFIG: "/personal", OTHER: "general" })
    expect(await run(session(), Agent.ID.make("build"))).toEqual({})
  })

  test("take plan's over the agent's once plan delegated the session or an ancestor", async () => {
    const parent = SessionSchema.ID.make("ses_parent")
    expect(await run(session([{ sessionID: parent, agent: PermissionDelegation.plan }]))).toEqual({
      KUBECONFIG: "/read-only",
      OTHER: "general",
    })
    expect(await run(session([{ sessionID: parent, agent: Agent.ID.make("build") }]))).toEqual({
      KUBECONFIG: "/personal",
      OTHER: "general",
    })
  })
})
