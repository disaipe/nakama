import assert from "node:assert/strict"
import { test } from "node:test"

import { fullTimeStamp, timeFormatOf, timeStamp } from "../src/time-stamp.ts"

const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).getTime() / 1000
const now = at(2026, 12, 2, 18, 30)

test("время сообщения: сегодня только часы, в этом году с датой, раньше с годом", () => {
  assert.equal(timeStamp(at(2026, 12, 2, 9, 5), now, "ru"), "09:05")
  const thisYear = timeStamp(at(2026, 11, 28, 14, 7), now, "ru")
  assert.match(thisYear, /28/)
  assert.match(thisYear, /14:07/)
  assert.doesNotMatch(thisYear, /2026/)
  const lastYear = timeStamp(at(2025, 12, 31, 23, 59), now, "ru")
  assert.match(lastYear, /2025/)
  assert.match(lastYear, /23:59/)
})

test("время сообщения: 12-часовой формат с AM/PM, 24-часовой без них", () => {
  assert.match(timeStamp(at(2026, 12, 2, 14, 5), now, "en", "12h"), /^2:05\sPM$/)
  assert.equal(timeStamp(at(2026, 12, 2, 14, 5), now, "en", "24h"), "14:05")
  assert.match(timeStamp(at(2026, 11, 28, 0, 7), now, "ru", "12h"), /12:07\s(AM|ДП)/i)
  assert.match(fullTimeStamp(at(2026, 12, 2, 14, 5), "en", "12h"), /2:05:00\sPM/)
  assert.match(fullTimeStamp(at(2026, 12, 2, 14, 5), "ru"), /14:05:00/)
})

test("время сообщения: настройка формата, неизвестное значение: 24 часа", () => {
  assert.equal(timeFormatOf("12h"), "12h")
  assert.equal(timeFormatOf("24h"), "24h")
  assert.equal(timeFormatOf(undefined), "24h")
  assert.equal(timeFormatOf("auto"), "24h")
})

test("время сообщения: без времени пустая строка", () => {
  assert.equal(timeStamp(undefined, now, "ru"), "")
  assert.equal(timeStamp(0, now, "en"), "")
  assert.equal(fullTimeStamp(undefined, "ru"), "")
  assert.match(fullTimeStamp(at(2026, 12, 2, 9, 5), "ru"), /2026/)
})
