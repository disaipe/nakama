// Тесты src/highlight.ts: подсветка кода в просмотре.
import assert from "node:assert/strict"
import { test } from "node:test"

import { splitLines, tokenize } from "../src/highlight.ts"

const cls = (code: string, lang: string) =>
  Object.fromEntries((tokenize(code, lang) ?? []).filter((t) => t.cls).map((t) => [t.text, t.cls]))

test("tokens glue back into the original code", () => {
  const code = "<?php\n// комментарий\nfunction f(int $a): string {\n  return \"x\" . $a;\n}\n"
  assert.equal(tokenize(code, "php")!.map((t) => t.text).join(""), code)
})

test("PHP: keywords, strings, comments", () => {
  const c = cls('<?php\n// note\nfunction f() { return "x"; }', "php")
  assert.equal(c["function"], "ml-tok-keyword")
  assert.equal(c["return"], "ml-tok-keyword")
  assert.equal(c['"x"'], "ml-tok-string")
  assert.equal(c["// note"], "ml-tok-comment")
})

test("bash: comments, strings, keywords; language names are case-insensitive", () => {
  const c = cls('# установка\nif [ -f a ]; then echo "ok"; fi', "Bash")
  assert.equal(c["# установка"], "ml-tok-comment")
  assert.equal(c['"ok"'], "ml-tok-string")
  assert.equal(c["if"], "ml-tok-keyword")
})

test("aliases: sh, zsh, ts, yml, pgsql, blade", () => {
  for (const lang of ["sh", "zsh", "ts", "yml", "pgsql", "blade", "toml", "dockerfile", "diff"]) assert.ok(tokenize("x", lang), lang)
})

test("unknown language and no language — no highlighting", () => {
  assert.equal(tokenize("graph TD; A-->B", "mermaid"), null)
  assert.equal(tokenize("plain", ""), null)
})

test("splitLines: tokens by line, blank lines kept, trailing newline dropped", () => {
  const lines = splitLines([{ text: "a\n" }, { text: "/* x\ny */", cls: "c" }, { text: "\n\nb\n" }])
  assert.deepEqual(lines, [[{ text: "a" }], [{ text: "/* x", cls: "c" }], [{ text: "y */", cls: "c" }], [], [{ text: "b" }]])
  assert.deepEqual(splitLines([]), [[]])
})
