import {test,expect,_electron} from '@playwright/test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

test('logo preview renders three icons at tray size',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'glimpse-logo-'))
  const app=await _electron.launch({args:['.',`--user-data-dir=${dir}`,'--background-test','--hidden']})
  try {
    const page=await app.firstWindow()
    await page.goto(pathToFileURL(path.resolve('docs/logo-preview.html')).href)
    await expect(page.locator('article')).toHaveCount(3)
    expect(await page.evaluate(()=>Array.from(document.images).every(img=>img.naturalWidth>0))).toBe(true)
    // The dark channel should stay visible between the two wings.
    const gaps = await page.locator('article:nth-child(2) figure img').evaluate((img: HTMLImageElement) => {
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')!
      return [32, 48, 128].map(size => {
        canvas.width = canvas.height = size
        ctx.drawImage(img, 0, 0, size, size)
        const row = ctx.getImageData(0, Math.floor(size * 34 / 80), size, 1).data
        const green = Array.from({length: size}, (_, i) => row[i * 4 + 1])
        const slice = (a: number, b: number) => green.slice(Math.floor(a * size / 80), Math.ceil(b * size / 80))
        return Math.min(Math.max(...slice(21, 28)), Math.max(...slice(34, 41))) - Math.min(...slice(28, 34))
      })
    })
    for (const contrast of gaps) expect(contrast).toBeGreaterThan(45)
    const tray = page.locator('.tray img[width="16"]')
    await expect(tray).toHaveCount(3)
    for (const theme of ['', 'accent', 'dark']) {
      await page.locator(`[data-theme="${theme}"]`).evaluate((button: HTMLElement) => button.click())
      await expect(page.locator('section')).toHaveClass(theme)
      // Hidden windows under Xvfb may never produce the stable frames screenshot() needs.
      const icons = await tray.evaluateAll(images => images.map(element => {
        const img = element as HTMLImageElement
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 16
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = getComputedStyle(img.parentElement!).backgroundColor
        ctx.fillRect(0, 0, 16, 16)
        ctx.filter = getComputedStyle(img).filter
        ctx.drawImage(img, 0, 0, 16, 16)
        return Array.from(ctx.getImageData(0, 0, 16, 16).data.filter((_, i) => i % 4 === 1))
      }))
      for (const pixels of icons) expect(Math.max(...pixels) - Math.min(...pixels)).toBeGreaterThan(45)
      expect(new Set(icons.map(pixels => pixels.join(','))).size).toBe(3)
    }
  } finally {await app.close();rmSync(dir,{recursive:true,force:true})}
})
