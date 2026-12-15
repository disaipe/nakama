// Тесты src/nav-history.ts: node --test tests/nav-history.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { NavHistory } from "../src/nav-history.ts"

const R = "/n"
const r = (path: string) => `${R}/${path}`
const list = (h: NavHistory, g = 0) => h.snapshot(g).entries.map((e) => e.resource.slice(R.length + 1))

test("visit: записи по порядку, повтор текущей не добавляется", () => {
  const h = new NavHistory()
  assert.equal(h.canBack(0), false)
  assert.ok(h.visit(0, r("A.md")))
  assert.equal(h.visit(0, r("A.md")), false)
  h.visit(0, r("B.md"))
  h.visit(0, r("C.md"))
  assert.deepEqual(list(h), ["A.md", "B.md", "C.md"])
  assert.equal(h.snapshot(0).index, 2)
  assert.equal(h.canBack(0), true)
  assert.equal(h.canForward(0), false)
})

test("back / forward: по записям, на краях null и индекс не меняется", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md", "C.md"]) h.visit(0, r(p))
  assert.equal(h.back(0)?.resource, r("B.md"))
  // Страница показала цель перехода: это не новая запись.
  assert.equal(h.visit(0, r("B.md")), false)
  assert.equal(h.back(0)?.resource, r("A.md"))
  assert.equal(h.canBack(0), false)
  assert.equal(h.back(0), null)
  assert.equal(h.snapshot(0).index, 0)
  assert.equal(h.forward(0)?.resource, r("B.md"))
  assert.equal(h.forward(0)?.resource, r("C.md"))
  assert.equal(h.forward(0), null)
  assert.equal(h.canForward(0), false)
  assert.deepEqual(list(h), ["A.md", "B.md", "C.md"])
})

test("переход в новое место отрезает «вперёд»", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md", "C.md"]) h.visit(0, r(p))
  h.back(0)
  h.back(0)
  h.visit(0, r("D.md"))
  assert.deepEqual(list(h), ["A.md", "D.md"])
  assert.equal(h.canForward(0), false)
})

test("группы независимы", () => {
  const h = new NavHistory()
  h.visit(0, r("A.md"))
  h.visit(0, r("B.md"))
  h.visit(1, r("X.md"))
  assert.equal(h.canBack(1), false)
  assert.equal(h.back(0)?.resource, r("A.md"))
  assert.equal(h.current(1)?.resource, r("X.md"))
  h.visit(1, r("Y.md"))
  assert.deepEqual(list(h, 0), ["A.md", "B.md"])
  assert.deepEqual(list(h, 1), ["X.md", "Y.md"])
})

test("rememberLine: у документа, с которого ушли (до и после записи о новом)", () => {
  const h = new NavHistory()
  h.visit(0, r("A.md"))
  h.visit(0, r("B.md"))
  // Уход с A записан уже после визита B: запись A рядом с текущей.
  h.rememberLine(0, r("A.md"), 40)
  h.rememberLine(0, r("B.md"), 7)
  assert.equal(h.back(0)?.line, 40)
  // Ушли назад с B: запись B после текущей.
  h.rememberLine(0, r("B.md"), 9)
  assert.equal(h.forward(0)?.line, 9)
  // Чужой ресурс ничего не меняет.
  h.rememberLine(0, r("Z.md"), 1)
  assert.deepEqual(h.snapshot(0).entries.map((e) => e.line), [40, 9])
})

test("retarget: файл и папка (с вложенными), соседняя папка с общим началом не задета", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "Папка/B.md", "Папка2/C.md", "Папка/sub/D.md"]) h.visit(0, r(p))
  h.visit(1, r("A.md"))
  h.retarget(r("A.md"), r("Z.md"))
  assert.deepEqual(list(h), ["Z.md", "Папка/B.md", "Папка2/C.md", "Папка/sub/D.md"])
  assert.deepEqual(list(h, 1), ["Z.md"])
  h.retarget(r("Папка"), r("Новая"))
  assert.deepEqual(list(h), ["Z.md", "Новая/B.md", "Папка2/C.md", "Новая/sub/D.md"])
  // Другой корень с тем же началом пути не задет.
  h.visit(0, "/n2/Z.md")
  h.retarget(r("Z.md"), r("Y.md"))
  assert.deepEqual(h.snapshot(0).entries.map((e) => e.resource).slice(-1), ["/n2/Z.md"])
})

