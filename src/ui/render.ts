import type { Block } from "../shared/types"
import { t } from "./i18n.js"
import { highlight, languageOfCode } from "./code.js"

// Builds answer DOM from extract.ts blocks. Text from Google never goes through
// innerHTML. Only the three explicitly supported inline tags become elements.
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

import { appendMath } from './math.js'

function decode(text: string) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
}

function inline<T extends HTMLElement>(parent: T, markup: string) {
  const stack: HTMLElement[] = [parent]
  for (const part of markup.split(/(<\/?(?:b|i|code)>)/)) {
    const target = stack[stack.length - 1]!
    if (part === "<b>" || part === "<i>") stack.push(target.appendChild(el(part === "<b>" ? "b" : "i")))
    else if (part === "<code>") stack.push(target.appendChild(el("code", "inline-code")))
    else if (part === "</b>" || part === "</i>" || part === "</code>") stack.length = Math.max(1, stack.length - 1)
    else if (part) appendMath(target,decode(part))
  }
  return parent
}

function codePanel(text: string, language: string) {
  const panel = el("div", "code-panel")
  const bar = panel.appendChild(el("div", "code-bar"))
  const { label, extension } = languageOfCode(language, text)
  bar.appendChild(el("span", "", label || t.code))
  const action = (title: string, run: () => Promise<string>) => {
    const button = bar.appendChild(el("button", "button", title))
    button.onclick = async () => {
      button.disabled = true
      try {
        button.textContent = await run()
      } catch {
        button.textContent = t.actionFailed
      }
      setTimeout(() => { button.textContent = title; button.disabled = false }, 1400)
    }
  }
  action(t.copy, async () => {
    await navigator.clipboard.writeText(text)
    return t.copied
  })
  action(t.save, async () => {
    const result = await window.glimpse.saveCode(text, extension)
    return result === "saved" ? t.saved : result === "canceled" ? t.save : t.actionFailed
  })
  const code = panel.appendChild(el("pre")).appendChild(el("code"))
  highlight(code, text, extension)
  return panel
}

function sameBlock(a: Block, b: Block) {
  if (a.k !== b.k) return false
  if (a.k === "images" && b.k === "images") {
    return a.items.length === b.items.length && a.items.every((item, i) => item.src === b.items[i]?.src && item.alt === b.items[i]?.alt)
  }
  if (a.k === "code" && b.k === "code") return a.language === b.language && a.t === b.t
  if (a.k === "table") return JSON.stringify(a) === JSON.stringify(b)
  if (a.k === "li" && b.k === "li") return a.t === b.t && a.n === b.n && a.d === b.d
  return "t" in a && "t" in b && a.t === b.t
}

// Keep completed paragraphs in the DOM so a selection survives streaming.
// Lists share one DOM node and must be rebuilt from their first item.
export function renderBlocks(blocks: Block[], root = el("div", "answer"), previous: Block[] = []) {
  let start = 0
  while (start < previous.length && start < blocks.length && sameBlock(previous[start]!, blocks[start]!)) start++
  if (start === previous.length && start === blocks.length) return root
  if (previous[start]?.k === "li" || blocks[start]?.k === "li") {
    while (start > 0 && previous[start - 1]?.k === "li") start--
  }
  while (root.lastElementChild && Number(root.lastElementChild.getAttribute("data-block")) >= start) root.lastElementChild.remove()
  const lists: (HTMLOListElement | HTMLUListElement)[] = []
  let flatLegacyList = false
  for (let index = start; index < blocks.length; index++) {
    const block = blocks[index]!
    const before = root.lastElementChild
    if (block.k !== "li") lists.length = 0
    if (block.k === "code") {
      root.appendChild(codePanel(block.t, block.language))
    } else if (block.k === "h") {
      root.appendChild(inline(el("h3"), block.t))
    } else if (block.k === "li") {
      const ordered = block.n > 0
      // Older chats stored the depth of the surrounding page rather than list nesting.
      if (!lists.length) flatLegacyList = block.d > 0
      const depth = flatLegacyList ? 0 : Math.min(lists.length, Math.max(0, block.d | 0))
      lists.length = Math.min(lists.length, depth + 1)
      let list = lists[depth]
      if (!list || (list.tagName === "OL") !== ordered) {
        list = el(ordered ? "ol" : "ul")
        if (list instanceof HTMLOListElement) list.start = block.n
        const parent = lists[depth - 1]?.lastElementChild ?? root
        parent.appendChild(list)
        lists[depth] = list
      }
      list.appendChild(inline(el("li"), block.t))
    } else if (block.k === "images") {
      const gallery = el("div", "gallery")
      for (const item of block.items) {
        if (!/^data:image\/(jpeg|png|webp);base64,/.test(item.src)) continue
        const image = el("img")
        image.src = item.src
        image.alt = item.alt
        image.title = item.alt
        gallery.appendChild(image)
      }
      if (gallery.children.length) root.appendChild(gallery)
    } else if (block.k === "table") {
      const table = el("table")
      block.rows.forEach((row, r) => {
        const tr = el("tr")
        for (const cell of row) tr.appendChild(inline(el(r === 0 && block.head ? "th" : "td"), cell))
        table.appendChild(tr)
      })
      root.appendChild(el("div", "table-scroll")).appendChild(table)
    } else {
      root.appendChild(inline(el("p", index === 0 ? "lead" : ""), block.t))
    }
    if (root.lastElementChild && root.lastElementChild !== before) root.lastElementChild.setAttribute("data-block", String(index))
  }
  return root
}
