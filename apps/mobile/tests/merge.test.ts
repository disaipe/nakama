// Модульные тесты пошагового слияния (src/merge.ts): node --test.
import assert from "node:assert/strict"
import { test } from "node:test"

import { changes, contextOf, diffSegments, mergeText, splitLines } from "../src/merge.ts"

test("splitLines сохраняет переводы строк и последнюю строку без него", () => {
  assert.deepEqual(splitLines("a\r\nb\nc"), ["a\r\n", "b\n", "c"])
  assert.deepEqual(splitLines(""), [])
  assert.deepEqual(splitLines("\n\n"), ["\n", "\n"])
})

test("одинаковые тексты: без блоков различий, итог тот же", () => {
  const s = diffSegments("a\nb\n", "a\nb\n")
  assert.equal(changes(s).length, 0)
  assert.equal(mergeText(s, []), "a\nb\n")
})

test("два разнесённых блока; выбор по каждому", () => {
  const local = "# T\n\nмоя строка\nобщая 1\nобщая 2\nобщая 3\nобщая 4\nконец моё\n"
  const remote = "# T\n\nстрока сервера\nобщая 1\nобщая 2\nобщая 3\nобщая 4\nконец сервер\nновая сервер\n"
  const s = diffSegments(local, remote)
  const ch = changes(s)
  assert.equal(ch.length, 2)
  assert.deepEqual(ch[0], { kind: "change", local: ["моя строка\n"], remote: ["строка сервера\n"] })
  assert.deepEqual(ch[1], { kind: "change", local: ["конец моё\n"], remote: ["конец сервер\n", "новая сервер\n"] })
  assert.equal(mergeText(s, ["local", "local"]), local)
  assert.equal(mergeText(s, ["remote", "remote"]), remote)
  assert.equal(
    mergeText(s, ["both", "remote"]),
    "# T\n\nмоя строка\nстрока сервера\nобщая 1\nобщая 2\nобщая 3\nобщая 4\nконец сервер\nновая сервер\n",
  )
  assert.deepEqual(contextOf(s, 1, 2), { before: ["общая 3\n", "общая 4\n"], after: [] })
  assert.deepEqual(contextOf(s, 0), { before: ["# T\n", "\n"], after: ["общая 1\n", "общая 2\n", "общая 3\n"] })
})

test("BOM, CRLF и frontmatter: итог байт в байт", () => {
  const local = "\uFEFF---\r\ntitle: x\r\n---\r\nмоё\r\nхвост\r\n"
  const remote = "\uFEFF---\r\ntitle: x\r\n---\r\nсервер\r\nхвост\r\n"
  const s = diffSegments(local, remote)
  assert.equal(changes(s).length, 1)
  assert.equal(mergeText(s, ["local"]), local)
  assert.equal(mergeText(s, ["remote"]), remote)
  assert.equal(mergeText(s, ["both"]), "\uFEFF---\r\ntitle: x\r\n---\r\nмоё\r\nсервер\r\nхвост\r\n")
})

test("«оба» при своей последней строке без перевода строки не склеивает строки", () => {
  const s = diffSegments("a\r\nмоё", "a\r\nсервер")
  assert.equal(mergeText(s, ["both"]), "a\r\nмоё\r\nсервер")
})

test("только добавление и только удаление", () => {
  const add = diffSegments("a\nc\n", "a\nb\nc\n")
  assert.deepEqual(changes(add), [{ kind: "change", local: [], remote: ["b\n"] }])
  assert.equal(mergeText(add, ["both"]), "a\nb\nc\n")
  const del = diffSegments("a\nb\nc\n", "a\nc\n")
  assert.deepEqual(changes(del), [{ kind: "change", local: ["b\n"], remote: [] }])
  assert.equal(mergeText(del, ["remote"]), "a\nc\n")
})

test("пустой файл с одной стороны", () => {
  const s = diffSegments("", "x\n")
  assert.equal(changes(s).length, 1)
  assert.equal(mergeText(s, ["remote"]), "x\n")
  assert.equal(mergeText(s, ["local"]), "")
})
