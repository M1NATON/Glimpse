import fs from "node:fs"
import path from "node:path"
import { HistoryImages } from "./history-images"
import type { Chat, ChatSummary, HistoryAction, SavedChat, Settings as SettingsValue } from "../shared/types"

const isMac = process.platform === "darwin"

export const DEFAULT_SETTINGS: SettingsValue = {
  shortcut: isMac ? "Alt+Space" : "Control+Space",
  toolsShortcut: 'Control+Alt+G',
  captureShortcut: 'Control+Alt+S',
  templates: '',
  language: "auto",
  uiLanguage: "auto",
  launchAtLogin: false,
  hideOnBlur: true,
  hideDelay: 600,
  saveHistory: true,
  theme: "glass",
  accent: "#0a84ff",
  fontSize: 14,
  blurBackground: true,
  opacity: 0.94,
  radius: 16,
  width: 720,
  height: 640,
  font: "system",
}

// The same limits the settings sliders use.
const RANGES: Partial<Record<string, [number, number]>> = {
  opacity: [0.3, 1],
  radius: [0, 34],
  fontSize: [12, 18],
  width: [560, 1000],
  height: [420, 900],
  hideDelay: [0, 3000],
}

// A JSON file written atomically (write to a temp file, then rename), so a
// crash mid-write never leaves a half-written file behind.
class JsonFile<T> {
  constructor(
    private file: string,
    private fallback: T,
  ) {}

  read(strict = false): T {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as T
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      return structuredClone(this.fallback)
    }
  }

  write(value: T) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temp = this.file + ".tmp"
    fs.writeFileSync(temp, JSON.stringify(value, null, 2))
    fs.renameSync(temp, this.file)
  }
}

export class Settings {
  private store: JsonFile<Partial<SettingsValue>>
  private value: SettingsValue

  constructor(dir: string) {
    this.store = new JsonFile(path.join(dir, "settings.json"), {})
    this.value = { ...DEFAULT_SETTINGS }
    this.apply(this.store.read())
  }

  get(): SettingsValue {
    return { ...this.value }
  }

  set(patch: Partial<SettingsValue>) {
    this.apply(patch)
    this.store.write(this.value)
    return this.get()
  }

  reset() {
    this.value = { ...DEFAULT_SETTINGS, shortcut: this.value.shortcut }
    this.store.write(this.value)
    return this.get()
  }

  // Only known keys with the default's type get through: patches come from the UI and from disk.
  private apply(patch: Partial<SettingsValue>) {
    const target = this.value as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (!Object.hasOwn(DEFAULT_SETTINGS, key) || typeof value !== typeof DEFAULT_SETTINGS[key as keyof SettingsValue]) continue
      const range = RANGES[key]
      if (range && (typeof value !== "number" || !Number.isFinite(value))) continue
      target[key] = range ? Math.min(range[1], Math.max(range[0], value as number)) : value
    }
  }
}

const MAX_CHATS = 300

