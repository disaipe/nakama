// Тесты src/frontmatter.ts, поиска по тегам и статистики без frontmatter.
import assert from "node:assert/strict"
import { test } from "node:test"

import { bodyStart, tagsOf } from "../src/frontmatter.ts"
import { parseQuery, searchDoc } from "../src/search.ts"
import { documentStats } from "../src/stats.ts"

const names = (text: string) => tagsOf(text).map((r) => r.tag)

test("bodyStart: LF, CRLF, BOM, пустой, без frontmatter и без закрытия", () => {
  for (const head of ["---\na: 1\n---\n", "---\r\na: 1\r\n---\r\n", "\uFEFF---\na: 1\n---\n", "---\n---\n"]) {
    assert.equal(bodyStart(head + "текст\n---\n"), head.length)
  }
  assert.equal(bodyStart("---\na: 1\n---"), 12)
  for (const text of ["", "текст", "---\na: 1\n", "\n---\na: 1\n---\n", "----\na\n---\n"]) assert.equal(bodyStart(text), 0)
})

test("tagsOf: формы записи", () => {
  assert.deepEqual(names("---\ntags: [хобби, \"два слова\", 'c', \"#d\", без кавычек] # x\n---\n"), ["хобби", "два слова", "c", "d", "без кавычек"])
  assert.deepEqual(names("---\ntags: a, b # c\ntitle: d\n---\n"), ["a", "b"])
  assert.deepEqual(names("---\r\ntags:\r\n  - a\r\n  # нет\r\n  - b/c\r\nauthor: d\r\n---\r\n"), ["a", "b/c"])
  assert.deepEqual(names("---\ntags:\n- a\n- b\n---\n- c\n"), ["a", "b"])
  assert.deepEqual(names("---\ntags: [\n  a,\n  b\n]\nx: 1\n---\n"), ["a", "b"])
  assert.deepEqual(names("---\ntags: []\n---\n"), [])
  assert.deepEqual(names("---\ntags:\n---\n"), [])
  assert.deepEqual(names("tags: [a]\n"), [])
})

test("tagsOf: место имени в строке файла", () => {
  const text = "---\ntitle: x\ntags: [хобби, \"два слова\", '#d']\n---\n"
  const lines = text.split("\n")
  for (const r of tagsOf(text)) assert.equal(lines[r.line].slice(r.col, r.col + r.tag.length), r.tag)
})

test("parseQuery: теги и текст", () => {
  assert.deepEqual(parseQuery("tag:хобби"), { tags: ["хобби"], text: "" })
  assert.deepEqual(parseQuery(" слово TAG:#a  tag:\"два слова\" ещё "), { tags: ["a", "два слова"], text: "слово ещё" })
  assert.deepEqual(parseQuery("tag:"), { tags: [], text: "tag:" })
  assert.deepEqual(parseQuery("две  части"), { tags: [], text: "две  части" })
  assert.deepEqual(parseQuery("metatag:a"), { tags: [], text: "metatag:a" })
})

test("searchDoc: теги, вложенные теги, вместе с текстом", () => {
  const text = "---\ntags: [Работа/план, b]\n---\nтекст заметки\n"
  const find = (q: string, name = "имя.md") => searchDoc(text, name, parseQuery(q))
  assert.deepEqual(find("tag:работа")?.matches.map((m) => [m.line, m.col, m.length]), [[1, 7, 11]])
  assert.equal(find("tag:раб"), null)
  assert.equal(find("tag:работа tag:нет"), null)
  assert.equal(find("tag:b заметки")?.matches[0].line, 3)
  assert.equal(find("tag:b другое"), null)
  assert.deepEqual(find("tag:b имя"), { matches: [], byName: true })
  assert.equal(find("заметки")?.matches.length, 1)
})

test("documentStats: символы и слова без frontmatter, размер полный", () => {
  const text = "---\r\ntitle: Раз\r\n---\r\nдва слова\r\n"
  const s = documentStats(text, "ru")
  assert.equal(s.words, 2)
  assert.equal(s.chars, 9)
  assert.equal(s.bytes, Buffer.byteLength(text))
  assert.equal(documentStats("два слова", "ru").words, 2)
})
