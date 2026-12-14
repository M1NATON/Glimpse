import type { Attachment, ChatSummary, HistoryAction, Message, Settings, ShownChat, ShownSettings, UpdateState, View } from "../shared/types"
import { t, useStrings } from "./i18n.js"
import { answerText } from "./answer-text.js"
import { el, renderBlocks } from "./render.js"
import { applyLook, buildSettings, type SettingsContext } from "./settings.js"

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
import { commands, exportText, editImage, collage } from './tools.js'
const card = $("card")
const input = $<HTMLTextAreaElement>("input")
const drafts = new Map<string, string>()
const draftKey = 'glimpse.drafts'
const queue: string[] = []
let sending = false
let offline = !navigator.onLine

function saveDrafts() {
  try {
    if (!settings.saveHistory) {
      drafts.clear()
      localStorage.removeItem(draftKey)
      return
    }
    const key = chat.messages.length ? chat.id : ''
    const value = editDraft ?? input.value
    if (value) drafts.set(key,value)
    else drafts.delete(key)
    localStorage.setItem(draftKey, JSON.stringify([...drafts]))
  } catch { $('pending').textContent = t.actionFailed }
}

let waitingSince = 0
let waitTimer: number | undefined
function showPending() {
  clearTimeout(waitTimer)
  if (!chat.busy) waitingSince = 0
  else if (!waitingSince) waitingSince = Date.now()
  const panel = $('pending')
  panel.replaceChildren()
  if (view !== 'chat') return
  if (offline) panel.append(el('div','',t.offline))
  else if (chat.busy) {
    const last = chat.messages.at(-1)
    const status = panel.appendChild(el('div'))
    const tick = () => {
      const seconds = Math.floor((Date.now() - waitingSince) / 1000)
      const label = last?.role === 'ai' && last.blocks.length ? t.streaming : seconds >= 12 ? t.slow : t.waiting
      status.textContent = `${label} · ${seconds} ${t.seconds}`
      waitTimer = window.setTimeout(tick,1000)
    }
    tick()
  }
  queue.forEach((text,index) => {
    const button = panel.appendChild(el('button','button',`${t.queued} ${index+1} · ${text} ×`))
    button.onclick = () => { queue.splice(index,1); showPending() }
  })
}

function cancelQueue() {
  queue.length = 0
  sending = false
  showPending()
}
const messagesNode = $("messages")
const chatView = $("view-chat")
const historySearch = $<HTMLInputElement>("history-search")
const api = window.glimpse

let settings: ShownSettings
let chat: ShownChat
let platform = ""
let homepage = ""
let view: View = "chat"
let history: ChatSummary[] = []
let selected = 0
let rendered: { json: string; node: HTMLElement; role: Message["role"] }[] = []
let pinned = true
let recallIndex = -1
const jumpEnd = $("jump-end")

function updateJump() {
  jumpEnd.hidden = view !== "chat" || chatView.scrollHeight - chatView.clientHeight - chatView.scrollTop < 36
}

jumpEnd.onclick = () => {
  pinned = false
  chatView.scrollTo({ top: chatView.scrollHeight, behavior: "smooth" })
  input.focus({ preventScroll: true })
}
chatView.addEventListener("scroll", updateJump, { passive: true })
chatView.addEventListener("pointerdown", () => { pinned = false })
const layoutObserver = new ResizeObserver(updateJump)
for (const node of [chatView, messagesNode, $("answer-actions")]) layoutObserver.observe(node)
let editDraft: string | null = null
let expandedNow = false
let attachment: Attachment | null = null
let pendingUpdate: Extract<UpdateState, {state: 'ready' | 'available'}> | null = null
let updateStatus: UpdateState | null = null

const mod = (event: KeyboardEvent) => (platform === "darwin" ? event.metaKey : event.ctrlKey)

function setView(next: View) {
  if (next !== 'tools') $('view-tools').replaceChildren()
  if (next !== "chat") endEdit()
  view = next
  updateJump()
  for (const name of ["chat", "history", "settings", "tools"]) $("view-" + name).classList.toggle("on", name === next)
  $("btn-history").classList.toggle("active", next === "history")
  $("btn-settings").classList.toggle("active", next === "settings")
  if (next === "settings") drawSettings()
  if (next === 'chat' && document.activeElement === document.body) input.focus()
  updateChrome()
  if (next === "history") loadHistory()
  if (next === 'tools') drawTools()
}

