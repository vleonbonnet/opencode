import { describe, expect } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ToolOutput } from "@opencode/core/tool-output"
import { ToolOutputError } from "@opencode/core/tool-output-error"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { withTempDir } from "../fixture/tmpdir"
import { it } from "../lib/effect"

// The store fixture of the upstream ToolOutput tests.
const withStore = <A, E, R>(
  body: (output: ToolOutput.Interface, fs: FSUtil.Interface, root: string) => Effect.Effect<A, E, R>,
  limits?: { maxLines?: number; maxBytes?: number },
) =>
  withTempDir((tmp) => {
    const layer = AppNodeBuilder.build(LayerNode.group([ToolOutput.node, FSUtil.node]), [
      Global.node.replace(Global.layerWith({ data: tmp.path })),
    ])
    return Effect.gen(function* () {
      const output = yield* ToolOutput.Service
      const fs = yield* FSUtil.Service
      if (limits) yield* output.transform((editor) => editor.configure(limits))
      return yield* body(output, fs, tmp.path)
    }).pipe(Effect.provide(layer))
  })

describe("ToolOutputError", () => {
  it.live("returns errors that fit unchanged without saving them", () =>
    withStore(
      (output, fs, root) =>
        Effect.gen(function* () {
          const error = { type: "tool.execution", message: "one\ntwo\n", response: { body: "small" } }
          expect(yield* ToolOutputError.bound(output, error)).toBe(error)
          expect(yield* fs.exists(path.join(root, ToolOutput.DIRECTORY))).toBe(false)
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("bounds an oversized error message and response body as tool output, saving each in full", () =>
    withStore(
      (output, fs) =>
        Effect.gen(function* () {
          const error = {
            type: "provider.invalid-request",
            message: "one\ntwo\nthree",
            status: 400,
            response: { body: "a\nb\nc\nd" },
          }
          const bounded = yield* ToolOutputError.bound(output, error)
          const message = /^one\n\n\[line 2 of 3 cut \([^)]+\); full output saved to (.+)\]\n\nthree$/.exec(
            bounded.message,
          )
          const body = /^a\n\n\[lines 2-3 of 4 cut \([^)]+\); full output saved to (.+)\]\n\nd$/.exec(
            bounded.response?.body ?? "",
          )
          expect(bounded).toMatchObject({ type: "provider.invalid-request", status: 400 })
          expect(message).not.toBeNull()
          expect(body).not.toBeNull()
          if (!message || !body) return
          expect(message[1]).not.toBe(body[1])
          expect(yield* fs.readFileString(message[1]!)).toBe("one\ntwo\nthree")
          expect(yield* fs.readFileString(body[1]!)).toBe("a\nb\nc\nd")
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )

  it.live("still bounds an error whose full text cannot be saved", () =>
    withStore(
      (output, fs, root) =>
        Effect.gen(function* () {
          // A file where the directory belongs makes the save fail.
          yield* fs.writeFileString(path.join(root, ToolOutput.DIRECTORY), "")
          expect(yield* ToolOutputError.bound(output, { type: "tool.execution", message: "one\ntwo\nthree" })).toEqual({
            type: "tool.execution",
            message: expect.stringMatching(
              /^one\n\n\[line 2 of 3 cut \([^)]+\); full output could not be saved: E[A-Z]+: [^\n]+\]\n\nthree$/,
            ),
          })
        }),
      { maxLines: 2, maxBytes: 1_000 },
    ),
  )
})
