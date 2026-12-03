import { test } from "node:test"
import assert from "node:assert/strict"

import { branchThrough, turnAnswers, findUserRow, nextQuestion, questionOf, rowIdOf, userOrdinal } from "../src/message-actions.ts"
import type { Item } from "@nakama/agent-chat/chat-model.ts"

const u = (id: string, text: string, extra: Partial<Extract<Item, { kind: "user" }>> = {}): Item => ({ kind: "user", id, text, ...extra })
const a = (id: string, text = "ok"): Item => ({ kind: "assistant", id, text, streaming: false })

// Снимок как у настоящего Hermes: у инструментов тоже есть row_id, у пересказа сжатия маркер.
const rows = [
  { role: "user", content: "first", row_id: 10 },
  { role: "assistant", content: "a1", row_id: 11 },
  { role: "tool", content: "t", row_id: 12 },
  { role: "assistant", content: "a1b", row_id: 13 },
  { role: "user", content: "second", row_id: 14 },
  { role: "assistant", content: "a2", row_id: 15 },
]

test("rowIdOf: только id из истории", () => {
  assert.equal(rowIdOf("r14"), 14)
  assert.equal(rowIdOf("l-3"), null)
  assert.equal(rowIdOf("r"), null)
})

test("userOrdinal и соседние вопросы не считают ждущие и проваленные", () => {
  const items = [u("r10", "first"), a("r13"), u("r14", "second"), a("l1"), u("l2", "later", { queued: true }), u("l3", "bad", { failed: "x" })]
  assert.equal(userOrdinal(items, 0), 2)
  assert.equal(userOrdinal(items, 2), 1)
  assert.equal(userOrdinal(items, 1), null)
  assert.equal(userOrdinal(items, 4), null)
  assert.equal(questionOf(items, 3), 2)
  assert.equal(questionOf(items, 0), -1)
  assert.equal(nextQuestion(items, 1), 2)
  assert.equal(nextQuestion(items, 3), -1)
})

test("findUserRow: по номеру из истории, иначе по порядку с проверкой текста", () => {
  assert.equal(findUserRow(rows, [u("r10", "first"), a("r11")], 0)?.row_id, 10)
  assert.equal(findUserRow(rows, [u("r99", "first")], 0), null)
  // Только что отправленное: номера нет, ход последний.
  assert.equal(findUserRow(rows, [u("r10", "first"), a("r13"), u("l1", "second"), a("l2")], 2)?.row_id, 14)
  // Текст не совпал: история изменилась, не трогать чужой ход.
  assert.equal(findUserRow(rows, [u("l1", "other")], 0), null)
  // Навык: в окне вызов, в снимке развёрнутый текст.
  const skill = [{ role: "user", content: '[IMPORTANT: The user has invoked the "plan" skill, …]', row_id: 20 }]
  assert.equal(findUserRow(skill, [u("l1", "/plan")], 0)?.row_id, 20)
})

test("branchThrough: свой номер, конец хода или весь разговор", () => {
  assert.equal(branchThrough(rows, [u("r10", "first"), a("r11")], 1), 11)
  assert.equal(branchThrough(rows, [u("r10", "first"), a("r77")], 1), undefined)
  // Только что пришедший ответ первого хода: до строки перед вторым вопросом (с инструментами).
  assert.equal(branchThrough(rows, [u("r10", "first"), a("l1"), u("l2", "second"), a("l3")], 1), 13)
  // После ответа вопросов нет: весь разговор.
  assert.equal(branchThrough(rows, [u("l2", "second"), a("l3")], 1), null)
})

test("turnAnswers: последний готовый ответ каждого хода", () => {
  const tool: Item = { kind: "tool", id: "t1", name: "x", context: "", state: "done" }
  const items = [u("r10", "first"), a("r11"), tool, a("r13"), u("r14", "second"), a("r15"), { ...a("l1"), streaming: true } as Item]
  assert.deepEqual([...turnAnswers(items)], ["r13"])
  assert.deepEqual([...turnAnswers(items.slice(0, 6))], ["r13", "r15"])
})
