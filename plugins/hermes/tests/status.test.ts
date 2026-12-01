import assert from "node:assert/strict"
import { test } from "node:test"

import { addWork, countWork, isUnread, keepSubscribed, MARKS_LIMIT, nextMarks, parseRoster, sameRoster, sessionStatus } from "../src/status.ts"

test("состояние: вопрос громче работы, работа громче нового ответа", () => {
  assert.equal(sessionStatus({ waiting: true, running: true, unread: true }), "waiting")
  assert.equal(sessionStatus({ waiting: false, running: true, unread: true }), "working")
  assert.equal(sessionStatus({ waiting: false, running: true, background: true, unread: true }), "working")
  assert.equal(sessionStatus({ waiting: false, running: false, background: true, unread: true }), "background")
  assert.equal(sessionStatus({ waiting: false, running: false, unread: true }), "unread")
  assert.equal(sessionStatus({ waiting: false, running: false, unread: false }), "idle")
})

test("подписка без вкладки: держится, пока в сессии работа или вопрос", () => {
  const idle = { loading: false, running: false, waiting: false, background: false }
  assert.equal(keepSubscribed(idle), false)
  assert.equal(keepSubscribed({ ...idle, running: true }), true, "ход идёт: вопрос ещё может прийти")
  assert.equal(keepSubscribed({ ...idle, waiting: true }), true, "вопрос ждёт ответа")
  assert.equal(keepSubscribed({ ...idle, background: true }), true, "субагенты после хода")
  assert.equal(keepSubscribed({ ...idle, loading: true }), true, "снимок ещё грузится")
})

test("отметки: новая сессия прочитана, видимая прочитывается, остальные копят новое", () => {
  const first = nextMarks({}, [{ id: "a", lastActive: 10 }, { id: "b", lastActive: 20 }], () => false)
  assert.deepEqual(first, { a: 10, b: 20 })
  // Ничего не изменилось: null (настройки не переписываются).
  assert.equal(nextMarks(first!, [{ id: "a", lastActive: 10 }], () => false), null)
  // В «a» пришёл ответ, пользователь смотрит «b».
  const rows = [{ id: "a", lastActive: 15 }, { id: "b", lastActive: 25 }]
  const next = nextMarks(first!, rows, (id) => id === "b")!
  assert.deepEqual(next, { a: 10, b: 25 })
  assert.ok(isUnread(next, "a", 15))
  assert.ok(!isUnread(next, "b", 25))
  assert.ok(!isUnread(next, "zz", 99), "без отметки не новое")
})

test("отметки сверх предела: сессии из списка и самые свежие остаются", () => {
  const marks = Object.fromEntries(Array.from({ length: MARKS_LIMIT }, (_, i) => [`old${i}`, i]))
  const next = nextMarks(marks, [{ id: "new", lastActive: 1 }], () => false)!
  assert.equal(Object.keys(next).length, MARKS_LIMIT)
  assert.equal(next.new, 1)
  assert.equal(next.old0, undefined, "самая старая забыта")
  assert.equal(next[`old${MARKS_LIMIT - 1}`], MARKS_LIMIT - 1)
})

test("subagent.roster: счётчики по сессиям, пустые и кривые записи отброшены", () => {
  const r = parseRoster({ sessions: [{ session_id: "a", subagents: 2, background: 0 }, { session_id: "b", subagents: 0, background: 1 }, { session_id: "c", subagents: 0, background: 0 }, { subagents: 1 }, null] })
  assert.deepEqual([...r], [["a", { subagents: 2, background: 0 }], ["b", { subagents: 0, background: 1 }]])
  assert.equal(parseRoster(null).size, 0)
  assert.ok(sameRoster(r, parseRoster({ sessions: [{ session_id: "b", subagents: 0, background: 1 }, { session_id: "a", subagents: 2, background: 0 }] })))
  assert.ok(!sameRoster(r, parseRoster({ sessions: [{ session_id: "a", subagents: 1, background: 0 }, { session_id: "b", subagents: 0, background: 1 }] })))
})

test("отметка пространства: в работе ход и фоновая работа, отдельно ждут ответа; новое и покой не в счёт", () => {
  assert.deepEqual(countWork(["working", "background", "waiting", "unread", "idle", "working"]), { working: 3, waiting: 1 })
  assert.deepEqual(countWork([]), { working: 0, waiting: 0 })
  assert.deepEqual(addWork({ working: 1, waiting: 2 }, { working: 3, waiting: 0 }), { working: 4, waiting: 2 })
})
