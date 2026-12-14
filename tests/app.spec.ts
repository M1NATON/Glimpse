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
  const { tags } = test.info()
  const background = !tags.includes('@desktop')
  if (background) {
    extra.push('--background-test')
    // Avoid starting a real navigation before localConversation installs its handler.
    if (!tags.includes('@warmup')) extra.push('--hidden')
  }
  app = await electron.launch({ args: [root, `--user-data-dir=${dataDir}`, "--force-device-scale-factor=1", ...extra] })
  page = await app.firstWindow()
  await expect(page.locator("#input")).toBeVisible()
  // Wait for renderer initialization before sending keyboard shortcuts.
  await expect(page.locator('#tools')).toHaveAttribute('aria-label', /.+/)
  if (background) {
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => !w.isVisible() && !w.isFocused()))).toBe(true)
  }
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
// This also speeds up the one-minute answer deadline.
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

test('quick peek previews a synthetic selection and answers outside the main chat', async () => {
  const opened = app.waitForEvent('window')
  await app.evaluate(async ({app, session}) => {
    session.fromPartition('persist:google').protocol.handle('https', () => new Response('<div data-scope-id="turn"><p>Short answer</p></div>', {headers:{'Content-Type':'text/html'}}))
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json')
    const {openQuick} = load('./out/main/quick.js')
    await openQuick(null, {uiLanguage:'en',language:'en'}, 'Example selection')
  })
  const popup = await opened
  await expect(popup.locator('textarea')).toHaveValue('Example selection')
  await popup.getByRole('button',{name:'Translate', exact:true}).click()
  await expect(popup.locator('select')).toHaveValue('Русский')
  await popup.getByRole('button',{name:'Ask',exact:true}).click()
  await expect(popup.locator('textarea')).toHaveValue('Example selection')
  expect(await googleWindows()).toBe(1)
  await popup.locator('textarea').press('Enter')
  await expect(popup.locator('output')).toHaveText('Short answer')
  await expect(popup.locator('#send')).toHaveText('Edit')
  await expect(page.locator('.question')).toHaveCount(0)
  await popup.keyboard.down('Escape').catch(error => { if (!popup.isClosed()) throw error })
  await expect.poll(googleWindows).toBe(0)
})

test('update download measures bytes and rejects a checksum mismatch', async () => {
  const results = await app.evaluate(async ({app, net}, dir) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json')
    const {download} = load('./out/main/update.js')
    const digest = process.getBuiltinModule('crypto').createHash('sha256').update('abcd').digest('hex')
    app.setPath('temp', dir)
    net.fetch = async () => new Response(new ReadableStream({start(c) {
      c.enqueue(Buffer.from('ab')); c.enqueue(Buffer.from('cd')); c.close()
    }}))
    const asset = {size:4, name:'sample.bin', digest:'sha256:' + digest, browser_download_url:'https://example.invalid/sample'}
    const progress: number[] = []
    await download(asset, (n:number) => progress.push(n))
    asset.digest = 'sha256:' + '0'.repeat(64)
    const rejected = await download(asset, () => {}).then(() => false, (e:Error) => e.message === 'checksum mismatch')
    return {progress, rejected}
  }, dataDir)
  expect(results).toEqual({progress:[50,99], rejected:true})
})

test('settings check updates, retry and show download progress without losing edits', async () => {
  await app.evaluate(({net}) => {
    let failed = false
    net.fetch = async () => {
      if (failed) return Response.json([])
      failed = true
      return new Response('', {status: 503})
    }
  })
  await page.keyboard.press('Control+,')
  const check = page.locator('#check-updates')
  const status = page.locator('#update-status')
  await expect(check.locator('..')).toContainText(await app.evaluate(({app}) => app.getVersion()))
  await check.click()
  await expect(status).toContainText('Could not check')
  await check.click()
  await expect(status).toContainText('up to date')
  await page.locator('#templates').fill('/test unsaved')
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0]!.webContents.send('update', {state:'downloading', version:'1.0.0', percent:42}))
  await expect(status).toContainText('42%')
  await expect(status.locator('progress')).toHaveAttribute('value','42')
  await expect(check).toBeDisabled()
  await expect(page.locator('#templates')).toHaveValue('/test unsaved')
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0]!.webContents.send('update', {state:'ready', version:'1.0.0'}))
  await expect(page.locator('#update button')).toHaveText('Restart')
})

