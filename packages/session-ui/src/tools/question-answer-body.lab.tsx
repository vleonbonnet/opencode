import type { SessionMessageInfo } from "@opencode/client/promise"
import { CURRENT_SESSION_ID, LAB_MODEL, LAB_TIME } from "../lab/current-session-fixtures"
import { CurrentSessionTimelineLab } from "../lab/current-session-lab"
import { SessionTimeline } from "../timeline/session-timeline"

/** Fork: an answered question keeps the Markdown body the user read before answering, above the question. */
export default {
  title: "OpenCode/Conversation/Answered question body",
  id: "question-answer-body",
  component: SessionTimeline,
  parameters: { layout: "fullscreen" },
}

const messages = [
  { id: "msg_body_user", type: "user", text: "Fix the flaky parser test.", time: { created: LAB_TIME } },
  {
    id: "msg_body_assistant",
    type: "assistant",
    agent: "build",
    model: LAB_MODEL,
    content: [
      {
        type: "tool",
        id: "tool_body_question",
        name: "question",
        state: {
          status: "completed",
          input: {
            questions: [
              {
                header: "Fix",
                body: "The test reads its fixture before the build writes it. Two fixes:\n\n- **Wait for the build:** one line.\n- **Commit the fixture:** a 2 MB file in git.",
                question: "Which fix should I make?",
                options: [{ label: "Wait for the build" }, { label: "Commit the fixture" }],
              },
              {
                header: "Release",
                question: "Release it today?",
                options: [{ label: "Yes" }, { label: "No" }],
              },
            ],
          },
          content: [{ type: "text", text: "Wait for the build; Yes" }],
          metadata: { answers: [["Wait for the build"], ["Yes"]] },
        },
        time: { created: LAB_TIME + 100, ran: LAB_TIME + 200, completed: LAB_TIME + 9000 },
      },
    ],
    time: { created: LAB_TIME + 50, completed: LAB_TIME + 9100 },
  },
] satisfies SessionMessageInfo[]

export const Answered = {
  render: () => (
    <CurrentSessionTimelineLab
      title="Answered question body"
      description="The first question carried a Markdown body; the second did not."
      document={{ sessionID: CURRENT_SESSION_ID, status: { type: "idle" }, diffs: [], messages }}
      width="720px"
    />
  ),
}
