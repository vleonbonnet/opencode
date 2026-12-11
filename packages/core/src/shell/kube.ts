export * as ShellKube from "./kube.js"

import { execFile } from "child_process"
import path from "path"
import { ShellScan } from "./scan.js"
import { ShellUnwrap } from "./unwrap.js"

/**
 * The Kubernetes writes a shell command makes, and the API servers they may reach, so that a rule can tell a write to one
 * cluster from a write to another: `kube.write` rules match the server, as `https://api.prod.example.com*`. A server the
 * check cannot tell is UNKNOWN, so a rule can ask before it.
 *
 * The check reads the `kubectl` and `helm` commands the shell scan found. It errs towards more servers: a command reaches
 * every kubeconfig the call names in a `KUBECONFIG` assignment, besides the one it inherits, and every context of those
 * files once the call changes one. Reads (`get`, `logs`, `helm list`, …) reach none. These checks guide an agent; they do
 * not sandbox the programs a command runs, which may call the API themselves.
 */

export const action = "kube.write"
export const UNKNOWN = "unknown"

export type Write = {
  /** The command as the scan lists it. */
  readonly command: string
  /** The API servers it may reach, normalized; UNKNOWN for one the check cannot tell. */
  readonly servers: readonly string[]
}

/** A kubeconfig as `kubectl config view -o json` prints it: the merge of the files of one KUBECONFIG list. */
export type Config = {
  readonly "current-context"?: string
  readonly contexts?: ReadonlyArray<{ readonly name: string; readonly context?: { readonly cluster?: string } }> | null
  readonly clusters?: ReadonlyArray<{ readonly name: string; readonly cluster?: { readonly server?: string } }> | null
}

export type Options = {
  /** The shell running the command. */
  readonly shell: string
  /** The command's working directory. */
  readonly cwd: string
  /** The home `~` and `$HOME` name; none when the command runs on another machine, whose files the check cannot read. */
  readonly home: string | undefined
  /** The environment the command starts with. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Whether the call changes the working directory, which leaves a relative kubeconfig path unknown. */
  readonly moves?: boolean
  /** Reads a KUBECONFIG list as kubectl merges it; undefined when it cannot be read. Tests replace it. */
  readonly view?: (list: string, env: Readonly<Record<string, string | undefined>>) => Promise<Config | undefined>
  /** The system whose paths the command names, the host's unless a test names another. */
  readonly platform?: NodeJS.Platform
  /**
   * Turns absolute MSYS paths into the Windows paths MSYS hands kubectl, one for each, in order; undefined when it
   * cannot. Tests replace it.
   */
  readonly windowsPaths?: (paths: readonly string[], shell: string) => Promise<readonly string[] | undefined>
}

const PROGRAMS = new Set(["kubectl", "helm"])
// Programs that run the rest of their command on another machine, whose kubeconfig the check cannot read.
const REMOTE = new Set(["ssh"])

// Options of kubectl that take the next word as their value, wherever they appear.
const KUBECTL_VALUES = new Set([
  "-n",
  "--namespace",
  "--context",
  "--cluster",
  "--user",
  "--kubeconfig",
  "-s",
  "--server",
  "--token",
  "--as",
  "--as-group",
  "--as-uid",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--cache-dir",
  "--request-timeout",
  "--tls-server-name",
  "--username",
  "--password",
  "-v",
  "--v",
  "--vmodule",
  "--log-file",
  "--log-dir",
  "--profile",
  "--profile-output",
])
const HELM_VALUES = new Set([
  "-n",
  "--namespace",
  "--kube-context",
  "--kubeconfig",
  "--kube-apiserver",
  "--kube-token",
  "--kube-as-user",
  "--kube-as-group",
  "--kube-ca-file",
  "--kube-tls-server-name",
  "--registry-config",
  "--repository-cache",
  "--repository-config",
  "--burst-limit",
  "--qps",
  "--content-cache",
])

