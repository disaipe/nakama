import assert from "node:assert/strict"
import { test } from "node:test"

import { GraphLayout, type GraphCommit, type GraphRow } from "../src/graph.ts"

const c = (oid: string, ...parents: string[]): GraphCommit => ({ oid, parents })

/** Строка графа кратко: «узел@дорожка ↑верх ↓низ |насквозь». */
const brief = (r: GraphRow) =>
  [
    `@${r.col}`,
    r.up.length ? `↑${r.up.map((s) => s.x).join(",")}` : "",
    r.down.length ? `↓${r.down.map((s) => s.x).join(",")}` : "",
    r.through.length ? `|${r.through.map((s) => s.x).join(",")}` : "",
  ]
    .filter(Boolean)
    .join(" ")

/** Концы отрезков соседних строк совпадают: что ушло вниз, пришло сверху или прошло насквозь. */
function assertConnected(rows: readonly GraphRow[]) {
  for (let i = 0; i + 1 < rows.length; i++) {
    const below = rows[i].down.map((s) => s.x).concat(rows[i].through.map((s) => s.x)).sort()
    const above = rows[i + 1].up.map((s) => s.x).concat(rows[i + 1].through.map((s) => s.x)).sort()
    assert.deepEqual([...new Set(below)], [...new Set(above)], `rows ${i} → ${i + 1}`)
  }
}

test("линейная история — одна дорожка", () => {
  const rows = new GraphLayout().push([c("c", "b"), c("b", "a"), c("a")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0", "@0 ↑0 ↓0", "@0 ↑0"])
  assert.deepEqual(rows.map((r) => r.width), [1, 1, 1])
  assertConnected(rows)
})

test("ветка и слияние: merge → две линии, сходятся в общем предке", () => {
  //   m
  //   |\
  //   x y
  //   |/
  //   a
  const rows = new GraphLayout().push([c("m", "x", "y"), c("x", "a"), c("y", "a"), c("a")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0,1", "@0 ↑0 ↓0 |1", "@1 ↑1 ↓1 |0", "@0 ↑0,1"])
  assert.equal(rows[0].color, rows[1].color, "первый родитель продолжает цвет")
  assert.notEqual(rows[2].color, rows[0].color, "ветка слияния — свой цвет")
  assertConnected(rows)
})

test("две верхушки веток и общий родитель", () => {
  const rows = new GraphLayout().push([c("f", "a"), c("m", "a"), c("a")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0", "@1 ↓1 |0", "@0 ↑0,1"])
  assert.equal(rows[2].width, 2)
  assertConnected(rows)
})

test("освободившаяся дорожка занимается снова, справа пустые не держатся", () => {
  const rows = new GraphLayout().push([c("m", "x", "y"), c("y", "a"), c("x", "a"), c("a", "r"), c("t", "r"), c("r")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0,1", "@1 ↑1 ↓1 |0", "@0 ↑0 ↓0 |1", "@0 ↑0,1 ↓0", "@1 ↓1 |0", "@0 ↑0,1"])
  assert.deepEqual(rows.map((r) => r.width), [2, 2, 2, 2, 2, 2])
  assertConnected(rows)
})

test("octopus-слияние и несколько корней", () => {
  const rows = new GraphLayout().push([c("o", "a", "b", "d"), c("a"), c("b"), c("d")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0,1,2", "@0 ↑0 |1,2", "@1 ↑1 |2", "@2 ↑2"])
  assertConnected(rows)
})

test("слияние в уже ждущую дорожку", () => {
  // Второй родитель слияния уже ждёт другая ветка — новая дорожка не нужна.
  const rows = new GraphLayout().push([c("f", "b"), c("m", "a", "b"), c("a", "b"), c("b")]).rows
  assert.deepEqual(rows.map(brief), ["@0 ↓0", "@1 ↓1,0 |0", "@1 ↑1 ↓1 |0", "@0 ↑0,1"])
  assertConnected(rows)
})

test("подгрузка порциями даёт ту же раскладку", () => {
  const commits = [c("m", "x", "y"), c("y", "a"), c("x", "a"), c("a", "r"), c("t", "r"), c("r")]
  const whole = new GraphLayout().push(commits).rows
  const parts = new GraphLayout().push(commits.slice(0, 2)).push(commits.slice(2, 5)).push(commits.slice(5)).rows
  assert.deepEqual(parts, whole)
})