test('quick actions preview selected text and custom templates without sending', async () => {
  const input = page.locator('#input')
  await input.fill('/fix hello')
  await input.press('Enter')
  await expect(input).toHaveValue('Correct spelling and grammar:\nhello')
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(0,7))
  await page.locator('#tools').click()
  await page.getByText('/summary · Summarize', {exact:true}).click()
  await expect(input).toHaveValue('Summarize:\nCorrect')
  await page.keyboard.press('Control+,')
  await page.locator('#templates').fill('/review Review {text} now')
  await page.locator('#templates').locator('..').getByRole('button').click()
  await expect.poll(() => JSON.parse(fs.readFileSync(path.join(dataDir,'settings.json'),'utf8')).templates).toContain('/review')
  await page.keyboard.press('Escape')
  await input.fill('/rev')
  await input.press('Tab')
  await expect(input).toHaveValue('Review  now')
  await input.fill('/review hello')
  await input.press('Enter')
  await expect(input).toHaveValue('Review hello now')
  await expect(page.locator('.question')).toHaveCount(0)
})

test('image editor sends the preview with its question only after confirmation', async () => {
  await app.evaluate(({session}) => {
    session.fromPartition('persist:google').protocol.handle('https', () => new Response(`
      <textarea></textarea><button aria-label="Send">Send</button>
      <script>
        const box = document.querySelector('textarea')
        box.onpaste = event => {
          const file = event.clipboardData.files[0]
          if (file.size) box.setAttribute('aria-label', file.name)
        }
        document.querySelector('button').onclick = () => {
          const turn = document.createElement('div')
          turn.dataset.scopeId = 'turn'
          turn.textContent = box.getAttribute('aria-label') + ' / ' + box.value
          box.value = ''
          box.before(turn)
        }
      </script>`, {headers:{'Content-Type':'text/html'}}))
  })
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    const files = new DataTransfer()
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!)))
    for (const name of ['a.png','b.png']) files.items.add(new File([blob],name,{type:'image/png'}))
    window.dispatchEvent(new DragEvent('drop',{dataTransfer:files}))
  })
  await expect(page.locator('#send-image')).toBeVisible()
  await page.locator('#input').fill('What is this?')
  expect(await googleWindows()).toBe(0)
  await page.locator('#send-image').click()
  await expect(page.locator('.answer')).toHaveText('glimpse-image.jpeg / What is this?')
  await expect(page.locator('.question-image')).toHaveCount(1)
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
})

test('quick actions crop a synthetic comparison before attaching', async () => {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    const files = new DataTransfer()
    for (const color of ['red','blue']) {
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = color
      ctx.fillRect(0,0,300,150)
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!)))
      files.items.add(new File([blob],color+'.png',{type:'image/png'}))
    }
    window.dispatchEvent(new DragEvent('drop',{dataTransfer:files}))
  })
  const canvas = page.locator('#view-tools canvas')
  await expect(canvas).toHaveAttribute('width','1600')
  const rect = (await canvas.boundingBox())!
  await page.mouse.move(rect.x+10,rect.y+10)
  await page.mouse.down()
  await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2)
  await page.mouse.up()
  await expect(canvas).not.toHaveAttribute('width','1600')
  await expect(page.locator('#send-image')).toBeVisible()
  await expect(page.locator('#capture-screen')).toBeHidden()
  await page.getByRole('button',{name:'Attach only',exact:true}).click()
  await expect(page.locator('#send-attachment')).toBeVisible()
  await expect(page.locator('#attachment img')).toBeVisible()
  await expect(page.locator('#input')).toHaveValue('Compare these items')
  await expect(page.locator('.question')).toHaveCount(0)
})

test('quick actions export a saved chat via mocked dialog', async () => {
  await app.evaluate(({dialog}, dir) => {
    dialog.showSaveDialog = async (_window, options) => ({canceled:false,filePath:dir+'/chat.'+String(options?.defaultPath).split('.').pop()})
  },dataDir)
  await page.keyboard.press('Control+H')
  await page.locator('.history-item .name').click()
  await expect(page.locator('.answer b')).toHaveText('answer')
  await page.locator('#tools').click()
  for (const format of ['md','html','json']) {
    await page.getByText('Export chat · '+format,{exact:true}).click()
    const file = path.join(dataDir,'chat.'+format)
    await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file,'utf8')).toContain('answer')
    if (format === 'html') expect(fs.readFileSync(file,'utf8')).not.toContain('<script')
  }
})