// The commands that only read: a verb, or a verb and the subcommand after it. Any other command writes.
const KUBECTL_READS = new Set([
  "",
  "get",
  "describe",
  "logs",
  "events",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "version",
  "cluster-info",
  "completion",
  "help",
  "options",
  "wait",
  "diff",
  "kustomize",
  "auth can-i",
  "auth whoami",
  "rollout status",
  "rollout history",
  "config view",
  "config get-contexts",
  "config get-clusters",
  "config get-users",
  "config current-context",
  "plugin list",
])
const KUBECTL_GROUPS = new Set(["auth", "rollout", "config", "plugin"])
const HELM_READS = new Set([
  "",
  "list",
  "ls",
  "status",
  "get",
  "history",
  "hist",
  "show",
  "inspect",
  "template",
  "search",
  "version",
  "env",
  "lint",
  "verify",
  "help",
  "completion",
  "diff",
  "repo list",
  "repo ls",
  "dependency list",
  "dependency ls",
  "dep list",
  "dep ls",
  "plugin list",
  "plugin ls",
])
const HELM_GROUPS = new Set(["repo", "dependency", "dep", "plugin"])

// A word whose value the check cannot know.
const DYNAMIC = Symbol("dynamic")
type Value = string | typeof DYNAMIC

type Program = {
  readonly command: string
  readonly name: string
  readonly verb: string
  readonly options: ReadonlyMap<string, Value>
  // A command the scan could not read again, whose cluster the check cannot tell.
  readonly unread?: true
}

/**
 * The permission request for the writes of the commands RESOURCES lists, or none when they write nothing: one resource
 * for each API server they may reach. An approval saved for the session covers the servers it names, never UNKNOWN.
 */
export async function request(resources: readonly string[], options: Options, metadata?: Record<string, unknown>) {
  const found = await writes(resources, options)
  if (found.length === 0) return undefined
  const servers = [...new Set(found.flatMap((item) => item.servers))].toSorted()
  return {
    action,
    resources: servers,
    save: servers.filter((server) => server !== UNKNOWN),
    metadata: { ...metadata, writes: found } as Record<string, unknown>,
  }
}

/** The writes of the commands RESOURCES lists, as the shell scan found them in one call. */
export async function writes(resources: readonly string[], options: Options): Promise<Write[]> {
  const found = facts(resources, options.shell)
  const programs = found.programs.filter((item) => !reads(item))
  if (programs.length === 0) return []
  const resolve = resolver(options, found)
  const resolved = await Promise.all(programs.map(async (item) => [item.command, await resolve(item)] as const))
  const servers = new Map<string, Set<string>>()
  for (const [command, reached] of resolved)
    servers.set(command, new Set([...(servers.get(command) ?? []), ...reached]))
  return [...servers].map(([command, reached]) => ({ command, servers: [...reached].toSorted() }))
}

type Facts = {
  programs: Program[]
  // The KUBECONFIG values the call assigns, and whether it unsets the variable.
  kubeconfigs: Value[]
  unset: boolean
  // The values the call gives helm's context and API server variables.
  helmContexts: Value[]
  helmServers: Value[]
  // Whether a command of the call runs on another machine, or changes a kubeconfig's contexts.
  remote: boolean
  mutates: boolean
}

