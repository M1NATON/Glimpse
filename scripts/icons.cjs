// Rasterize the SVG masters in a hidden Chromium renderer. No desktop capture.
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const asset = name => path.join(__dirname, '..', 'build', name)
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, partition: 'icons' } })
  await win.loadURL('about:blank')
  const icon = readFileSync(asset('icon.svg'), 'utf8')
  const tray = readFileSync(asset('tray.svg'), 'utf8')
  const template = tray.replace('fill="white"', 'fill="black"').replace('stroke="#151b2c"', 'stroke="none"')
  async function render(src, size) {
    const image = new Image()
    image.src = src
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    canvas.getContext('2d').drawImage(image, 0, 0, size, size)
    return canvas.toDataURL().split(',')[1]
  }
  for (const [name, svg, size] of [['icon', icon, 1024], ['tray', tray, 32], ['trayTemplate', template, 16]]) {
    const url = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
    for (const scale of name === 'icon' ? [1] : [1, 2]) {
      const png = await win.webContents.executeJavaScript(`(${render})('${url}', ${size * scale})`)
      writeFileSync(asset(name + (scale === 2 ? '@2x.png' : '.png')), Buffer.from(png, 'base64'))
    }
  }
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