test("opens as a compact bar", async () => {
  const mark = page.locator('#tools img.mark')
  await expect(mark).toBeVisible()
  await expect(mark).toHaveJSProperty('naturalWidth', 1024)
  await expect(page.locator("#input")).toHaveAttribute("placeholder", "Ask Google…")
  await expect(page.locator("#card")).not.toHaveClass(/expanded/)
  await expect(page.locator("#input")).toBeFocused()
})

test("history actions survive restart and trash requires confirmation", async () => {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.keyboard.press('Control+H')
  await button('Rename').click()
  await page.locator('.rename').fill('Work')
  await page.locator('.rename').press('Enter')
  await expect(page.locator('.history-item .name')).toHaveText('Work')
  await button('Pin').click()
  await expect(button('Unpin')).toBeVisible()
  await button('Add to favorites').click()
  await expect(button('Remove from favorites')).toBeVisible()
  await app.close()
  await launch()
  await page.keyboard.press('Control+H')
  await button('Favorites').click()
  await expect(button('Unpin')).toBeVisible()
  await expect(page.locator('.history-item .name')).toHaveText('Work')
  await button('Move to trash').click()
  await expect(page.locator('.history-item')).toHaveCount(0)
  await button('Trash').click()
  await button('Restore').click()
  await expect(page.locator('.history-item')).toHaveCount(0)
  await button('All').click()
  await button('Move to trash').click()
  await expect(page.locator('.history-item')).toHaveCount(0)
  await button('Trash').click()
  await button('Delete forever').click()
  await expect(page.locator('.history-item')).toHaveCount(1)
  await button('Confirm deletion').click()
  await expect(page.locator('#history-list')).toHaveText('Trash is empty')
})

test("Enter searches answer content immediately and clearing closes the saved chat", async () => {
  await localConversation('')
  await page.keyboard.press('Control+H')
  await expect(page.locator('.history-item')).toHaveCount(2)
  await page.locator('#history-search').fill('seeded answer')
  await page.locator('#history-search').press('Enter')
  await expect(page.locator('.answer b')).toHaveText('answer')
  await page.keyboard.press('Control+,')
  await page.getByRole('button', { name: 'Clear history' }).click()
  await expect(page.locator('.question')).toHaveCount(1)
  await page.getByRole('button', { name: 'Delete all chats including trash?' }).click()
  await expect(page.locator('.question')).toHaveCount(0)
  await page.keyboard.press('Control+H')
  await expect(page.locator('#history-list')).toHaveText('No saved chats yet')
})

test("history opens a saved chat and renders only safe markup", async () => {
  await page.keyboard.press("Control+H")
  await expect(page.locator(".history-item")).toHaveCount(1)
  await expect(page.locator("#history-search")).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page.locator(".answer b")).toHaveText("answer")
  await expect(page.locator("#card")).toHaveClass(/expanded/)
})

test("each open from the shortcut starts a new chat", { tag: "@desktop" }, async () => {
  await page.keyboard.press("Control+H")
  await page.keyboard.press("Enter")
  await expect(page.locator(".message")).toHaveCount(2)
  await page.keyboard.press("Escape")
  await expect.poll(isVisible).toBe(false)
  await secondLaunch()
  await expect(page.locator(".message")).toHaveCount(0)
  await expect(page.locator("#card")).not.toHaveClass(/expanded/)
})

test("closing the window hides it and the shortcut brings it back", { tag: "@desktop" }, async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.title === "Glimpse")!.close())
  await expect.poll(isVisible).toBe(false)
  await secondLaunch()
})

test("the Google page is not opened before the bar is shown", { tag: "@desktop" }, async () => {
  await app.close()
  await launch("--hidden")
  expect(await googleWindows()).toBe(0)
  await secondLaunch()
  await expect.poll(googleWindows).toBe(1)
})

test("the Google page is dropped after the bar has been hidden for a while", { tag: '@warmup' }, async () => {
  expect(await googleWindows()).toBe(1)
  await hurryLongTimers()
  await page.keyboard.press("Escape")
  await expect.poll(isVisible).toBe(false)
  await expect.poll(googleWindows).toBe(0)
})

test("showing the bar again before the pause ends keeps the Google page", { tag: "@desktop" }, async () => {
  await hurryLongTimers(3000)
  await page.keyboard.press("Escape")
  await secondLaunch()
  await page.waitForTimeout(4000)
  expect(await googleWindows()).toBe(1)
})