function facts(resources: readonly string[], shell: string): Facts {
  const powershell = isPowerShell(shell)
  const result: Facts = {
    programs: [],
    kubeconfigs: [],
    unset: false,
    helmContexts: [],
    helmServers: [],
    remote: false,
    mutates: false,
  }
  const assign = (word: string) => {
    const at = word.indexOf("=")
    if (at <= 0) return
    const name = word.slice(0, at)
    const value = word.slice(at + 1)
    const known = ShellUnwrap.dynamic(value) ? DYNAMIC : value
    if (name === "KUBECONFIG") result.kubeconfigs.push(raw(value, known))
    if (name === "HELM_KUBECONTEXT") result.helmContexts.push(known === DYNAMIC ? DYNAMIC : ShellUnwrap.literal(value))
    if (name === "HELM_KUBEAPISERVER") result.helmServers.push(known === DYNAMIC ? DYNAMIC : ShellUnwrap.literal(value))
  }
  const take = (view: ShellUnwrap.View, command: string, read: (word: string) => Value) => {
    const name = (ShellUnwrap.CASELESS ? view.name.toLowerCase() : view.name).replace(/\.exe$/, "")
    if (REMOTE.has(name)) result.remote = true
    // `env -u KUBECONFIG`, `env --unset=KUBECONFIG` and `env -i` leave the command kubectl's default kubeconfig.
    if (
      name === "env" &&
      view.args.some((arg) => /KUBECONFIG$/.test(arg) || /^(?:-i|--ignore-environment|-)$/.test(arg))
    )
      result.unset = true
    if (!PROGRAMS.has(name)) return
    const program = parse(name, view, command, read)
    if (name === "kubectl" && program.verb.startsWith("config ") && !reads(program)) result.mutates = true
    result.programs.push(program)
  }
  for (const resource of resources) {
    if (powershell && /\$env:(?:KUBECONFIG|HELM_KUBE)/i.test(resource)) result.kubeconfigs.push(DYNAMIC)
    const scanned = powershell ? ShellScan.scanPowerShell(resource) : ShellScan.statements(resource, "bash")
    if (scanned.kind === "opaque") {
      // A command the scan cannot read again writes to an unknown cluster when it may run kubectl or helm.
      if (/\b(?:kubectl|helm)\b/i.test(resource))
        result.programs.push({ command: resource, name: "kubectl", verb: "?", options: new Map(), unread: true })
      continue
    }
    const places = "places" in scanned ? (scanned as ShellScan.Statements & { kind: "scanned" }).places : undefined
    for (const item of scanned.commands) {
      if (powershell) {
        const found = powershellView(item.words, item.rawWords)
        if (found) take(found.view, found.command, powershellValue)
        continue
      }
      if (item.declaration) {
        for (const statement of ShellUnwrap.declarations(item.rawWords)) {
          if (statement.words[0] === "unset" && statement.words.includes("KUBECONFIG")) result.unset = true
          for (const word of statement.words.slice(1)) assign(word)
        }
        continue
      }
      if (item.assignment) {
        for (const word of item.rawWords) assign(word)
        continue
      }
      for (const prefix of places?.get(item)?.assignments ?? []) assign(prefix.raw)
      const found = ShellUnwrap.unwrap(item.rawWords, "bash")
      for (const word of found.assignments) assign(word)
      for (const view of found.views) take(view, ShellUnwrap.text(view), bashValue)
    }
  }
  return result
}

// A word's value as bash passes it, or DYNAMIC when only the run can tell it.
function bashValue(word: string): Value {
  return ShellUnwrap.dynamic(word) ? DYNAMIC : ShellUnwrap.literal(word)
}

// A word of a PowerShell command, its quotes and escapes already gone: a variable, a subexpression or a `~`, which
// PowerShell may expand for a native program, is DYNAMIC.
function powershellValue(word: string): Value {
  return /\$|^@?\(|^~/.test(word) ? DYNAMIC : word
}

// A PowerShell command as PowerShell reads its words, and its text as written; the call operator runs the word after.
function powershellView(words: readonly string[], rawWords: readonly string[]) {
  const at = words[0] === "&" || words[0] === "." ? 1 : 0
  const program = words[at]
  if (program === undefined) return undefined
  const name = program
    .slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1)
    .replace(/\.(?:exe|cmd|bat|com)$/i, "")
  return { view: { name, program, args: words.slice(at + 1) }, command: rawWords.slice(at).join(" ") }
}

// The value of a KUBECONFIG assignment as bash expands it: `~` at the start of each of its paths, and $HOME.
function raw(value: string, known: Value): Value {
  const home = value.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, "\0HOME\0")
  if (known === DYNAMIC && ShellUnwrap.dynamic(home)) return DYNAMIC
  return ShellUnwrap.literal(home)
}

