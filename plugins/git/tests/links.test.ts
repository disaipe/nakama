import { test } from "node:test"
import assert from "node:assert/strict"

import { isCommitHash, repoLink, searchOrder, treeOf } from "../src/links.ts"

const trees = [
  { repo: "/r/app", path: "/r/app" },
  { repo: "/r/app", path: "/r/app.worktrees/feat" },
  { repo: "/r/lib", path: "/r/lib" },
  { repo: "/r/app-old", path: "/r/app-old" },
]

test("ссылки: хеш коммита 7–40 строчных шестнадцатеричных знаков", () => {
  assert.equal(isCommitHash("98d8200"), true)
  assert.equal(isCommitHash("98d8200a".repeat(5)), true)
  assert.equal(isCommitHash("98d820"), false)
  assert.equal(isCommitHash("98D8200"), false)
  assert.equal(isCommitHash("98d8200 --all"), false)
})

test("ссылки: рабочий каталог папки сессии: самый глубокий, по границе каталога", () => {
  assert.equal(treeOf(trees, "/r/app/src/x")?.path, "/r/app")
  assert.equal(treeOf(trees, "/r/app.worktrees/feat/src")?.path, "/r/app.worktrees/feat")
  // `/r/app-old` не внутри `/r/app`.
  assert.equal(treeOf(trees, "/r/app-old")?.path, "/r/app-old")
  assert.equal(treeOf(trees, "/tmp"), null)
})

test("ссылки: порядок поиска коммита: свой каталог, затем другие репозитории без своего", () => {
  assert.deepEqual(searchOrder(trees, "/r/app.worktrees/feat/a"), ["/r/app.worktrees/feat", "/r/lib", "/r/app-old"])
  assert.deepEqual(searchOrder(trees, "/tmp"), ["/r/app", "/r/lib", "/r/app-old"])
  assert.deepEqual(searchOrder(trees, null), ["/r/app", "/r/lib", "/r/app-old"])
})

test("ссылки: репозиторий папки сессии: имя репозитория, worktree и ветка", () => {
  assert.deepEqual(repoLink(trees[0], { branch: "main", oid: "98d8200aaaa" }), { path: "/r/app", name: "app", worktree: null, branch: "main" })
  assert.deepEqual(repoLink(trees[1], { branch: "feat/x", oid: "98d8200aaaa" }), {
    path: "/r/app.worktrees/feat",
    name: "app",
    worktree: "feat",
    branch: "feat/x",
  })
  // detached HEAD: короткий хеш; git не ответил: без ветки.
  assert.equal(repoLink(trees[1], { branch: null, oid: "98d8200aaaa" }).branch, "98d8200")
  assert.equal(repoLink(trees[0], null).branch, null)
})