function updateChrome() {
  const expanded = view !== "chat" || chat.messages.length > 0 || offline
  showPending()
  const context = $('context')
  context.hidden = view !== 'chat' || chat.busy || !chat.messages.length || editDraft !== null
  context.title = t.context
  context.setAttribute('aria-label',t.context)
  if (expanded !== expandedNow) {
    expandedNow = expanded
    card.classList.toggle("expanded", expanded)
    api.expand(expanded)
  }
  card.classList.toggle("busy", chat.busy)
  const question = chat.messages.at(-2)
  const answer = chat.messages.at(-1)
  const editing = editDraft !== null
  $("answer-actions").hidden = editing || chat.busy || question?.role !== "user" || !!question.image || answer?.role !== "ai"
  $("regenerate").textContent = answer?.role === "ai" && answer.error ? t.retry : t.regenerate
  $("edit-question").hidden = !!attachment
  $("edit-question").textContent = t.editQuestion
  $("stop-answer").hidden = !chat.busy || view !== "chat"
  $("stop-answer").textContent = t.stopAnswer
  $("cancel-edit").hidden = $("send-edit").hidden = !editing
  $("cancel-edit").textContent = t.cancelEdit
  $("send-edit").textContent = t.sendEdit
  const length = input.value.trim().length
  const count = $("input-count")
  count.hidden = length < 1800
  count.textContent = count.hidden ? "" : `${length}/2000`
  input.setAttribute("aria-invalid", String(length > 2000))
  $<HTMLButtonElement>("send-edit").disabled = !length || length > 2000
  $("title").textContent = view === "history" ? t.history : view === "settings" ? t.settings : view === 'tools' ? t.tools : ""
  const editingImage = view === 'tools' && !!$('view-tools').querySelector('canvas')
  const send = $<HTMLButtonElement>('send-attachment')
  send.hidden = !attachment || view !== 'chat'
  send.textContent = t.sendImage
  send.disabled = offline || chat.busy || sending || length > 2000
  send.onclick = ask
  const direct = document.querySelector<HTMLButtonElement>('#send-image')
  if (direct) direct.disabled = send.disabled
  input.placeholder = attachment || editingImage ? t.askAboutImage : chat.messages.length ? t.followUp : t.ask
  const quiet = expanded || input.value || attachment
  // In the compact bar a pending update takes the place of the key hints.
  const updateButton = () => {
    const button = el("button", "update-pill", pendingUpdate!.state === "ready" ? t.updateNow : t.download)
    button.title = pendingUpdate!.state === "ready" ? t.updateReady(pendingUpdate!.version) : t.updateAvailable(pendingUpdate!.version)
    button.addEventListener("click", () => api.installUpdate())
    return [button]
  }
  $("hint").replaceChildren(
    ...(quiet ? [] : pendingUpdate ? updateButton() : t.hintKeys.map(([key, label]) => {
      const hint = el("span")
      hint.append(el("kbd", "", key), label)
      return hint
    })),
  )
}

// ---------- chat ----------

function notice(text: string, ...buttons: [string, string, () => void][]) {
  const node = el("div", "notice")
  node.appendChild(el("div", "", text))
  const actions = node.appendChild(el("div", "actions"))
  for (const [label, className, onClick] of buttons) {
    const button = actions.appendChild(el("button", className, label))
    button.addEventListener("click", onClick)
  }
  return node
}

function messageNode(message: Message) {
  if (message.role === "user") {
    const title = el("h2", "message question", message.text)
    if (message.image) {
      const image = el("img", "question-image")
      image.src = message.image
      image.alt = t.image
      title.prepend(image)
    }
    return title
  }
  const node = el("div", "message")
  if (message.blocks.length) node.appendChild(renderBlocks(message.blocks))
  if (message.stopped) node.appendChild(el("div", "stopped", t.stopped))
  if (message.captcha) {
    node.appendChild(notice(t.captcha, [t.openCheck, "button primary", () => api.showGoogle()]))
  } else if (message.error && !message.blocks.length) {
    const text = message.error in t.errors ? t.errors[message.error as keyof typeof t.errors] : t.errors.network
    node.appendChild(notice(text, [t.openBrowser, "button", () => api.openInBrowser()]))
  } else if (message.pending && !message.blocks.length) {
    const dots = node.appendChild(el("div", "dots"))
    dots.append(el("span"), el("span"), el("span"))
  }
  if (!message.pending) finishMessage(node, message)
  return node
}

function finishMessage(node: HTMLElement, message: Extract<Message, { role: "ai" }>) {
  if (message.sources.length) {
    const sources = el("div", "sources")
    for (const source of message.sources.slice(0, 5)) {
      const chip = sources.appendChild(el("button", "chip", source.title))
      chip.title = source.title
      chip.addEventListener("click", () => api.openExternal(source.url))
    }
    ;(node.firstElementChild ?? node).appendChild(sources)
  }
  if (!message.blocks.length) return
  const actions = node.appendChild(el("div", "copy-actions"))
  for (const markdown of [false, true]) {
    const title = markdown ? t.copyMarkdown : t.copyAnswer
    const button = actions.appendChild(el("button", "button", title))
    button.onclick = async () => {
      button.disabled = true
      try {
        await navigator.clipboard.writeText(answerText(message, markdown))
        button.textContent = t.copied
      } catch {
        button.textContent = t.actionFailed
      }
      setTimeout(() => { button.textContent = title; button.disabled = false }, 1400)
    }
  }
}

