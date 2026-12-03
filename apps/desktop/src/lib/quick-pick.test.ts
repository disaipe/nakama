import { test } from "node:test"
import assert from "node:assert/strict"

import { filterPick } from "./quick-pick.ts"

const items = [
  { id: "a", label: "npm run tauri dev", description: "~/Dev/nakama" },
  { id: "b", label: "bash", description: "~/Notes" },
  { id: "c", label: "Новый терминал: zsh" },
]

test("пустой запрос: все строки в порядке плагина", () => {
  assert.deepEqual(
    filterPick(items, "  ").map((x) => x.id),
    ["a", "b", "c"],
  )
})

test("все слова в названии или описании, без учёта регистра", () => {
  assert.deepEqual(
    filterPick(items, "DEV nakama").map((x) => x.id),
    ["a"],
  )
  assert.deepEqual(
    filterPick(items, "notes").map((x) => x.id),
    ["b"],
  )
  assert.deepEqual(
    filterPick(items, "терминал zsh").map((x) => x.id),
    ["c"],
  )
  assert.deepEqual(filterPick(items, "dev zsh"), [])
})
