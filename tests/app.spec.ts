import { _electron as electron, chromium, expect, test, type ElectronApplication, type Page } from "@playwright/test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.join(__dirname, "..")
let dataDir: string
let app: ElectronApplication
let page: Page

const savedChat = {
  id: "seed-1",
  title: "Seeded chat",
  updated: Date.now(),
  messages: [
    { role: "user", text: "Seeded chat" },
    { role: "ai", pending: false, blocks: [{ k: "p", t: "Seeded <b>answer</b>" }], sources: [] },
  ],
}

async function launch(...extra: string[]) {
  app = await electron.launch({ args: [root, `--user-data-dir=${dataDir}`, "--force-device-scale-factor=1", ...extra] })
  page = await app.firstWindow()
  await expect(page.locator("#input")).toBeVisible()
}

// A second launch is how the shortcut and the tray toggle the window.
async function secondLaunch() {
  const child = spawn(require("electron") as unknown as string, [root, `--user-data-dir=${dataDir}`, "--force-device-scale-factor=1"])
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  child.stderr.on("data", (chunk) => (output += chunk))
  const code = await new Promise((resolve) => child.on("exit", resolve))
  await expect.poll(isVisible, { message: `second launch exited with ${code}:\n${output}` }).toBe(true)
}

const isVisible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.title === "Glimpse")!.isVisible())

// The hidden window with Google's page is the one that is not just "Glimpse".
const googleWindows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.title !== "Glimpse").length)
const googleUrl = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.title !== "Glimpse")?.webContents.getURL() ?? "")

// The Google page rests five minutes after the bar is hidden, longer than a test can wait.
// Timers that long in the main process are hurried here; no other timer in Glimpse lasts a minute.
const hurryLongTimers = (ms = 300) =>
  app.evaluate((_electron, ms) => {
    const set = globalThis.setTimeout
    globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) => set(handler, delay && delay >= 60_000 ? ms : delay, ...rest)) as typeof setTimeout
  }, ms)

test.beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "glimpse-test-"))
  fs.writeFileSync(path.join(dataDir, "history.json"), JSON.stringify({ chats: [savedChat] }))
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ uiLanguage: "en", hideOnBlur: false }))
  await launch()
})

test.afterEach(async () => {
  await app.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test("opens as a compact bar", async () => {
  await expect(page.locator("#input")).toHaveAttribute("placeholder", "Ask Google…")
  await expect(page.locator("#card")).not.toHaveClass(/expanded/)
  await expect(page.locator("#input")).toBeFocused()
})

test("history opens a saved chat and renders only safe markup", async () => {
  await page.keyboard.press("Control+H")
  await expect(page.locator(".history-item")).toHaveCount(1)
  await page.keyboard.press("Enter")
  await expect(page.locator(".answer b")).toHaveText("answer")
  await expect(page.locator("#card")).toHaveClass(/expanded/)
})

test("each open from the shortcut starts a new chat", async () => {
  await page.keyboard.press("Control+H")
  await page.keyboard.press("Enter")
  await expect(page.locator(".message")).toHaveCount(2)
  await page.keyboard.press("Escape")
  await expect.poll(isVisible).toBe(false)
  await secondLaunch()
  await expect(page.locator(".message")).toHaveCount(0)
  await expect(page.locator("#card")).not.toHaveClass(/expanded/)
})

test("closing the window hides it and the shortcut brings it back", async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.title === "Glimpse")!.close())
  await expect.poll(isVisible).toBe(false)
  await secondLaunch()
})

test("the Google page is not opened before the bar is shown", async () => {
  await app.close()
  await launch("--hidden")
  expect(await googleWindows()).toBe(0)
  await secondLaunch()
  await expect.poll(googleWindows).toBe(1)
})

test("the Google page is dropped after the bar has been hidden for a while", async () => {
  await hurryLongTimers()
  await page.keyboard.press("Escape")
  await expect.poll(isVisible).toBe(false)
  await expect.poll(googleWindows).toBe(0)
})

test("showing the bar again before the pause ends keeps the Google page", async () => {
  await hurryLongTimers(3000)
  await page.keyboard.press("Escape")
  await secondLaunch()
  await page.waitForTimeout(4000)
  expect(await googleWindows()).toBe(1)
})

// The question must not reach Google: its session's requests are blocked, so only the opening is checked.
test("a question after the page was dropped opens it again", async () => {
  await app.evaluate(({ session }) => {
    session.fromPartition("persist:google").webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }))
  })
  await hurryLongTimers()
  await page.keyboard.press("Escape")
  await expect.poll(googleWindows).toBe(0)
  await page.evaluate(() => window.glimpse.ask("hello"))
  await expect.poll(googleUrl).toContain("udm=50")
})

test("settings are saved and survive a restart", async () => {
  await page.keyboard.press("Control+,")
  await page.locator(".theme", { hasText: "Paper" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper")
  await app.close()
  await launch()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper")
  expect(JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).theme).toBe("paper")
})

test("a broken settings file falls back to defaults", async () => {
  await app.close()
  fs.writeFileSync(path.join(dataDir, "settings.json"), "{not json")
  await launch()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "glass")
})