// The question must not reach Google: its session's requests are blocked, so only the opening is checked.
test("a question after the page was dropped opens it again", { tag: '@warmup' }, async () => {
  expect(await googleWindows()).toBe(1)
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

// Keep the entire conversation local, including the first navigation.
async function localConversation(script: string) {
  expect(await googleWindows()).toBe(0)
  await app.evaluate(({ session }, script) => {
    session.fromPartition("persist:google").protocol.handle("https", () => new Response(`
      <div data-scope-id="turn">Answer 1</div>
      <textarea></textarea><button aria-label="Send" disabled>Send</button>
      <script>
        const box = document.querySelector('textarea'), send = document.querySelector('button')
        ${script}
      </script>`, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
  }, script)
  await submitQuestion(1)
  await expect(page.locator('.question')).toHaveText('Question 1')
  await expect(page.locator(".answer").last()).toHaveText("Answer 1")
  await expect(page.locator("#card")).not.toHaveClass(/busy/)
}

async function submitQuestion(index: number) {
  await page.locator("#input").fill(`Question ${index}`)
  await page.locator("#input").press("Enter")
}

test('text queue sends in order and lets the user remove a pending question', async () => {
  await localConversation(`send.disabled=false; send.onclick=()=>{
    const reply = document.createElement('div')
    reply.dataset.scopeId = 'turn'
    reply.textContent = 'Reply '+box.value
    box.before(reply)
    box.value=''
  }`)
  await submitQuestion(2)
  await submitQuestion(3)
  await submitQuestion(4)
  await expect(page.locator('#pending button')).toHaveCount(2)
  await page.locator('#pending button').last().evaluate((b:HTMLElement) => b.click())
  await expect(page.locator('.answer').last()).toHaveText('Reply Question 3',{timeout:10000})
  await expect(page.locator('.question')).toHaveCount(3)
  await expect(page.locator('#pending button')).toHaveCount(0)
})

test('stopping generation discards the pending queue', async () => {
  await localConversation('send.disabled=false')
  await submitQuestion(2)
  await submitQuestion(3)
  await expect(page.locator('#pending button')).toHaveCount(1)
  await page.locator('#stop-answer').evaluate((button:HTMLElement) => button.click())
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await expect(page.locator('#pending button')).toHaveCount(0)
  await expect(page.locator('.question')).toHaveCount(2)
})

test('local drafts survive restart and offline mode until history is disabled', async () => {
  const field = () => page.locator('#input')
  await field().fill('unsent')
  await app.close()
  await launch()
  await expect(field()).toHaveValue('unsent')
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await field().press('Enter')
  await expect(field()).toHaveValue('unsent')
  await expect(page.locator('#pending')).toContainText('Offline')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.locator('#pending')).toBeEmpty()
  await page.evaluate(() => window.glimpse.setSettings({saveHistory:false}))
  await app.close()
  await launch()
  await expect(field()).toHaveValue('')
})

test('folder and context preview preserve the current question', async () => {
  await page.keyboard.press('Control+H')
  await page.locator('.history-item [title=Folder]').click()
  await page.locator('.rename').fill('Work')
  await page.locator('.rename').press('Enter')
  await expect(page.locator('#folders')).toBeVisible()
  await page.locator('#folders').selectOption('Work')
  await page.locator('.history-item .name').click()
  await page.locator('#input').fill('next question')
  await page.locator('#context').click()
  await expect(page.locator('#input')).toHaveValue(/Seeded answer[\s\S]*next question/)
  await expect(page.locator('.question')).toHaveCount(1)
})

test('math uses native fractions and powers and falls back to raw unsupported TeX', async () => {
  await page.evaluate(async () => {
    const { appendMath } = await import('./math.js')
    appendMath(document.getElementById('messages'),String.raw`$\frac{x^2}{3}$ $\unknown{y}$`)
  })
  await expect(page.locator('math mfrac msup')).toHaveCount(1)
  await expect(page.locator('#messages')).toContainText('unknown')
})

test("profile a stable answer on a local page", async () => {
  const start = Date.now()
  await localConversation(`
    const root = document.querySelector('[data-scope-id=turn]')
    let scans = 0
    root.querySelectorAll = function(selector) {
      if (selector === 'img') document.title = String(++scans)
      return Element.prototype.querySelectorAll.call(this, selector)
    }
  `)
  const elapsedMs = Date.now() - start
  const metrics = await app.evaluate(({ app, BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows().find(w => w.title !== 'Glimpse')!.webContents
    const process = app.getAppMetrics().find(p => p.pid === contents.getOSProcessId())!
    return { scans: Number(contents.getTitle()), cpuSeconds: process.cpu.cumulativeCPUUsage, workingSetKiB: process.memory.workingSetSize }
  })
  console.log(JSON.stringify({ elapsedMs, ...metrics }))
  expect(metrics.scans).toBeGreaterThanOrEqual(2)
  expect(metrics.scans).toBeLessThanOrEqual(3)
})

test("a busy answer survives a pause and streams the next fragment", async () => {
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      const next = document.createElement('div')
      next.dataset.scopeId = 'turn'
      next.setAttribute('aria-busy', 'true')
      next.textContent = 'First'
      box.before(next)
      setTimeout(() => {
        next.removeAttribute('aria-busy')
        next.textContent = 'Complete'
      }, 2400)
    }
  `)
  await submitQuestion(2)
  await expect(page.locator('.answer').last()).toHaveText('First')
  await expect(page.locator('#card')).toHaveClass(/busy/)
  await expect(page.locator('.answer').last()).toHaveText('Complete')
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
})

test("streaming preserves selected paragraphs and finishes without replaying history", async () => {
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      const turn = document.createElement('div')
      turn.dataset.scopeId = 'turn'
      turn.setAttribute('aria-busy', 'true')
      turn.innerHTML = '<p>Keep this</p><ul><li>First</li></ul>'
      box.before(turn)
    }
  `)
  await page.evaluate(() => {
    window.glimpse.onChat(() => document.body.dataset.snapshots = String(Number(document.body.dataset.snapshots ?? 0) + 1))
  })
  await submitQuestion(2)
  const answer = page.locator('.answer').last()
  await expect(answer.locator('li')).toHaveText('First')
  await answer.locator('p').evaluate(p => window.getSelection()!.selectAllChildren(p))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.title !== 'Glimpse')!.webContents.executeJavaScript(`
    const turn = document.querySelector('[aria-busy=true]')
    turn.querySelector('ul').insertAdjacentHTML('beforeend', '<li>Second</li>')
    turn.insertAdjacentHTML('beforeend', '<a href="https://example.org/" aria-label="Reference"></a>')
    turn.removeAttribute('aria-busy')
  `))
  await expect(answer.locator('li')).toHaveText(['First', 'Second'])
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await expect(answer.locator('.chip')).toHaveText('Reference')
  expect(await page.evaluate(() => window.getSelection()?.toString())).toContain('Keep this')
  expect(await page.evaluate(() => document.body.dataset.snapshots)).toBeUndefined()
})

