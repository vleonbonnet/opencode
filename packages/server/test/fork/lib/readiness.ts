import { PluginReadiness } from "@opencode/core/plugin/readiness"
import type { ServerOptions } from "../../../src/options"
import type { createRoutes } from "../../../src/routes"

/**
 * Builds the routes for an upstream test that expects catalog reads to answer within 2 s while a plugin never
 * finishes. The fork's reads first wait for the Location's plugins, up to a bound; this bound fits those timeouts.
 */
export const withShortPluginWait = (create: typeof createRoutes, options: ServerOptions) =>
  create(options, () => [], [PluginReadiness.node.replace(PluginReadiness.configured({ bound: "500 millis" }))])
