import assert from "node:assert/strict"
import { test } from "node:test"

import { applyEvent, applyEvents, parseEvent, resultEvent } from "../src/queue/events.ts"
import { crash, startAttempt } from "../src/queue/state.ts"
import type { Task } from "../src/queue/task.ts"

function running(n = 1): Task {
  let t: Task = {
    id: "T7",
    title: "x",
    status: "ready",
    kind: "task",
    role: "coder",
    agent: null,
    model: null,
    effort: null,
    parents: [],
    parentGoal: null,
    workspace: "worktree",
    priority: 0,
    attempts: [],
    waiting: null,
    resume: null,
    eventsApplied: 0,
  }
  const start = { agent: "a", model: null, session: "a:s", worktree: null, started: "t0" }
  for (let i = 1; i < n; i++) t = crash(startAttempt(t, start).task, "t").task
  return startAttempt(t, start).task
}

const line = (o: object) => JSON.stringify({ v: 1, task: "T7", ...o }) + "\n"

test("события: разбор видов и отказ на битых строках", () => {
  assert.deepEqual(parseEvent(JSON.stringify({ v: 1, attempt: 1, type: "comment", text: "привет" })), { attempt: 1, type: "comment", text: "привет" })
  assert.equal(parseEvent("{oops"), null)
  assert.equal(parseEvent(JSON.stringify({ v: 2, attempt: 1, type: "comment", text: "x" })), null, "другая версия")
  assert.equal(parseEvent(JSON.stringify({ attempt: "1", type: "comment", text: "x" })), null)
  assert.equal(parseEvent(JSON.stringify({ attempt: 1, type: "create", id: "T9", title: "t" })), null, "без критериев приёмки")
  assert.equal(parseEvent(JSON.stringify({ attempt: 1, type: "nope" })), null)
  const b = parseEvent(JSON.stringify({ attempt: 1, type: "block", reason: "?", kind: "weird" }))
  assert.equal(b?.type === "block" && b.kind, "other")
})

test("события: комментарий и исход текущей попытки, счётчик строк", () => {
  const text = line({ attempt: 1, type: "comment", text: "начал" }) + line({ attempt: 1, type: "complete", summary: "готово", changed_files: ["a.ts"], checks_run: ["npm test"] })
  const r = applyEvents(running(), text, "t1")
  assert.equal(r.task.status, "review")
  assert.equal(r.task.attempts[0].outcome, "complete")
  assert.equal(r.task.eventsApplied, 2)
  assert.deepEqual(r.changedFiles, ["a.ts"])
  assert.deepEqual(
    r.journal.map((j) => j.kind),
    ["agent_comment", "agent_complete"],
  )
  // Повторное применение того же файла ничего не делает.
  const again = applyEvents(r.task, text, "t2")
  assert.equal(again.journal.length, 0)
  assert.equal(again.task.eventsApplied, 2)
})

test("события: незаконченная последняя строка ждёт следующего чтения", () => {
  const first = line({ attempt: 1, type: "comment", text: "a" })
  const partial = first + '{"v":1,"task":"T7","attempt":1,"type":"comm'
  const r = applyEvents(running(), partial, "t")
  assert.equal(r.task.eventsApplied, 1)
  assert.equal(r.journal.length, 1)
  const r2 = applyEvents(r.task, first + line({ attempt: 1, type: "comment", text: "b" }), "t")
  assert.deepEqual(r2.journal, [{ kind: "agent_comment", text: "b" }])
  assert.equal(r2.task.eventsApplied, 2)
})

test("события: устаревшая попытка и чужая задача не применяются, строки считаются прочитанными", () => {
  const t = running(2) // идёт попытка 2, попытка 1 упала
  const text =
    line({ attempt: 1, type: "complete", summary: "поздно" }) +
    JSON.stringify({ v: 1, task: "T8", attempt: 2, type: "complete", summary: "чужая" }) +
    "\n" +
    "мусор\n" +
    "\n" +
    line({ attempt: 2, type: "block", reason: "нужен ключ API", kind: "question" })
  const r = applyEvents(t, text, "t")
  assert.equal(r.task.status, "waiting")
  assert.equal(r.task.waiting, "нужен ключ API")
  assert.equal(r.task.attempts[1].outcome, null)
  assert.equal(r.task.eventsApplied, 5)
  assert.deepEqual(r.journal, [{ kind: "waiting", reason: "нужен ключ API" }])
})

test("события: после исхода события той же попытки устарели", () => {
  const text = line({ attempt: 1, type: "complete", summary: "ok" }) + line({ attempt: 1, type: "block", reason: "x", kind: "other" })
  const r = applyEvents(running(), text, "t")
  assert.equal(r.task.status, "review")
  assert.equal(r.journal.length, 1)
})

test("события: задачи и связи планировщика собираются для диспетчера", () => {
  const text =
    line({ attempt: 1, type: "create", id: "T11", title: "Модель", body: "…", role: "coder", parents: [], acceptance: ["тесты"], checks: ["npm test"] }) +
    line({ attempt: 1, type: "link", parent: "T11", child: "T12" })
  const r = applyEvents(running(), text, "t")
  assert.equal(r.creates.length, 1)
  assert.equal(r.creates[0].id, "T11")
  assert.deepEqual(r.creates[0].spec.acceptance, ["тесты"])
  assert.deepEqual(r.links, [{ parent: "T11", child: "T12" }])
  assert.equal(r.task.status, "running")
})

test("CRLF в журнале событий", () => {
  const r = applyEvents(running(), line({ attempt: 1, type: "comment", text: "a" }).replace("\n", "\r\n"), "t")
  assert.equal(r.journal.length, 1)
})

test("result.json: done, failed, needs_input, чужая попытка и битый файл", () => {
  const t = running()
  const done = resultEvent(JSON.stringify({ id: "T7", attempt: 1, status: "done", summary: "ok", changed_files: ["x"] }), t)
  assert.ok(done)
  const r = applyEvent(t, done!, "t")
  assert.equal(r.task.status, "review")
  assert.equal(r.task.attempts[0].outcome, "complete")

  const failed = applyEvent(t, resultEvent(JSON.stringify({ id: "T7", attempt: 1, status: "failed", summary: "тесты падают" }), t)!, "t")
  assert.equal(failed.task.status, "review")
  assert.equal(failed.task.attempts[0].outcome, "failed")
  assert.equal(failed.journal[0].kind, "agent_failed")

  const q = applyEvent(t, resultEvent(JSON.stringify({ id: "T7", attempt: 1, status: "needs_input", summary: "", open_questions: ["какой формат даты?"] }), t)!, "t")
  assert.equal(q.task.status, "waiting")
  assert.equal(q.task.waiting, "какой формат даты?")

  const stale = resultEvent(JSON.stringify({ id: "T7", attempt: 0, status: "done" }), t)!
  assert.equal(applyEvent(t, stale, "t").task.status, "running")
  assert.equal(resultEvent(JSON.stringify({ id: "T8", attempt: 1, status: "done" }), t), null)
  assert.equal(resultEvent("{", t), null)
  assert.equal(resultEvent(JSON.stringify({ id: "T7", attempt: 1, status: "maybe" }), t), null)
})
