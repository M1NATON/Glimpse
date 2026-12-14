export type Theme = "glass" | "midnight" | "paper" | "mono" | "forest"
export type Font = "system" | "mono" | "serif"
export type ErrorCode = "network" | "timeout" | "empty" | "nobox"
export type View = "chat" | "history" | "settings" | "tools"
export type Capture = { name: string; data: string }

export interface Settings {
  shortcut: string
  toolsShortcut: string
  captureShortcut: string
  templates: string
  language: string
  uiLanguage: string
  launchAtLogin: boolean
  hideOnBlur: boolean
  hideDelay: number
  saveHistory: boolean
  theme: Theme
  accent: string
  fontSize: number
  blurBackground: boolean
  opacity: number
  radius: number
  width: number
  height: number
  font: Font
}

export interface ShownSettings extends Settings {
  shortcutOk: boolean
}

// Answer blocks from extract.ts; `t` is text with only <b>/<i> markup.
export type Block =
  | { k: "code"; t: string; language: string }
  | { k: "p" | "h"; t: string }
  | { k: "li"; t: string; n: number; d: number }
  | { k: "table"; rows: string[][]; head: boolean }
  | { k: "images"; items: { src: string; alt: string }[] }

export interface Source {
  title: string
  url: string
}

export interface Answer {
  blocks: Block[]
  sources: Source[]
}

export type Message =
  | { role: "user"; text: string; image?: string }
  | ({ role: "ai"; pending: boolean; stopped?: boolean; error?: ErrorCode; captcha?: boolean } & Answer)

export interface Chat {
  id: string
  title: string
  messages: Message[]
}

export interface ShownChat extends Chat {
  saved: boolean
  busy: boolean
}

export interface HistoryFlags {
  pinned?: boolean
  favorite?: boolean
  trashed?: boolean
  folder?: string
}
export type HistoryAction = "pin" | "favorite" | "rename" | "trash" | "restore" | "purge" | "folder"

export interface SavedChat extends Chat, HistoryFlags {
  renamed?: boolean
  updated: number
}

export interface ChatSummary extends HistoryFlags {
  id: string
  title: string
  updated: number
  count: number
}

export interface InitData {
  settings: ShownSettings
  chat: ShownChat
  platform: string
  homepage: string
  version: string
  update: UpdateState | null
}

// An image for the question: `data` goes to Google, `thumb` is kept in the chat.
export interface Attachment {
  data: string
  thumb: string
}

export type UpdateState =
  | { state: 'checking' | 'current' | 'checkFailed' | 'downloadFailed' }
  | { state: 'downloading'; version: string; percent: number | null }
  | { state: 'ready' | 'available'; version: string }

export interface GlimpseApi {
  init(): Promise<InitData>
  capture(type: 'screen' | 'window'): Promise<Capture[]>
  onCapture(callback: () => void): () => void
  backup(importing: boolean): Promise<string>
  ask(text: string, image?: Attachment, chatId?: string, index?: number): void
  stopAnswer(): void
  retry(edited?: string): void
  newChat(): void
  listHistory(query?: string, trash?: boolean): Promise<ChatSummary[]>
  openChat(id: string): void
  changeChat(id: string, action: HistoryAction, title?: string): Promise<boolean>
  clearHistory(): Promise<ChatSummary[]>
  setSettings(patch: Partial<Settings>): Promise<ShownSettings>
  resetSettings(): Promise<ShownSettings>
  expand(value: boolean): void
  hide(): void
  openExternal(url: string): void
  openInBrowser(text?: string): void
  showGoogle(): void
  onQuestion(callback: (update: { id: string; index: number; title: string; messages: Message[] }) => void): () => void
  // A completion marker carries no duplicate answer or chat history.
  onAnswer(callback: (update: { id: string; index: number; answer: Answer | null }) => void): () => void
  onChat(callback: (chat: ShownChat) => void): () => void
  onSettings(callback: (settings: ShownSettings) => void): () => void
  onShown(callback: (view: View | null) => void): () => void
  onUpdate(callback: (update: UpdateState) => void): () => void
  checkUpdates(): void
  installUpdate(): void
  saveCode(text: string, extension: string): Promise<"saved" | "canceled" | "failed">
  copyImage(data: string): void
  saveImage(data: string, name: string): Promise<boolean>
}

// Result of window.__askGoogle inside the Google page.
export type PageResult =
  | { unchanged: true }
  | { blocked: true }
  | { found: false }
  | { found: true; rebuilt?: boolean; md: string; sources: Source[]; expanding: boolean; busy: boolean }
