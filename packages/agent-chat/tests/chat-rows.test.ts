import assert from "node:assert/strict"
import test from "node:test"

import { anchoredOffset, estimateRow, foldSteps, rowIndexOf, rowKey } from "../src/chat-rows.ts"

const run = (id: string, n: number) => ({
  first: { id },
  entries: Array.from({ length: n }, (_, i) => ({ entry: {} as never, key: `${id}:${i}` })),
})

test("строки чата: ключ это id сообщения, у группы первого уведомления", () => {
  assert.equal(rowKey({ id: "a1" }), "a1")
  assert.equal(rowKey(run("m1", 2)), "m1")
})

test("строки чата: номер строки по id сообщения", () => {
  const rows = [{ id: "u1" }, run("m1", 2), { id: "a1" }]
  assert.equal(rowIndexOf(rows, "a1"), 2)
  assert.equal(rowIndexOf(rows, "m1"), 1)
  assert.equal(rowIndexOf(rows, "x"), -1)
})

test("строки чата: подряд идущие реплики хода одной строкой, ключ и номер по любой из них", () => {
  const rows = [{ id: "u1" }, { id: "s1" }, { id: "s2" }, run("m1", 1), { id: "s3" }, { id: "f1" }]
  const folded = foldSteps(rows, new Set(["s1", "s2", "s3"]))
  assert.equal(folded.length, 5)
  assert.deepEqual(folded[1], { steps: [{ id: "s1" }, { id: "s2" }], first: { id: "s1" } })
  assert.deepEqual(folded[3], { steps: [{ id: "s3" }], first: { id: "s3" } })
  assert.equal(rowKey(folded[1]!), "s1")
  assert.equal(rowIndexOf(folded, "s2"), 1)
  assert.equal(rowIndexOf(folded, "f1"), 4)
  assert.equal(estimateRow(folded[1] as never), 41)
  assert.equal(foldSteps(rows, new Set()), rows)
})

test("строки чата: якорь после догрузки ранних сообщений", () => {
  // Было: строка b вверху экрана на 10 px ниже прокрутки; сверху добавились x, y.
  assert.equal(anchoredOffset(["x", "y", "a", "b"], [0, 100, 250, 400], { key: "b", delta: 10 }), 390)
  assert.equal(anchoredOffset(["a"], [0], { key: "b", delta: 10 }), null)
  assert.equal(anchoredOffset(["b"], [5], { key: "b", delta: 10 }), 0)
})

test("строки чата: расчётная высота: карточка одной строкой, текст по числу строк", () => {
  assert.equal(estimateRow({ id: "t", kind: "tool" }), 41)
  assert.equal(estimateRow(run("m", 3) as never), 41)
  assert.equal(estimateRow({ id: "a", kind: "assistant", text: "коротко" }), 58)
  assert.equal(estimateRow({ id: "a", kind: "assistant", text: "x".repeat(180) + "\n\nдва" }), 36 + 4 * 22)
  assert.equal(estimateRow({ id: "a", kind: "assistant", text: "x\n".repeat(1000) }), 4000)
})