// A kubectl or helm command: its verb, with the subcommand of a group, and the options that pick a cluster. READ gives
// a word's value as the shell passes it.
function parse(name: string, view: ShellUnwrap.View, command: string, read: (word: string) => Value): Program {
  const values = name === "helm" ? HELM_VALUES : KUBECTL_VALUES
  const groups = name === "helm" ? HELM_GROUPS : KUBECTL_GROUPS
  const options = new Map<string, Value>()
  const positional: Value[] = []
  const args = view.args
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    // An option written with its value, as `--kubeconfig=$K` or `-s$S`, is that option whether or not its value is
    // known.
    const joined = /^(--[A-Za-z][\w-]*)=(.*)$/s.exec(word) ?? /^(-[A-Za-z])=?(.+)$/s.exec(word)
    if (joined && (joined[1].startsWith("--") || values.has(joined[1]))) {
      options.set(joined[1], read(joined[2]))
      continue
    }
    const value = read(word)
    if (value === "--") break
    if (value === DYNAMIC || !value.startsWith("-") || value === "-") {
      positional.push(value)
      continue
    }
    const equals = value.indexOf("=")
    if (value.startsWith("--") && equals > 0) {
      options.set(value.slice(0, equals), value.slice(equals + 1))
      continue
    }
    if (values.has(value)) {
      const next = args[index + 1]
      options.set(value, next === undefined ? "" : read(next))
      index++
      continue
    }
    // A short option with its value attached, as `-nprod` or `-s=https://…`.
    const short = value.slice(0, 2)
    if (!value.startsWith("--") && values.has(short)) options.set(short, value.slice(value[2] === "=" ? 3 : 2))
  }
  const first = positional[0]
  const second = positional[1]
  const verb =
    first === undefined
      ? ""
      : first === DYNAMIC
        ? "?"
        : groups.has(first) && second !== undefined
          ? `${first} ${second === DYNAMIC ? "?" : second}`
          : first
  return { command, name, verb, options }
}

function reads(program: Program) {
  return (program.name === "helm" ? HELM_READS : KUBECTL_READS).has(program.verb)
}

function resolver(options: Options, found: Facts) {
  const home = options.home
  const view = options.view ?? kubectlView
  const platform = options.platform ?? process.platform
  const paths = platform === "win32" ? path.win32 : path.posix
  // On Windows a POSIX shell is MSYS's, Git Bash's among them, which hands kubectl the paths a command writes as
  // Windows ones. WSL's runs the command in Linux, whose files the check cannot read.
  const msys = platform === "win32" && !isPowerShell(options.shell)
  const wsl = msys && /(?:^|[\\/])(?:(?:system32|sysnative)[\\/]bash|wsl)(?:\.exe)?$/i.test(options.shell)
  const views = new Map<string, Promise<Config | undefined>>()
  const read = (list: string) => {
    if (!views.has(list))
      views.set(
        list,
        view(list, options.env).catch(() => undefined),
      )
    return views.get(list)!
  }
  // The paths of a KUBECONFIG list the command writes, as MSYS hands them to kubectl: a list whose paths are all
  // absolute once bash expanded `~` and $HOME becomes Windows paths; any other value stays as written, a Windows list.
  const msysPaths = async (value: string, home: string) => {
    const homed = (item: string) => /^(?:\0HOME\0|~(?=$|\/))/.test(item)
    const items = value.split(":").filter(Boolean)
    if (!items.length || !items.every((item) => item.startsWith("/") || homed(item))) return value.split(";")
    if (items.some((item) => item.slice(1).includes("\0HOME\0"))) return undefined
    const posix = items.filter((item) => !homed(item))
    const converted = posix.length ? await (options.windowsPaths ?? cygpath)(posix, options.shell) : []
    if (converted?.length !== posix.length) return undefined
    let next = 0
    return items.map((item) => (homed(item) ? item.replace(/^(?:\0HOME\0|~)/, home) : converted[next++]))
  }
  // A KUBECONFIG list with each of its paths absolute, or undefined when one cannot be known. WRITTEN when the
  // command names it, rather than the environment holding it.
  const list = async (value: Value, written: boolean) => {
    if (value === DYNAMIC || home === undefined) return undefined
    const items =
      written && msys
        ? await msysPaths(value, home)
        : value.split(paths.delimiter).map((item) => item.replaceAll("\0HOME\0", home).replace(/^~(?=$|[\\/])/, home))
    if (items === undefined) return undefined
    const absolute = items.filter(Boolean)
    if (absolute.some((item) => !paths.isAbsolute(item) && options.moves)) return undefined
    return absolute.map((item) => paths.resolve(options.cwd, item)).join(paths.delimiter)
  }
  return async (program: Program): Promise<string[]> => {
    // Another machine's kubeconfig is not this one's.
    if (program.unread || home === undefined || found.remote || wsl) return [UNKNOWN]
    const inherited = options.env.KUBECONFIG || paths.join(home, ".kube", "config")
    const own = (key: string) => program.options.get(key)
    const server = program.name === "helm" ? own("--kube-apiserver") : (own("--server") ?? own("-s"))
    if (server !== undefined) return [server === DYNAMIC ? UNKNOWN : normalize(server)]
    const servers: string[] = []
    if (program.name === "helm")
      for (const value of found.helmServers) servers.push(value === DYNAMIC ? UNKNOWN : normalize(value))
    const kubeconfig = own("--kubeconfig")
    const lists = await Promise.all(
      kubeconfig !== undefined
        ? [list(kubeconfig, true)]
        : [
            list(inherited, false),
            ...found.kubeconfigs.map((value) => list(value, true)),
            ...(found.unset ? [list(paths.join(home, ".kube", "config"), false)] : []),
          ],
    )
    const context = program.name === "helm" ? own("--kube-context") : own("--context")
    const contexts: readonly Value[] =
      context !== undefined ? [context] : program.name === "helm" ? found.helmContexts : []
    const cluster = program.name === "helm" ? undefined : own("--cluster")
    for (const item of lists) {
      const config = item === undefined ? undefined : await read(item)
      if (!config) {
        servers.push(UNKNOWN)
        continue
      }
      servers.push(...reached(config, { cluster, contexts, all: found.mutates }))
    }
    return servers
  }
}

