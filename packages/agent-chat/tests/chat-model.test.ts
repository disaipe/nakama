import assert from "node:assert/strict"
import { test } from "node:test"

import {
  EMPTY_STAGE,
  applyCompletion,
  bareChoice,
  clarifyAnswers,
  completionToken,
  highlight,
  isImageName,
  libraryCompletion,
  libraryQuery,
  pastedImageName,
  promptText,
  reconcileFinal,
  setDraft,
  splitPreviews,
  stagedAnswer,
  toggleChoice,
  interimSteps,
  previewCards,
  previewToolFile,
  visibleItems,
  type ClarifyItem,
  type Item,
} from "../src/chat-model.ts"
import { ackMessage, clampHeight, previewDocument, readFrameMessage } from "../src/preview.ts"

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

test("ход работы: промежуточные реплики хода при скрытых инструментах, кроме итога", () => {
  const a = (id: string, text: string, extra: object = {}) => ({ kind: "assistant", id, text, streaming: false, ...extra })
  const tool = (id: string) => ({ kind: "tool", id, name: "terminal", context: "ls", state: "done" })
  const items = [
    { kind: "user", id: "u1", text: "q" },
    a("s1", "Смотрю код:"),
    tool("t1"),
    a("s2", "Правлю:", { reasoning: "думаю" }),
    tool("t2"),
    a("s3", "Снимок:", { images: ["data:x"] }),
    tool("t3"),
    a("e1", ""),
    a("f1", "Готово."),
    { kind: "user", id: "u2", text: "ещё" },
    a("s4", "Запускаю тесты:"),
    tool("t4"),
    // Ход идёт: последняя реплика пока видна сообщением.
    a("s5", "Тесты прошли, собираю"),
  ] as Item[]
  const steps = (view: { tools: boolean; reasoning: boolean }) => [...interimSteps(items, view)]
  assert.deepEqual(steps({ tools: false, reasoning: false }), ["s1", "s2", "s4"])
  // Рассуждения показаны: реплика с ними остаётся сообщением.
  assert.deepEqual(steps({ tools: false, reasoning: true }), ["s1", "s4"])
  // Инструменты показаны: ничего не сворачивается.
  assert.deepEqual(steps({ tools: true, reasoning: false }), [])
})

