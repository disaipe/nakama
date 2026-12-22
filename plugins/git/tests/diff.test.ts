// Тесты src/diff.ts: разбор `git diff` и раскладка строк.
import assert from "node:assert/strict"
import { test } from "node:test"

import { changedRange, countLines, headerPath, lineNumberDigits, pairedLines, parseDiff, splitRows, unquote } from "../src/diff.ts"

const modified = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@ function main() {
 one
-two
-three
+TWO
+three!
+four
 five
@@ -10 +11,0 @@
-ten
`

test("modified file: hunks, line numbers, counts", () => {
  const [f] = parseDiff(modified)
  assert.equal(f.status, "modified")
  assert.equal(f.oldPath, "src/a.ts")
  assert.equal(f.newPath, "src/a.ts")
  assert.equal(f.hunks.length, 2)
  const [h1, h2] = f.hunks
  assert.equal(h1.section, "function main() {")
  assert.deepEqual(
    h1.lines.map((l) => [l.kind, l.text, l.old, l.new]),
    [
      ["ctx", "one", 1, 1],
      ["del", "two", 2, undefined],
      ["del", "three", 3, undefined],
      ["add", "TWO", undefined, 2],
      ["add", "three!", undefined, 3],
      ["add", "four", undefined, 4],
      ["ctx", "five", 4, 5],
    ],
  )
  // `@@ -10 +11,0 @@`: без числа строк: одна строка.
  assert.deepEqual([h2.oldStart, h2.oldLines, h2.newStart, h2.newLines], [10, 1, 11, 0])
  assert.deepEqual(countLines(f), { added: 3, deleted: 3 })
})

test("content lines that look like headers stay content", () => {
  const text = `diff --git a/x.md b/x.md
--- a/x.md
+++ b/x.md
@@ -1,2 +1,2 @@
---- old rule
+--- new rule
 +++ kept
`
  const [f] = parseDiff(text)
  assert.deepEqual(
    f.hunks[0].lines.map((l) => [l.kind, l.text]),
    [
      ["del", "--- old rule"],
      ["add", "--- new rule"],
      ["ctx", "+++ kept"],
    ],
  )
})

test("new, deleted, renamed, mode change, binary", () => {
  const text = `diff --git a/new file.txt b/new file.txt
new file mode 100644
index 0000000..ce01362
--- /dev/null
+++ b/new file.txt
@@ -0,0 +1 @@
+hello
\\ No newline at end of file
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/a.txt b/b.txt
similarity index 90%
rename from a.txt
rename to b.txt
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
diff --git a/img.png b/img.png
index 1..2 100644
Binary files a/img.png and b/img.png differ
`
  const [added, deleted, renamed, mode, binary] = parseDiff(text)
  assert.deepEqual([added.status, added.oldPath, added.newPath], ["added", null, "new file.txt"])
  assert.equal(added.hunks[0].lines[0].noEol, true)
  assert.deepEqual([deleted.status, deleted.oldPath, deleted.newPath], ["deleted", "old.txt", null])
  assert.deepEqual([renamed.status, renamed.oldPath, renamed.newPath, renamed.similarity], ["renamed", "a.txt", "b.txt", 90])
  assert.equal(renamed.hunks.length, 0)
  assert.deepEqual([mode.oldMode, mode.newMode, mode.status], ["100644", "100755", "modified"])
  assert.equal(binary.binary, true)
})

test("line number columns: digits per side, none for a missing version", () => {
  const [f] = parseDiff(modified)
  // Старая версия до 10, новая до 11 (ханк `@@ -10 +11,0 @@`).
  assert.deepEqual(lineNumberDigits(f), { old: 2, new: 1 })
  const [added, deleted, renamed] = parseDiff(`diff --git a/n.txt b/n.txt
new file mode 100644
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+a
+b
diff --git a/o.txt b/o.txt
deleted file mode 100644
--- a/o.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/a.txt b/b.txt
similarity index 100%
rename from a.txt
rename to b.txt
`)
  assert.deepEqual(lineNumberDigits(added), { old: 0, new: 1 })
  assert.deepEqual(lineNumberDigits(deleted), { old: 1, new: 0 })
  assert.deepEqual(lineNumberDigits(renamed), { old: 0, new: 0 })
})

test("quoted paths with escapes and UTF-8 octets", () => {
  assert.equal(unquote(String.raw`\321\204\320\260\320\271\320\273.md`), "файл.md")
  assert.equal(unquote(String.raw`tab\there \"q\" back\\slash`), 'tab\there "q" back\\slash')
  assert.equal(headerPath(String.raw`"a/\321\204.md"`), "ф.md")
  assert.equal(headerPath("/dev/null"), null)
  const [f] = parseDiff(String.raw`diff --git "a/\321\204 1.md" "b/\321\204 2.md"
similarity index 100%
rename from "\321\204 1.md"
rename to "\321\204 2.md"
`)
  assert.deepEqual([f.oldPath, f.newPath], ["ф 1.md", "ф 2.md"])
})

test("CRLF: \\r is not part of the text", () => {
  const [f] = parseDiff("diff --git a/w.txt b/w.txt\r\n--- a/w.txt\n+++ b/w.txt\n@@ -1 +1 @@\n-a\r\n+b\r\n")
  assert.deepEqual(
    f.hunks[0].lines.map((l) => l.text),
    ["a", "b"],
  )
})

test("conflict (diff --cc): lines by sign in any parent column", () => {
  const [f] = parseDiff(`diff --cc c.txt
index 1,2..0
--- a/c.txt
+++ b/c.txt
@@@ -1,1 -1,1 +1,5 @@@
++<<<<<<< HEAD
 +ours
++=======
+ theirs
++>>>>>>> topic
`)
  assert.equal(f.combined, true)
  assert.equal(f.newPath, "c.txt")
  assert.deepEqual(
    f.hunks[0].lines.map((l) => [l.kind, l.text]),
    [
      ["add", "<<<<<<< HEAD"],
      ["add", "ours"],
      ["add", "======="],
      ["add", "theirs"],
      ["add", ">>>>>>> topic"],
    ],
  )
})

test("empty input and text without diff headers", () => {
  assert.deepEqual(parseDiff(""), [])
  assert.deepEqual(parseDiff("warning: something\n"), [])
})

test("split rows pair deletions with additions", () => {
  const [f] = parseDiff(modified)
  const rows = splitRows(f.hunks[0]).map((r) => [r.left?.text ?? null, r.right?.text ?? null])
  assert.deepEqual(rows, [
    ["one", "one"],
    ["two", "TWO"],
    ["three", "three!"],
    [null, "four"],
    ["five", "five"],
  ])
  const pairs = pairedLines(f.hunks[0])
  const two = f.hunks[0].lines[1]
  assert.equal(pairs.get(two)?.text, "TWO")
})

test("changed range: common prefix and suffix", () => {
  assert.deepEqual(changedRange("const a = 1", "const a = 2"), [10, 11])
  assert.deepEqual(changedRange("three", "three!"), [5, 5])
  assert.deepEqual(changedRange("three!", "three"), [5, 6])
  assert.equal(changedRange("same", "same"), null)
  // Строка переписана целиком: не выделяем.
  assert.equal(changedRange("abcdef", "xyz"), null)
  assert.equal(changedRange("export const first = 1", "export function f1(a: number): number { return a + 1 } // line 1"), null)
})
