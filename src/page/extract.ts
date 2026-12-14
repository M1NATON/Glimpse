// Injected into Google's AI Mode page. Turns the newest answer into blocks
// (p, h, li, table) whose text carries only <b>/<i> markup, JSON-encoded in `md`.
// This file is a plain script, not a module: it runs as a string in the page.

interface Window {
  __askGoogle(latest: number, force: boolean): unknown
  __askObserver?: MutationObserver
  __askGoogleSend(text: string): Promise<number>
  __askSendId?: number
  __askPreviousTurn?: { node: HTMLElement; text: string; images: string[] }
  __askGoogleSendImage(text: string, dataUrl: string): Promise<number>
}

let observedTurn: HTMLElement | undefined
let lastScan = 0
window.__askGoogle = (latest, force) => {
  const blocked = /\/sorry\/|captcha/i.test(location.href) || !!document.querySelector("form#captcha-form, #recaptcha")
  if (blocked) return { blocked: true }

  const turns = [...document.querySelectorAll<HTMLElement>('[data-scope-id="turn"]')]
  const root = turns[turns.length - 1]
  if (!root) return { found: false }
  // A forced read before completion also catches changes from CSS or image loads.
  if (!force && observedTurn === root && performance.now() - lastScan < 1800) return { unchanged: true }
  observedTurn = undefined
  window.__askObserver?.disconnect()
  // A gallery can be the entire answer. Google can reuse the last turn in place.
  const previous = window.__askPreviousTurn
  const rebuilt = turns.length < latest && !previous
  let skipPrefix = ''
  if (turns.length < latest && previous) {
    if (turns.length < latest - 1 && previous.node.isConnected) return { found: false }
    const current = root.innerText.trim()
    const changedImage = [...root.querySelectorAll('img')].some(img =>
      img.naturalWidth >= 150 && img.currentSrc.startsWith('data:image/') && !previous.images.includes(img.currentSrc))
    if (!changedImage && (!current || previous.text === current)) return { found: false }
    if (previous.node === root && previous.text && current.startsWith(previous.text)) skipPrefix = previous.text
  }

  const expand = document.querySelector<HTMLElement>('[aria-controls="m-x-content"][aria-expanded="false"]')
  expand?.click()

  const hidden = (e: Element) => {
    const s = getComputedStyle(e)
    if (s.display === "none" || s.visibility === "hidden") return true
    if (s.display === "contents") return false
    if (!e.getClientRects().length) return true
    // Screen-reader-only text: clipped down to a pixel or so.
    const box = e.getBoundingClientRect()
    return box.width <= 2 && box.height <= 2 && (e.textContent ?? "").trim().length > 0
  }
  const skipTags = new Set(["SVG", "IMG", "SCRIPT", "STYLE", "BUTTON", "NOSCRIPT", "H2"])
  const skip = (n: Element) => {
    const role = n.getAttribute("role") ?? ""
    if (skipTags.has(n.tagName.toUpperCase()) || hidden(n) || n.classList.contains("notranslate")) return true
    if (role === "heading" && n.getAttribute("aria-level") === "2") return true
    return role === "button" && getComputedStyle(n).display !== "inline"
  }
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  // Bold and italic are wrapped in spaces; drop the ones that end up before punctuation.
  const tidy = (h: string) =>
    h
      .replace(/\s+/g, " ")
      .replace(/ +([.,;:!?»)])/g, "$1")
      .replace(/(<\/[bi]>) +([.,;:!?»)]|—(?! ))/g, "$1$2")
      .replace(/ +(<[bi]>[.,;:!?»)])/g, "$1")
      .replace(/([«(]) +/g, "$1")
      .trim()
  const isBold = (tag: string) => tag === "STRONG" || tag === "B"
  const isItalic = (tag: string) => tag === "EM" || tag === "I"
  const wrap = (tag: string, inner: string) => (isBold(tag) ? ` <b>${inner}</b> ` : ` <i>${inner}</i> `)

  const inlineHtml = (e: Element, omitLists = false): string => {
    let out = ""
    for (let n = e.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === Node.TEXT_NODE) out += esc(n.textContent ?? "")
      if (!(n instanceof Element) || skip(n)) continue
      const tag = n.tagName.toUpperCase()
      if (omitLists && (tag === "UL" || tag === "OL")) continue
      if (tag === "CODE") {
        out += `<code>${esc(n.textContent ?? "")}</code>`
        continue
      }
      const inner = inlineHtml(n, omitLists)
      if (!inner.trim()) continue
      if (isBold(tag) || isItalic(tag)) out += wrap(tag, inner.trim())
      else if (/^(DIV|P|UL|OL|LI|TABLE)$/.test(tag)) out += " " + inner + " "
      else out += inner
    }
    return out
  }
  const isHeading = (n: Element) => /^H[3-6]$/.test(n.tagName.toUpperCase()) || n.getAttribute("role") === "heading"

  const blocks: unknown[] = []
  let para = ""
  const flush = () => {
    const t = tidy(para)
    if (t) blocks.push({ k: "p", t })
    para = ""
  }
  const readList = (list: Element, depth: number) => {
    let number = list instanceof HTMLOListElement ? list.start : 0
    for (const li of list.querySelectorAll(":scope > li")) {
      if (hidden(li)) continue
      const t = tidy(inlineHtml(li, true))
      if (t) blocks.push({ k: "li", t, n: number, d: depth })
      if (number) number++
      for (const nested of li.querySelectorAll("ul, ol")) {
        if (nested.parentElement?.closest("li") === li && !hidden(nested)) readList(nested, depth + 1)
      }
    }
  }
  const walk = (e: Element, depth: number) => {
    for (let n = e.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === Node.TEXT_NODE) para += esc(n.textContent ?? "")
      if (!(n instanceof HTMLElement) || skip(n)) continue
      const tag = n.tagName.toUpperCase()
      if (tag === "PRE" || (tag === "CODE" && getComputedStyle(n).display === "block")) {
        flush()
        const code = n.querySelector("code") ?? n
        const label = code.dataset.language || n.dataset.language || n.closest<HTMLElement>("[data-language]")?.dataset.language
        const language = label || /(?:^|\s)(?:language|lang)-([\w+#.-]+)/i.exec(`${code.className} ${n.className}`)?.[1] || ""
        const t = code.innerText
        if (t.trim()) blocks.push({ k: "code", language: language.slice(0, 32), t })
      } else if (tag === "CODE") {
        para += `<code>${esc(n.textContent ?? "")}</code>`
      } else if (isHeading(n)) {
        flush()
        const h = tidy(esc(n.innerText))
        if (h) blocks.push({ k: "h", t: h })
      } else if (tag === "UL" || tag === "OL") {
        flush()
        readList(n, 0)
      } else if (tag === "TABLE") {
        flush()
        const rows = [...n.querySelectorAll("tr")].map((tr) => [...tr.children].map((c) => tidy(inlineHtml(c)))).filter((r) => r.join("").length > 0)
        if (rows.length) blocks.push({ k: "table", rows, head: !!n.querySelector("th") })
      } else if (isBold(tag) || isItalic(tag)) {
        const inner = inlineHtml(n).trim()
        if (inner) para += wrap(tag, inner)
      } else {
        const display = getComputedStyle(n).display
        const block = display === "block" || display === "flex" || display === "grid" || tag === "P"
        if (block) flush()
        walk(n, depth + 1)
        if (block) flush()
      }
    }
  }
  walk(root, 0)
  flush()

  // When the same container gets another paragraph, exclude the old paragraphs.
  if (skipPrefix) {
    const old = skipPrefix.replace(/\s+/g, ' ')
    let prefix = ''
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i] as { t?: string }
      if (!block.t) break
      prefix = (prefix + ' ' + block.t.replace(/<\/?(?:b|i|code)>/g, '')).trim().replace(/\s+/g, ' ')
      if (prefix === esc(old)) { blocks.splice(0, i + 1); break }
    }
  }

  // Google embeds its answer's pictures as data URLs; keep a few, after the first paragraph.
  const plain = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent ?? ""
  const images = [...root.querySelectorAll("img")]
    .filter((i) => i.naturalWidth >= 150 && i.getBoundingClientRect().width > 40 && /^data:image\/(jpeg|png|webp);base64,/.test(i.currentSrc))
    .slice(0, 4)
    .map((i) => ({ src: i.currentSrc, alt: plain(i.alt).trim() }))
  if (images.length) blocks.splice(1, 0, { k: "images", items: images })

  const byHref = new Map<string, string>()
  root.querySelectorAll<HTMLAnchorElement>("a[href][aria-label]").forEach((a) => {
    if (/^https:\/\/(support|policies|accounts)\.google\./.test(a.href)) return
    const label = (a.getAttribute("aria-label") ?? "").trim()
    if (label.length > (byHref.get(a.href)?.length ?? -1)) byHref.set(a.href, label)
  })
  const sources = [...byHref].map(([url, title]) => ({ title, url }))

  const busy =
    root.matches('[aria-busy="true"], [data-complete="false"]') ||
    !!root.querySelector('[aria-busy="true"], [data-complete="false"]') ||
    [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].some(
      (b) => /^(Остановить|Stop)/.test(b.getAttribute("aria-label") ?? "") && b.getClientRects().length > 0,
    )
  if (blocks.length && !expand && typeof MutationObserver !== "undefined") {
    observedTurn = root
    lastScan = performance.now()
    window.__askObserver ??= new MutationObserver(() => { observedTurn = undefined })
    window.__askObserver.observe(root, { subtree: true, childList: true, characterData: true, attributes: true })
  }
  return { found: true, rebuilt, md: blocks.length ? JSON.stringify(blocks) : "", sources, expanding: !!expand, busy }
}

