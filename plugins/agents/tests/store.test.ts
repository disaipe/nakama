import assert from "node:assert/strict"
import { test } from "node:test"

import type { AgentInfo } from "@nakama/plugin-api"

import { agentGlyph, catalogOptions, migrateKeys, pickActive, sessionKey, splitArgs, splitKey, treeRows } from "../src/store.ts"

test("аргументы из строки настроек: пробелы и кавычки", () => {
  assert.deepEqual(splitArgs("  ~/pi-acp/dist/index.js  --flag "), ["~/pi-acp/dist/index.js", "--flag"])
  assert.deepEqual(splitArgs(`"/a b/index.js" 'x y' z`), ["/a b/index.js", "x y", "z"])
  assert.deepEqual(splitArgs(""), [])
})

test("строки дерева: ключ с агентом, своё имя и закрепление поверх списка агента", () => {
  const rows = treeRows(
    "a1",
    [
      { sessionId: "1", cwd: "/p/a", title: "От агента", updatedAt: 7 },
      { sessionId: "2", cwd: "/p/b", title: null, updatedAt: null },
    ],
    { "a1/1": { title: "Своё", pinned: true }, "a1/2": { pinned: true }, "a2/1": { title: "Чужое" } },
  )
  assert.deepEqual(rows, [
    { id: "a1/1", agent: "a1", title: "Своё", cwd: "/p/a", pinned: true, lastActive: 7 },
    { id: "a1/2", agent: "a1", title: "", cwd: "/p/b", pinned: true, lastActive: 0 },
  ])
  assert.equal(treeRows("a1", [{ sessionId: "3", cwd: "/p", title: "T", updatedAt: 1 }], {})[0]!.title, "T")
})

test("ключ сессии: агент до первой косой черты, id сессии может содержать свои", () => {
  assert.equal(sessionKey("a1", "s/1"), "a1/s/1")
  assert.deepEqual(splitKey("a1/s/1"), { agent: "a1", sid: "s/1" })
  assert.equal(splitKey("old-sid"), null)
  assert.equal(splitKey("/x"), null)
})

test("прежние ключи без агента переходят к агенту по умолчанию", () => {
  assert.deepEqual(migrateKeys({ s1: 1, "a2/s2": 2, new: 3 }, "a1", ["new"]), { "a1/s1": 1, "a2/s2": 2, new: 3 })
  // Уже перенесённое не затирается прежним значением.
  assert.deepEqual(migrateKeys({ s1: 1, "a1/s1": 9 }, "a1"), { "a1/s1": 9 })
  assert.equal(migrateKeys({ "a1/s1": 1, new: 2 }, "a1", ["new"]), null)
})

test("значок агента: первая буква имени, у pi: π", () => {
  assert.equal(agentGlyph("pi"), "π")
  assert.equal(agentGlyph(" claude code"), "C")
  assert.equal(agentGlyph("ёж"), "Ё")
  assert.equal(agentGlyph(""), "?")
})

test("агент по умолчанию: выбранный, иначе из каталога, иначе первая своя команда", () => {
  const agent = (id: string, source: string | null): AgentInfo => ({ id, name: id, command: "node", args: [], envFile: "", program: "/usr/bin/node", approved: true, source })
  const own = agent("own", null)
  const pi = agent("pi", "pi")
  assert.equal(pickActive([], null), null)
  assert.equal(pickActive([own], null)?.id, "own")
  assert.equal(pickActive([own, pi], null)?.id, "pi")
  assert.equal(pickActive([own, pi], "own")?.id, "own")
  // Выбранного больше нет (удалили): снова по правилу.
  assert.equal(pickActive([own, pi], "gone")?.id, "pi")
})


test("модели агента для ролей: только модель и уровень, значение по умолчанию из пробы", () => {
  const opt = (id: string, category: string, currentValue: string, values: string[]) => ({ id, name: id, category, currentValue, options: values.map((v) => ({ value: v, name: v.toUpperCase() })) })
  // Ответ `session/new` у Claude Code: ещё режим и ultracode, их в списке ролей нет.
  const session = [opt("model", "model", "default", ["default", "haiku"]), opt("effort", "thought_level", "default", ["low", "high"]), opt("mode", "mode", "auto", ["auto", "plan"]), opt("ultracode", "model_config", "off", ["on", "off"])]
  const probed = catalogOptions(session, null)
  assert.deepEqual(probed.map((o) => [o.id, o.currentValue]), [["model", "default"], ["effort", "default"]])
  // Открытая сессия, где модель уже сменили: по умолчанию остаётся то, что узнала проба.
  const changed = [opt("model", "model", "haiku", ["default", "haiku"]), opt("effort", "thought_level", "high", ["low", "high"])]
  assert.deepEqual(catalogOptions(changed, probed).map((o) => o.currentValue), ["default", "default"])
  assert.deepEqual(catalogOptions([opt("model", "model", "x", [])], null), [])
})
