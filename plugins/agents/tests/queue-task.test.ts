import assert from "node:assert/strict"
import { test } from "node:test"

import { appendJournal, idFromFile, nextTaskId, parseSections, parseTask, renderNewTask, updateTaskText } from "../src/queue/task.ts"

const FILE = [
  "---",
  "id: T17",
  "title: Экспорт истории в CSV",
  "status: ready            # backlog | ready | running | waiting | review | done | failed",
  "role: coder",
  "agent:",
  "model:",
  "parents: [T15, T16]",
  "parent_goal: T10",
  "workspace: worktree",
  "priority: 0",
  "attempts:",
  "  - n: 1",
  "    agent: claude-code",
  "    session: claude-code:abc123",
  "    outcome: complete",
  "waiting: null",
  "---",
  "",
  "## Постановка",
  "Выгрузить историю чата в CSV из меню сессии.",
  "",
  "## Критерии приёмки",
  "- поля: время, автор, текст",
  "",
  "## Проверки",
  "- `npm test -w plugins/agents`",
  "",
  "## Журнал",
  "- 19:05 запущена попытка 1",
  "",
].join("\n")

test("задача: поля frontmatter в модель", () => {
  const t = parseTask(FILE, "T17")
  assert.equal(t.id, "T17")
  assert.equal(t.status, "ready")
  assert.equal(t.kind, "task")
  assert.equal(t.agent, null)
  assert.deepEqual(t.parents, ["T15", "T16"])
  assert.equal(t.parentGoal, "T10")
  assert.equal(t.workspace, "worktree")
  assert.equal(t.attempts.length, 1)
  assert.equal(t.attempts[0].session, "claude-code:abc123")
  assert.equal(t.attempts[0].outcome, "complete")
  assert.equal(t.eventsApplied, 0)
})

test("задача: без frontmatter и с неизвестными значениями: умолчания", () => {
  const t = parseTask("## Постановка\nчто-то\n", "T3")
  assert.equal(t.id, "T3")
  assert.equal(t.status, "backlog")
  assert.equal(t.role, "coder")
  assert.equal(t.workspace, "worktree")
  assert.equal(parseTask("---\nstatus: wat\nattempts:\n  - n: 1\n    outcome: review\n---\n", "T4").attempts[0].outcome, "no_result")
})

test("задача: разделы на русском и английском", () => {
  const s = parseSections(FILE)
  assert.equal(s.statement, "Выгрузить историю чата в CSV из меню сессии.")
  assert.equal(s.acceptance, "- поля: время, автор, текст")
  assert.equal(s.checks, "- `npm test -w plugins/agents`")
  assert.deepEqual(s.journal, ["19:05 запущена попытка 1"])
  const en = parseSections("---\nid: T1\n---\nintro\n## Acceptance criteria\n- a\n## Log\n- 10:00 x\n")
  assert.equal(en.statement, "intro")
  assert.equal(en.acceptance, "- a")
  assert.deepEqual(en.journal, ["10:00 x"])
})

test("задача: правка статуса и журнала, остальной текст байт в байт", () => {
  const out = updateTaskText(FILE, { status: "running", waiting: null }, ["19:30 запущена попытка 2"])
  const expected = FILE.replace("status: ready            #", "status: running            #").replace("- 19:05 запущена попытка 1\n", "- 19:05 запущена попытка 1\n- 19:30 запущена попытка 2\n")
  assert.equal(out, expected)
})

test("задача: CRLF и BOM сохраняются при правке", () => {
  const crlf = "\uFEFF" + FILE.replace(/\n/g, "\r\n")
  const out = updateTaskText(crlf, { status: "review", eventsApplied: 3 }, ["20:00 агент: готово"])
  assert.ok(out.startsWith("\uFEFF---\r\n"))
  assert.ok(!/[^\r]\n/.test(out), "все переводы строки CRLF")
  assert.ok(out.includes("- 19:05 запущена попытка 1\r\n- 20:00 агент: готово\r\n"))
  assert.ok(out.includes("events_applied: 3\r\n---\r\n"))
  const t = parseTask(out, "T17")
  assert.equal(t.status, "review")
  assert.equal(t.eventsApplied, 3)
  // Обратно к прежнему статусу: от исходного отличаются только новые строки журнала и счётчика.
  const back = updateTaskText(out, { status: "ready" })
  assert.equal(back, crlf.replace("waiting: null\r\n---", "waiting: null\r\nevents_applied: 3\r\n---").replace("попытка 1\r\n", "попытка 1\r\n- 20:00 агент: готово\r\n"))
})

test("журнал: раздела нет, пустой раздел, раздел в середине, файл без перевода строки в конце", () => {
  assert.equal(appendJournal("---\nid: T1\n---\n\n## Постановка\nx\n", ["a"]), "---\nid: T1\n---\n\n## Постановка\nx\n\n## Журнал\n\n- a\n")
  assert.equal(appendJournal("## Постановка\nx", ["a"], "en"), "## Постановка\nx\n\n## Log\n\n- a\n")
  assert.equal(appendJournal("## Журнал\n\n## Заметки\nz\n", ["a", "b"]), "## Журнал\n\n- a\n- b\n\n## Заметки\nz\n")
  assert.equal(appendJournal("## Журнал\n- old\n\n## Заметки\nz\n", ["a"]), "## Журнал\n- old\n- a\n\n## Заметки\nz\n")
  assert.equal(appendJournal("## Журнал\n- old", ["a"]), "## Журнал\n- old\n- a\n")
  assert.equal(appendJournal("## Журнал", ["a"]), "## Журнал\n\n- a\n")
  // Многострочный текст становится одной строкой.
  assert.equal(appendJournal("## Журнал\n", ["a\nb"]), "## Журнал\n\n- a b\n")
})

test("новая задача: файл читается обратно", () => {
  const text = renderNewTask(
    "T21",
    { title: "Кнопка: экспорт", body: "Добавить пункт меню.", role: "coder", parents: ["T20"], parentGoal: "T10", acceptance: ["пункт есть"], checks: ["npm test"] },
    "backlog",
    ["19:00 создана планировщиком"],
  )
  const t = parseTask(text, "T21")
  assert.equal(t.title, "Кнопка: экспорт")
  assert.equal(t.status, "backlog")
  assert.deepEqual(t.parents, ["T20"])
  assert.equal(t.parentGoal, "T10")
  const s = parseSections(text)
  assert.equal(s.statement, "Добавить пункт меню.")
  assert.equal(s.acceptance, "- пункт есть")
  assert.equal(s.checks, "- `npm test`")
  assert.deepEqual(s.journal, ["19:00 создана планировщиком"])
  assert.ok(!text.includes("\r"))
})

test("id: из имени файла и следующий номер", () => {
  assert.equal(idFromFile(".nakama/tasks/T17.md"), "T17")
  assert.equal(idFromFile("T17.events.jsonl"), null)
  assert.equal(nextTaskId(["T2", "T17", "X"]), "T18")
  assert.equal(nextTaskId([]), "T1")
})
