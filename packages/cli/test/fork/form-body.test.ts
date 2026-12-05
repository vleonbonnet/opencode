import { expect, test } from "bun:test"
import type { FormField } from "@opencode/client"
import { ForkFormBody } from "../../src/commands/handlers/auth/fork-form-body"

test("prints a field's body, trimmed, and nothing for a blank body or an external step", () => {
  const field = (body?: string): FormField => ({
    type: "string",
    key: "token",
    ...(body === undefined ? {} : { body }),
  })
  expect(ForkFormBody.text(field("\nCreate a token with **read** scope.\n"))).toBe(
    "Create a token with **read** scope.",
  )
  expect(ForkFormBody.text(field(" \n "))).toBeUndefined()
  expect(ForkFormBody.text(field())).toBeUndefined()
  expect(ForkFormBody.text({ type: "external", key: "browser", url: "https://example.com/login" })).toBeUndefined()
})