// The servers a command reaches through CONFIG: its cluster's, its contexts', every cluster's once the call changes
// the contexts, or the current context's.
function reached(config: Config, pick: { cluster: Value | undefined; contexts: readonly Value[]; all: boolean }) {
  const clusters = new Map((config.clusters ?? []).map((item) => [item.name, item.cluster?.server]))
  const contexts = new Map((config.contexts ?? []).map((item) => [item.name, item.context?.cluster]))
  const server = (cluster: string | undefined) => {
    const value = cluster === undefined ? undefined : clusters.get(cluster)
    return value ? normalize(value) : UNKNOWN
  }
  const every = () => (clusters.size ? [...clusters.keys()].map(server) : [UNKNOWN])
  if (pick.cluster !== undefined) return pick.cluster === DYNAMIC ? every() : [server(pick.cluster)]
  if (pick.all || pick.contexts.includes(DYNAMIC)) return every()
  const names = pick.contexts.length ? (pick.contexts as string[]) : [config["current-context"]]
  return names.map((name) => (name ? server(contexts.get(name)) : UNKNOWN))
}

/** SERVER as rules match it: its scheme and host in lower case, without a trailing slash. */
export function normalize(server: string) {
  try {
    const url = new URL(server)
    return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")}`
  } catch {
    return server.trim().replace(/\/+$/, "") || UNKNOWN
  }
}

// kubectl's own reading of a KUBECONFIG list: it merges the files, the first file naming a context or cluster winning,
// and skips the missing ones. It reads only the files, so it never runs a credential plugin or reaches a server.
function kubectlView(list: string, env: Readonly<Record<string, string | undefined>>) {
  return new Promise<Config | undefined>((resolve) => {
    execFile(
      "kubectl",
      ["config", "view", "-o", "json"],
      { env: { ...env, KUBECONFIG: list }, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(undefined)
        try {
          resolve(JSON.parse(stdout) as Config)
        } catch {
          resolve(undefined)
        }
      },
    )
  })
}

function isPowerShell(shell: string) {
  return /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(shell)
}

// MSYS's own conversion, as its mount table has it: the cygpath of the shell's installation, as MSYS2's usr/bin or
// Git's bin beside usr/bin hold it, else the one on PATH.
async function cygpath(items: readonly string[], shell: string) {
  const installed = /^[A-Za-z]:[\\/]/.test(shell)
    ? [
        path.win32.join(path.win32.dirname(shell), "cygpath.exe"),
        path.win32.join(path.win32.dirname(shell), "..", "usr", "bin", "cygpath.exe"),
      ]
    : []
  for (const program of [...installed, "cygpath"]) {
    const converted = await new Promise<string[] | undefined>((resolve) =>
      execFile(program, ["-w", "--", ...items], { timeout: 10_000 }, (error, stdout) =>
        resolve(error ? undefined : stdout.split(/\r?\n/).filter(Boolean)),
      ),
    )
    if (converted) return converted
  }
  return undefined
}
