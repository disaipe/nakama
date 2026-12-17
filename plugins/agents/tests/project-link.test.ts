import assert from "node:assert/strict"
import { test } from "node:test"

import type { TreeProject } from "@nakama/agent-chat/session-tree.ts"
import { hermesProjectFor, repoFor } from "../src/project-link.ts"

function project(key: string, folders: [string, boolean][]): TreeProject {
  const primary = folders.find(([, p]) => p)?.[0] ?? folders[0][0]
  return {
    key,
    name: key,
    color: null,
    icon: null,
    path: primary,
    folders: folders.map(([f]) => f),
    lanes: [],
    hermes: { id: key, name: key, primaryPath: primary, folders: folders.map(([path, p]) => ({ path, primary: p })), archived: false, color: null, icon: null },
  }
}

test("проект Hermes для репозитория доски: по папке, основная папка важнее, без Hermes не в счёт", () => {
  const a = project("a", [["/w/tools", true], ["/w/fo", false]])
  const b = project("b", [["/w/fo/", true]])
  const plain = { ...project("c", [["/w/fo", true]]), hermes: undefined }
  assert.equal(hermesProjectFor([a, b, plain], "/w/fo")?.key, "b")
  assert.equal(hermesProjectFor([a, plain], "/w/fo")?.key, "a")
  assert.equal(hermesProjectFor([plain], "/w/fo"), null)
  assert.equal(hermesProjectFor([a], "/w/other"), null)
})

test("репозиторий доски для проекта Hermes: основная папка первой, только существующие", () => {
  const p = project("p", [["/w/fo", false], ["/w/fo-bot", true]])
  const repos = [
    { path: "/w/fo", exists: true },
    { path: "/w/fo-bot", exists: false },
  ]
  assert.equal(repoFor(repos, p), "/w/fo")
  assert.equal(repoFor([...repos, { path: "/w/fo-bot/", exists: true }], p), "/w/fo-bot/")
  assert.equal(repoFor([], p), null)
})
