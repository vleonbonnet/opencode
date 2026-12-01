import { expect, story } from "../../../stories/playwright/story"

// Fork: an answered question's Markdown body, from packages/session-ui/src/tools/question-answer-body.stories.tsx.

story("an answered question shows its Markdown body above the question", async ({ mount }) => {
  const root = await mount("question-answer-body--answered")
  const items = root.locator('[data-component="question-answers"] [data-slot="question-answer-item"]')

  await expect(items).toHaveCount(2)
  const body = items.first().locator('[data-slot="question-answer-body"]')

  await expect(body.locator("li")).toHaveCount(2)
  await expect(body.locator("strong").first()).toHaveText("Wait for the build:")
  await expect(items.first().locator('[data-slot="question-text"]')).toHaveText("Which fix should I make?")
  expect(
    await body.evaluate((element) =>
      Boolean(
        element.compareDocumentPosition(element.parentElement!.querySelector('[data-slot="question-text"]')!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ),
  ).toBe(true)
  await expect(items.nth(1).locator('[data-slot="question-answer-body"]')).toHaveCount(0)
  await expect(items.nth(1).locator('[data-slot="answer-text"]')).toHaveText("Yes")
})
