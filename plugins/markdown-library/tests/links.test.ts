// Тесты src/links.ts: node --test tests/links.test.ts (Node ≥ 23 запускает TypeScript сам).
import assert from "node:assert/strict"
import { test } from "node:test"

import { applyEdits, buildNameIndex, linkEdits, mayLink, oldPathOf, type Rename } from "../src/links.ts"

const FILES = ["notes/a.md", "notes/b.md", "b.md", "other/c.md", "Мои заметки/План работ.md", "dup/x.md", "x.md"]
const index = buildNameIndex(FILES)
const run = (text: string, doc: string, r: Rename) => applyEdits(text, linkEdits(text, doc, r, index))
const file = (from: string, to: string): Rename => ({ from, to, kind: "file" })
const dir = (from: string, to: string): Rename => ({ from, to, kind: "dir" })

test("relative markdown links: only the renamed segment changes", () => {
  const r = file("notes/a.md", "notes/a2.md")
  assert.equal(run("[A](a.md) [A](./a.md#раздел) [B](b.md)", "notes/b.md", r), "[A](a2.md) [A](./a2.md#раздел) [B](b.md)")
  assert.equal(run("см. [A](notes/a.md?x=1) и ![](../notes/a.md)", "b.md", r), "см. [A](notes/a2.md?x=1) и ![](../notes/a.md)")
  assert.equal(run("[A](../notes/a.md)", "other/c.md", r), "[A](../notes/a2.md)")
  assert.equal(run("[A](/notes/a.md)", "other/c.md", r), "[A](/notes/a2.md)")
  // a.md рядом с документом в другой папке — это другой файл.
  assert.equal(run("[A](a.md)", "other/c.md", r), "[A](a.md)")
})

test("reference definitions, titles and autolinks", () => {
  const r = file("notes/a.md", "notes/a2.md")
  assert.equal(run('[A][id]\n\n[id]: notes/a.md "Заголовок"\n', "b.md", r), '[A][id]\n\n[id]: notes/a2.md "Заголовок"\n')
  assert.equal(run('[A](notes/a.md "notes/a.md")', "b.md", r), '[A](notes/a2.md "notes/a.md")')
  assert.equal(run("<https://example.com/notes/a.md>", "b.md", r), "<https://example.com/notes/a.md>")
  assert.equal(run("[ext](https://x.org/notes/a.md)", "b.md", r), "[ext](https://x.org/notes/a.md)")
})

test("code blocks and inline code are not touched", () => {
  const r = file("notes/a.md", "notes/a2.md")
  const text = "```md\n[A](notes/a.md) [[a]]\n```\n\n`[A](notes/a.md)` и [A](notes/a.md)\n\n    [A](notes/a.md)\n"
  assert.equal(run(text, "b.md", r), "```md\n[A](notes/a.md) [[a]]\n```\n\n`[A](notes/a.md)` и [A](notes/a2.md)\n\n    [A](notes/a.md)\n")
})

test("spaces, Cyrillic and encodings keep their style", () => {
  const r = file("Мои заметки/План работ.md", "Мои заметки/План (новый).md")
  assert.equal(run("[П](<Мои заметки/План работ.md>)", "b.md", r), "[П](<Мои заметки/План (новый).md>)")
  assert.equal(run("[П](Мои%20заметки/План%20работ.md)", "b.md", r), "[П](Мои%20заметки/План%20%28новый%29.md)")
  const enc = encodeURIComponent
  assert.equal(
    run(`[П](${enc("Мои заметки")}/${enc("План работ.md")})`, "b.md", r),
    `[П](${enc("Мои заметки")}/${enc("План (новый).md").replace("(", "%28").replace(")", "%29")})`,
  )
})

test("wiki links: by name, with path, alias, heading, embed, extension", () => {
  const r = file("notes/a.md", "notes/a2.md")
  assert.equal(run("[[a]] [[a|подпись]] [[a#Раздел]] ![[a]] [[A]]", "b.md", r), "[[a2]] [[a2|подпись]] [[a2#Раздел]] ![[a2]] [[a2]]")
  assert.equal(run("[[notes/a]] [[notes/a.md]] [[a.md]]", "other/c.md", r), "[[notes/a2]] [[notes/a2.md]] [[a2.md]]")
  assert.equal(run("[[b]]", "x.md", r), "[[b]]")
  assert.equal(run("`[[a]]`", "b.md", r), "`[[a]]`")
})

test("wiki links by name follow Obsidian resolution for duplicates", () => {
  // x.md есть в корне и в dup/: из dup/ — свой, из других мест — самый короткий путь.
  const r = file("dup/x.md", "dup/y.md")
  assert.equal(run("[[x]]", "dup/other.md", r), "[[y]]")
  assert.equal(run("[[x]]", "notes/a.md", r), "[[x]]")
  assert.equal(run("[[dup/x]]", "notes/a.md", r), "[[dup/y]]")
})

test("folder rename: links through the folder, not inside it", () => {
  const r = dir("notes", "заметки")
  assert.equal(run("[A](notes/a.md) ![i](notes/img/p.png) [[notes/a]] [[a]]", "b.md", r), "[A](заметки/a.md) ![i](заметки/img/p.png) [[заметки/a]] [[a]]")
  // Документ внутри папки: соседние ссылки не меняются, выход наружу и обратно — меняется.
  assert.equal(run("[B](b.md) [B](../notes/b.md) [R](../b.md)", "notes/a.md", r), "[B](b.md) [B](../заметки/b.md) [R](../b.md)")
  assert.equal(run("[A](../../notes/a.md)", "notes/a.md", r), "[A](../../notes/a.md)")
})

test("helpers", () => {
  const r = dir("notes", "заметки")
  assert.equal(oldPathOf("заметки/a.md", r), "notes/a.md")
  assert.equal(oldPathOf("other/c.md", r), "other/c.md")
  assert.equal(mayLink("ничего", file("notes/a.md", "notes/b.md")), false)
  assert.equal(mayLink("[[a]]", file("notes/a.md", "notes/b.md")), true)
})