function renderChat() {
  const messages = chat.messages
  if (messages.length < rendered.length || rendered.some((r, i) => r.role !== messages[i]?.role)) {
    messagesNode.replaceChildren()
    rendered = []
  }
  let newQuestion = false
  messages.forEach((message, index) => {
    const json = JSON.stringify(message)
    const existing = rendered[index]
    if (existing?.json === json) return
    const node = messageNode(message)
    if (existing) {
      node.style.animation = "none"
      existing.node.replaceWith(node)
    } else {
      messagesNode.appendChild(node)
      if (message.role === "user") newQuestion = true
    }
    rendered[index] = { json, node, role: message.role }
  })
  if (newQuestion) pinned = true
  if (pinned) pinLastQuestion()
}

// Keep the newest question at the top so its answer starts in view.
function pinLastQuestion() {
  const questions = messagesNode.querySelectorAll<HTMLElement>(".question")
  const last = questions[questions.length - 1]
  if (last) requestAnimationFrame(() => {
    if (pinned && last.isConnected) chatView.scrollTop = last.offsetTop - 14
  })
}

function endEdit() {
  if (editDraft === null) return
  input.value = editDraft
  editDraft = null
  updateChrome()
  input.focus()
}

$('context').onclick = () => {
  const suffix = `\n\n${t.question}: ${input.value}`
  let recent = ''
  for (let i = chat.messages.length-1; i >= 0 && recent.length < 1500; i--) {
    const message = chat.messages[i]!
    const text = message.role === 'user' ? message.text : answerText(message,false)
    if (text) recent = `${message.role}: ${text}\n${recent}`
  }
  const limit = Math.min(1500,2000-suffix.length)
  if (!recent || limit < 1) return
  input.value = recent.slice(-limit) + suffix
  input.dispatchEvent(new Event('input'))
  input.focus()
}
window.addEventListener('offline', () => { offline = true; cancelQueue(); updateChrome() })
window.addEventListener('online', () => { offline = false; updateChrome() })
$("stop-answer").onclick = () => { cancelQueue(); api.stopAnswer(); input.focus() }
$("regenerate").onclick = () => { api.retry(); input.focus() }
$("edit-question").onclick = () => {
  const question = chat.messages.at(-2)
  if (question?.role !== "user" || question.image || chat.busy) return
  editDraft = input.value
  input.value = question.text
  updateChrome()
  input.focus()
  input.select()
}
$("cancel-edit").onclick = endEdit
$("send-edit").onclick = ask

function runCommand(key: string, body: string) {
  if (key === 'new' || key === 'clear') {
    if (body || chat.busy) return true
    if (key === 'clear' && chat.messages.length) {
      setView('tools')
      const root = $('view-tools')
      root.replaceChildren()
      const confirm = root.appendChild(el('button','button danger',t.moveTrash + ' · ' + t.confirmDelete))
      confirm.onclick = async () => {
        confirm.disabled = true
        if (!settings.saveHistory && !chat.saved && !(await api.listHistory()).some(c => c.id === chat.id)) {
          input.value = ''
          $('btn-new').click()
        } else if (await api.changeChat(chat.id,'trash').catch(() => false)) {
          input.value = ''
          setView('chat')
        } else confirm.textContent = t.actionFailed
      }
      return true
    }
    input.value = ''
    $('btn-new').click()
    return true
  }
  const prompt = commands(settings.templates).get(key)
  if (!prompt) return false
  input.value = prompt.includes('{text}') ? prompt.replaceAll('{text}', () => body) : prompt + ':\n' + body
  recallIndex = -1
  saveDrafts()
  setView('chat')
  input.focus()
  return true
}

