import { test } from "node:test"
import assert from "node:assert/strict"

import { controlsFor, stashTitle } from "../src/sequence.ts"

test("controlsFor: продолжить — без конфликтов, пропустить — не у merge", () => {
  assert.deepEqual(controlsFor("merge", 1), { continue: false, skip: false, abort: true })
  assert.deepEqual(controlsFor("merge", 0), { continue: true, skip: false, abort: true })
  assert.deepEqual(controlsFor("rebase", 0), { continue: true, skip: true, abort: true })
  assert.deepEqual(controlsFor("bisect", 0), { continue: false, skip: false, abort: false })
  assert.deepEqual(controlsFor(null, 0), { continue: false, skip: false, abort: false })
})

test("stashTitle: без служебного «On ветка:»", () => {
  assert.equal(stashTitle("On main: работа: черновик"), "работа: черновик")
  assert.equal(stashTitle("WIP on main: abc1234 msg"), "WIP on main: abc1234 msg")
})
