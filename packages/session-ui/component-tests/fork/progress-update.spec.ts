import { expect, story } from "../../../stories/playwright/story"

// Fork: progress updates in both timelines, from packages/session-ui/src/timeline-next/stories/progress-update.stories.tsx.

const id = "progress-updates--timeline"

const thought = "msg_progress_assistant:reasoning:0"

const update = "msg_progress_assistant:reasoning:1"

const summary =
  "I found the cause: the parser test reads its fixture before the build writes it. I will move the read after the build step."

for (const timeline of ["current", "next"] as const) {
  story(
    `${timeline} timeline shows a progress update open and labelled, outside the group of its thought`,
    async ({ mount }) => {
      const root = await mount(id, { args: { timeline, preset: "compact" } })
      const note = root.locator(`[data-component="progress-update"][data-timeline-part-id="${update}"]`)
      const group = root.locator('[data-component="collapsed-tool-group"]').first()

      await expect(note.locator('[data-slot="progress-update-label"]')).toHaveText("Progress update (summary)")
      await expect(note.getByText(summary, { exact: true })).toBeVisible()
      // The thought before it folds into the closed activity group with the search; the update stays out of it.
      await expect(group).toHaveAttribute("data-timeline-part-ids", `${thought},tool_progress_grep`)
      await expect(group.locator('[data-slot="collapsible-trigger"]').first()).toHaveAttribute("aria-expanded", "false")
      await expect(root.locator(`[data-timeline-part-id="${update}"]`)).toHaveCount(1)
      await expect(root.locator(`[data-timeline-part-ids*="${update}"]`)).toHaveCount(0)
    },
  )

  story(`${timeline} timeline shows nothing for a progress update without text`, async ({ mount }) => {
    // Where thoughts hide, a progress update with text still shows, so only its empty text can hide it here.
    const root = await mount(id, { args: { timeline, preset: "quiet", summary: "empty" } })

    await expect(root.getByText("The parser test now waits for the build.", { exact: true })).toBeVisible()
    await expect(
      root.locator(`[data-timeline-part-id="${update}"], [data-timeline-part-ids*="${update}"]`),
    ).toHaveCount(0)
    await expect(root.getByText("Progress update (summary)", { exact: true })).toHaveCount(0)
  })

  story(
    `${timeline} timeline turns a streaming thought into a progress update when its block ends as one`,
    async ({ mount }) => {
      const root = await mount(id, { args: { timeline, preset: "compact", live: true } })
      const note = root.locator(`[data-component="progress-update"][data-timeline-part-id="${update}"]`)

      // While it streams it is a thought: the New timeline's live thought row, or a thought in the current timeline's group.
      await expect(
        timeline === "next"
          ? root.locator('[data-timeline-row="Thinking"]')
          : root.locator(`[data-timeline-part-ids*="${update}"]`),
      ).toHaveCount(1)
      await expect(note).toHaveCount(0)

      await root.getByRole("button", { name: "End the block", exact: true }).click()

      await expect(note.locator('[data-slot="progress-update-label"]')).toHaveText("Progress update (summary)")
      await expect(note.getByText(summary, { exact: true })).toBeVisible()
      await expect(root.locator('[data-timeline-row="Thinking"]')).toHaveCount(0)
      await expect(root.locator(`[data-timeline-part-ids*="${update}"]`)).toHaveCount(0)
    },
  )
}
