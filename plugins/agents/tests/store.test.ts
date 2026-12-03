import assert from "node:assert/strict"
import { test } from "node:test"

import type { AgentInfo } from "@nakama/plugin-api"

import { pickActive, splitArgs, treeRows } from "../src/store.ts"

test("аргументы из строки настроек: пробелы и кавычки", () => {
  assert.deepEqual(splitArgs("  ~/pi-acp/dist/index.js  --flag "), ["~/pi-acp/dist/index.js", "--flag"])
  assert.deepEqual(splitArgs(`"/a b/index.js" 'x y' z`), ["/a b/index.js", "x y", "z"])
  assert.deepEqual(splitArgs(""), [])
})

test("строки дерева: своё имя и закрепление поверх списка агента", () => {
  const rows = treeRows(
    [
      { sessionId: "1", cwd: "/p/a", title: "От агента", updatedAt: 7 },
      { sessionId: "2", cwd: "/p/b", title: null, updatedAt: null },
    ],
    { "1": { title: "Своё", pinned: true }, "2": { pinned: true } },
  )
  assert.deepEqual(rows, [
    { id: "1", title: "Своё", cwd: "/p/a", pinned: true, lastActive: 7 },
    { id: "2", title: "", cwd: "/p/b", pinned: true, lastActive: 0 },
  ])
  assert.equal(treeRows([{ sessionId: "3", cwd: "/p", title: "T", updatedAt: 1 }], {})[0]!.title, "T")
})

test("агент чата: выбранный, иначе из каталога, иначе первая своя команда", () => {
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

