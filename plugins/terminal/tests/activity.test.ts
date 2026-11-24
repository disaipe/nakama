import { test } from "node:test"
import assert from "node:assert/strict"

import { formatDuration, parseShellMark } from "../src/activity.ts"

const u = { h: "ч", m: "мин", s: "с" }

test("formatDuration", () => {
  assert.equal(formatDuration(0, u), "0 с")
  assert.equal(formatDuration(4600, u), "5 с")
  assert.equal(formatDuration(60_000, u), "1 мин")
  assert.equal(formatDuration(80_000, u), "1 мин 20 с")
  assert.equal(formatDuration(7_380_000, u), "2 ч 3 мин")
  assert.equal(formatDuration(7_200_000, u), "2 ч")
  assert.equal(formatDuration(-5, u), "0 с")
})

test("parseShellMark", () => {
  assert.deepEqual(parseShellMark(133, "C"), { kind: "start" })
  assert.deepEqual(parseShellMark(133, "D;0"), { kind: "end", code: 0 })
  assert.deepEqual(parseShellMark(133, "D;130"), { kind: "end", code: 130 })
  assert.deepEqual(parseShellMark(133, "D"), { kind: "end", code: null })
  assert.deepEqual(parseShellMark(133, "D;x"), { kind: "end", code: null })
  assert.equal(parseShellMark(133, "A"), null)
  assert.deepEqual(parseShellMark(633, "E;make\\x3b ls \\\\n;abc"), { kind: "command", command: "make; ls \\n" })
  assert.equal(parseShellMark(133, "E;make"), null)
})
