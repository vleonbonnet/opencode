import { expect, test } from "../../../lab/playwright/test"

// Fork: a question's Markdown body in the question dock, from packages/app/src/session/question-body.lab.tsx.

const last =
  "I recommend waiting for the build: it is the smallest change, and it keeps the test reading what the build writes."

for (const variant of ["classic", "composer"] as const) {
  test(`${variant} dock shows a question's Markdown body in full before the question`, async ({ mount, page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })

    const component = await mount(
      variant === "classic" ? "session-question-body--long-body" : "session-question-body--long-body-composer",
    )
    const question = component.locator('[data-component="session-question-dock"]')
    const body = question.locator('[data-component="question-dock-body"]')
    const text = question.locator('[data-slot="question-text"]')
    const answer = question.getByRole(variant === "classic" ? "radio" : "option", { name: /Wait for the build/ })

    await expect(variant === "classic" ? answer : question.getByRole("listbox")).toBeFocused()
    await expect(body.locator("ol > li")).toHaveCount(3)
    await expect(body.locator("table tbody tr")).toHaveCount(3)
    await expect(body.locator("code").first()).toHaveText("packages/parser/test/parse.test.ts")
    await expect(text).toHaveText("Which fix should I make?")
    expect(
      await body.evaluate(
        (element, question) => !!(element.compareDocumentPosition(question!) & Node.DOCUMENT_POSITION_FOLLOWING),
        await text.elementHandle(),
      ),
    ).toBe(true)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport)
      // The body scrolls on its own to its last line, inside its own box, and the question and the answers stay in view.
      await expect
        .poll(() =>
          body.evaluate((element) => {
            element.scrollTop = element.scrollHeight

            const box = element.getBoundingClientRect()
            const end = [...element.querySelectorAll("p")].at(-1)!.getBoundingClientRect()

            const question = element
              .parentElement!.querySelector("[data-slot='question-text']")!
              .getBoundingClientRect()

            return {
              scrolls: element.scrollHeight > element.clientHeight,
              fits: element.scrollWidth <= element.clientWidth,
              end: end.top >= box.top - 1 && end.bottom <= box.bottom + 1,
              before: box.bottom <= question.top,
            }
          }),
        )
        .toEqual({ scrolls: true, fits: true, end: true, before: true })
      await expect(body.getByText(last, { exact: true })).toBeInViewport()
      await expect(text).toBeInViewport({ ratio: 1 })
      await expect(answer).toBeInViewport({ ratio: 1 })
    }

    // A question without a body shows none, and the body comes back from its top.
    if (variant === "classic") await question.getByRole("button", { name: "Next", exact: true }).click()
    else await question.getByRole("button", { name: "Questions 2", exact: true }).click()
    if (variant === "classic")
      await expect(question.getByRole("checkbox", { name: "Changed files", exact: true })).toBeFocused()
    else await expect(question.getByRole("option", { name: "Changed files", exact: true })).toBeVisible()
    await expect(body).toHaveCount(0)
    if (variant === "classic") await question.getByRole("button", { name: "Back", exact: true }).click()
    else await question.getByRole("button", { name: "Questions 1", exact: true }).click()
    await expect(body.locator("ol > li")).toHaveCount(3)
    expect(await body.evaluate((element) => element.scrollTop)).toBe(0)

    if (variant === "composer") return
    // Minimized, the dock keeps only the question.
    await question.getByRole("button", { name: "Minimize question", exact: true }).click()
    await expect(body).toHaveCount(0)
    await expect(text).toBeVisible()
  })
}
