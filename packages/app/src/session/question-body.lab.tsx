import { activeQuestionRequest, questionPendingDocument } from "@opencode/session-ui/lab"
import type { FormInfo } from "@opencode/client/promise"
import { SessionPreview } from "./lab-model"
import { SessionQuestionDockClassic } from "./requests/session-question-dock-classic"

/** Fork: a question whose Markdown body gives the context the user needs to answer it. */
export default {
  title: "OpenCode/Session/Question body",
  id: "session-question-body",
  component: SessionPreview,
  parameters: { layout: "fullscreen" },
}

const body = [
  "The flaky test is `packages/parser/test/parse.test.ts`. It reads `fixtures/large.json` before the build step writes it, so it fails on a cold cache and passes on every rerun.",
  "",
  "I found three ways to fix it:",
  "",
  "1. **Wait for the build.** The test awaits the build step before it reads the fixture.",
  "2. **Commit the fixture.** The fixture moves into git, and the build no longer writes it.",
  "3. **Generate the fixture in the test.** The test writes the small part of the fixture it reads.",
  "",
  "| Option | Change | Cost | Risk |",
  "| --- | --- | --- | --- |",
  "| Wait for the build | One line in the test | The test runs about 4 seconds longer on a cold cache | None found |",
  "| Commit the fixture | A 2 MB file in git | Every clone downloads it | The fixture drifts from what the build writes |",
  "| Generate the fixture | About 40 lines in the test | More test code to keep | The test no longer covers the build output |",
  "",
  "The build writes the fixture in `scripts/build-fixtures.ts`. Nothing else reads it, so the first option changes nothing outside the test.",
  "",
  "I recommend waiting for the build: it is the smallest change, and it keeps the test reading what the build writes.",
].join("\n")

const request = {
  ...activeQuestionRequest,
  fields: [
    {
      key: "fix",
      type: "string",
      title: "Fix",
      body,
      description: "Which fix should I make?",
      options: [
        { value: "wait", label: "Wait for the build (Recommended)", description: "One line in the test." },
        { value: "commit", label: "Commit the fixture", description: "A 2 MB file in git." },
        { value: "generate", label: "Generate the fixture", description: "About 40 lines in the test." },
      ],
      custom: true,
    },
    activeQuestionRequest.fields[1],
  ],
} satisfies FormInfo

export const LongBody = {
  render: () => (
    <SessionPreview
      title="Fix the flaky parser test"
      description="opencode · parser"
      document={questionPendingDocument}
      request={{ type: "question", value: request }}
    />
  ),
}

// The same question in the dock that answers from the composer.
export const LongBodyComposer = {
  render: () => (
    <SessionPreview
      title="Fix the flaky parser test"
      description="opencode · parser"
      document={questionPendingDocument}
      composerPreview={(finish) => (
        <SessionQuestionDockClassic
          request={request}
          composer
          respond={(action) =>
            finish(
              action.type === "reply"
                ? `Answered locally: ${JSON.stringify(action.answer)}`
                : "Dismissed the question locally",
            )
          }
        />
      )}
    />
  ),
}
