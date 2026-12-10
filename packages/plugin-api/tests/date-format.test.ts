import assert from "node:assert/strict"
import { test } from "node:test"

import { formatDateTime, type DateTimePrefs } from "../src/date-format.ts"

const at = (y: number, m: number, d: number, h: number, min: number, s = 0) => new Date(y, m - 1, d, h, min, s).getTime()
const now = at(2026, 12, 10, 18, 30)
const p = (time: DateTimePrefs["time"], date: DateTimePrefs["date"]): DateTimePrefs => ({ time, date })
const sp = (s: string) => s.replace(/[\u202f\u00a0]/g, " ")

test("дата и время: 24 часа по умолчанию, даже в английском", () => {
  const v = sp(formatDateTime(at(2026, 12, 10, 10, 26), "datetime", "en"))
  assert.equal(v, "Dec 10, 2026, 10:26")
  assert.equal(sp(formatDateTime(at(2026, 12, 10, 22, 5), "datetime", "ru")), "10 дек. 2026 г., 22:05")
})

test("дата и время: 12 часов с AM/PM", () => {
  assert.equal(sp(formatDateTime(at(2026, 12, 10, 14, 5), "time", "en", p("12h", "locale"))), "2:05 PM")
  assert.equal(sp(formatDateTime(at(2026, 12, 10, 14, 5), "datetime", "en", p("12h", "locale"))), "Dec 10, 2026, 2:05 PM")
})

test("дата и время: числовой вид и ISO", () => {
  assert.equal(sp(formatDateTime(at(2026, 12, 10, 9, 5), "datetime", "ru", p("24h", "numeric"))), "10.12.2026, 09:05")
  assert.equal(formatDateTime(at(2026, 12, 10, 9, 5), "datetime", "en", p("24h", "iso")), "2026-12-10 09:05")
  assert.equal(formatDateTime(at(2026, 3, 1, 9, 5), "date", "ru", p("24h", "iso")), "2026-03-01")
  assert.equal(formatDateTime(at(2026, 3, 1, 9, 5, 7), "full", "ru", p("24h", "iso")), "2026-03-01 09:05:07")
})

test("дата и время: compact и day: сегодня только время, в этом году без года", () => {
  assert.equal(formatDateTime(at(2026, 12, 10, 9, 5), "compact", "ru", undefined, now), "09:05")
  const thisYear = sp(formatDateTime(at(2026, 11, 28, 14, 7), "compact", "ru", undefined, now))
  assert.equal(thisYear, "28 нояб., 14:07")
  assert.match(sp(formatDateTime(at(2025, 12, 31, 23, 59), "compact", "ru", undefined, now)), /2025.*23:59/)
  assert.equal(sp(formatDateTime(at(2026, 11, 28, 14, 7), "day", "ru", undefined, now)), "28 нояб.")
  assert.match(formatDateTime(at(2025, 11, 28, 14, 7), "day", "ru", undefined, now), /2025/)
  assert.equal(sp(formatDateTime(at(2026, 11, 28, 14, 7), "day", "ru", p("24h", "numeric"), now)), "28.11")
})

test("дата и время: полная подпись с днём недели и секундами", () => {
  const v = sp(formatDateTime(at(2026, 12, 10, 14, 5), "full", "en", p("12h", "locale")))
  assert.match(v, /Thursday/)
  assert.match(v, /December/)
  assert.match(v, /2:05:00 PM/)
  assert.match(sp(formatDateTime(at(2026, 12, 10, 14, 5), "full", "ru")), /четверг.*14:05:00/)
})

test("дата и время: неверная дата: пустая строка", () => {
  assert.equal(formatDateTime(Number.NaN, "datetime", "ru"), "")
  assert.equal(formatDateTime(new Date("x"), "compact", "en"), "")
})