// Types a follow-up into the AI Mode box; returns the turn count before sending.
window.__askGoogleSend = async (text) => {
  observedTurn = undefined
  const id = window.__askSendId = (window.__askSendId ?? 0) + 1
  const turns = document.querySelectorAll<HTMLElement>('[data-scope-id="turn"]')
  const before = turns.length
  const last = turns[before - 1]
  window.__askPreviousTurn = last ? {
    node: last, text: last.innerText.trim(), images: [...last.querySelectorAll('img')].map(img => img.currentSrc),
  } : undefined
  const box = [...document.querySelectorAll("textarea")].find((t) => t.getClientRects().length > 0)
  if (!box) return -1
  box.focus()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, text)
  box.dispatchEvent(new Event("input", { bubbles: true }))
  // The page enables or replaces Send asynchronously after the input event.
  for (let attempt = 1; attempt <= 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (window.__askSendId !== id || !box.isConnected || box.value !== text) return -1
    const send = [...document.querySelectorAll<HTMLButtonElement>("button[aria-label]")].find(
      (b) => /^(Отправить|Send)/.test(b.getAttribute("aria-label") ?? "") && b.getClientRects().length > 0,
    )
    if (send) {
      if (send.matches(":disabled, [aria-disabled=true]")) continue
      send.click()
      return before
    }
    if (attempt >= 10) {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }))
      return before
    }
  }
  return -1
}

// Pastes an image into the AI Mode box the way Ctrl+V does, waits until Google shows
// it as an attachment, then sends the text with it. Returns the turn count before sending.
window.__askGoogleSendImage = async (text, dataUrl) => {
  const box = [...document.querySelectorAll("textarea")].find((t) => t.getClientRects().length > 0)
  if (!box) return -1
  const name = "glimpse-image." + (dataUrl.slice(11, dataUrl.indexOf(";")) || "png")
  // Decoded by hand: Google's content policy may not allow fetching data: URLs.
  const bytes = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0))
  const file = new File([bytes], name, { type: dataUrl.slice(5, dataUrl.indexOf(";")) })
  const transfer = new DataTransfer()
  transfer.items.add(file)
  box.focus()
  box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }))
  for (let waited = 0; !document.querySelector(`[aria-label="${name}"]`); waited += 200) {
    if (waited > 10000) return -1
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return window.__askGoogleSend(text)
}
