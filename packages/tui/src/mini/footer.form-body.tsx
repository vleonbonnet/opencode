/** @jsxImportSource @opentui/solid */
import type { ColorInput, MarkdownRenderable, Renderable, SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { For, Show, onCleanup } from "solid-js"
import { monoMarkdownRenderable, monoMarkdownTableOptions } from "./mono"
import { entrySyntax } from "./scrollback.shared"
import { RUN_THEME_FALLBACK } from "./theme"

/**
 * Fork: a question's `body`, the Markdown context the question tool puts before a question, as Mini draws Markdown:
 * in the footer form, where it scrolls with the rest of the form, and in the question's transcript row. Without a
 * syntax style, as in mono, it uses the fallback style that Mini's transcript uses.
 */
export function RunMarkdownBody(props: {
  content?: string
  fg: ColorInput
  syntax?: SyntaxStyle
  mono?: boolean
  marginBottom?: number
}) {
  const renderer = useRenderer()
  const borrowers: Renderable[] = []
  let fallback: SyntaxStyle | undefined
  onCleanup(() => {
    if (!fallback) return
    // Solid defers removed-node destruction; release borrowers before their fallback style.
    borrowers.forEach((node) => node.destroyRecursively())
    fallback.destroy()
  })
  const syntax = () => props.syntax ?? (fallback ??= entrySyntax(RUN_THEME_FALLBACK, renderer.nativeScene))
  return (
    <Show when={props.content?.trim()}>
      {(content) => (
        // Mono hooks mutate renderables, so toggling needs a fresh Markdown leaf.
        <For each={[props.mono === true]}>
          {(mono) => (
            <markdown
              ref={(node: MarkdownRenderable) => {
                borrowers.push(node)
                if (mono) monoMarkdownRenderable(node)
              }}
              width="100%"
              flexShrink={0}
              marginBottom={props.marginBottom}
              syntaxStyle={syntax()}
              streaming={false}
              content={content()}
              fg={props.fg}
              tableOptions={mono ? monoMarkdownTableOptions : { widthMode: "content" }}
            />
          )}
        </For>
      )}
    </Show>
  )
}