test("old lists keep their flat structure when opened and copied", async () => {
  await app.close()
  const chat = { ...savedChat, messages: [savedChat.messages[0], {
    role: 'ai', pending: false, sources: [], blocks: ['One', 'Two', 'Three'].map(t => ({ k: 'li', t, d: 6, n: 0 })),
  }] }
  fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify({ chats: [chat] }))
  await launch()
  await page.keyboard.press('Control+H')
  await page.locator('.history-item').click()
  await expect(page.locator('.answer > ul > li')).toHaveCount(3)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { document.body.dataset.copied = text } } })
  })
  await page.getByRole('button', { name: 'Copy as Markdown' }).click()
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe('- One\n- Two\n- Three')
})

test("copy answer preserves nested lists, inline code, tables and sources", async () => {
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      const turn = document.createElement('div')
      turn.dataset.scopeId = 'turn'
      turn.innerHTML = '<h3>Setup</h3><p>Run <code>x &lt; y</code></p><ol start="3"><li>First<ul><li>Nested</li></ul></li><li>Last</li></ol><table><tr><th>Key</th></tr><tr><td>A|B</td></tr></table><a href="https://example.org/" aria-label="Reference"></a>'
      box.before(turn)
    }
  `)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { document.body.dataset.copied = text } } })
  })
  await submitQuestion(2)
  const reply = page.locator('.message').last()
  await expect(reply.locator('ol > li > ul > li')).toHaveText('Nested')
  await expect(reply.locator('.inline-code')).toHaveText('x < y')
  await expect(reply.locator('.table-scroll td')).toHaveText('A|B')
  await reply.getByRole('button', { name: 'Copy answer' }).click()
  const copied = () => page.evaluate(() => document.body.dataset.copied)
  expect(await copied()).toBe('Setup\n\nRun x < y\n\n3. First\n    - Nested\n4. Last\n\nKey\nA|B\n\nReference — https://example.org/')
  await reply.getByRole('button', { name: 'Copy as Markdown' }).click()
  expect(await copied()).toBe('### Setup\n\nRun `x < y`\n\n3. First\n    - Nested\n4. Last\n\n| Key |\n| --- |\n| A\\|B |\n\n- [Reference](<https://example.org/>)')
})

test("arrow history stays in the current chat and leaves edited input alone", async () => {
  await localConversation(`box.oninput = () => send.disabled = false
    send.onclick = () => box.insertAdjacentHTML('beforebegin', '<div data-scope-id="turn">Second</div>')`)
  await submitQuestion(2)
  const input = page.locator('#input')
  await expect(page.locator('.question')).toHaveCount(2)
  for (const [key, value] of [['ArrowUp', 'Question 2'], ['ArrowUp', 'Question 1'], ['ArrowDown', 'Question 2'], ['ArrowDown', '']]) {
    await input.press(key)
    await expect(input).toHaveValue(value)
  }
  await input.fill('draft\ntext')
  await input.press('ArrowUp')
  await expect(input).toHaveValue('draft\ntext')
  await page.keyboard.press('Control+N')
  await expect(page.locator('.question')).toHaveCount(0)
  await input.press('ArrowUp')
  await expect(input).toHaveValue('')
})

test("jump to bottom follows a long answer after manual scrolling", async () => {
  await localConversation(`box.oninput = () => send.disabled = false
    send.onclick = () => box.insertAdjacentHTML('beforebegin', '<div data-scope-id="turn">' + '<p>Paragraph</p>'.repeat(60) + '</div>')`)
  await submitQuestion(2)
  const jump = page.locator('#jump-end')
  await expect(jump).toBeVisible()
  await page.locator('#view-chat').evaluate(node => {
    node.dispatchEvent(new WheelEvent('wheel'))
    node.scrollTop = 0
  })
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await expect(page.locator('#view-chat')).toHaveJSProperty('scrollTop', 0)
  await jump.click()
  await expect(jump).toBeHidden()
  await expect(page.locator('#input')).toBeFocused()
})

test("code blocks preserve source through highlighting, copy, save and history", async () => {
  const source = 'const value: string = "<b>пример</b>";\n\n\t//  two spaces\n  return value;\n'
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      const turn = document.createElement('div')
      turn.dataset.scopeId = 'turn'
      turn.innerHTML = '<pre><code class="language-ts"></code></pre><pre></pre>'
      turn.querySelector('code').textContent = ${JSON.stringify(source)}
      turn.lastChild.textContent = 'def greet():\\n    print("Hello")'
      box.before(turn)
    }
  `)
  await app.evaluate(({ dialog }, dir) => {
    dialog.showSaveDialog = async (_window, options) => ({ canceled: false, filePath: dir + '/snippet.' + String(options?.defaultPath).split('.').pop() })
  }, dataDir)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { document.body.dataset.copied = text } } })
  })
  await submitQuestion(2)
  const panel = page.locator('.code-panel').first()
  await expect(page.locator('.code-bar span')).toHaveText(['TypeScript', 'Python'])
  await expect(panel.locator('code')).toHaveJSProperty('textContent', source)
  await expect(panel.locator('code b')).toHaveCount(0)
  await expect(panel.locator('.comment')).toHaveText('//  two spaces')
  await panel.getByRole('button', { name: 'Copy' }).click()
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe(source)
  await panel.getByRole('button', { name: 'Save' }).click()
  await expect(panel.getByText('Saved')).toBeVisible()
  expect(fs.readFileSync(path.join(dataDir, 'snippet.ts'), 'utf8')).toBe(source)
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await page.keyboard.press('Control+N')
  await expect(page.locator('.code-panel')).toHaveCount(0)
  await page.keyboard.press('Control+H')
  await page.locator('.history-item').filter({ hasText: 'Question 1' }).click()
  await expect(panel.locator('code')).toHaveJSProperty('textContent', source)
})

