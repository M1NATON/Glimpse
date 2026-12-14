import { BrowserWindow, clipboard, screen } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Settings } from '../shared/types'
import { GoogleSession } from './google'

// UI Automation reads only the focused selection. Never synthesize Ctrl+C or read clipboard history.
const selectionScript = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$e=[System.Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $e -or $e.Current.IsPassword) { exit }
$p=$e.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
$r=$p.GetSelection()
if ($r.Length -eq 1) {
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  [Console]::Write($r[0].GetText(2001))
}`

async function selection(main: BrowserWindow | null): Promise<string> {
  if (main?.isFocused()) return main.webContents.executeJavaScript(`(() => {
    const el = document.activeElement
    const text = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === 'text')
      ? el.value.slice(el.selectionStart, el.selectionEnd) : ''
    return text || window.getSelection().toString()
  })()`)
  if (process.platform === 'linux') return clipboard.selection.readText()
  if (process.platform !== 'win32') return ''
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise<string>(resolve => execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', selectionScript],
    { windowsHide: true, timeout: 1800, maxBuffer: 16384, encoding: 'utf8' }, (error, text) => resolve(error ? '' : text)))
}

let popup: BrowserWindow | null = null
let generation = 0
export function closeQuick() {
  generation++
  popup?.destroy()
}

export async function openQuick(main: BrowserWindow | null, settings: Settings, fixture?: string) {
  if (popup) { closeQuick(); return }
  const id = ++generation
  const cursor = screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(cursor).workArea
  const text = fixture ?? await selection(main).catch(() => '')
  if (id !== generation) return
  const width = Math.min(406, area.width), height = Math.min(292, area.height)
  const place = (pos: number, start: number, span: number, size: number) =>
    pos + 14 + size <= start + span ? pos + 14 : Math.max(start, pos - size - 10)
  const win = popup = new BrowserWindow({
    width, height, x: place(cursor.x, area.x, area.width, width), y: place(cursor.y, area.y, area.height, height),
    title: 'Glimpse · Quick', frame: false, show: false, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    backgroundColor: '#171b26', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'quick-preload.js'), backgroundThrottling: fixture === undefined },
  })
  const session = new GoogleSession()
  const send = (data: unknown) => { if (!win.isDestroyed()) win.webContents.send('quick-state', data) }
  session.on('update', answer => send({ answer }))
  session.on('done', answer => { send({ answer, done: true }); session.destroy() })
  session.on('error', ({code}) => { send({ error: code }); session.destroy() })
  session.on('captcha', () => send({ captcha: true }))
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.ipc.on('quick-close', () => win.destroy())
  win.webContents.ipc.on('quick-ask', (_event, query: unknown) => {
    if (session.busy || typeof query !== 'string' || !query.trim() || query.length > 2000) return
    session.reset()
    void session.ask(query, settings.language)
  })
  win.once('closed', () => {
    if (popup === win) popup = null
    session.destroy()
  })
  try {
    await win.loadFile(path.join(__dirname, '..', 'ui', 'quick.html'))
    if (win.isDestroyed()) return
    send({ selection: text.trim().slice(0, 2001), language: settings.uiLanguage })
    if (fixture === undefined) { win.show(); win.focus() }
  } catch { if (!win.isDestroyed()) win.destroy() }
}
