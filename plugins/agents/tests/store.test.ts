import assert from "node:assert/strict"
import { test } from "node:test"

import { folderName, groupByCwd, splitArgs } from "../src/store.ts"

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
