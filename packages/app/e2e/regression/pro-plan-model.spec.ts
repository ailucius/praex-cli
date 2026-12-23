import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"

// The app starts a new session with the model used last, so someone who started free and got Pro later stayed on the
// free model without a word. The first time Pro is seen the Pro model takes its place, once.
const directory = "C:/OpenCode/ProPlanModel"
const model = (id: string, name: string) => ({ id, name, limit: { context: 200_000 } })
const VELOX = { providerID: "praex-cloud", modelID: "velox" }
const OTHER = { providerID: "acme", modelID: "acme-1" }
const RECENT = "opencode.global.dat:model"

async function open(page: Page, input: { plan: string; recent: { providerID: string; modelID: string }[] }) {
  await mockOpenCodeServer(page, {
    directory,
    project: { id: "proj_pro", worktree: directory, vcs: "git", name: "pro", time: { created: 1, updated: 1 }, sandboxes: [] },
    provider: {
      all: [
        {
          id: "praex-cloud",
          name: "Praex",
          options: { signedIn: true },
          models: {
            velox: model("velox", "Velox IV · free"),
            faber: model("faber", "Faber III · Pro"),
            lucia: model("lucia", "Lucia IV · Max"),
          },
        },
        { id: "acme", name: "Acme", models: { "acme-1": model("acme-1", "Acme One") } },
      ],
      connected: ["praex-cloud", "acme"],
      default: { "praex-cloud": "velox", acme: "acme-1" },
    },
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route("**/praex/account*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ signedIn: true, plan: input.plan, left: 1 }),
    }),
  )
  await page.addInitScript(
    ([key, recent]) => {
      // the layout of the released app
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ user: [], recent, variant: {} }))
    },
    [RECENT, input.recent] as const,
  )
  await page.goto(`/${base64Encode(directory)}/session`)
}

const button = (page: Page) => page.locator('[data-action="prompt-model"]').first()
const notice = (page: Page) => page.getByText("You have Pro, so new sessions now use Faber III.")

test("the first time Pro is seen, new sessions move from the free model to the Pro model, once", async ({ page }) => {
  await open(page, { plan: "pro", recent: [VELOX] })
  await expect(button(page)).toContainText("Faber III")
  await expect(notice(page)).toBeVisible()

  // The user goes back to the free model: that choice stays.
  await page.evaluate(
    ([key, recent]) => {
      const saved = JSON.parse(localStorage.getItem(key)!)
      localStorage.setItem(key, JSON.stringify({ ...saved, recent }))
    },
    [RECENT, [VELOX]] as const,
  )
  const read = page.waitForResponse("**/praex/account*")
  await page.reload()
  await read
  await page.waitForTimeout(500)
  await expect(button(page)).toContainText("Velox IV")
  await expect(notice(page)).toBeHidden()
})

for (const [name, plan, recent, label] of [
  ["the free plan keeps the free model", "free", [VELOX], "Velox IV"],
  ["Pro with another provider's model keeps it", "pro", [OTHER], "Acme One"],
] as const)
  test(name, async ({ page }) => {
    const read = page.waitForResponse("**/praex/account*")
    await open(page, { plan, recent: [...recent] })
    await read
    await page.waitForTimeout(500)
    await expect(button(page)).toContainText(label)
    await expect(notice(page)).toBeHidden()
  })
