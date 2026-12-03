import assert from "node:assert/strict"
import { test } from "node:test"

import type { HermesEvent } from "@nakama/plugin-api"
import { applyCompletion, applyEvent, applySnapshot, completionToken, emptyChat, filterModels, highlight, isImageName, libraryCompletion, libraryQuery, pastedImageName, promptText, visibleItems, type Item } from "../src/model.ts"

test("автодополнение: команда в начале, путь это слово у курсора", () => {
  assert.deepEqual(completionToken("/mo", 3), { kind: "slash", query: "/mo", start: 0, end: 3 })
  assert.equal(completionToken("/model\nx", 8), null)
  assert.deepEqual(completionToken("look at @fi please", 11), { kind: "path", query: "@fi", start: 8, end: 11 })
  assert.equal(completionToken("look at @fi please", 11 + 0)?.end, 11)
  // Курсор внутри слова: заменяется слово целиком.
  assert.deepEqual(completionToken("see ./apps/de", 13), { kind: "path", query: "./apps/de", start: 4, end: 13 })
  assert.deepEqual(completionToken("x apps/de", 9)?.query, "apps/de")
  assert.equal(completionToken("hello world", 11), null)
  assert.equal(completionToken("", 0), null)
  assert.equal(completionToken("a / b", 3), null)
})

test("подстановка: команда с replace_from, путь вместо слова, папка без пробела", () => {
  const slash = completionToken("/mo", 3)!
  assert.deepEqual(applyCompletion("/mo", slash, "model", 1), { text: "/model ", caret: 7 })
  const path = completionToken("look at @fi please", 11)!
  assert.deepEqual(applyCompletion("look at @fi please", path, "@file:src/find.ts"), {
    text: "look at @file:src/find.ts please",
    caret: 25,
  })
  const dir = completionToken("x apps/de", 9)!
  assert.deepEqual(applyCompletion("x apps/de", dir, "apps/desktop/"), { text: "x apps/desktop/", caret: 15 })
  const at = completionToken("@", 1)!
  assert.deepEqual(applyCompletion("@", at, "@file:"), { text: "@file:", caret: 6 })
})

test("вложения: картинки по расширению, текст хода со ссылками на файлы", () => {
  assert.ok(isImageName("Shot.PNG"))
  assert.ok(isImageName("a.jpeg"))
  assert.ok(!isImageName("report.pdf"))
  assert.equal(promptText("  что тут?  ", ["@file:a.txt", "@file:b.md"], 0, "What?"), "@file:a.txt\n@file:b.md\n\nчто тут?")
  assert.equal(promptText("", [], 2, "What do you see?"), "What do you see?")
  assert.equal(promptText("", [], 0, "What?"), "")
})

const ev = (type: string, payload: Record<string, unknown>): HermesEvent => ({ type, session_id: "s1", seq: 1, payload }) as HermesEvent

test("модель и рассуждения сессии: из снимка и session.info", () => {
  let s = applySnapshot(emptyChat(), { info: { model: "claude-opus-5-5", provider: "anthropic", reasoning_effort: "medium" } })
  assert.deepEqual([s.model, s.provider, s.reasoning], ["claude-opus-5-5", "anthropic", "medium"])
  s = applyEvent(s, ev("session.info", { model: "claude-opus-4-8", reasoning_effort: "high" }))
  assert.deepEqual([s.model, s.provider, s.reasoning], ["claude-opus-4-8", "anthropic", "high"])
  s = applyEvent(s, ev("session.info", { running: true }))
  assert.equal(s.model, "claude-opus-4-8")
})

const providers = [
  { slug: "nous", name: "Nous Portal", models: ["anthropic/claude-opus-5.5", "openai/gpt-6", "anthropic/claude-sonnet-5"], current: false },
  { slug: "anthropic", name: "Anthropic", models: ["claude-opus-5-5", "claude-opus-4-8", "claude-haiku-5"], current: true },
  { slug: "litellm", name: "litellm-proxy", models: ["gemini/gemini-3.8-flash"], current: false },
]