function drawTools() {
  const root = $('view-tools')
  const media = el('div')
  const actions = el('div','tool-grid')
  const files = el('div','tool-grid')
  const status = el('div')
  root.replaceChildren(media, files, status, el('div','',t.preview), actions)
  const match = /^\/([^\s]*)(?:\s+([\s\S]*))?$/.exec(input.value)
  const selectedText = input.value.slice(input.selectionStart,input.selectionEnd) || window.getSelection()?.toString()
  const body = match ? match[2] ?? '' : selectedText || input.value
  for (const [key,label] of commands(settings.templates)) {
    if (match && !key.startsWith(match[1]!)) continue
    actions.appendChild(el('button','button',`/${key} · ${label}`)).onclick = () => runCommand(key,body)
  }
  for (const type of ['screen','window'] as const) {
    const button = files.appendChild(el('button','button',type === 'screen' ? t.capture : t.windows))
    button.id = 'capture-' + type
    button.onclick = async () => {
      const sources = await api.capture(type).catch(() => [])
      if (!media.isConnected) return
      media.replaceChildren()
      if (!sources.length) status.textContent = t.actionFailed
      for (const source of sources) {
        const choose = media.appendChild(el('button','button',source.name))
        choose.appendChild(Object.assign(el('img'),{src:source.data}))
        choose.onclick = () => editImage(media,source,applyImage).then(() => {
          if (media.isConnected) { root.scrollTop = 0; updateChrome(); input.focus() }
        }).catch(() => { status.textContent = t.actionFailed })
        if (sources.length === 1) choose.click()
      }
    }
  }
  if (chat.messages.length) {
    for (const format of ['md','html','json']) {
      files.appendChild(el('button','button',t.exportChat + ' · ' + format)).onclick = async () => {
        const result = await api.saveCode(exportText(chat,format),format)
        status.textContent = result === 'saved' ? t.saved : result === 'failed' ? t.actionFailed : ''
      }
    }
  }
}

async function applyImage(blob: Blob, send: boolean) {
  const id = chat.id
  const image = await readImage(blob)
  if (view !== 'tools' || id !== chat.id) return
  attach(image)
  setView('chat')
  input.focus()
  if (send) ask()
}

$('tools').onmousedown = event => event.preventDefault()
$('tools').onclick = () => {
  setView(view === 'tools' ? 'chat' : 'tools')
  input.focus()
}
api.onCapture(() => $('capture-screen')?.click())

function ask() {
  const text = input.value.trim()
  if (!attachment && editDraft === null && text.startsWith('/')) {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    if (match && runCommand(match[1]!,match[2] ?? '')) return
    if (view === 'tools') return
  }
  if (text.length > 2000 || offline) return
  if (chat.busy || sending) {
    if (!text || attachment || editDraft !== null || queue.length >= 10) return
    queue.push(text)
    input.value = ''
    saveDrafts()
    setView('chat')
    return
  }
  if (editDraft !== null) {
    if (!text) return
    endEdit()
    api.retry(text)
    return
  }
  if (!text && !attachment) return
  input.value = ""
  if (view !== "chat") setView("chat")
  saveDrafts()
  sending = true
  api.ask(text, attachment ?? undefined,chat.id,chat.messages.length)
  attach(null)
}

// ---------- images ----------

// Google gets a copy no larger than 1600px; the chat keeps a small thumbnail.
async function readImage(file: Blob): Promise<Attachment> {
  const bitmap = await createImageBitmap(file)
  const scaled = (max: number, quality: number) => {
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height))
    const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) })
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL("image/jpeg", quality)
  }
  const result = { data: scaled(1600, 0.9), thumb: scaled(320, 0.8) }
  bitmap.close()
  return result
}

function attach(next: Attachment | null) {
  attachment = next
  const node = $("attachment")
  node.hidden = !next
  node.replaceChildren()
  if (next) {
    const image = el("img")
    image.src = next.thumb
    image.alt = t.image
    const remove = el("button", "remove", "×")
    remove.title = t.removeImage
    remove.setAttribute("aria-label", t.removeImage)
    remove.addEventListener("click", () => {
      attach(null)
      input.focus()
    })
    node.append(image, remove)
  }
  updateChrome()
}

async function attachFile(file: File | undefined | null) {
  if (editDraft !== null) return
  if (!file?.type.startsWith("image/")) return false
  try {
    attach(await readImage(file))
  } catch {
    attach(null)
  }
  input.focus()
  return true
}

// ---------- image viewer ----------

let viewing: { images: HTMLImageElement[]; index: number } | null = null

function iconButton(label: string, path: string, onClick: () => void) {
  const button = el("button", "icon")
  button.title = label
  button.setAttribute("aria-label", label)
  button.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}" /></svg>`
  button.addEventListener("click", onClick)
  return button
}

function openViewer(images: HTMLImageElement[], index: number) {
  viewing = { images, index }
  drawViewer()
}

function closeViewer() {
  viewing = null
  $("viewer").hidden = true
  input.focus()
}

function stepViewer(step: number) {
  if (!viewing || viewing.images.length < 2) return
  viewing.index = (viewing.index + step + viewing.images.length) % viewing.images.length
  drawViewer()
}