test("retarget в имя соседней записи: подряд одинаковые склеиваются", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md", "C.md"]) h.visit(0, r(p))
  h.retarget(r("B.md"), r("A.md"))
  assert.deepEqual(list(h), ["A.md", "C.md"])
  assert.equal(h.snapshot(0).index, 1)
})

test("back / forward пропускают и выбрасывают записи удалённых файлов", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md", "C.md", "D.md", "E.md"]) h.visit(0, r(p))
  h.back(0)
  h.back(0)
  h.back(0) // текущая B
  const gone = new Set([r("A.md"), r("C.md"), r("D.md")])
  const exists = (x: string) => !gone.has(x)
  assert.equal(h.canBack(0, exists), false)
  assert.equal(h.canForward(0, exists), true)
  assert.equal(h.back(0, exists), null)
  assert.deepEqual(list(h), ["B.md", "C.md", "D.md", "E.md"])
  assert.equal(h.forward(0, exists)?.resource, r("E.md"))
  assert.deepEqual(list(h), ["B.md", "E.md"])
  assert.equal(h.snapshot(0).index, 1)
})

test("удалённая запись между двумя одинаковыми: они склеиваются", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md", "A.md", "C.md"]) h.visit(0, r(p))
  const exists = (x: string) => x !== r("B.md")
  assert.equal(h.back(0, exists)?.resource, r("A.md"))
  assert.equal(h.back(0, exists), null)
  assert.deepEqual(list(h), ["A.md", "C.md"])
  assert.equal(h.snapshot(0).index, 0)
})

test("drop: папка и корень; текущая выброшена: текущей становится предыдущая", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "Папка/B.md", "C.md", "Папка/D.md"]) h.visit(0, r(p))
  h.back(0) // текущая C
  h.drop((x) => x.startsWith(r("Папка/")))
  assert.deepEqual(list(h), ["A.md", "C.md"])
  assert.equal(h.current(0)?.resource, r("C.md"))
  h.drop((x) => x === r("C.md"))
  assert.equal(h.current(0)?.resource, r("A.md"))
  h.drop((x) => x.startsWith(`${R}/`))
  assert.deepEqual(h.snapshot(0), { entries: [], index: -1 })
  assert.ok(h.visit(0, r("N.md")))
  assert.deepEqual(list(h), ["N.md"])
})

test("drop первой текущей: индекс -1, вперёд доступно", () => {
  const h = new NavHistory()
  for (const p of ["A.md", "B.md"]) h.visit(0, r(p))
  h.back(0)
  h.drop((x) => x === r("A.md"))
  assert.equal(h.snapshot(0).index, -1)
  assert.equal(h.canBack(0), false)
  assert.equal(h.forward(0)?.resource, r("B.md"))
})

test("предел длины: старые записи уходят", () => {
  const h = new NavHistory(3)
  for (const p of ["1.md", "2.md", "3.md", "4.md", "5.md"]) h.visit(0, r(p))
  assert.deepEqual(list(h), ["3.md", "4.md", "5.md"])
  assert.equal(h.snapshot(0).index, 2)
  assert.equal(new NavHistory().limit, 100)
})

test("подписчики узнают об изменениях", () => {
  const h = new NavHistory()
  let n = 0
  h.subscribe(() => n++)
  h.visit(0, r("A.md"))
  h.visit(0, r("A.md"))
  assert.equal(n, 1)
  h.visit(0, r("B.md"))
  h.back(0)
  h.back(0)
  assert.equal(n, 3)
})