test("выбор модели: текущий провайдер первым, поиск по всем провайдерам", () => {
  assert.deepEqual(
    filterModels(providers, "", null).map((g) => [g.slug, g.models.length, g.total]),
    [
      ["anthropic", 3, 3],
      ["nous", 3, 3],
      ["litellm", 1, 1],
    ],
  )
  assert.deepEqual(
    filterModels(providers, "OPUS", null).map((g) => [g.slug, g.models]),
    [
      ["anthropic", ["claude-opus-5-5", "claude-opus-4-8"]],
      ["nous", ["anthropic/claude-opus-5.5"]],
    ],
  )
  // Имя провайдера совпало: все его модели.
  assert.deepEqual(filterModels(providers, "litellm", null).map((g) => [g.slug, g.models.length]), [["litellm", 1]])
  // Текущий провайдер сессии важнее флага из ответа.
  assert.equal(filterModels(providers, "", "nous")[0].slug, "nous")
  assert.deepEqual(filterModels(providers, "zzz", null), [])
})

test("подсветка совпадения", () => {
  assert.deepEqual(highlight("claude-opus-5-5", "Opus"), ["claude-", "opus", "-5-5"])
  assert.deepEqual(highlight("gpt-6", "opus"), ["gpt-6"])
  assert.deepEqual(highlight("gpt-6", ""), ["gpt-6"])
})

test("лента: пустые сообщения ассистента не рисуются, инструменты и рассуждения по виду", () => {
  const items: Item[] = [
    { kind: "user", id: "u", text: "q" },
    { kind: "assistant", id: "a1", text: "", streaming: false },
    { kind: "tool", id: "t1", name: "terminal", context: "ls", state: "done" },
    { kind: "assistant", id: "a2", text: "  \n", streaming: false, reasoning: "думаю" },
    { kind: "tool", id: "t2", name: "terminal", context: "pwd", state: "done" },
    { kind: "assistant", id: "a3", text: "Готово.", streaming: false },
    { kind: "assistant", id: "a4", text: "", streaming: false, outcome: "interrupted" },
  ] as Item[]
  const ids = (view: { tools: boolean; reasoning: boolean }) => visibleItems(items, view).map((i) => i.id)
  assert.deepEqual(ids({ tools: false, reasoning: false }), ["u", "a3", "a4"])
  assert.deepEqual(ids({ tools: true, reasoning: false }), ["u", "t1", "t2", "a3", "a4"])
  assert.deepEqual(ids({ tools: false, reasoning: true }), ["u", "a2", "a3", "a4"])
})

test("pastedImageName: pasted-<дата-время>.png, номер для нескольких сразу", () => {
  const now = new Date(2026, 10, 26, 8, 5, 9)
  assert.equal(pastedImageName(now), "pasted-20261126080509.png")
  assert.equal(pastedImageName(now, "jpg", 2), "pasted-20261126080509-2.jpg")
})

test("документ библиотеки по @: запрос без @, слова Hermes с двоеточием и голое @ не трогаются", () => {
  const at = (text: string) => libraryQuery(completionToken(text, text.length)!)
  assert.equal(at("глянь @TODO"), "TODO")
  assert.equal(at("@заметки/пла"), "заметки/пла")
  assert.equal(at("@"), null)
  assert.equal(at("@file:src"), null)
  assert.equal(at("@diff:"), null)
  assert.equal(at("./apps"), null)
  assert.equal(libraryQuery({ kind: "slash", query: "/@x", start: 0, end: 3 }), null)
})

test("документ библиотеки вариантом: абсолютный путь вместо слова, папка библиотеки в подписи", () => {
  const item = libraryCompletion({ path: "/home/u/Notes/Работа/TODO.md", name: "TODO.md", folder: "Notes", rel: "Работа/TODO.md" }, "Библиотека")
  assert.deepEqual(item, { text: "/home/u/Notes/Работа/TODO.md", display: "TODO.md", meta: "Библиотека · Notes/Работа" })
  assert.equal(libraryCompletion({ path: "/n/a.md", name: "a.md", folder: "n", rel: "a.md" }, "L").meta, "L · n")
  const token = completionToken("глянь @TODO и скажи", 11)!
  assert.deepEqual(applyCompletion("глянь @TODO и скажи", token, item.text), { text: "глянь /home/u/Notes/Работа/TODO.md и скажи", caret: 34 })
})
