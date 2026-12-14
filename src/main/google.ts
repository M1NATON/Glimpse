import { BrowserWindow, app, session } from "electron"
import { EventEmitter } from "node:events"
import { createHash } from 'node:crypto'
import fs from "node:fs"
import path from "node:path"
import type { Answer, Block, ErrorCode, PageResult } from "../shared/types"

const EXTRACT = fs.readFileSync(path.join(__dirname, "..", "page", "extract.js"), "utf8")
const configuredSessions = new WeakSet<Electron.Session>()
const POLL_MS = 350
const QUIET_MS = 1400
const TIMEOUT_MS = 60000
// The page rests this long after the bar is hidden; then it is dropped and comes back on demand.
const REST_MS = 5 * 60 * 1000

export function aiUrl(query: string, language: string) {
  const url = new URL("https://www.google.com/search")
  url.searchParams.set("udm", "50")
  if (query) url.searchParams.set("q", query)
  if (language && language !== "auto") url.searchParams.set("hl", language)
  return url.toString()
}

interface Events {
  update: [Answer]
  done: [Answer]
  error: [{ code: ErrorCode; detail?: string }]
  captcha: []
  captchaSolved: []
}

// One Google AI Mode conversation in a hidden window.
export class GoogleSession extends EventEmitter<Events> {
  quitting = false
  captcha = false
  busy = false
  private win: BrowserWindow | null = null
  private started = false
  private language = "auto"
  private timer: NodeJS.Timeout | undefined
  private restTimer: NodeJS.Timeout | undefined
  private ticking = false
  private awaitTurns = 1
  private previousAnswer = ''
  private lastKey = ""
  private lastResult: Answer | null = null
  private startedAt = 0
  private scans = 0
  private changedAt = 0
  private deadline: NodeJS.Timeout | undefined
  private question = ""
  private withImage = false
  // Bumped by reset(): an ask still awaiting the page drops out when the chat it belonged to is gone.
  private generation = 0

