import {test,expect,_electron} from '@playwright/test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

test('logo preview renders three icons at tray size',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'glimpse-logo-'))
  const app=await _electron.launch({args:['.',`--user-data-dir=${dir}`,'--background-test']})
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
      const silhouettes = new Set<string>()
      for (const icon of await tray.all()) {
      const png=await icon.screenshot()
      const map=await app.evaluate(({nativeImage},data)=>{
        const bytes=nativeImage.createFromDataURL(data).resize({width:16,height:16}).toBitmap()
        return Array.from({length:16},(_,y)=>Array.from({length:16},(_,x)=>{
          const p=(y*16+x)*4
          const [b,g,r]=bytes.slice(p,p+3)
          return Math.max(r,g,b)-Math.min(r,g,b)>70?'*': ' .:+#'[Math.floor((r+g+b)/154)]
        }).join('')).join('\n')
      },'data:image/png;base64,'+png.toString('base64'))
      expect(new Set(map.replace(/\n/g,'')).size).toBeGreaterThan(2)
      silhouettes.add(map)
      }
      expect(silhouettes.size).toBe(3)
    }
  } finally {await app.close();rmSync(dir,{recursive:true,force:true})}
})