function matches(chat: SavedChat, query: string) {
  if (!query) return true
  const contains = (value: string) => value.toLowerCase().includes(query)
  const inline = (text: string) => contains(text.replace(/<\/?(?:b|i|code)>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"))
  return contains(chat.title) || chat.messages.some(message => {
    if (message.role === "user") return contains(message.text)
    return message.blocks.some(block => {
      if (block.k === "images") return block.items.some(item => contains(item.alt))
      if (block.k === "table") return block.rows.some(row => row.some(inline))
      return block.k === "code" ? contains(block.t) : inline(block.t)
    })
  })
}

function validChat(c: SavedChat) {
  const str = (s: unknown) => typeof s === 'string'
  const image = (s: string) => s === '' || (str(s) && s.length < 17_000_000 && /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(s))
  return c && str(c.id) && /^[\w-]{1,128}$/.test(c.id) && str(c.title) && Number.isFinite(c.updated) && Math.abs(c.updated) < 8.64e15 && (c.folder === undefined || str(c.folder))
    && [c.pinned,c.favorite,c.trashed,c.renamed].every(v => v === undefined || typeof v === 'boolean')
    && Array.isArray(c.messages) && c.messages.length <= 10000 && c.messages.every(m => {
      if (m.role === 'user') return str(m.text) && (m.image === undefined || image(m.image))
      return m.role === 'ai' && !m.pending && (!m.error || ['network','timeout','empty','nobox'].includes(m.error))
        && Array.isArray(m.sources) && m.sources.every(s => str(s.title) && str(s.url) && /^https?:\/\//i.test(s.url))
        && Array.isArray(m.blocks) && m.blocks.every(b => {
          switch (b.k) {
            case 'images': return Array.isArray(b.items) && b.items.every(i => image(i.src) && str(i.alt))
            case 'table': return Array.isArray(b.rows) && b.rows.length <= 2000 && b.rows.every(r => Array.isArray(r) && r.length <= 100 && r.every(str))
            case 'code': return str(b.t) && str(b.language)
            case 'li': return str(b.t) && Number.isFinite(b.d) && Number.isFinite(b.n)
            case 'p': case 'h': return str(b.t)
            default: return false
          }
        })
    })
}

export class History {
  private store: JsonFile<{ chats: SavedChat[]; format?: number }>
  private images: HistoryImages
  private legacy: boolean
  private readOnly = false
  private chats: SavedChat[]

  constructor(dir: string) {
    this.store = new JsonFile(path.join(dir, "history.json"), { chats: [] })
    this.images = new HistoryImages(path.join(dir, "history-images"))
    this.chats = []
    this.legacy = true
    try {
      const index = this.store.read(true)
      if (!Array.isArray(index.chats) || (index.format !== undefined && index.format !== 2)) throw new Error()
      this.chats = index.chats
      this.legacy = index.format !== 2
    } catch {
      this.readOnly = true
      console.warn("[Glimpse] Unreadable history index, preserving existing files")
    }
  }

  list(query = "", trash = false): ChatSummary[] {
    const needle = query.trim().toLowerCase()
    return this.chats.filter(chat => !!chat.trashed === trash && matches(chat, needle))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated - a.updated)
      .map(chat => ({
        folder: chat.folder,
        pinned: !!chat.pinned,
        favorite: !!chat.favorite,
        trashed: !!chat.trashed,
        id: chat.id,
        title: chat.title,
        updated: chat.updated,
        count: chat.messages.filter((m) => m.role === "user").length,
      }))
  }

  get(id: string) {
    const chat = this.chats.find(c => c.id === id && !c.trashed)
    return chat ? this.images.open(chat) : null
  }

  save(chat: Chat) {
    if (this.readOnly) return
    const previous = this.chats.find(c => c.id === chat.id)
    if (previous?.trashed) return
    const rest = this.chats.filter(c => c.id !== chat.id)
    if (rest.length >= MAX_CHATS) {
      let oldest = rest.findLastIndex(c => c.trashed)
      if (oldest < 0) oldest = rest.findLastIndex(c => !c.pinned && !c.favorite)
      rest.splice(oldest, 1)
    }
    const next = { ...previous, ...chat, title: previous?.renamed ? previous.title : chat.title, updated: Date.now() }
    this.commit([this.legacy ? next : this.images.pack(next), ...rest])
  }

  backup() {
    if (this.readOnly) throw new Error('Unreadable history')
    let bytes = 0
    const chats = this.chats.map(c => {
      const chat = this.images.open(c)
      bytes += Buffer.byteLength(JSON.stringify(chat)) + 1
      if (bytes > 64 * 1024 * 1024 - 100) throw new Error('Backup too large')
      return chat
    })
    return JSON.stringify({ glimpse: 1, chats })
  }

  restore(text: string) {
    if (this.readOnly || Buffer.byteLength(text) > 64 * 1024 * 1024) throw new Error('Invalid backup')
    const data = JSON.parse(text)
    if (data?.glimpse !== 1 || !Array.isArray(data.chats) || data.chats.length > MAX_CHATS) throw new Error('Invalid backup')
    const ids = new Set(this.chats.map(c => c.id))
    const added: SavedChat[] = []
    for (const chat of data.chats) {
      if (!validChat(chat)) throw new Error('Invalid chat')
      if (ids.has(chat.id)) continue
      ids.add(chat.id)
      added.push(chat)
    }
    if (ids.size > MAX_CHATS) throw new Error('History full')
    if (added.length) this.commit([...this.chats, ...added.map(c => this.images.pack(c))].sort((a,b) => b.updated - a.updated))
    return added.length
  }

  private commit(next: SavedChat[]) {
    if (this.readOnly) return
    const chats = this.legacy ? next.map(chat => this.images.pack(chat)) : next
    this.store.write({ format: 2, chats })
    this.chats = chats
    this.legacy = false
    try {
      this.images.collect(chats)
    } catch {
      console.warn("[Glimpse] Image cleanup deferred")
    }
  }

  change(id: string, action: HistoryAction, title?: string) {
    const current = this.chats.find(c => c.id === id)
    if (!current || this.readOnly || !!current.trashed !== (action === "restore" || action === "purge")) return false
    const next = { ...current }
    switch (action) {
      case "pin": next.pinned = !next.pinned; break
      case "favorite": next.favorite = !next.favorite; break
      case 'folder':
        if (typeof title !== 'string' || title.length > 80) return false
        next.folder = title.trim()
        break
      case "rename":
        if (typeof title !== "string" || !title.trim() || title.length > 80) return false
        next.title = title.trim()
        next.renamed = true
        break
      case "trash": next.trashed = true; break
      case "restore": next.trashed = false; break
      case "purge": break
      default: return false
    }
    this.commit(action === "purge" ? this.chats.filter(c => c !== current) : this.chats.map(c => c === current ? next : c))
    return true
  }

  clear() {
    if (this.readOnly) throw new Error("History is read-only")
    this.commit([])
    return this.list()
  }
}