  private ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win
    // Report the Chromium engine as it is, without Electron's app-specific tokens.
    const google = session.fromPartition("persist:google")
    if (!configuredSessions.has(google)) {
      google.setUserAgent(app.userAgentFallback.replace(/ (Electron|glimpse|Glimpse)\/\S+/g, ""))
      google.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      google.on("will-download", (event) => event.preventDefault())
      configuredSessions.add(google)
    }
    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 1400,
      title: "Glimpse · Google",
      autoHideMenuBar: true,
      webPreferences: {
        partition: "persist:google",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: true,
      },
    })
    const contents = win.webContents
    contents.on("render-process-gone", () => {
      if (this.win !== win || this.quitting) return
      this.win = null
      this.started = false
      this.captcha = false
      if (this.busy) this.fail("network")
      if (!win.isDestroyed()) win.destroy()
    })
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("dom-ready", () => contents.executeJavaScript(EXTRACT).catch(() => {}))
    contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3 && this.busy) this.fail("network", description)
    })
    contents.on("did-navigate", (_event, url) => {
      if (this.captcha && !/\/sorry\//.test(url)) {
        this.captcha = false
        win.hide()
        this.emit("captchaSolved")
      }
    })
    win.on("close", (event) => {
      // Closing the captcha window only hides it: the session lives on.
      if (this.quitting) return
      event.preventDefault()
      win.hide()
    })
    this.win = win
    return win
  }

  warmUp() {
    const win = this.ensureWindow()
    if (!win.webContents.getURL()) win.loadURL("https://www.google.com/")
  }

  // The bar is shown again: the page stays, and loads while the question is typed.
  wake() {
    clearTimeout(this.restTimer)
    this.warmUp()
  }

  // The bar is hidden: after a pause the page goes, unless a question or a captcha still needs it.
  rest() {
    clearTimeout(this.restTimer)
    this.restTimer = setTimeout(() => {
      if (this.busy || this.captcha) this.rest()
      else this.drop()
    }, REST_MS)
  }

  cancel() {
    // Drop the page as well as the poller so delayed sends cannot run after cancellation.
    this.drop()
  }

  reset() {
    this.stop()
    this.started = false
    this.previousAnswer = ''
    this.busy = false
    this.captcha = false
  }

  async ask(text: string, language: string, image?: string) {
    this.language = language || this.language
    const win = this.ensureWindow()
    const generation = ++this.generation
    const current = () => generation === this.generation
    this.busy = true
    this.question = text
    this.withImage = Boolean(image)
    this.lastKey = ""
    this.lastResult = null
    this.startedAt = Date.now()
    this.scans = 0
    this.changedAt = 0
    win.webContents.setBackgroundThrottling(false)
    this.armDeadline(TIMEOUT_MS)
    this.awaitTurns = 1
    let before = -1
    if (image) {
      // An image goes in through the page's own box, so a new chat starts on the empty AI Mode page.
      if (!this.started) await win.loadURL(aiUrl("", this.language)).catch(() => {})
      if (!current()) return
      before = await win.webContents.executeJavaScript(`window.__askGoogleSendImage(${JSON.stringify(text)}, ${JSON.stringify(image)})`).catch(() => -1)
      if (!current()) return
      if (before < 0) return this.fail("nobox")
      this.resendWhileUploading(text, before, current)
    } else {
      if (this.started) before = await win.webContents.executeJavaScript(`window.__askGoogleSend(${JSON.stringify(text)})`).catch(() => -1)
      if (!current()) return
      if (this.started && before < 0) return this.fail("nobox")
      if (!this.started) win.loadURL(aiUrl(text, this.language)).catch(() => {
        if (current()) this.fail("network")
      })
    }
    if (before >= 0) this.awaitTurns = before + 1
    this.started = true
    this.startPolling()
  }

  // Google ignores Send while an image is still uploading: press it again, once a second,
  // only while no new turn has appeared and the question is still in the box.
  private async resendWhileUploading(text: string, before: number, current: () => boolean) {
    for (let i = 0; i < 15 && current(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const waiting = await this.win?.webContents
        .executeJavaScript(
          `document.querySelectorAll('[data-scope-id="turn"]').length <= ${before} && [...document.querySelectorAll("textarea")].some((t) => t.getClientRects().length && t.value)`,
        )
        .catch(() => false)
      if (!waiting || !current()) return
      await this.win?.webContents.executeJavaScript(`window.__askGoogleSend(${JSON.stringify(text)})`).catch(() => {})
    }
  }

  showPage() {
    const win = this.ensureWindow()
    win.setTitle("Glimpse · Google")
    if (app.isPackaged || !process.argv.includes("--background-test")) win.show()
  }

  destroy() {
    this.stop()
    clearTimeout(this.restTimer)
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
  }

  private startPolling() {
    clearInterval(this.timer)
    this.timer = setInterval(() => this.tick(), POLL_MS)
  }

  // Sending and reading the page can both stall before the next poll.
  private armDeadline(delay: number) {
    clearTimeout(this.deadline)
    this.deadline = setTimeout(() => {
      if (this.lastResult) this.finish()
      else this.fail("timeout")
    }, delay)
  }

  private stop() {
    if (this.busy && this.win && !this.win.isDestroyed()) {
      this.win.webContents.setBackgroundThrottling(true)
      this.win.webContents.executeJavaScript("window.__askObserver?.disconnect(); window.__askPreviousTurn = undefined; window.__askSendId = (window.__askSendId ?? 0) + 1").catch(() => {})
    }
    this.lastKey = ""
    this.lastResult = null
    this.question = ""
    this.generation++
    this.ticking = false
    clearTimeout(this.deadline)
    clearInterval(this.timer)
    this.timer = undefined
  }

  private async tick() {
    if (!this.busy || this.ticking || !this.win) return
    const generation = this.generation
    const contents = this.win.webContents
    // Subframes may keep loading after the answer is ready.
    if (contents.isLoadingMainFrame()) return
    this.ticking = true
    const confirm = !!this.lastResult && Date.now() - this.changedAt >= QUIET_MS
    const result: PageResult | null = await contents
      .executeJavaScript(`window.__askGoogle ? window.__askGoogle(${this.awaitTurns}, ${confirm}) : null`)
      .catch(() => null)
    if (generation !== this.generation) return
    this.ticking = false
    if (!result || !this.busy || "unchanged" in result) return

    if ("blocked" in result) {
      if (!this.captcha) {
        this.captcha = true
        this.armDeadline(5 * 60 * 1000 + TIMEOUT_MS)
        this.win.setTitle("Glimpse · подтвердите, что вы не робот")
        if (app.isPackaged || !process.argv.includes("--background-test")) this.win.show()
        this.emit("captcha")
      }
      return
    }
    if (!result.found || !result.md) {
      this.changedAt = Date.now()
      return
    }

    this.scans++
    const key = result.md + JSON.stringify(result.sources)
    // After navigation Google may render the old answer first, then replace it.
    if (!this.lastResult && result.rebuilt && createHash('sha256').update(result.md).digest('hex') === this.previousAnswer) return
    if (key !== this.lastKey) {
      this.changedAt = Date.now()
      // With an uploaded image Google shows that same image again in the answer; leave its pictures out.
      const blocks = withoutEcho(safeParse(result.md), this.question).filter((block) => !this.withImage || block.k !== "images")
      if (!blocks.length) return
      this.lastKey = key
      if (!this.lastResult) this.trace("first-fragment")
      this.lastResult = { blocks, sources: result.sources }
      this.emit("update", this.lastResult)
    } else if (result.busy || result.expanding) {
      this.changedAt = Date.now()
    } else if (confirm) {
      this.finish()
    }
  }

  private trace(stage: string) {
    if (process.env.GLIMPSE_DIAGNOSTICS === "1") {
      const pid = this.win?.webContents.getOSProcessId()
      const page = app.getAppMetrics().find(metric => metric.pid === pid)
      console.info("[Glimpse]", {
        stage, elapsedMs: Date.now() - this.startedAt, scans: this.scans,
        mainRssMiB: Math.round(process.memoryUsage.rss() / 1048576),
        pageWorkingSetKiB: page?.memory.workingSetSize,
        pageCpuSeconds: page?.cpu.cumulativeCPUUsage,
      })
    }
  }

  private finish() {
    const result = this.lastResult ?? { blocks: [], sources: [] }
    this.previousAnswer = createHash('sha256').update(JSON.stringify(result.blocks)).digest('hex')
    this.trace("done")
    this.stop()
    this.busy = false
    this.emit("done", result)
  }

  private fail(code: ErrorCode, detail?: string) {
    this.trace(code)
    this.captcha = false
    this.stop()
    this.busy = false
    this.emit("error", { code, detail })
  }

  // The page takes most of Glimpse's memory; its window comes back with the next question.
  private drop() {
    this.reset()
    this.win?.destroy()
  }
}

// With an image Google repeats the question as the first paragraph of the answer.
function withoutEcho(blocks: Block[], question: string) {
  const first = blocks[0]
  const text = first?.k === "p" ? first.t.replace(/<\/?[bi]>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : ""
  return question && text.trim() === question.trim() ? blocks.slice(1) : blocks
}

function safeParse(json: string): Block[] {
  try {
    return JSON.parse(json)
  } catch {
    return []
  }
}