function drawViewer() {
  if (!viewing) return
  const source = viewing.images[viewing.index]!
  const node = $("viewer")
  node.hidden = false
  const image = el("img")
  image.src = source.src
  image.alt = source.alt

  const copy = el("button", "button", t.copy)
  copy.addEventListener("click", () => {
    api.copyImage(source.src)
    copy.textContent = t.copied
  })
  const save = el("button", "button", t.save)
  save.addEventListener("click", async () => {
    if (await api.saveImage(source.src, source.alt || "Glimpse")) save.textContent = t.saved
  })
  const tools = el("div", "tools")
  tools.append(el("span", "caption", source.alt))
  if (viewing.images.length > 1) {
    tools.append(
      iconButton(t.previous, "M15 6l-6 6 6 6", () => stepViewer(-1)),
      el("span", "count", `${viewing.index + 1} / ${viewing.images.length}`),
      iconButton(t.next, "M9 6l6 6-6 6", () => stepViewer(1)),
    )
  }
  tools.append(copy, save, iconButton(t.close, "M6 6l12 12M18 6L6 18", closeViewer))
  node.replaceChildren(image, tools)
}

$("viewer").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeViewer()
})

messagesNode.addEventListener("click", (event) => {
  const image = (event.target as HTMLElement).closest<HTMLImageElement>(".gallery img, .question-image")
  if (!image) return
  const group = image.closest(".gallery")
  openViewer(group ? [...group.querySelectorAll("img")] : [image], group ? [...group.querySelectorAll("img")].indexOf(image) : 0)
})

// ---------- updates ----------

function showUpdate(update: UpdateState) {
  updateStatus = update
  refreshUpdateStatus()
  const node = $('update')
  if (update.state !== 'ready' && update.state !== 'available') {
    node.hidden = update.state !== 'downloading'
    if (update.state === 'downloading') node.textContent = downloadLabel(update)
    return
  }
  pendingUpdate = update
  updateChrome()
  node.hidden = false
  const ready = update.state === "ready"
  const button = el("button", "button primary", ready ? t.restart : t.download)
  button.addEventListener("click", () => api.installUpdate())
  node.replaceChildren(el("span", "", ready ? t.updateReady(update.version) : t.updateAvailable(update.version)), button)
}

function downloadLabel(update: Extract<UpdateState, {state: 'downloading'}>) {
  return `${t.downloading} Glimpse ${update.version}` + (update.percent === null ? '…' : ` · ${update.percent}%`)
}

function refreshUpdateStatus() {
  const state = updateStatus
  const status = document.getElementById('update-status')
  if (!status || !state) return
  const check = $<HTMLButtonElement>('check-updates')
  check.disabled = state.state === 'checking' || state.state === 'downloading'
  check.hidden = state.state === 'ready' || state.state === 'available'
  if (state.state === 'downloading') {
    const progress = el('progress')
    progress.max = 100
    if (state.percent !== null) progress.value = state.percent
    progress.setAttribute('aria-label', t.downloading)
    status.replaceChildren(downloadLabel(state), progress)
  } else if (state.state === 'ready') status.textContent = t.updateReady(state.version)
  else if (state.state === 'available') status.textContent = t.updateAvailable(state.version)
  else status.textContent = t[state.state]
}

// ---------- history ----------

let historyTab: "allChats" | "favorites" | "trash" = "allChats"
window.addEventListener("history-cleared", () => {
  drafts.clear()
  localStorage.removeItem(draftKey)
  history = []
  $("history-list").replaceChildren()
})
const folders = $<HTMLSelectElement>('folders')
folders.onchange = () => { selected = 0; refreshHistory() }
let historyRequest = 0
let searchTimer: number | undefined

function loadHistory() {
  historySearch.value = ""
  historySearch.focus()
  selectHistoryTab("allChats")
}

function selectHistoryTab(tab: typeof historyTab) {
  historyTab = tab
  folders.value = ''
  selected = 0
  history = []
  $("history-list").replaceChildren()
  const tabs = $("history-tabs")
  tabs.replaceChildren()
  for (const key of ["allChats", "favorites", "trash"] as const) {
    const button = tabs.appendChild(el("button", "button", t[key]))
    button.setAttribute("aria-pressed", String(key === tab))
    button.onclick = () => selectHistoryTab(key)
  }
  refreshHistory()
}

async function refreshHistory() {
  clearTimeout(searchTimer)
  const request = ++historyRequest
  $("history-error").textContent = ""
  const items = await api.listHistory(historySearch.value, historyTab === "trash")
  if (request !== historyRequest || view !== "history") return false
  history = historyTab === "favorites" ? items.filter(item => item.favorite) : items
  const folder = folders.value
  const names = new Set(history.map(c => c.folder).filter((s): s is string => !!s))
  folders.replaceChildren(new Option(t.allChats,''), ...Array.from(names, name => new Option(name,name)))
  folders.hidden = !names.size
  folders.setAttribute('aria-label',t.folder)
  if (names.has(folder)) {
    folders.value = folder
    history = history.filter(c => c.folder === folder)
  }
  selected = Math.max(0, Math.min(selected, history.length - 1))
  renderHistory()
  return true
}

