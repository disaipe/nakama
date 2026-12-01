import assert from "node:assert/strict"
import { test } from "node:test"

import { toRow } from "../src/agent.ts"
import { matchRows, openTreeSessions } from "../src/tree-sessions.ts"

// Строки как в живом `projects.tree` (`_project_tree_row`): `last_active`, `ended_at`, `archived`.
const tree = {
  projects: [
    {
      id: "p_common",
      previewSessions: [
        { id: "local-heat", title: "Проверка сборки на myhost", preview: "Проверь на myhost…", source: "local", started_at: 100, ended_at: null, last_active: 300, message_count: 61, archived: false, cwd: "/home/u/my-project", model: "m" },
        { id: "local-done", title: "Завершённая", preview: "", source: "local", started_at: 50, ended_at: 60, last_active: 60, message_count: 4, archived: false },
      ],
    },
    { id: "__no_project__", previewSessions: [{ id: "local-arch", title: "В архиве", ended_at: null, archived: true, message_count: 2 }, { id: "local-heat", ended_at: null }] },
    { id: "p_empty" },
  ],
}

test("дерево: берутся только незавершённые и не архивные, без повторов", () => {
  assert.deepEqual(
    openTreeSessions(tree).map((r) => r.id),
    ["local-heat"],
  )
})

test("дерево: строка превращается в строку списка с временем `last_active`", () => {
  const row = toRow(openTreeSessions(tree)[0])
  assert.deepEqual(row, {
    id: "local-heat",
    title: "Проверка сборки на myhost",
    preview: "Проверь на myhost…",
    source: "local",
    running: false,
    pinned: false,
    messages: 61,
    lastActive: 300,
    cwd: "/home/u/my-project",
    model: "m",
  })
})

test("дерево: мусор вместо ответа: пусто", () => {
  assert.deepEqual(openTreeSessions(null), [])
  assert.deepEqual(openTreeSessions({ projects: "x" }), [])
  assert.deepEqual(openTreeSessions({ projects: [{ previewSessions: [null, { id: 5 }] }] }), [])
})

test("поиск по строкам дерева: название, id и начало сообщения без регистра", () => {
  const rows = [
    { id: "local-1", title: "Отопление дома", preview: "" },
    { id: "local-2", title: "Другое", preview: "про ОТОПЛЕНИЕ" },
    { id: "local-3", title: "Ещё", preview: "" },
  ]
  assert.deepEqual(
    matchRows(rows, " отопление ").map((r) => r.id),
    ["local-1", "local-2"],
  )
  assert.deepEqual(
    matchRows(rows, "LOCAL-3").map((r) => r.id),
    ["local-3"],
  )
  assert.equal(matchRows(rows, "  ").length, 3)
})
