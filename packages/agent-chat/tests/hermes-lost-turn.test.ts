import assert from "node:assert/strict"
import { test } from "node:test"

import { addUserInput, type UserItem } from "../src/chat-model.ts"
import { applyEvent, applySnapshot, emptyChat, lostTurns, settleInput } from "../src/hermes/model.ts"

/**
 * Ход, потерянный при перезапуске Hermes (`pending` со статусом `unknown`), и очередь за ним.
 * Строки как у живого gateway после аварийной перезагрузки (`PendingAdmission`, `session.resume`).
 */
const lostRow = {
  admission_id: "8c2e",
  input_id: "in-1",
  text: "Давай поднимем embeddings и сделаем замер",
  status: "unknown",
  outcome: null,
  execution_generation: 41,
  detached_hold: null,
}
const queuedRow = { admission_id: "55d2", input_id: "in-2", text: "замер прерван - пк завис", status: "queued", execution_generation: null }
const history = () => [{ kind: "user" as const, id: "r1", text: lostRow.text, inputId: "in-1" }]

test("снимок с потерянным ходом: ход виден, очередь за ним пузырём «в очереди»", () => {
  const s = applySnapshot({ ...emptyChat(), items: history() }, { running: false, pending: [lostRow, queuedRow] })
  const lost = lostTurns(s)
  assert.equal(lost.length, 1)
  assert.equal(lost[0].admissionId, "8c2e")
  assert.equal(lost[0].generation, 41)
  assert.equal(lost[0].hold, undefined)
  const users = s.items.filter((i): i is UserItem => i.kind === "user")
  assert.equal(users.length, 2, "прерванный ход из истории не повторяется")
  assert.deepEqual(
    { text: users[1].text, queued: users[1].queued, admissionId: users[1].admissionId },
    { text: "замер прерван - пк завис", queued: true, admissionId: "55d2" },
  )
  // Повторный снимок не дублирует пузырь.
  const again = applySnapshot(s, { running: false, pending: [lostRow, queuedRow] })
  assert.equal(again.items.filter((i) => i.kind === "user").length, 2)
})

test("сообщение в остановленную сессию: «в очереди», хотя хода нет", () => {
  let s = applySnapshot({ ...emptyChat(), items: history() }, { running: false, pending: [lostRow] })
  s = addUserInput(s, "замер прерван - пк завис", "in-2")
  s = settleInput(s, "in-2", { admissionId: "55d2", queued: true })
  const u = s.items.at(-1) as UserItem
  assert.equal(u.queued, true)
  // Без потерянного хода и без хода: как раньше, не «в очереди».
  let plain = addUserInput(emptyChat(), "x", "in-3")
  plain = settleInput(plain, "in-3", { admissionId: "a3", queued: true })
  assert.equal((plain.items.at(-1) as UserItem).queued, false)
})

test("ход отброшен: событие очереди снимает его, очередь идёт", () => {
  let s = applySnapshot({ ...emptyChat(), items: history() }, { running: false, pending: [lostRow, queuedRow] })
  s = applyEvent(s, { type: "session.info", session_id: "s1", payload: { running: true, pending: [{ ...queuedRow, status: "started" }] } })
  assert.equal(lostTurns(s).length, 0)
  s = applyEvent(s, { type: "message.start", session_id: "s1", admission_id: "55d2", payload: {} })
  const u = s.items.filter((i): i is UserItem => i.kind === "user").at(-1)!
  assert.equal(u.queued, false)
  assert.equal(s.items.filter((i) => i.kind === "user").length, 2)
})

test("задача потерянного хода, возможно, ещё идёт: окно проверки по часам окна", () => {
  const before = Date.now()
  const held = { ...lostRow, detached_hold: { first_detected_at: 1000, check_deadline_at: 1060, remaining_s: 42 } }
  const [p] = lostTurns(applySnapshot(emptyChat(), { running: false, pending: [held] }))
  assert.ok(p.hold)
  assert.ok(p.hold.deadline >= before + 42_000 && p.hold.deadline <= Date.now() + 42_000)
  assert.equal(p.hold.duration, 60_000)
})