// Talks to the real Google. Playwright's own launch sets navigator.webdriver, which
// Google answers with a captcha, so this test starts the app as a user would and
// attaches over DevTools. CI runners get a captcha anyway: local only.
test("answers a real question", async () => {
  test.skip(!!process.env.CI, "Google shows a captcha to CI runners")
  await app.close()
  // A fresh profile hits a captcha after many test runs; reuse the local Glimpse's Google cookies when there are some.
  const cookies = path.join(os.homedir(), ".config", "Glimpse", "Partitions", "google")
  if (fs.existsSync(cookies)) fs.cpSync(cookies, path.join(dataDir, "Partitions", "google"), { recursive: true })
  const child = spawn(require("electron") as unknown as string, [root, `--user-data-dir=${dataDir}`, "--force-device-scale-factor=1", "--remote-debugging-port=9339"])
  try {
    await expect.poll(() => fetch("http://127.0.0.1:9339/json/version").then((r) => r.ok, () => false)).toBe(true)
    const browser = await chromium.connectOverCDP("http://127.0.0.1:9339")
    await expect.poll(() => browser.contexts().flatMap((c) => c.pages()).some((p) => p.url().endsWith("ui/index.html"))).toBe(true)
    const ui = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().endsWith("ui/index.html"))!
    await ui.evaluate(() => window.glimpse.ask("what is 2+2"))
    await expect(ui.locator(".message .answer")).toContainText("4", { timeout: 60_000 })
    await expect(ui.locator(".dots")).toHaveCount(0)
    await browser.close()
  } finally {
    child.kill()
  }
  await launch()
})

// Under Playwright's launch Google always wants a captcha, which makes this path testable.
test("hands the captcha to the Google window", async () => {
  test.skip(!!process.env.CI, "needs the real Google")
  await page.locator("#input").fill("what is 2+2")
  await page.keyboard.press("Enter")
  await expect(page.locator(".notice")).toBeVisible({ timeout: 30_000 })
  await expect.poll(isVisible).toBe(false)
  const googleShown = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.title !== "Glimpse" && w.isVisible()))
  await expect.poll(googleShown).toBe(true)
})

test("a pasted image becomes an attachment that Backspace removes", async () => {
  const png = fs.readFileSync(path.join(root, "build", "icon.png")).toString("base64")
  await page.evaluate((data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], "icon.png", { type: "image/png" }))
    window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, png)
  await expect(page.locator("#attachment img")).toBeVisible()
  await expect(page.locator("#input")).toHaveAttribute("placeholder", "Ask about this image…")
  await page.locator("#input").press("Backspace")
  await expect(page.locator("#attachment")).toBeHidden()
})

test("answer pictures open in a modal that pages and closes on the backdrop", async () => {
  const png = "data:image/png;base64," + fs.readFileSync(path.join(root, "build", "icon.png")).toString("base64")
  const chat = {
    id: "seed-2",
    title: "Pictures",
    updated: Date.now() + 1000,
    messages: [
      { role: "user", text: "Pictures" },
      { role: "ai", pending: false, sources: [], blocks: [{ k: "p", t: "Two pictures" }, { k: "images", items: [{ src: png, alt: "one" }, { src: png, alt: "two" }] }] },
    ],
  }
  await app.close()
  fs.writeFileSync(path.join(dataDir, "history.json"), JSON.stringify({ chats: [chat, savedChat] }))
  await launch()
  await page.keyboard.press("Control+H")
  await page.keyboard.press("Enter")
  await page.locator(".gallery img").first().click()
  await expect(page.locator(".viewer .caption")).toHaveText("one")
  await page.keyboard.press("ArrowRight")
  await expect(page.locator(".viewer .caption")).toHaveText("two")
  await page.keyboard.press("Escape")
  await expect(page.locator("#viewer")).toBeHidden()
  await page.locator(".gallery img").first().click()
  await page.locator("#viewer").click({ position: { x: 5, y: 5 } })
  await expect(page.locator("#viewer")).toBeHidden()
  await expect(page.locator("#input")).toBeFocused()
})
// Events from a question that was abandoned for a new chat must not touch the new one
// (they used to crash the main process). Under Playwright Google answers with a captcha.
test("a new chat started mid-question ignores the old question's events", async () => {
  test.skip(!!process.env.CI, "needs the real Google")
  const errors: string[] = []
  app.process().stderr?.on("data", (chunk) => errors.push(String(chunk)))
  await page.locator("#input").fill("what is 2+2")
  await page.keyboard.press("Enter")
  await page.keyboard.press("Control+N")
  await page.waitForTimeout(8000)
  await expect(page.locator(".message")).toHaveCount(0)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBeGreaterThan(0)
  expect(errors.join("")).not.toContain("TypeError")
})
