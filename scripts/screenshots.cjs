// Refresh README images from the hidden app with a disposable, offline profile.
const { _electron, expect } = require('@playwright/test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimpse-docs-'))
  let app
  try {
    const chats = [
      ['Why do swifts spend so much time in the air?', [
        'Swifts find most of what they need in flight. They catch <b>flying insects</b>, drink by skimming water and even collect nesting material on the wing.',
        'Their long, curved wings help them glide between bursts of rapid flight. Outside the breeding season, some common swifts spend <b>up to ten months</b> aloft.',
      ]],
      ['How do birds navigate at night?', ['Some birds use the stars to orient themselves.']],
      ['What is the blue hour?', ['Twilight when the sky takes on a deep blue hue.']],
    ].map(([title, paragraphs], i) => ({
      id: `example-${i}`, title, updated: Date.now() - i * 86400000,
      messages: [{ role: 'user', text: title }, { role: 'ai', pending: false, sources: [], blocks: paragraphs.map(t => ({ k: 'p', t })) }],
    }))
    fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ chats }))
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ uiLanguage: 'en', hideOnBlur: false }))
    app = await _electron.launch({ args: ['.', `--user-data-dir=${dir}`, '--background-test', '--force-device-scale-factor=1'] })
    const page = await app.firstWindow()
    await expect(page.locator('#input')).toBeVisible()
    await expect(page.locator('#tools img')).toHaveJSProperty('naturalWidth', 1024)
    async function capture(name) {
      await page.evaluate(() => document.fonts.ready.then(() => true))
      await page.locator('#card').screenshot({path: `docs/${name}.png`, animations: 'disabled', caret: 'hide', omitBackground: true})
    }
    await capture('bar')
    await page.keyboard.press('Control+h')
    await expect(page.locator('.history-item')).toHaveCount(3)
    await capture('history')
    await page.locator('.history-item .name').first().evaluate(el => el.click())
    await expect(page.locator('.answer')).toContainText('ten months')
    await capture('answer')
    await page.locator('#btn-settings').evaluate(el => el.click())
    const paper = page.locator('.theme', {hasText: 'Paper'})
    await expect(paper).toBeVisible()
    await capture('settings')
    await paper.evaluate(el => el.click())
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper')
    await page.locator('#btn-settings').evaluate(el => el.click())
    await expect(page.locator('.answer')).toBeVisible()
    await capture('paper')
  } finally {
    await app?.close()
    fs.rmSync(dir, {recursive: true, force: true})
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
