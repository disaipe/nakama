import { test } from "node:test"
import assert from "node:assert/strict"

import { fileHeader, parseDiff } from "../src/diff.ts"
import { buildPatch, rangeOf } from "../src/patch.ts"

const TEXT = [
  "diff --git a/f.txt b/f.txt",
  "index 1111111..2222222 100644",
  "--- a/f.txt",
  "+++ b/f.txt",
  "@@ -1,4 +1,4 @@",
  " a",
  "-b",
  "+B",
  " c",
  "-d",
  "+D",
  "@@ -10,2 +10,3 @@ fn x",
  " j",
  "+new",
  " k",
  "",
].join("\n")

const file = parseDiff(TEXT)[0]
const header = fileHeader(TEXT)!

test("fileHeader: до первого ханка", () => {
  assert.equal(header, "diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n")
  assert.equal(fileHeader("@@ -1 +1 @@\n"), null)
})

test("целый ханк — как в diff", () => {
  const h = new Set(file.hunks[1].lines)
  assert.equal(buildPatch(header, file.hunks, (l) => h.has(l), "forward"), header + "@@ -10,2 +10,3 @@\n j\n+new\n k\n")
})

test("одна строка вперёд: невыбранное удаление → контекст, добавление выпадает", () => {
  const B = file.hunks[0].lines[2]
  const p = buildPatch(header, file.hunks, (l) => l === B, "forward")
  assert.equal(p, header + "@@ -1,4 +1,4 @@\n a\n b\n+B\n c\n d\n")
})

test("одна строка обратно: невыбранное добавление → контекст, удаление выпадает", () => {
  const lines = file.hunks[0].lines
  const p = buildPatch(header, file.hunks, (l) => l === lines[4], "reverse")
  assert.equal(p, header + "@@ -1,4 +1,4 @@\n a\n B\n c\n-d\n D\n")
})

test("ничего не выбрано — null; CRLF и «нет перевода строки» сохраняются", () => {
  assert.equal(buildPatch(header, file.hunks, () => false, "forward"), null)
  const crlf = parseDiff("diff --git a/w b/w\n--- a/w\n+++ b/w\n@@ -1 +1 @@\n-x\r\n+y\r\n\\ No newline at end of file\n")[0]
  const p = buildPatch("diff --git a/w b/w\n--- a/w\n+++ b/w\n", crlf.hunks, () => true, "forward")
  assert.equal(p, "diff --git a/w b/w\n--- a/w\n+++ b/w\n@@ -1,1 +1,1 @@\n-x\r\n+y\r\n\\ No newline at end of file\n")
})

test("rangeOf: только изменения, в любом порядке концов", () => {
  const l = file.hunks[0].lines
  assert.deepEqual(rangeOf(l, l[5], l[1]), [l[1], l[2], l[4], l[5]])
})
