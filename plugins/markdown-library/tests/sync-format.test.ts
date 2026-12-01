import assert from "node:assert/strict"
import { test } from "node:test"

import { formatSize, MB, settingsForm, settingsPatch } from "../src/sync-format.ts"

const current = { maxFileSize: 100 * MB, historyDays: 30 }

test("settingsPatch: только изменённые поля, МБ → байты", () => {
  assert.deepEqual(settingsPatch(current, { maxMb: "100", days: "30" }), {})
  assert.deepEqual(settingsPatch(current, { maxMb: "2,5", days: "30" }), { maxFileSize: Math.round(2.5 * MB) })
  assert.deepEqual(settingsPatch(current, { maxMb: "100", days: "0" }), { historyDays: 0 })
})

test("settingsPatch: неверные значения дают null", () => {
  for (const form of [
    { maxMb: "0", days: "30" },
    { maxMb: "-1", days: "30" },
    { maxMb: "abc", days: "30" },
    { maxMb: "10", days: "-1" },
    { maxMb: "10", days: "1.5" },
  ]) {
    assert.equal(settingsPatch(current, form), null, JSON.stringify(form))
  }
})

test("settingsForm и formatSize", () => {
  assert.deepEqual(settingsForm(current), { maxMb: "100", days: "30" })
  assert.deepEqual(settingsForm({ maxFileSize: 1536 * 1024, historyDays: 7 }), { maxMb: "1.5", days: "7" })
  assert.equal(formatSize("en", 512), "512 B")
  assert.equal(formatSize("en", 150 * MB), "150 MB")
})
