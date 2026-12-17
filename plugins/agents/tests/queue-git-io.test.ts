import assert from "node:assert/strict"
import { test } from "node:test"

import type { GitChange, PluginContext } from "@nakama/plugin-api"

import { gitQueueIo, parseCommand, watchQueue } from "../src/queue/git-io.ts"

const err = (code: string) => Object.assign(new Error(code), { code })

function fakeCtx() {
  const files = new Map<string, string>([["/home/u/my-project/.nakama/tasks/T1.md", "x"]])
  const calls: unknown[] = []
  const branches = new Map<string, string>()
  const worktrees = [{ path: "/home/u/my-project", branch: "main", prunable: false }]
  let listener: ((c: GitChange) => void) | null = null
  const git = {
    async listDir(path: string, dir: string) {
      calls.push(["listDir", path, dir])
      if (path !== "/home/u/my-project") throw err("not_found")
      return [
        { name: "T1.md", dir: false },
        { name: "sub", dir: true },
      ]
    },
    async readFile(path: string, file: string) {
      const text = files.get(`${path}/${file}`)
      if (text === undefined) throw err("not_found")
      return { content: text, version: "v" }
    },
    async writeFile(path: string, file: string, content: string) {
      files.set(`${path}/${file}`, content)
      return { version: "v2" }
    },
    async createFile(path: string, file: string, content: string) {
      if (files.has(`${path}/${file}`)) throw err("exists")
      files.set(`${path}/${file}`, content)
      return { version: "v1" }
    },
    async info(path: string) {
      return { path, repo: path, head: { oid: "0a1b2c3d", branch: branches.get(path) ?? "main" }, upstream: null, operation: null }
    },
    async addWorktree(repo: string, options: unknown) {
      calls.push(["addWorktree", repo, options])
      return "/home/u/my-project.worktrees/T1-a2"
    },
    async addWorktreeByScript(repo: string, script: { argv: string[]; name: string; base: string }) {
      calls.push(["addWorktreeByScript", repo, script])
      const path = `/home/u/my-project/.worktrees/${script.name.toLowerCase()}`
      branches.set(path, script.name)
      worktrees.push({ path, branch: script.name, prunable: false })
      return path
    },
    async worktrees() {
      return worktrees
    },
    onChange(l: (c: GitChange) => void) {
      listener = l
      return () => (listener = null)
    },
  }
  return { ctx: { git } as unknown as PluginContext, files, calls, fire: (c: GitChange) => listener?.(c) }
}

test("файлы очереди через ctx.git: нет файла: null, занят: false, worktree попытки с веткой", async () => {
  const { ctx, files, calls } = fakeCtx()
  const io = gitQueueIo(ctx, "/home/u/my-project")
  assert.deepEqual(await io.list(), ["T1.md"])
  assert.equal(await io.read(".nakama/tasks/T1.md"), "x")
  assert.equal(await io.read(".nakama/tasks/T9.md"), null)
  assert.equal(await io.readIn("/home/u/my-project.worktrees/T1-a1", ".nakama/task/result.json"), null)
  assert.equal(await io.create(".nakama/tasks/T1.md", "y"), false)
  assert.equal(await io.create(".nakama/tasks/T2.md", "y"), true)
  assert.equal(files.get("/home/u/my-project/.nakama/tasks/T2.md"), "y")
  await io.write(".nakama/tasks/T1.md", "z")
  assert.equal(files.get("/home/u/my-project/.nakama/tasks/T1.md"), "z")
  assert.equal(await io.worktree("T1", 2), "/home/u/my-project.worktrees/T1-a2")
  // Ядро принимает в `from` только хеш: HEAD проекта берётся из `git.info` (раньше тест закреплял `from: "HEAD"`, ядро такое отклоняет).
  assert.deepEqual(calls.at(-1), ["addWorktree", "/home/u/my-project", { location: { name: "T1-a2" }, newBranch: "nakama/T1-a2", from: "0a1b2c3d" }])
  assert.deepEqual(await gitQueueIo(ctx, "/home/u/other").list(), [])
})

test("команда worktree из настроек: слова и кавычки", () => {
  assert.deepEqual(parseCommand("  bin/wt new {name}   --base {base} "), ["bin/wt", "new", "{name}", "--base", "{base}"])
  assert.deepEqual(parseCommand(`"my tools/wt" new '{name}' ""`), ["my tools/wt", "new", "{name}", ""])
  assert.equal(parseCommand("   "), null)
})

test("worktree цели командой проекта: имя goal-Tn, ветку выбирает команда, повторно не создаётся", async () => {
  const { ctx, calls } = fakeCtx()
  const argv = ["bin/wt", "new", "{name}", "--base", "{base}"]
  const io = gitQueueIo(ctx, "/home/u/my-project", () => argv)
  const w = await io.goalWorktree("T10")
  assert.deepEqual(w, { path: "/home/u/my-project/.worktrees/goal-t10", branch: "goal-T10" })
  assert.deepEqual(calls.at(-1), ["addWorktreeByScript", "/home/u/my-project", { argv, name: "goal-T10", base: "0a1b2c3d" }])
  // Создан, но в цель не записан (окно закрыли): второй раз команда не запускается.
  const n = calls.length
  assert.deepEqual(await io.goalWorktree("T10"), w)
  assert.equal(calls.length, n)
  // Попытка задачи первой версии: тоже командой.
  assert.equal(await io.worktree("T3", 1), "/home/u/my-project/.worktrees/t3-a1")
  // Без команды: как раньше, `git worktree add` с веткой nakama/<цель>.
  const plain = await gitQueueIo(ctx, "/home/u/my-project").goalWorktree("T11")
  assert.equal(plain.branch, "nakama/T11")
  assert.deepEqual(calls.at(-1), ["addWorktree", "/home/u/my-project", { location: { name: "goal-T11" }, newBranch: "nakama/T11", from: "0a1b2c3d" }])
})

test("наблюдение: только изменения файлов своего проекта", () => {
  const { ctx, fire } = fakeCtx()
  let n = 0
  const stop = watchQueue(ctx, "/home/u/my-project", () => n++)
  fire({ repo: "/home/u/my-project", what: ["files"], worktrees: ["/home/u/my-project"] })
  fire({ repo: "/home/u/my-project", what: ["refs"], worktrees: [] })
  fire({ repo: "/home/u/other", what: ["files"], worktrees: [] })
  assert.equal(n, 1)
  stop()
  fire({ repo: "/home/u/my-project", what: ["files"], worktrees: [] })
  assert.equal(n, 1)
})
