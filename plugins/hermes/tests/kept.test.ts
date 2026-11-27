import assert from "node:assert/strict"
import { test } from "node:test"

import { KEPT_LIMIT, matchKept, nextKept, parseKept, sameKept, type KeptRow } from "../src/kept.ts"

const row = (id: string, lastActive: number, extra: Partial<KeptRow> = {}): KeptRow => ({ id, title: id, preview: "", messages: 3, lastActive, running: false, ...extra })

test("запомненные: сессия, пропавшая из обоих списков gateway, остаётся", () => {
  const prev = [row("a", 30, { running: true }), row("b", 20), row("c", 10)]
  const feed = [row("b", 20), row("c", 10)]
  const kept = nextKept([], prev, feed, feed, true)
  assert.deepEqual(kept, [row("a", 30)])
})

test("запомненные: вернувшаяся от gateway забывается, остальные держатся без prev", () => {
  const kept = [row("a", 30), row("x", 5)]
  assert.deepEqual(nextKept(kept, [], [row("a", 31)], [], true), [row("x", 5)])
})

test("запомненные: старше последней строки неполной страницы — ушла на следующую страницу, не запоминать", () => {
  const prev = [row("new", 50), row("old", 1)]
  const page = [row("p1", 40), row("p2", 10)]
  assert.deepEqual(
    nextKept([], prev, page, page, false).map((r) => r.id),
    ["new"],
  )
  // Страница последняя — сессия пропала на самом деле.
  assert.deepEqual(
    nextKept([], prev, page, page, true).map((r) => r.id),
    ["new", "old"],
  )
})

test("запомненные: пустые черновики не запоминаются, предел — новые", () => {
  assert.deepEqual(nextKept([], [row("e", 9, { messages: 0, title: "" })], [], [], true), [])
  const many = Array.from({ length: KEPT_LIMIT + 5 }, (_, i) => row(`s${i}`, i))
  const kept = nextKept([], many, [], [], true)
  assert.equal(kept.length, KEPT_LIMIT)
  assert.equal(kept[0].id, `s${KEPT_LIMIT + 4}`)
})

test("запомненные: поиск по названию, id и превью", () => {
  const kept = [row("local-1", 1, { title: "Merge ветки" }), row("local-2", 2, { title: "Другое", preview: "про merge" }), row("local-3", 3, { title: "Ещё" })]
  assert.deepEqual(
    matchKept(kept, " MERGE ").map((r) => r.id),
    ["local-1", "local-2"],
  )
  assert.equal(matchKept(kept, "").length, 3)
})

test("запомненные: сравнение и разбор настроек", () => {
  assert.ok(sameKept([row("a", 1)], [row("a", 1)]))
  assert.ok(!sameKept([row("a", 1)], [row("a", 2)]))
  assert.deepEqual(parseKept([row("a", 1), { id: 3 }, null, "x"]), [row("a", 1)])
  assert.deepEqual(parseKept({}), [])
})
