// Документ настроек ядра: перенос из localStorage, копия для отката, правка снаружи, битый файл.
import assert from "node:assert/strict"
import { test } from "node:test"

import { objectMirror, SettingsDoc, StateDoc, type Json } from "../src/settings-doc.ts"

/** localStorage в памяти. */
function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    dump: (k: string) => JSON.parse(m.get(k) ?? "null") as unknown,
  }
}

const KEY = "nakama.plugin-settings.git"

function setup(init: Json | null) {
  const storage = memoryStorage(init ? { [KEY]: JSON.stringify(init) } : {})
  const files: Json[] = []
  const doc = new SettingsDoc({ ...objectMirror(storage, KEY), writeFile: (d) => void files.push(d) })
  return { storage, files, doc }
}

test("перенос: файла нет, значения из localStorage уходят в файл один раз", () => {
  const { doc, files } = setup({ fetchPrune: false, tab: "history" })
  assert.equal(doc.get("fetchPrune", true), false)
  assert.equal(doc.load({ file: null }), "migrated")
  assert.deepEqual(files, [{ fetchPrune: false, tab: "history" }])
  // Повторный запуск: файл уже есть, перенос не повторяется, запись не нужна.
  const again = setup({ fetchPrune: false, tab: "history" })
  assert.equal(again.doc.load({ file: { fetchPrune: false, tab: "history" } }), "file")
  assert.deepEqual(again.files, [])
})

test("переносить нечего: файл не создаётся", () => {
  const { doc, files } = setup(null)
  assert.equal(doc.load({ file: null }), "empty")
  assert.deepEqual(files, [])
})

test("файл важнее копии (копию перезаписали), копия выравнивается по файлу", () => {
  const { doc, storage } = setup({ fetchPrune: true, tab: "changes" })
  let changes = 0
  doc.subscribe(() => changes++)
  assert.equal(doc.load({ file: { fetchPrune: false } }), "file")
  assert.equal(doc.get("fetchPrune", true), false)
  assert.equal(changes, 1)
  // Ключ, которого в файле нет, в копии остаётся (откат на прежнюю версию видит его).
  assert.deepEqual(storage.dump(KEY), { fetchPrune: false, tab: "changes" })
})

test("файл удалили после переноса: значения по умолчанию", () => {
  const { doc } = setup({ fetchPrune: false })
  assert.equal(doc.load({ file: null, migrated: true }), "file")
  assert.equal(doc.get("fetchPrune", true), true)
})

test("битый файл: не применяется и не перезаписывается, окно на копии", () => {
  const { doc, files } = setup({ fetchPrune: false })
  assert.equal(doc.load({ file: null, broken: true }), "broken")
  assert.equal(doc.get("fetchPrune", true), false)
  assert.deepEqual(files, [])
  // Первая правка пользователя пишет файл заново (прежний битый ядро кладёт в .bak).
  doc.set("fetchPrune", true)
  assert.deepEqual(files, [{ fetchPrune: true }])
})

test("правка: в файл и в копию; то же значение ничего не пишет", () => {
  const { doc, files, storage } = setup(null)
  doc.load({ file: { a: 1 } })
  doc.set("a", 2)
  doc.set("a", 2)
  assert.deepEqual(files, [{ a: 2 }])
  assert.deepEqual(storage.dump(KEY), { a: 2 })
})

test("правка до чтения файла важнее файла", () => {
  const { doc, files } = setup({ a: 1, b: 1 })
  doc.set("a", 5)
  assert.deepEqual(files, [])
  doc.load({ file: { a: 2, b: 2 } })
  assert.deepEqual(doc.snapshot(), { a: 5, b: 2 })
  assert.deepEqual(files, [{ a: 5, b: 2 }])
})

test("правка файла снаружи применяется, то же содержимое: нет", () => {
  const { doc, files } = setup(null)
  doc.load({ file: { a: 1 } })
  let changes = 0
  doc.subscribe(() => changes++)
  doc.applyExternal({ a: 1 })
  assert.equal(changes, 0)
  doc.applyExternal({ a: 3 })
  assert.equal(changes, 1)
  assert.equal(doc.get("a", 0), 3)
  // Своя запись в файл не нужна: он уже такой.
  assert.deepEqual(files, [])
})

test("состояние: тот же объект localStorage, перенос ключей из настроек", () => {
  const { doc, files, storage } = setup({ fetchPrune: false, tab: "history", selected: "/r" })
  doc.load({ file: null })
  const state = new StateDoc(KEY, storage)
  state.moveFrom(doc, ["tab", "selected", "missing"])
  assert.deepEqual(doc.snapshot(), { fetchPrune: false })
  assert.equal(state.get("tab", "changes"), "history")
  assert.deepEqual(files.at(-1), { fetchPrune: false })
  // Копия для отката по-прежнему со всеми ключами.
  assert.deepEqual(storage.dump(KEY), { fetchPrune: false, tab: "history", selected: "/r" })
  // Повторный перенос ничего не меняет.
  const n = files.length
  state.moveFrom(doc, ["tab", "selected"])
  assert.equal(files.length, n)
  // Запись состояния не трогает настройки.
  state.set("tab", "changes")
  assert.deepEqual(storage.dump(KEY), { fetchPrune: false, tab: "changes", selected: "/r" })
  assert.equal(files.length, n)
})

test("перенос в состояние: значение из файла важнее копии", () => {
  const { doc, storage } = setup({ tab: "changes" })
  doc.load({ file: { tab: "history" } })
  const state = new StateDoc(KEY, storage)
  state.moveFrom(doc, ["tab"])
  assert.equal(state.get("tab", ""), "history")
})

test("повреждённая копия: пустые значения", () => {
  const storage = memoryStorage({ [KEY]: "{oops" })
  const doc = new SettingsDoc({ ...objectMirror(storage, KEY), writeFile: () => {} })
  assert.deepEqual(doc.snapshot(), {})
})