test("unknown code uses a plain text filename and handles canceled saves", async () => {
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => box.insertAdjacentHTML('beforebegin', '<div data-scope-id="turn"><pre data-language="custom">one  two</pre></div>')
  `)
  await app.evaluate(({ dialog }) => {
    dialog.showSaveDialog = async (_window, options) => {
      if (!String(options?.defaultPath).endsWith('snippet.txt')) throw new Error('Unexpected filename')
      return { canceled: true, filePath: '' }
    }
  })
  await submitQuestion(2)
  const panel = page.locator('.code-panel')
  await expect(panel.locator('code')).toHaveJSProperty('textContent', 'one  two')
  const save = panel.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  await expect(save).toBeDisabled()
  await expect(save).toBeEnabled()
  await expect(panel.locator('code span')).toHaveCount(0)
})

test("multiline drafts survive a chat switch and overlong text is never truncated", async () => {
  await localConversation('box.oninput = () => send.disabled = false')
  const input = page.locator('#input')
  await input.fill('x'.repeat(2001))
  await input.press('Enter')
  await expect(input).toHaveValue('x'.repeat(2001))
  await expect(page.locator('#input-count')).toHaveText('2001/2000')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(page.locator('.question')).toHaveCount(1)
  await input.fill('Line one')
  await input.press('Shift+Enter')
  await page.keyboard.type('Line two')
  await expect(input).toHaveValue('Line one\nLine two')
  await page.keyboard.press('Control+N')
  await expect(input).toHaveValue('')
  await page.keyboard.press('Control+H')
  await page.locator('.history-item').filter({ hasText: 'Question 1' }).click()
  await expect(input).toHaveValue('Line one\nLine two')
  await input.press('Enter')
  await expect(page.locator('.question').last()).toHaveJSProperty('textContent', 'Line one\nLine two')
})

test("stop before the first fragment allows a retry without duplicating the question", async () => {
  await localConversation('')
  await submitQuestion(2)
  await page.locator('#stop-answer').click()
  await expect(page.locator('.stopped')).toBeVisible()
  await expect(page.locator('.dots')).toHaveCount(0)
  await page.locator('#regenerate').click()
  await expect(page.locator('.answer')).toHaveCount(2)
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await expect(page.locator('.stopped')).toHaveCount(0)
  await expect(page.locator('.question')).toHaveText(['Question 1', 'Question 2'])
})

test("stop keeps partial text and releases the composer", async () => {
  await localConversation(`
    box.oninput = () => send.disabled = false
    send.onclick = () => box.insertAdjacentHTML('beforebegin', '<div data-scope-id="turn" aria-busy="true">Partial</div>')
  `)
  await submitQuestion(2)
  await expect(page.locator('.answer').last()).toHaveText('Partial')
  await page.locator('#stop-answer').click()
  await expect(page.locator('.stopped')).toHaveText('Answer stopped')
  await expect(page.locator('.answer').last()).toHaveText('Partial')
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await submitQuestion(3)
  await expect(page.locator('.answer').last()).toHaveText('Answer 1')
  await expect(page.locator('.question')).toHaveCount(3)
})

test("edit restores draft and regenerate replaces only the last reply", async () => {
  await localConversation(`
    let n = 0
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      const turn = document.createElement('div')
      turn.dataset.scopeId = 'turn'
      turn.textContent = box.value + ' #' + (++n)
      box.before(turn)
      box.value = ''
    }
  `)
  await submitQuestion(2)
  await expect(page.locator('#regenerate')).toBeVisible()
  await page.locator('#input').fill('Draft')
  await page.locator('#edit-question').click()
  await expect(page.locator('#input')).toHaveValue('Question 2')
  await page.keyboard.press('Escape')
  await expect(page.locator('#input')).toHaveValue('Draft')
  await page.locator('#edit-question').click()
  await page.locator('#input').fill('Edited')
  await page.locator('#send-edit').click()
  await expect(page.locator('.answer').last()).toHaveText('Edited #2')
  await expect(page.locator('#input')).toHaveValue('Draft')
  await page.locator('#regenerate').click()
  await expect(page.locator('.answer').last()).toHaveText('Edited #3')
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await expect(page.locator('.question')).toHaveText(['Question 1', 'Edited'])
  await expect(page.locator('.answer')).toHaveText(['Answer 1', 'Edited #3'])
})

test("a crashed answer page releases the chat and can be recreated", async () => {
  await localConversation('')
  await submitQuestion(2)
  await expect(page.locator('#card')).toHaveClass(/busy/)
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(w => w.title !== 'Glimpse')!.webContents.forcefullyCrashRenderer()
  })
  await expect(page.locator('.notice')).toBeVisible()
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await page.keyboard.press('Control+N')
  await submitQuestion(1)
  await expect(page.locator('.answer')).toHaveText('Answer 1')
})

test('photo follow-up accepts an image-only reused turn and releases the next question', async () => {
  await localConversation(`
    const turn = document.querySelector('[data-scope-id=turn]')
    send.disabled = false
    send.onclick = () => {
      if (box.value === 'фото') {
        const canvas = document.createElement('canvas')
        const photo = new Image()
        photo.src = canvas.toDataURL()
        turn.replaceChildren(photo)
      } else turn.textContent = 'Next answer'
      box.value = ''
    }
  `)
  await page.locator('#input').fill('фото')
  await page.locator('#input').press('Enter')
  await expect(page.locator('.gallery img')).toHaveCount(1)
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
  await submitQuestion(3)
  await expect(page.locator('.answer').last()).toHaveText('Next answer')
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
})

test("ten consecutive questions wait for Send and handle replaced turns", async () => {
  await localConversation(`
    let count = 1
    box.oninput = () => setTimeout(() => send.disabled = false, 150)
    send.onclick = () => {
      const next = document.createElement('div')
      next.dataset.scopeId = 'turn'
      next.textContent = box.value === 'Question ' + (++count) ? 'Answer ' + count : 'Unexpected question'
      if (count % 2) document.querySelector('[data-scope-id=turn]:last-of-type').replaceWith(next)
      else box.before(next)
      box.value = ''
      send.disabled = true
    }
  `)
  await page.evaluate(() => {
    window.glimpse.onQuestion(({ messages }) => {
      document.body.dataset.received = String(Number(document.body.dataset.received ?? 0) + messages.length)
    })
  })
  for (let index = 2; index <= 10; index++) {
    await submitQuestion(index)
    await expect(page.locator(".answer").last()).toHaveText(`Answer ${index}`)
    await expect(page.locator("#card")).not.toHaveClass(/busy/)
  }
  await expect(page.locator('.message')).toHaveCount(20)
  await expect(page.locator('body')).toHaveAttribute('data-received', '18')
})

test('a follow-up after navigation ignores the old turn and accepts its replacement', async () => {
  await localConversation(`
    if (location.pathname === '/followup') {
      setTimeout(() => document.querySelector('[data-scope-id=turn]').textContent = 'Paris', 2100)
    }
    send.disabled = false
    send.onclick = () => location.assign('/followup')
  `)
  await submitQuestion(2)
  await expect(page.locator('#pending')).toContainText('Waiting for Google')
  await expect(page.locator('.answer')).toHaveText(['Answer 1','Paris'])
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
})

test('only fresh paragraphs appear when a follow-up extends the same turn', async () => {
  await localConversation(`
    send.disabled = false
    send.onclick = () => document.querySelector('[data-scope-id=turn]').insertAdjacentHTML('beforeend','<p>Paris</p>')
  `)
  await submitQuestion(2)
  await expect(page.locator('.answer')).toHaveText(['Answer 1','Paris'])
  await expect(page.locator('#card')).not.toHaveClass(/busy/)
})

test("a slow acknowledgement does not duplicate the follow-up", async () => {
  await localConversation(`
    let clicks = 0
    box.oninput = () => send.disabled = false
    send.onclick = () => {
      clicks++
      setTimeout(() => {
        box.value = ''
        box.insertAdjacentHTML('beforebegin', '<div data-scope-id="turn">Clicks ' + clicks + '</div>')
      }, 1400)
    }
  `)
  await submitQuestion(2)
  await expect(page.locator(".answer").last()).toHaveText("Clicks 1")
  await expect(page.locator("#card")).not.toHaveClass(/busy/)
  await expect(page.locator(".answer").last()).toHaveText("Clicks 1")
})

test("new chat cancels a follow-up waiting for Send", async () => {
  await localConversation(`
    box.oninput = () => document.title = 'Waiting for Send'
    send.onclick = () => document.title = 'Unexpected send'
  `)
  const title = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.title !== 'Glimpse')?.webContents.getTitle())
  await submitQuestion(2)
  await expect.poll(title).toBe('Waiting for Send')
  await page.keyboard.press('Control+N')
  await expect(page.locator('.message')).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.title !== 'Glimpse')!.webContents.executeJavaScript('document.querySelector("button").disabled = false'))
  await page.waitForTimeout(250)
  expect(await title()).toBe('Waiting for Send')
})

test("a stalled follow-up releases the composer even before polling starts", async () => {
  await localConversation(`window.addEventListener('load', () => setTimeout(() => {
    window.__askGoogleSend = () => new Promise(() => {})
  }, 100))`)
  await hurryLongTimers(600)
  await submitQuestion(2)
  await expect(page.locator(".notice")).toContainText("within a minute")
  await expect(page.locator("#card")).not.toHaveClass(/busy/)
})

// Talks to the real Google. Playwright's own launch sets navigator.webdriver, which
// Google answers with a captcha, so this test starts the app as a user would and
// attaches over DevTools. CI runners get a captcha anyway: local only.
test("answers a real question", { tag: "@desktop" }, async () => {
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
test("hands the captcha to the Google window", { tag: "@desktop" }, async () => {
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
test("a new chat started mid-question ignores the old question's events", { tag: "@desktop" }, async () => {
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
