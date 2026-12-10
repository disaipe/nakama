import assert from "node:assert/strict"
import { test } from "node:test"

import { autoAll, autoWidth, columnsOf, COLUMN_MAX, COLUMN_MIN, COLUMNS_DEFAULT, dragWidth, setWidth, toggleHidden } from "../src/history-columns.ts"

test("колонки истории: сохранённое значение разбирается, неверное отбрасывается", () => {
  assert.equal(columnsOf(undefined), COLUMNS_DEFAULT)
  assert.equal(columnsOf("x"), COLUMNS_DEFAULT)
  assert.deepEqual(columnsOf({ widths: { author: 90, date: "w", bad: 10, hash: 5000 }, hidden: ["date", "message", "date"] }), {
    widths: { author: 90, hash: COLUMN_MAX },
    hidden: ["date"],
  })
})

test("колонки истории: ширина вручную, возврат к автоширине, скрытие", () => {
  let s = setWidth(COLUMNS_DEFAULT, "author", 10)
  assert.deepEqual(s.widths, { author: COLUMN_MIN })
  s = setWidth(s, "date", 150.4)
  assert.deepEqual(s.widths, { author: COLUMN_MIN, date: 150 })
  s = setWidth(s, "author", null)
  assert.deepEqual(s.widths, { date: 150 })
  s = toggleHidden(s, "author")
  assert.deepEqual(s.hidden, ["author"])
  s = toggleHidden(s, "author")
  assert.deepEqual(s.hidden, [])
  assert.deepEqual(autoAll(s).widths, {})
  assert.deepEqual(COLUMNS_DEFAULT, { widths: {}, hidden: [] }, "умолчание не меняется")
})

test("колонки истории: ручка на левой границе: тянем влево: шире", () => {
  assert.equal(dragWidth(100, 500, 460), 140)
  assert.equal(dragWidth(100, 500, 600), COLUMN_MIN)
  assert.equal(dragWidth(100, 500, -1000), COLUMN_MAX)
})

test("колонки истории: автоширина по самому широкому тексту и заголовку, с пределом", () => {
  const measure = (t: string) => t.length * 7
  assert.equal(autoWidth(["ann", "alekseevamv", "ann"], "Author", measure), 11 * 7 + 2)
  assert.equal(autoWidth([], "Author", measure), 6 * 7 + 2)
  assert.equal(autoWidth(["x".repeat(100)], "Author", measure, 180), 182)
})