async function changeHistory(saved: ChatSummary, action: HistoryAction, title?: string) {
  const ok = await api.changeChat(saved.id, action, title).catch(() => false)
  if (!ok) {
    $("history-error").textContent = action === "trash" && chat.busy && chat.id === saved.id ? t.stopFirst : t.actionFailed
    return
  }
  if (action === 'purge') { drafts.delete(saved.id); saveDrafts() }
  await refreshHistory()
}

function renderHistory() {
  const list = $("history-list")
  const items = history
  list.replaceChildren()
  if (!items.length) {
    const empty = historyTab === "trash" ? t.trashEmpty : t.noHistory
    list.appendChild(el("div", "empty", historySearch.value || historyTab === "favorites" ? t.noMatches : empty))
    return
  }
  const format = new Intl.DateTimeFormat(document.documentElement.lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
  let group = ''
  const dayNumber = (date: Date) => Date.UTC(date.getFullYear(),date.getMonth(),date.getDate()) / 86400000
  const today = dayNumber(new Date())
  items.forEach((saved, index) => {
    const age = today - dayNumber(new Date(saved.updated))
    const label = saved.pinned ? t.pinnedGroup : age < 1 ? t.today : age === 1 ? t.yesterday : age <= 7 ? t.week : t.older
    if (label !== group) list.append(el('div','history-group',label))
    group = label
    const item = el("div", "history-item" + (index === selected ? " selected" : ""))
    const text = el("div", "text")
    text.append(el("div", "name", saved.title), el("div", "meta", [saved.folder,format.format(saved.updated),t.questions(saved.count)].filter(Boolean).join(' · ')))
    item.appendChild(text)
    const action = (label: string, symbol: string, run: () => void) => {
      const button = item.appendChild(el("button", "button", symbol))
      button.title = label
      button.setAttribute("aria-label", label)
      button.onclick = event => { event.stopPropagation(); run() }
      return button
    }
    if (saved.trashed) {
      item.classList.add("trashed")
      action(t.restore, t.restore, () => changeHistory(saved, "restore"))
      action(t.purge, t.purge, () => {
        item.replaceChildren(text)
        action(t.confirmDelete, t.confirmDelete, () => changeHistory(saved, "purge")).classList.add("danger")
        action(t.cancelEdit, "×", renderHistory)
      })
    } else {
      action(saved.pinned ? t.unpin : t.pin, saved.pinned ? "◆" : "◇", () => changeHistory(saved, "pin")).classList.toggle("active", !!saved.pinned)
      action(saved.favorite ? t.unfavorite : t.favorite, saved.favorite ? "★" : "☆", () => changeHistory(saved, "favorite")).classList.toggle("active", !!saved.favorite)
      for (const kind of ['folder','rename'] as const) action(t[kind], kind === 'rename' ? '✎' : '▤', () => {
        const field = el("input", "history-search rename")
        field.maxLength = 80
        field.value = kind === 'folder' ? saved.folder ?? '' : saved.title
        field.placeholder = t[kind]
        field.setAttribute('aria-label', t[kind])
        item.replaceChildren(field)
        const save = () => { if (kind === 'folder' || field.value.trim()) changeHistory(saved, kind, field.value) }
        action(t.save, "✓", save)
        action(t.cancelEdit, "×", renderHistory)
        field.onclick = event => event.stopPropagation()
        field.onkeydown = event => {
          if (event.isComposing) return
          if (event.key === "Enter") save()
          if (event.key === "Escape") {
            event.stopPropagation()
            renderHistory()
            historySearch.focus()
          }
        }
        field.select()
      })
      action(t.moveTrash, "×", () => changeHistory(saved, "trash"))
      item.addEventListener("click", () => openChat(saved.id))
    }
    list.appendChild(item)
  })
  list.querySelector('.selected')?.scrollIntoView({ block: "nearest" })
}

function openChat(id: string) {
  cancelQueue()
  api.openChat(id)
  setView("chat")
  input.focus()
}

// ---------- settings ----------

const settingsContext = (): SettingsContext => ({
  settings,
  platform,
  homepage,
  version: init.version,
  reset: async () => receiveSettings(await api.resetSettings()),
})

function drawSettings() {
  const node = $("view-settings")
  const scroll = node.scrollTop
  buildSettings(node, settingsContext(), updateSettings)
  refreshUpdateStatus()
  node.scrollTop = scroll
}

async function updateSettings(patch: Partial<Settings>, live = false) {
  if (live) return applyLook({ ...settings, ...patch })
  receiveSettings(await api.setSettings(patch))
}

function receiveSettings(next: ShownSettings) {
  const languageChanged = settings?.uiLanguage !== next.uiLanguage
  settings = next
  if (!next.saveHistory) saveDrafts()
  applyLook(next)
  if (languageChanged) {
    useStrings(next.uiLanguage)
    relabel()
    if (updateStatus) showUpdate(updateStatus)
    messagesNode.replaceChildren()
    rendered = []
    renderChat()
    updateChrome()
  }
  if (view === "settings") drawSettings()
}

// ---------- wiring ----------

function relabel() {
  for (const [id, key] of [["btn-new", "newChat"], ["btn-history", "history"], ["btn-settings", "settings"], ["btn-close", "close"]] as const) {
    $(id).title = t[key]
    $(id).setAttribute("aria-label", t[key])
  }
  $('tools').title = t.tools
  $('tools').setAttribute('aria-label',t.tools)
  jumpEnd.title = t.jumpEnd
  jumpEnd.setAttribute("aria-label", t.jumpEnd)
  historySearch.placeholder = t.searchHistory
}

$("btn-new").addEventListener("click", () => {
  cancelQueue()
  api.newChat()
  setView("chat")
  input.focus()
})
$("btn-history").addEventListener("click", () => setView(view === "history" ? "chat" : "history"))
$("btn-settings").addEventListener("click", () => setView(view === "settings" ? "chat" : "settings"))
$("btn-close").addEventListener("click", () => api.hide())

chatView.addEventListener("wheel", () => (pinned = false), { passive: true })
historySearch.addEventListener("input", () => {
  selected = 0
  historyRequest++
  clearTimeout(searchTimer)
  searchTimer = window.setTimeout(refreshHistory, 120)
})
historySearch.addEventListener("keydown", async (event) => {
  if (event.isComposing || historyTab === "trash") return
  if (event.key === "Enter") {
    event.preventDefault()
    if (!await refreshHistory()) return
  }
  const items = history
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault()
    selected = Math.max(0, Math.min(items.length - 1, selected + (event.key === "ArrowDown" ? 1 : -1)))
    renderHistory()
  } else if (event.key === "Enter") {
    const item = items[selected]
    if (item) openChat(item.id)
  }
})

