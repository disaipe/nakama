import assert from "node:assert/strict"
import { test } from "node:test"

import { contextMeter, kilo } from "../src/context-meter.ts"

test("индикатор контекста: процент и пороги цвета 75% и 90% по видимому проценту", () => {
  assert.deepEqual(contextMeter(116_912, 1_000_000), { percent: 12, level: "normal" })
  assert.deepEqual(contextMeter(744_000, 1_000_000), { percent: 74, level: "normal" })
  // 74,6% видно как «75%», и цвет уже жёлтый.
  assert.deepEqual(contextMeter(746_000, 1_000_000), { percent: 75, level: "warning" })
  assert.deepEqual(contextMeter(895_000, 1_000_000), { percent: 90, level: "critical" })
  assert.deepEqual(contextMeter(1_200_000, 1_000_000), { percent: 100, level: "critical" })
  assert.deepEqual(contextMeter(0, 1_000_000), { percent: 0, level: "normal" })
  // Предел неизвестен: процента нет.
  assert.deepEqual(contextMeter(5000, null), { percent: null, level: "normal" })
})

test("число токенов кратко", () => {
  assert.equal(kilo(950), "950")
  assert.equal(kilo(12_400), "12k")
  assert.equal(kilo(1_000_000), "1M")
  assert.equal(kilo(1_500_000), "1.5M")
})
