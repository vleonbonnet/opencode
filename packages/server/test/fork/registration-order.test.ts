import { expect } from "bun:test"
import { Effect } from "effect"
import { NetAddress } from "effect/net"
import { createServer } from "node:net"
import { it } from "../../../core/test/lib/effect"
import { ServerProcess } from "../../src/process"

// The registration is removed in two steps, a check that it is still ours and the removal. A server that takes the
// port before the second step registers itself, and loses its registration to the server it replaces.
it.live("gives up its registration before its port", () =>
  Effect.gen(function* () {
    const unregistering: string[] = []
    yield* Effect.scoped(
      ServerProcess.start(
        {
          hostname: "127.0.0.1",
          port: 0,
          password: "secret",
          database: { path: ":memory:" },
        },
        {
          onListen: (address) =>
            Effect.succeed(
              Effect.promise(() => bind(address)).pipe(Effect.map((result) => void unregistering.push(result))),
            ),
        },
      ),
    )
    expect(unregistering).toEqual(["EADDRINUSE"])
  }),
)

function bind(address: NetAddress.SocketAddress) {
  if (!NetAddress.isInetAddress(address)) throw new Error("Server is not bound to a port")
  return new Promise<string>((resolve) => {
    const server = createServer()
    server.once("error", (error) => resolve("code" in error ? String(error.code) : error.message))
    server.listen(address.port, "127.0.0.1", () => server.close(() => resolve("free")))
  })
}