input.addEventListener("input", () => {
  saveDrafts()
  recallIndex = -1
  if (view === 'tools' && $('view-tools').querySelector('canvas')) return updateChrome()
  if (!attachment && editDraft === null && /^\/[^\s]*$/.test(input.value)) setView('tools')
  else if (view === 'tools' && !$('view-tools').querySelector('canvas')) drawTools()
  updateChrome()
})

function recallQuestion(delta: number) {
  if (view !== "chat" || editDraft !== null || attachment || (recallIndex < 0 && input.value)) return false
  const questions = chat.messages.filter(m => m.role === "user" && m.text)
  if (!questions.length || (recallIndex < 0 && delta < 0)) return false
  recallIndex = Math.min(questions.length - 1, recallIndex + delta)
  const question = questions[questions.length - 1 - recallIndex]
  input.value = question?.role === "user" ? question.text : ""
  input.setSelectionRange(input.value.length, input.value.length)
  updateChrome()
  return true
}
window.addEventListener("paste", async (event) => {
  const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"))
  if (file) {
    event.preventDefault()
    await attachFile(file)
  }
})
window.addEventListener("dragover", (event) => {
  event.preventDefault()
  card.classList.add("dropping")
})
window.addEventListener("dragleave", () => card.classList.remove("dropping"))
window.addEventListener("drop", async (event) => {
  event.preventDefault()
  card.classList.remove("dropping")
  const files = Array.from(event.dataTransfer?.files ?? []).filter(f => f.type.startsWith('image/'))
  if (files.length < 2) return void await attachFile(files[0])
  if (editDraft !== null) return
  setView('tools')
  const root = $('view-tools').firstElementChild as HTMLElement
  try {
    if (files.length > 4) throw new Error()
    const data = await collage(files)
    await editImage(root,{name:'',data},applyImage)
    if (root.isConnected && !input.value) input.value = t.prompts.compare
    updateChrome()
  } catch { root.textContent = t.actionFailed }
})
input.addEventListener("keydown", (event) => {
  if (event.isComposing || (event.key === "Enter" && event.shiftKey)) return
  if (event.key === 'Enter' && view === 'tools' && $('view-tools').querySelector('canvas')) {
    event.preventDefault()
    if (!event.repeat) $('send-image')?.click()
    return
  }
  if (event.key === 'Tab' && view === 'tools' && input.value.startsWith('/')) {
    $('view-tools').querySelector<HTMLButtonElement>('.tool-grid:last-child button')?.click()
  } else if (event.key === "Enter" && mod(event)) {
    api.openInBrowser(input.value.trim())
  } else if (event.key === "Enter") {
    ask()
  } else if (event.key === "Backspace" && !input.value && attachment) {
    attach(null)
  } else if (event.key === "PageDown" || event.key === "PageUp") {
    pinned = false
    chatView.scrollBy({ top: (event.key === "PageDown" ? 1 : -1) * chatView.clientHeight * 0.85, behavior: "smooth" })
  } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !event.shiftKey && !mod(event) && !event.altKey) {
    if (!recallQuestion(event.key === "ArrowUp" ? 1 : -1)) return
  } else {
    return
  }
  event.preventDefault()
})

