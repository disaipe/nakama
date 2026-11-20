// Тесты src/highlight.ts: язык по имени файла, подсветка по строкам, выделение изменённой части.
import assert from "node:assert/strict"
import { test } from "node:test"

import { highlightLines, languageFor, markRange } from "../src/highlight.ts"

test("language by extension and file name", () => {
  for (const p of ["src/a.ts", "x.tsx", "lib.rs", "Dockerfile", "deploy/Dockerfile.prod", "a.md", ".env.local", "Cargo.lock"]) {
    assert.ok(languageFor(p), p)
  }
  for (const p of ["LICENSE", "image.png", "noext"]) assert.equal(languageFor(p), null, p)
})

test("tokens split by lines glue back into each line", () => {
  const lines = ["/* a", "   b */ const x = \"s\"", "", "function f() { return 1 }"]
  const out = highlightLines(lines, languageFor("a.js"))!
  assert.equal(out.length, lines.length)
  out.forEach((toks, i) => assert.equal(toks.map((t) => t.text).join(""), lines[i]))
  // Многострочный комментарий окрашен и во второй строке.
  assert.equal(out[1][0].cls, "git-tok-comment")
  assert.ok(out[3].some((t) => t.text === "function" && t.cls === "git-tok-keyword"))
})

test("unknown language — no highlighting", () => {
  assert.equal(highlightLines(["a"], null), null)
})

test("markRange cuts tokens at the changed part", () => {
  const toks = [{ text: "const", cls: "k" }, { text: " a = 1" }]
  const seg = markRange(toks, [3, 10])
  assert.deepEqual(
    seg.map((s) => [s.text, s.cls ?? "", !!s.mark]),
    [
      ["con", "k", false],
      ["st", "k", true],
      [" a = ", "", true],
      ["1", "", false],
    ],
  )
  assert.equal(markRange(toks, null), toks)
})
