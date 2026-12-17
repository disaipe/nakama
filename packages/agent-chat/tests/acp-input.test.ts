import assert from "node:assert/strict"
import { test } from "node:test"

import { emptyAcpChat, startTurn } from "../src/acp-chat.ts"
import { canSetTitle, fileUri, imageMime, joinDir, pathCompletions, pathQuery, promptBlocks, promptCaps, slashCompletions, turnEnds, turnStatus } from "../src/acp-input.ts"
import { completionToken, type ToolItem } from "../src/chat-model.ts"

const commands = [
  { name: "compact", description: "Compact the context", hint: null },
  { name: "copy", description: "Copy the last answer", hint: null },
  { name: "model", description: "Choose a model", hint: "name" },
]

test("slash: команды по началу имени, подстановка после «/»", () => {
  const r = slashCompletions(commands, completionToken("/co", 3)!)
  assert.equal(r.replaceFrom, 1)
  assert.deepEqual(
    r.items.map((i) => i.text),
    ["compact", "copy"],
  )
  assert.equal(slashCompletions(commands, completionToken("/mo", 3)!).items[0]!.meta, "name · Choose a model")
  // После пробела (аргументы): вариантов нет.
  assert.deepEqual(slashCompletions(commands, completionToken("/model x", 8)!).items, [])
  assert.deepEqual(slashCompletions(commands, completionToken("/", 1)!).items.length, 3)
})

test("pathQuery: только «@» внутри папки сессии", () => {
  assert.deepEqual(pathQuery(completionToken("see @src/co", 11)!), { dir: "src/", prefix: "co" })
  assert.deepEqual(pathQuery(completionToken("@", 1)!), { dir: "", prefix: "" })
  assert.equal(pathQuery(completionToken("@file:x", 7)!), null)
  assert.equal(pathQuery(completionToken("@../x", 5)!), null)
  assert.equal(pathQuery(completionToken("@/etc", 5)!), null)
  assert.equal(pathQuery(completionToken("./src", 5)!), null)
  assert.equal(joinDir("/w/", "src/"), "/w/src")
  assert.equal(joinDir("/w", ""), "/w")
})

test("pathCompletions: папки первыми, скрытые только по точке", () => {
  const entries = [
    { name: "b.ts", dir: false },
    { name: ".env", dir: false },
    { name: "src", dir: true },
    { name: "Assets", dir: true },
  ]
  const labels = { file: "file", folder: "folder" }
  const all = pathCompletions(entries, { dir: "", prefix: "" }, labels)
  assert.deepEqual(
    all.map((i) => i.text),
    ["@Assets/", "@src/", "@b.ts"],
  )
  assert.deepEqual(all[0], { text: "@Assets/", display: "Assets/", meta: "folder" })
  assert.deepEqual(
    pathCompletions(entries, { dir: "x/", prefix: "." }, labels).map((i) => i.text),
    ["@x/.env"],
  )
  assert.deepEqual(
    pathCompletions(entries, { dir: "", prefix: "a" }, labels).map((i) => i.text),
    ["@Assets/"],
  )
})

test("promptBlocks: текст, картинки по возможности агента, файлы ссылками", () => {
  const parts = [
    { kind: "image" as const, dataUrl: "data:image/png;base64,AAAA" },
    { kind: "file" as const, path: "/home/u/my project/a b.md", name: "a b.md" },
  ]
  assert.deepEqual(promptBlocks("hi", parts, { image: true }), [
    { type: "text", text: "hi" },
    { type: "image", mimeType: "image/png", data: "AAAA" },
    { type: "resource_link", uri: "file:///home/u/my%20project/a%20b.md", name: "a b.md" },
  ])
  assert.deepEqual(promptBlocks("", parts, { image: false }), [{ type: "resource_link", uri: "file:///home/u/my%20project/a%20b.md", name: "a b.md" }])
  assert.equal(fileUri("/a/ж.txt"), "file:///a/%D0%B6.txt")
  assert.equal(imageMime("x.JPG"), "image/jpeg")
  assert.equal(imageMime("x"), "image/png")
})

test("promptCaps: по умолчанию без картинок", () => {
  assert.deepEqual(promptCaps(null), { image: false, embeddedContext: false })
  assert.deepEqual(promptCaps({ promptCapabilities: { image: true, embeddedContext: true } }), { image: true, embeddedContext: true })
})

test("canSetTitle: имя сессии только у агента с sessionCapabilities.title", () => {
  assert.equal(canSetTitle(null), false)
  assert.equal(canSetTitle({ sessionCapabilities: { list: {} } }), false)
  assert.equal(canSetTitle({ sessionCapabilities: { title: {} } }), true)
})

test("turnStatus: работающий инструмент в конце хода", () => {
  const s = startTurn(emptyAcpChat())
  assert.equal(turnStatus(s), null)
  const tool: ToolItem = { kind: "tool", id: "t1", name: "bash", context: "", state: "running" }
  assert.equal(turnStatus({ ...s, items: [tool] }), "→ bash")
  assert.equal(turnStatus({ ...s, items: [{ ...tool, state: "done" }] }), null)
  assert.equal(turnStatus({ ...s, running: false, items: [tool] }), null)
})

test("кнопки у ответов: последний ответ хода и последний ответ сессии", () => {
  const u = (id: string) => ({ kind: "user", id, text: "q" }) as never
  const a = (id: string, text = "a") => ({ kind: "assistant", id, text }) as never
  const tool = (id: string) => ({ kind: "tool", id }) as never
  const r = turnEnds([u("u1"), a("a1"), tool("t1"), a("a2"), u("u2"), a("a3"), a("a4", "")])
  assert.deepEqual([...r.answers], ["a2", "a3"])
  assert.equal(r.last, "a3")
  assert.deepEqual(turnEnds([u("u1")]), { answers: new Set(), last: null })
})
