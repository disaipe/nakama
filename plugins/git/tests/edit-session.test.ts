// Тесты src/edit-session.ts: node --test tests/edit-session.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { EditSession, lineSeparatorOf, type EditGit } from "../src/edit-session.ts"

/** Поддельный рабочий каталог: файлы, версии, индекс и HEAD. */
function fakeGit(files: Record<string, string>, index: Record<string, string | null> = {}, head: Record<string, string | null> = {}) {
  const disk = new Map(Object.entries(files))
  const versions = new Map([...disk.keys()].map((k) => [k, 1]))
  const writes: { file: string; content: string; expected?: string }[] = []
  const git: EditGit = {
    readFile: async (_path, file) => {
      if (!disk.has(file)) throw Object.assign(new Error("missing"), { code: "not_found" })
      return { content: disk.get(file)!, version: String(versions.get(file)) }
    },
    baseText: async (_path, file, from) => (from === "index" ? index : head)[file] ?? null,
    writeFile: async (_path, file, content, options) => {
      writes.push({ file, content, expected: options?.expectedVersion })
      if (!disk.has(file)) throw Object.assign(new Error("missing"), { code: "not_found" })
      if (options?.expectedVersion && options.expectedVersion !== String(versions.get(file))) {
        throw Object.assign(new Error("changed"), { code: "changed" })
      }
      disk.set(file, content)
      versions.set(file, versions.get(file)! + 1)
      return { version: String(versions.get(file)) }
    },
  }
  /** Изменить файл «снаружи». */
  const external = (file: string, content: string) => {
    disk.set(file, content)
    versions.set(file, versions.get(file)! + 1)
  }
  return { git, disk, writes, external }
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Редактор: текст в переменной, как будто его правят. */
function attachText(s: EditSession) {
  const box = { text: s.text(), get: () => box.text }
  s.attach(box.get)
  return box
}

test("load: текст с диска, сравнение — индекс; у конфликта — HEAD; у нового — пусто", async () => {
  const { git } = fakeGit({ "a.txt": "work\n", "c.txt": "<<<\n", "n.txt": "new\n" }, { "a.txt": "idx\n", "c.txt": null }, { "c.txt": "ours\n" })
  const a = new EditSession(git, { path: "/r", file: "a.txt", base: "index" }, describe)
  await a.load()
  assert.equal(a.status, "saved")
  assert.equal(a.text(), "work\n")
  assert.equal(a.base, "idx\n")
  const c = new EditSession(git, { path: "/r", file: "c.txt", base: "index" }, describe)
  await c.load()
  assert.equal(c.base, "ours\n")
  const n = new EditSession(git, { path: "/r", file: "n.txt", base: "none" }, describe)
  await n.load()
  assert.equal(n.base, "")
  const gone = new EditSession(git, { path: "/r", file: "x.txt", base: "index" }, describe)
  await gone.load()
  assert.deepEqual(gone.problem, { kind: "deleted" })
})

test("правка и сохранение с проверкой версии; без правки не пишет", async () => {
  const { git, disk, writes } = fakeGit({ "a.txt": "one\r\n" }, { "a.txt": "one\r\n" })
  const s = new EditSession(git, { path: "/r", file: "a.txt", base: "index" }, describe)
  await s.load()
  await s.flush()
  assert.equal(writes.length, 0)
  const ed = attachText(s)
  ed.text = "two\r\n"
  s.edited()
  assert.equal(s.status, "dirty")
  await s.flush()
  assert.equal(disk.get("a.txt"), "two\r\n")
  assert.equal(writes[0].expected, "1")
  assert.equal(s.status, "saved")
  // Смена вида: текст переходит к следующему редактору.
  s.detach(ed.get)
  ed.text = "ignored"
  assert.equal(s.text(), "two\r\n")
  await s.dispose()
})

test("изменение снаружи: без своих правок — подхватить, со своими — конфликт", async () => {
  const { git, disk, external } = fakeGit({ "a.txt": "one\n" }, { "a.txt": "one\n" })
  const s = new EditSession(git, { path: "/r", file: "a.txt", base: "index" }, describe)
  await s.load()
  const ed = attachText(s)
  external("a.txt", "outside\n")
  await s.onDiskChange()
  assert.equal(s.textRevision, 1)
  assert.equal(s.diskText, "outside\n")
  ed.text = s.diskText // редактор подменил документ
  // Теперь правим и одновременно меняют снаружи.
  ed.text = "mine\n"
  s.edited()
  external("a.txt", "theirs\n")
  await s.onDiskChange()
  assert.equal(s.problem?.kind, "conflict")
  // Пока конфликт — не пишем.
  await s.flush()
  assert.equal(disk.get("a.txt"), "theirs\n")
  await s.keepMine()
  assert.equal(disk.get("a.txt"), "mine\n")
  assert.equal(s.problem, null)
})

test("запись поверх изменённого снаружи — конфликт, «взять с диска» возвращает его текст", async () => {
  const { git, disk, external } = fakeGit({ "a.txt": "one\n" })
  const s = new EditSession(git, { path: "/r", file: "a.txt", base: "none" }, describe)
  await s.load()
  const ed = attachText(s)
  external("a.txt", "theirs\n")
  ed.text = "mine\n"
  s.edited()
  await s.flush()
  assert.equal(s.problem?.kind, "conflict")
  assert.equal(disk.get("a.txt"), "theirs\n")
  s.takeDisk()
  assert.equal(s.problem, null)
  assert.equal(s.diskText, "theirs\n")
})

test("индекс изменился — новая версия для сравнения", async () => {
  const index: Record<string, string | null> = { "a.txt": "one\n" }
  const { git } = fakeGit({ "a.txt": "two\n" }, index)
  const s = new EditSession(git, { path: "/r", file: "a.txt", base: "index" }, describe)
  await s.load()
  index["a.txt"] = "two\n"
  await s.onBaseChange()
  assert.equal(s.base, "two\n")
  assert.equal(s.baseRevision, 1)
  await s.onBaseChange()
  assert.equal(s.baseRevision, 1)
})

test("lineSeparatorOf", () => {
  assert.equal(lineSeparatorOf("a\r\nb"), "\r\n")
  assert.equal(lineSeparatorOf("a\nb"), undefined)
})
