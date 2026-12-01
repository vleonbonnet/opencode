import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client/promise"
import { Show, untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { SessionDocument } from "../../document"
import { CURRENT_SESSION_ID, STORY_MODEL, STORY_TIME } from "../../storybook/current-session-fixtures"
import { CurrentSessionProviders } from "../../storybook/current-session-story"
import { timelinePresets } from "../../timeline/detail"
import { SessionTimeline } from "../../timeline/session-timeline"
import { NextSessionTimeline } from "./session-timeline"

/**
 * Fork: a progress update, a note the model wrote for the user before a tool call, of which the provider returns only
 * a summary. It shows in either timeline under any Timeline setting. With `live`, the block is still streaming, as an
 * ordinary thought, until "End the block" ends it as a progress update, as `session.reasoning.ended` does.
 */
export default {
  title: "OpenCode/Conversation/Progress updates",
  id: "progress-updates",
  component: SessionTimeline,
  parameters: { layout: "fullscreen" },
}

type PresetID = (typeof timelinePresets)[number]["id"]

type Args = { timeline: "current" | "next"; preset: PresetID; summary: "text" | "empty"; live: boolean }

const summary =
  "I found the cause: the parser test reads its fixture before the build writes it. I will move the read after the build step."

export const Timeline = {
  args: { timeline: "current", preset: "compact", summary: "text", live: false } satisfies Args,
  argTypes: {
    timeline: { options: ["current", "next"] },
    preset: { options: timelinePresets.map((preset) => preset.id) },
    summary: { options: ["text", "empty"] },
  },
  render: (args: Args) => <ProgressUpdateStory {...args} />,
}

function ProgressUpdateStory(props: Args) {
  const detail = () => timelinePresets.find((preset) => preset.id === props.preset)!.value
  const text = () => (props.summary === "empty" ? "" : summary)

  const [document, setDocument] = createStore<SessionDocument>({
    sessionID: CURRENT_SESSION_ID,
    status: { type: untrack(() => props.live) ? "busy" : "idle" },
    diffs: [],
    messages: untrack(() => messages(props.live, text())),
  })

  // The block ends as the client store ends it: the same part gains its final text, its end time and the mark.
  const end = () =>
    setDocument(
      produce((value) => {
        const message = value.messages.find((item) => item.id === "msg_progress_assistant")

        if (message?.type !== "assistant") return
        const part = message.content.findLast((item) => item.type === "reasoning")

        if (part?.type !== "reasoning") return
        part.text = text()
        part.time = { created: part.time?.created ?? STORY_TIME + 2000, completed: STORY_TIME + 4000 }
        part.progress = true
      }),
    )

  return (
    <section class="mx-auto flex w-full max-w-[720px] flex-col gap-4 p-6">
      <Show when={props.live}>
        <div class="flex gap-3">
          <button type="button" onClick={end}>
            End the block
          </button>
        </div>
      </Show>
      <CurrentSessionProviders document={document}>
        <Show
          when={props.timeline === "next"}
          fallback={<SessionTimeline document={document} timelineDetail={detail()} />}
        >
          <NextSessionTimeline document={document} timelineDetail={detail()} />
        </Show>
      </CurrentSessionProviders>
    </section>
  )
}

// A thought, a search, the progress update, then the work and the reply it announced. Live, the turn stops at the
// update, still streaming.
function messages(live: boolean, text: string): SessionMessageInfo[] {
  const assistant: SessionMessageAssistant = {
    id: "msg_progress_assistant",
    type: "assistant",
    agent: "build",
    model: STORY_MODEL,
    content: [
      {
        type: "reasoning",
        text: "Reading the parser test and the build script.",
        time: { created: STORY_TIME + 100, completed: STORY_TIME + 900 },
      },
      {
        type: "tool",
        id: "tool_progress_grep",
        name: "grep",
        state: {
          status: "completed",
          input: { pattern: "fixture", path: "packages/parser/test" },
          content: [{ type: "text", text: "packages/parser/test/parse.test.ts:12" }],
          metadata: { matches: 1 },
        },
        time: { created: STORY_TIME + 1000, ran: STORY_TIME + 1100, completed: STORY_TIME + 1900 },
      },
      live
        ? { type: "reasoning", text: text.slice(0, 17), time: { created: STORY_TIME + 2000 } }
        : {
            type: "reasoning",
            text,
            progress: true,
            time: { created: STORY_TIME + 2000, completed: STORY_TIME + 4000 },
          },
      ...(live
        ? []
        : [
            {
              type: "tool" as const,
              id: "tool_progress_shell",
              name: "shell",
              state: {
                status: "completed" as const,
                input: { command: "bun test packages/parser" },
                content: [{ type: "text" as const, text: "12 pass" }],
                metadata: {},
              },
              time: { created: STORY_TIME + 4100, ran: STORY_TIME + 4200, completed: STORY_TIME + 6000 },
            },
            { type: "text" as const, text: "The parser test now waits for the build." },
          ]),
    ],
    time: { created: STORY_TIME + 50, completed: live ? undefined : STORY_TIME + 6100 },
  }

  return [
    { id: "msg_progress_user", type: "user", text: "Fix the flaky parser test.", time: { created: STORY_TIME } },
    assistant,
  ]
}
