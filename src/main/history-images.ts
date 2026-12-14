import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { SavedChat } from "../shared/types"

const NAME = /^[a-f0-9]{64}\.(png|jpeg|webp|gif)$/
const LIMIT = 12 * 1024 * 1024
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")

// Change only image fields, never the text of a question or an answer.
function transform(chat: SavedChat, convert: (src: string) => string) {
  const copy = structuredClone(chat)
  for (const message of copy.messages) {
    if (message.role === "user") {
      if (message.image) message.image = convert(message.image)
    } else {
      for (const block of message.blocks) {
        if (block.k === "images") for (const item of block.items) item.src = convert(item.src)
      }
    }
  }
  return copy
}

export class HistoryImages {
  constructor(private dir: string) {}

  pack(chat: SavedChat) {
    return transform(chat, src => {
      if (src.length > LIMIT * 4 / 3 + 40) return src
      const match = /^data:image\/(png|jpeg|webp|gif);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(src)
      if (!match) return src
      const data = Buffer.from(match[2]!, "base64")
      if (data.length > LIMIT) return src
      const name = `${hash(data)}.${match[1]}`
      const file = path.join(this.dir, name)
      if (!fs.existsSync(file)) {
        fs.mkdirSync(this.dir, { recursive: true })
        const temp = path.join(this.dir, `${randomUUID()}.tmp`)
        try {
          fs.writeFileSync(temp, data, { flag: "wx" })
          fs.renameSync(temp, file)
        } finally {
          fs.rmSync(temp, { force: true })
        }
      }
      return name
    })
  }

  open(chat: SavedChat) {
    const loaded = new Map<string, string>()
    return transform(chat, name => {
      if (!NAME.test(name)) return name
      const cached = loaded.get(name)
      if (cached) return cached
      try {
        const file = path.join(this.dir, name)
        const stat = fs.lstatSync(file)
        if (!stat.isFile() || stat.size > LIMIT) return ""
        const bytes = fs.readFileSync(file)
        if (hash(bytes) !== name.slice(0, 64)) return ""
        const url = `data:image/${name.slice(65)};base64,${bytes.toString("base64")}`
        loaded.set(name, url)
        return url
      } catch {
        return ""
      }
    })
  }

  collect(chats: SavedChat[]) {
    if (!fs.existsSync(this.dir)) return
    const keep = new Set<string>()
    for (const chat of chats) {
      for (const message of chat.messages) {
        if (message.role === "user") {
          if (message.image) keep.add(message.image)
        } else {
          for (const block of message.blocks) {
            if (block.k === "images") for (const item of block.items) keep.add(item.src)
          }
        }
      }
    }
    for (const name of fs.readdirSync(this.dir)) {
      if (NAME.test(name) && !keep.has(name)) fs.unlinkSync(path.join(this.dir, name))
    }
  }
}
