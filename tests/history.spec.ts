import { expect, test } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { History } from "../src/main/store"
import type { SavedChat } from "../src/shared/types"

let dir: string
const image = "data:image/png;base64," + Buffer.alloc(128 * 1024, 7).toString("base64")
const sample = (id: string): SavedChat => ({ id, updated: 1, title: id, messages: [
  { role: "user", image, text: "question" },
  { role: "ai", pending: false, sources: [], blocks: [{ k: "images", items: [{ src: image, alt: "example" }] }] },
] })

test.beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "glimpse-history-")) })
test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

test("legacy history shares images across chats and releases the last reference", () => {
  const index = path.join(dir, "history.json")
  const images = path.join(dir, "history-images")
  fs.writeFileSync(index, JSON.stringify({ chats: [sample("old")] }))
  const history = new History(dir)
  expect(history.get("old")).toEqual(sample("old"))
  history.save(sample("new"))
  expect(fs.readdirSync(images)).toHaveLength(1)
  const bytes = fs.statSync(index).size
  console.log({ indexBytes: bytes, imageBytes: fs.statSync(path.join(images, fs.readdirSync(images)[0]!)).size })
  expect(bytes).toBeLessThan(4096)
  const restarted = new History(dir)
  expect(restarted.get("old")).toEqual(sample("old"))
  expect(restarted.change("old", "trash")).toBe(true)
  expect(restarted.get("old")).toBeNull()
  expect(restarted.list("", true)).toHaveLength(1)
  expect(restarted.change("old", "restore")).toBe(true)
  expect(restarted.get("old")).toEqual({ ...sample("old"), trashed: false })
  restarted.change("old", "trash")
  restarted.change("old", "purge")
  expect(restarted.get("new")?.messages).toEqual(sample("new").messages)
  restarted.clear()
  expect(fs.readdirSync(images)).toEqual([])
})

test("a damaged index never triggers image collection", () => {
  new History(dir).save(sample("a"))
  const index = path.join(dir, "history.json")
  fs.writeFileSync(index, "{")
  const history = new History(dir)
  history.save(sample("new"))
  expect(() => history.clear()).toThrow('read-only')
  expect(fs.readFileSync(index, "utf8")).toBe("{")
  expect(fs.readdirSync(path.join(dir, "history-images"))).toHaveLength(1)
})

test("long conversation keeps distinct attachments out of the history index", () => {
  const chat = sample("long")
  chat.messages = Array.from({ length: 50 }, (_, i) => {
    const url = "data:image/png;base64," + Buffer.alloc(128 * 1024, i).toString("base64")
    return [{ role: "user" as const, text: String(i), image: url }, { role: "ai" as const, pending: false, blocks: [], sources: [] }]
  }).flat()
  const inlineBytes = Buffer.byteLength(JSON.stringify({ chats: [chat] }, null, 2))
  const start = performance.now()
  new History(dir).save(chat)
  const saveMs = Math.round(performance.now() - start)
  const indexBytes = fs.statSync(path.join(dir, "history.json")).size
  const history = new History(dir)
  expect(history.list()[0]?.count).toBe(50)
  expect(indexBytes).toBeLessThan(32768)
  const open = performance.now()
  const loaded = history.get("long")
  console.log({ inlineBytes, indexBytes, saveMs, openMs: Math.round(performance.now() - open) })
  expect(loaded?.messages).toEqual(chat.messages)
})

test("history searches content and keeps custom names and flags after saving again", () => {
  const history = new History(dir)
  const chat = sample('first')
  chat.messages.push({ role: 'ai', pending: false, sources: [], blocks: [
    { k: 'code', language: 'ts', t: 'const author = 42' },
    { k: 'table', rows: [['Привет <b>мир</b>']], head: false },
  ] })
  history.save(chat)
  expect(history.change('first', 'purge')).toBe(false)
  expect(history.change('first', 'rename', '   ')).toBe(false)
  history.change('first', 'rename', 'Project')
  history.change('first', 'pin')
  history.change('first', 'favorite')
  history.save({ id: chat.id, title: 'Original', messages: chat.messages })
  history.save(sample('second'))
  const restarted = new History(dir)
  expect(restarted.list()[0]).toMatchObject({ title: 'Project', favorite: true, pinned: true })
  expect(restarted.list('привет МИР')).toHaveLength(1)
  expect(restarted.list('AUTHOR')).toHaveLength(1)
  expect(restarted.list('question')).toHaveLength(2)
  expect(restarted.list('base64')).toHaveLength(0)
})

test('history limit evicts trash first, then oldest unmarked chat', () => {
  const chats = Array.from({ length: 300 }, (_, i) => ({
    id: String(i), title: String(i), updated: 300 - i, messages: [],
    pinned: i === 299, favorite: i === 298, trashed: i === 10,
  }))
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ format: 2, chats }))
  const history = new History(dir)
  history.save({ id: 'a', title: 'a', messages: [] })
  expect(history.list('', true)).toHaveLength(0)
  expect(history.list()).toHaveLength(300)
  history.save({ id: 'b', title: 'b', messages: [] })
  expect(history.get('297')).toBeNull()
  expect(history.get('298')?.favorite).toBe(true)
  expect(history.list()[0]?.id).toBe('299')
})

test('backup restores attachments and trash without overwriting or partially importing invalid chats', () => {
  const history = new History(dir)
  history.save(sample('first'))
  history.save(sample('second'))
  history.change('second','trash')
  const backup = history.backup()
  history.clear()
  const broken = JSON.parse(backup)
  broken.chats[1].messages = [{role:'user',text:'x',image:'file:///private'}]
  expect(() => history.restore(JSON.stringify(broken))).toThrow()
  expect(history.list('',true)).toHaveLength(0)
  expect(history.restore(backup)).toBe(2)
  history.change('first','rename','Local')
  expect(history.restore(backup)).toBe(0)
  const reopened = new History(dir)
  expect(reopened.get('first')?.title).toBe('Local')
  expect(reopened.list('',true)).toHaveLength(1)
  reopened.change('second','restore')
  expect(reopened.get('second')?.messages).toEqual(sample('second').messages)
})

test("missing images do not prevent reading the conversation", () => {
  const history = new History(dir)
  history.save(sample("a"))
  fs.rmSync(path.join(dir, "history-images"), { recursive: true })
  const restarted = new History(dir)
  expect(restarted.list()).toHaveLength(1)
  expect(restarted.get("a")?.messages[0]).toMatchObject({ text: "question", image: "" })
})

test("failed image write leaves the previous history intact", () => {
  const file = path.join(dir, "history.json")
  const original = JSON.stringify({ chats: [sample("old")] })
  fs.writeFileSync(file, original)
  fs.writeFileSync(path.join(dir, "history-images"), "occupied")
  const history = new History(dir)
  expect(() => history.save(sample("new"))).toThrow()
  expect(history.list()).toHaveLength(1)
  expect(fs.readFileSync(file, "utf8")).toBe(original)
})