window.addEventListener("keydown", (event) => {
  if (viewing && ["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.key === "Escape") closeViewer()
    else stepViewer(event.key === "ArrowLeft" ? -1 : 1)
    return
  }
  if (event.key === "Escape") {
    if (document.querySelector(".shortcut.recording")) return
    if (view !== "chat") setView("chat")
    else if (editDraft !== null) endEdit()
    else if (input.value) {
      recallIndex = -1
      input.value = ""
      saveDrafts()
    }
    else api.hide()
    updateChrome()
    input.focus()
  } else if (mod(event) && event.key.toLowerCase() === "n") {
    $("btn-new").click()
  } else if (mod(event) && event.key.toLowerCase() === "h") {
    $("btn-history").click()
  } else if (mod(event) && event.key === ",") {
    $("btn-settings").click()
  } else {
    return
  }
  event.preventDefault()
})

const init = await api.init()
platform = init.platform
homepage = init.homepage
chat = init.chat
receiveSettings(init.settings)
if (init.settings.saveHistory) {
  try {
    for (const [key,value] of JSON.parse(localStorage.getItem(draftKey) ?? '[]')) {
      if (typeof key === 'string' && typeof value === 'string') drafts.set(key,value)
    }
    input.value = drafts.get(chat.messages.length ? chat.id : '') ?? ''
  } catch { localStorage.removeItem(draftKey) }
}
renderChat()
updateChrome()
if (init.update) showUpdate(init.update)
input.focus()

api.onQuestion(({ id, index, title, messages }) => {
  if (chat.id !== id || index !== chat.messages.length) return
  recallIndex = -1
  sending = false
  chat.title = title
  chat.busy = true
  chat.messages.push(...messages)
  for (const message of messages) {
    const node = messageNode(message)
    messagesNode.appendChild(node)
    rendered.push({ json: JSON.stringify(message), node, role: message.role })
  }
  pinned = true
  updateChrome()
  pinLastQuestion()
})
api.onAnswer(({ id, index, answer }) => {
  const target = chat.messages[index]
  const existing = rendered[index]
  if (id !== chat.id || index !== chat.messages.length - 1 || target?.role !== "ai" || !target.pending || !existing) return
  if (!answer) {
    target.pending = false
    chat.busy = false
    existing.node.querySelector(".dots")?.remove()
    finishMessage(existing.node, target)
    existing.json = JSON.stringify(target)
    waitingSince = 0
    const next = queue.shift()
    if (next && !offline) {
      sending = true
      api.ask(next,undefined,id,chat.messages.length)
    }
    updateChrome()
    return
  }
  const root = existing.node.querySelector<HTMLDivElement>(".answer")
  const previous = target.blocks
  Object.assign(target, answer)
  if (!previous.length) showPending()
  if (root && target.blocks.length) {
    renderBlocks(target.blocks, root, previous)
  } else {
    const node = messageNode(target)
    node.style.animation = "none"
    existing.node.replaceWith(node)
    existing.node = node
  }
  existing.json = ""
  if (pinned) pinLastQuestion()
})
api.onChat((next) => {
  recallIndex = -1
  endEdit()
  if (!next.busy || next.id !== chat.id) cancelQueue()
  if (chat.id !== next.id) {
    if (view === 'tools') setView('chat')
    saveDrafts()
    if (!next.messages.length && !chat.messages.length) drafts.delete('')
    input.value = drafts.get(next.messages.length ? next.id : '') ?? ''
    attach(null)
    messagesNode.replaceChildren()
    rendered = []
  }
  chat = next
  saveDrafts()
  renderChat()
  updateChrome()
})
api.onSettings(receiveSettings)
api.onUpdate(showUpdate)
api.onShown((next) => {
  card.style.animation = "none"
  void card.offsetWidth
  card.style.animation = ""
  if (next) setView(next)
  if (next !== "history") input.focus()
})
