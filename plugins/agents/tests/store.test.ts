import assert from "node:assert/strict"
import { test } from "node:test"

import type { AgentInfo } from "@nakama/plugin-api"

import { folderName, groupByCwd, pickActive, splitArgs } from "../src/store.ts"

test("аргументы из строки настроек: пробелы и кавычки", () => {
  assert.deepEqual(splitArgs("  ~/pi-acp/dist/index.js  --flag "), ["~/pi-acp/dist/index.js", "--flag"])
  assert.deepEqual(splitArgs(`"/a b/index.js" 'x y' z`), ["/a b/index.js", "x y", "z"])
  assert.deepEqual(splitArgs(""), [])
})

test("сессии по папкам: папка с последним изменением выше, внутри новые сверху", () => {
  const groups = groupByCwd([
    { sessionId: "1", cwd: "/p/a", title: null, updatedAt: 1 },
    { sessionId: "2", cwd: "/p/b", title: null, updatedAt: 5 },
    { sessionId: "3", cwd: "/p/a", title: null, updatedAt: 9 },
    { sessionId: "4", cwd: "/p/b", title: null, updatedAt: null },
  ])
  assert.deepEqual(
    groups.map((g) => [g.cwd, g.sessions.map((s) => s.sessionId)]),
    [
      ["/p/a", ["3", "1"]],
      ["/p/b", ["2", "4"]],
    ],
  )
  assert.equal(folderName("/home/u/project/"), "project")
  assert.equal(folderName("/"), "/")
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

