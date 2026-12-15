import { createEffect, createSignal, on, Show } from "solid-js"
import type { BoxRenderable, RGBA, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { useConfig } from "../config"
import { Keymap } from "../context/keymap"
import { useTheme, useThemes } from "../context/theme"
import { getScrollAcceleration } from "../util/scroll"

/**
 * Fork: a form field's `body`, the Markdown context a question needs, shown in full before the field's question. The
 * question tool puts there what the model would otherwise say in a progress update, of which the user sees only a
 * summary. A long body scrolls: with the wheel, and with page up and page down in MODE while it overflows. A new body
 * starts at its top.
 *
 * In a session form, which draws on the raised background, the body takes half of the rows that upstream leaves the
 * form's review list, so the question and its answers stay in view. In a dialog, it takes the rows the dialog leaves
 * its list of answers.
 */
export function FormFieldBody(props: { body?: string; mode: string; surface: "form" | "dialog" }) {
  const dialog = props.surface === "dialog"
  const theme = dialog ? useTheme().surface("dialog") : useTheme()
  const background = dialog ? theme.background.base : theme.background.raised.base
  const config = useConfig()
  const dimensions = useTerminalDimensions()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [height, setHeight] = createSignal(0)
  const maxHeight = () =>
    Math.max(3, dialog ? Math.floor(dimensions().height / 2) - 6 : Math.floor((dimensions().height - 14) / 2))
  const overflow = () => Boolean(props.body?.trim()) && height() > maxHeight()
  const page = () => Math.max(1, maxHeight() - 1)

  Keymap.createLayer(() => ({
    mode: props.mode,
    priority: 2,
    enabled: overflow(),
    commands: [
      { bind: "pageup", title: "Scroll question context up", group: "Form", run: () => scroll()?.scrollBy(-page()) },
      { bind: "pagedown", title: "Scroll question context down", group: "Form", run: () => scroll()?.scrollBy(page()) },
    ],
  }))

  createEffect(
    on(
      () => props.body,
      () => scroll()?.scrollTo(0),
      { defer: true },
    ),
  )

  return (
    <Show when={props.body?.trim()}>
      {(body) => (
        <box flexDirection="column" flexShrink={0}>
          <scrollbox
            ref={setScroll}
            maxHeight={maxHeight()}
            flexShrink={0}
            contentOptions={{ minHeight: 0 }}
            viewportOptions={{ paddingRight: overflow() ? 1 : 0 }}
            verticalScrollbarOptions={{
              visible: overflow(),
              trackOptions: { backgroundColor: background, foregroundColor: theme.scrollbar.base },
            }}
            scrollAcceleration={getScrollAcceleration(config.data)}
          >
            <box
              onSizeChange={function (this: BoxRenderable) {
                setHeight(this.height)
              }}
            >
              <FieldBodyMarkdown content={body()} fg={theme.markdown.text} />
            </box>
          </scrollbox>
          <Show when={overflow()}>
            <text fg={theme.text.base}>
              pgup/pgdn <span style={{ fg: theme.text.muted }}>scroll context</span>
            </text>
          </Show>
        </box>
      )}
    </Show>
  )
}

/** A field body as the transcript draws answers: native Markdown, or its source in the source Markdown mode. */
export function FieldBodyMarkdown(props: { content: string; fg: RGBA }) {
  const config = useConfig()
  const { currentSyntax: syntax } = useThemes()
  return (
    <markdown
      syntaxStyle={syntax()}
      content={props.content}
      streaming={false}
      tableOptions={{ style: "grid", cellPaddingX: 1 }}
      conceal={(config.data.session?.markdown ?? "rendered") === "rendered"}
      fg={props.fg}
    />
  )
}