test("ход работы: ответ перед служебным уведомлением это итог своего хода, не реплика", () => {
  // Как в сессии Hermes: ответ, конец фонового процесса (уведомление), ещё один ответ.
  const items = [
    { kind: "user", id: "u1", text: "q" },
    { kind: "assistant", id: "s1", text: "Смотрю:", streaming: false },
    { kind: "tool", id: "t1", name: "terminal", context: "ls", state: "done" },
    { kind: "assistant", id: "f1", text: "Вы правы, вот ответ.", streaming: false },
    { kind: "machine", id: "m1", entries: [] },
    { kind: "assistant", id: "f2", text: "Пока шли тесты, я посмотрел…", streaming: false },
  ] as Item[]
  assert.deepEqual([...interimSteps(items, { tools: false, reasoning: false })], ["s1"])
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

test("итог длиннее потока дописывает хвост; поток без итога остаётся", () => {
  assert.equal(reconcileFinal("При", "Привет"), "Привет")
  assert.equal(reconcileFinal("Привет", ""), "Привет")
  assert.equal(reconcileFinal("", "Привет"), "Привет")
  assert.equal(reconcileFinal("Длинный текст. Итог", "Итог"), "Длинный текст. Итог")
})

const single: ClarifyItem = { qid: "q1", question: "Проекты: чьи?", choices: ["Hermes (Recommended)", "Свои"], multi: false }
const multi: ClarifyItem = { qid: "q2", question: "Что нужно?", choices: ["Создать", "Удалить"], multi: true }

test("clarify: ответ это вариант без метки, свой текст, несколько JSON-списком; пустые: null", () => {
  assert.equal(bareChoice("Hermes (Recommended)"), "Hermes")
  // Один выбор: вариант заменяет вариант, свой текст снимает вариант.
  let a = toggleChoice(single, EMPTY_STAGE, single.choices[0])
  assert.equal(stagedAnswer(single, a), "Hermes")
  a = toggleChoice(single, a, single.choices[1])
  assert.deepEqual(a.choices, ["Свои"])
  a = setDraft(single, a, "  третий  ")
  assert.deepEqual(a, { choices: [], draft: "  третий  " })
  assert.equal(stagedAnswer(single, a), "третий")
  // Несколько: переключение, свой текст ещё одним пунктом.
  let b = toggleChoice(multi, EMPTY_STAGE, "Создать")
  b = toggleChoice(multi, b, "Удалить")
  b = toggleChoice(multi, b, "Создать")
  b = setDraft(multi, b, "архив")
  assert.equal(stagedAnswer(multi, b), JSON.stringify(["Удалить", "архив"]))
  assert.equal(stagedAnswer(multi, EMPTY_STAGE), null)
  assert.deepEqual(clarifyAnswers([single, multi], { q1: a }), { q1: "третий", q2: null })
})

test("превью: директива отдельной строкой вне блока кода", () => {
  const text = 'Макет:\n\n::preview{file="/tmp/a.html"}\n\nИ пример:\n```md\n::preview{file="/tmp/b.html"}\n```\n::preview{file="/tmp/c.html" height="480"}'
  const parts = splitPreviews(text)
  assert.deepEqual(
    parts.map((p) => (p.kind === "preview" ? `P:${p.file}:${p.height}` : p.kind === "markdown" ? `M:${p.text.trim()}` : `F:${p.path}`)),
    ["M:Макет:", "P:/tmp/a.html:null", 'M:И пример:\n```md\n::preview{file="/tmp/b.html"}\n```', "P:/tmp/c.html:480"],
  )
  assert.deepEqual(splitPreviews("просто текст"), [{ kind: "markdown", text: "просто текст" }])
  // Внутри строки: не директива.
  assert.equal(splitPreviews('см. ::preview{file="/x.html"} выше').length, 1)
})

test("превью: пролог в начале head, сообщения только своего типа и метки", () => {
  const theme = { vars: { "--foreground": "oklch(0.2 0 0)", "--card": "" }, font: "Inter, sans-serif", dark: true }
  const doc = previewDocument("<!doctype html><html><head><title>x</title></head><body>hi</body></html>", "tok", theme)
  assert.ok(doc.startsWith("<!doctype html><html><head><meta charset"))
  assert.ok(doc.includes("--foreground:oklch(0.2 0 0)"))
  assert.ok(!doc.includes("--card:"))
  assert.ok(doc.includes("color-scheme:dark"))
  assert.ok(doc.includes('"tok"'))
  assert.ok(previewDocument("<div>x</div>", "t", theme).endsWith("<div>x</div>"))

  assert.equal(readFrameMessage({ type: "hermes-inline-preview-size", token: "other", height: 300 }, "tok", 0, 0), null)
  assert.deepEqual(readFrameMessage({ type: "hermes-inline-preview-size", token: "tok", height: 5000 }, "tok", 0, 0), { kind: "size", height: 1200 })
  assert.equal(clampHeight(10), 120)
  const intent = (prompt: unknown, now = 5000, last = 0) => readFrameMessage({ type: "hermes-inline-preview-intent", token: "tok", id: 1, prompt }, "tok", now, last)
  assert.deepEqual(intent(" цена eth "), { kind: "intent", id: 1, prompt: "цена eth" })
  assert.equal(intent("  ")?.kind, "reject")
  assert.deepEqual(intent("x".repeat(501)), { kind: "reject", id: 1, ack: { ok: false, error: "too_long", maxLength: 500 } })
  assert.deepEqual(intent("ещё", 5300, 5000), { kind: "reject", id: 1, ack: { ok: false, error: "throttled", retryAfterMs: 700 } })
  assert.deepEqual(ackMessage("tok", 1, { ok: true }), { type: "hermes-inline-preview-intent-ack", token: "tok", id: 1, ack: { ok: true } })
})

test("desktop_preview: файл на диске из вызова open, виден и при скрытых инструментах", () => {
  const tool = (id: string, args: unknown, state: "done" | "error" = "done"): Item => ({ kind: "tool", id, name: "desktop_preview", context: "", args, state })
  const open = tool("p1", { action: "open", label: "Макет", url: "/home/u/mockups/queue.html" })
  assert.equal(previewToolFile(open as Extract<Item, { kind: "tool" }>), "/home/u/mockups/queue.html")
  const cases: [unknown, string | null][] = [
    [JSON.stringify({ action: "open", url: "~/a/b.html" }), "~/a/b.html"],
    [{ action: "open", url: "file:///home/u/a%20b.html" }, "/home/u/a b.html"],
    [{ action: "open", url: "https://example.com/" }, null],
    [{ action: "open", url: "/home/u/dir/" }, null],
    [{ action: "close" }, null],
    ["не json", null],
  ]
  for (const [args, want] of cases) assert.equal(previewToolFile(tool("x", args) as Extract<Item, { kind: "tool" }>), want, JSON.stringify(args))
  // История (`session.transcript`): вызов через обёртку отложенных инструментов `tool_call`.
  const wrapped = (calls: unknown): Extract<Item, { kind: "tool" }> => ({ kind: "tool", id: "w", name: "tool_call", context: "Desktop Preview", args: { calls }, state: "done" })
  assert.equal(previewToolFile(wrapped([{ name: "desktop_preview", arguments: { action: "open", label: "Макет", url: "/home/u/m/q.html" } }])), "/home/u/m/q.html")
  assert.equal(previewToolFile(wrapped([{ name: "desktop_preview", arguments: { action: "close" } }])), null)
  assert.equal(previewToolFile(wrapped([{ name: "terminal", arguments: { action: "open", url: "/a.html" } }])), null)
  assert.equal(previewToolFile(tool("e", { action: "open", url: "/a.html" }, "error") as Extract<Item, { kind: "tool" }>), null)
  const other: Item = { kind: "tool", id: "t1", name: "terminal", context: "", args: { action: "open", url: "/a.html" }, state: "done" }
  const items = [open, other]
  const previews = previewCards(items)
  const ids = (view: { tools: boolean; reasoning: boolean; previews?: ReadonlyMap<string, string> }) => visibleItems(items, view).map((i) => i.id)
  assert.deepEqual(ids({ tools: false, reasoning: false }), [])
  assert.deepEqual(ids({ tools: false, reasoning: false, previews }), ["p1"])
  assert.deepEqual(ids({ tools: true, reasoning: false, previews }), ["p1", "t1"])
})

test("desktop_preview: один файл в ходе одной карточкой, у последнего открытия; MEDIA того же файла заменяет её", () => {
  const open = (id: string, url: string): Item => ({ kind: "tool", id, name: "desktop_preview", context: "", args: { action: "open", url }, state: "done" })
  const items: Item[] = [
    { kind: "user", id: "u1", text: "макет" },
    open("a1", "/w/q.html"),
    open("a2", "/w/other.html"),
    { kind: "tool", id: "c1", name: "desktop_preview", context: "", args: { action: "close" }, state: "done" },
    open("a3", "/w/q.html"),
    { kind: "assistant", id: "r1", text: "Готово", streaming: false },
    { kind: "user", id: "u2", text: "ещё" },
    open("b1", "/w/q.html"),
    open("b2", "/w/m.html"),
    { kind: "assistant", id: "r2", text: "Вот:\nMEDIA:/w/m.html", streaming: false },
  ]
  assert.deepEqual([...previewCards(items)].sort(), [
    ["a2", "/w/other.html"],
    ["a3", "/w/q.html"],
    ["b1", "/w/q.html"],
  ])
})
