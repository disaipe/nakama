import assert from "node:assert/strict"
import test from "node:test"

import { CHAT_MIN, PANE_DEFAULT, PANE_MIN, paneLimits, paneRatio, paneWidth } from "../src/file-pane.ts"

test("панель файла: половина области по умолчанию", () => {
  assert.equal(paneWidth(1200, PANE_DEFAULT), 600)
  assert.equal(paneWidth(1200, undefined), 600)
  assert.equal(paneWidth(1200, 7), 600)
  assert.equal(paneWidth(1200, 0.3), 360)
})

test("панель файла: чат и панель не уже своих пределов", () => {
  assert.equal(paneWidth(1200, 0.95), 1200 - CHAT_MIN)
  assert.equal(paneWidth(1200, 0.05), PANE_MIN)
  // Узкая область: панель не меньше PANE_MIN, уступает чат.
  assert.deepEqual(paneLimits(500), { min: PANE_MIN, max: PANE_MIN })
  assert.equal(paneWidth(500, 0.5), PANE_MIN)
})

test("панель файла: доля от ширины ручки", () => {
  assert.equal(paneRatio(1000, 400), 0.4)
  assert.equal(paneRatio(0, 400), PANE_DEFAULT)
  assert.equal(paneRatio(1000, 2000), 0.95)
  // Доля переживает смену ширины окна: та же половина.
  assert.equal(paneWidth(1600, paneRatio(1000, 500)), 800)
})
