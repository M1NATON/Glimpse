import type { Answer } from "../shared/types"

function ticks(text: string, minimum: number) {
  let size = minimum
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1)
  return "`".repeat(size)
}

function decode(text: string) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
}

export function answerText(answer: Answer, markdown: boolean) {
  const format = (text: string) => text.split(/(<code>.*?<\/code>|<\/?[bi]>)/gs).map(part => {
    if (part.startsWith("<code>") && part.endsWith("</code>")) {
      const code = decode(part.slice(6, -7))
      const fence = ticks(code, 1)
      const pad = /^`|`$/.test(code) ? " " : ""
      return markdown ? fence + pad + code + pad + fence : code
    }
    if (/^<\/?[bi]>$/.test(part)) return markdown ? (part.includes("b") ? "**" : "*") : ""
    const value = decode(part)
    return markdown ? value.replace(/[\\`*_[\]<>]/g, "\\$&") : value
  }).join("")
  const parts: string[] = []
  let list: string[] = []
  let flatLegacyList = false
  const flush = () => {
    if (list.length) parts.push(list.join("\n"))
    list = []
  }
  for (const block of answer.blocks) {
    if (block.k === "li") {
      if (!list.length) flatLegacyList = block.d > 0
      const depth = flatLegacyList ? 0 : Math.min(12, Math.max(0, block.d | 0))
      list.push("    ".repeat(depth) + (block.n ? `${block.n}. ` : "- ") + format(block.t))
      continue
    }
    flush()
    if (block.k === "code") {
      const fence = ticks(block.t, 3)
      const language = block.language.replace(/[^a-z0-9+#.-]/gi, "")
      parts.push(markdown ? `${fence}${language}\n${block.t}${block.t.endsWith("\n") ? "" : "\n"}${fence}` : block.t)
    } else if (block.k === "table") {
      const width = block.rows.reduce((max, row) => Math.max(max, row.length), 0)
      const rows = block.rows.map(row => row.map(format))
      if (!markdown) parts.push(rows.map(row => row.join("\t")).join("\n"))
      else if (width) {
        if (!block.head) rows.unshift([])
        rows.splice(1, 0, Array(width).fill("---"))
        parts.push(rows.map(row => "| " + Array.from({ length: width }, (_, i) => (row[i] ?? "").replace(/\|/g, "\\|")).join(" | ") + " |").join("\n"))
      }
    } else if (block.k === "images") {
      for (const item of block.items) if (item.alt) parts.push(format(item.alt))
    } else parts.push((markdown && block.k === "h" ? "### " : "") + format(block.t))
  }
  flush()
  const links = answer.sources.filter(s => /^https?:\/\/[^\s<>]+$/i.test(s.url)).map(s =>
    markdown ? `- [${format(s.title || s.url)}](<${s.url}>)` : [s.title, s.url].filter(Boolean).join(" — "))
  if (links.length) parts.push(links.join("\n"))
  return parts.join("\n\n")
}
