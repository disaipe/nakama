import assert from "node:assert/strict"
import { test } from "node:test"

import { languageOf, pathFromHref, pathRef, resolveSessionPath, tokenLines, viewKind } from "../src/path-links.ts"

test("пути в коде строки: относительные, от дома, от корня, со строками", () => {
  assert.deepEqual(pathRef(".scratch/agent-sql-tools/task.md"), { path: ".scratch/agent-sql-tools/task.md" })
  assert.deepEqual(pathRef("~/.hermes/config.yaml"), { path: "~/.hermes/config.yaml" })
  assert.deepEqual(pathRef("/etc/nsswitch.conf"), { path: "/etc/nsswitch.conf" })
  assert.deepEqual(pathRef("../docs/a.md"), { path: "../docs/a.md" })
  assert.deepEqual(pathRef("node_modules/@scope/pkg/index.d.ts"), { path: "node_modules/@scope/pkg/index.d.ts" })
  assert.deepEqual(pathRef("apps/desktop/src/plugins/tabs.ts:43"), { path: "apps/desktop/src/plugins/tabs.ts", line: 43 })
  assert.deepEqual(pathRef("managed/assistant.yaml:43-55"), { path: "managed/assistant.yaml", line: 43, endLine: 55 })
  assert.deepEqual(pathRef("src/a.rs:12:7"), { path: "src/a.rs", line: 12 })
  assert.deepEqual(pathRef("config/.env.example"), { path: "config/.env.example" })
  assert.deepEqual(pathRef("  docs/x.md  "), { path: "docs/x.md" })
})

test("не пути: команды, ссылки, слова через косую, папки, выражения", () => {
  for (const s of [
    "npm run build",
    "and/or",
    "origin/master",
    "feat/x",
    "https://example.com/a.md",
    "MEDIA:/tmp/a.png",
    "package.json",
    "ctx.hermes.readText",
    ".scratch/agent-sql-tools/",
    "src/*.ts",
    "a/b.ts && c/d.ts",
    "$HOME/a.md",
    "~user/a.md",
    "1.2/3.4",
    "a//b.md",
    "fn(a/b.md)",
    "x/y.md:0",
    "",
  ]) {
    const r = pathRef(s)
    if (s === "x/y.md:0") assert.deepEqual(r, { path: "x/y.md" }, s)
    else assert.equal(r, null, s)
  }
})

test("пути в адресах Markdown-ссылок", () => {
  assert.deepEqual(pathFromHref("docs/tests.md"), { path: "docs/tests.md" })
  assert.deepEqual(pathFromHref("/home/u/out/07-summary.png"), { path: "/home/u/out/07-summary.png" })
  assert.deepEqual(pathFromHref("file:///home/u/snap/%D0%9E%D0%B1%D0%B7%D0%BE%D1%80.png"), { path: "/home/u/snap/Обзор.png" })
  assert.deepEqual(pathFromHref("docs/My%20Notes.md#part"), { path: "docs/My Notes.md" })
  assert.deepEqual(pathFromHref("src/a.ts:10"), { path: "src/a.ts", line: 10 })
  for (const h of [undefined, "", "#media:%2Ftmp%2Fa.png", "https://x.org/a.md", "mailto:a@b.c", "/charts/42", "/tax-notice/1/taxes/0"]) {
    assert.equal(pathFromHref(h), null, String(h))
  }
})

test("как показать файл и какой язык подсветки", () => {
  assert.equal(viewKind("/w/a.png"), "image")
  assert.equal(viewKind("/w/a.HTML"), "html")
  assert.equal(viewKind("/w/.scratch/x/task.md"), "markdown")
  assert.equal(viewKind("/w/src/a.ts"), "text")
  assert.equal(viewKind("/w/config/.env.example"), "text")
  assert.equal(viewKind("/w/Makefile"), "text")
  assert.equal(viewKind("/w/report.xlsx"), "external")
  assert.equal(viewKind("/w/doc.PDF"), "external")
  assert.equal(languageOf("/w/src/a.ts"), "ts")
  assert.equal(languageOf("/w/a.yaml"), "yaml")
  assert.equal(languageOf("/w/Dockerfile"), "dockerfile")
  assert.equal(languageOf("/w/.env.local"), "shell")
  assert.equal(languageOf("/w/x.conf"), "")
  assert.equal(languageOf("/w/Makefile"), "")
})

test("токены подсветки по строкам", () => {
  const text = "const a = 1\r\n/* x\ny */\n"
  const tokens = [{ text: "const", cls: "k" }, { text: " a = " }, { text: "1", cls: "n" }, { text: "\r\n" }, { text: "/* x\ny */", cls: "c" }, { text: "\n" }]
  assert.deepEqual(tokenLines(text, tokens), [
    [{ text: "const", cls: "k" }, { text: " a = " }, { text: "1", cls: "n" }],
    [{ text: "/* x", cls: "c" }],
    [{ text: "y */", cls: "c" }],
  ])
  assert.deepEqual(tokenLines("a\n\nb", null), [[{ text: "a" }], [], [{ text: "b" }]])
  assert.deepEqual(tokenLines("", null), [[]])
})

test("путь из ответа ACP-агента от папки сессии", () => {
  assert.equal(resolveSessionPath("docs/a.md", "/home/u/w"), "/home/u/w/docs/a.md")
  assert.equal(resolveSessionPath("./a/../b.md", "/home/u/w"), "/home/u/w/b.md")
  assert.equal(resolveSessionPath("../x.md", "/home/u/w"), "/home/u/x.md")
  assert.equal(resolveSessionPath("/etc/hosts", null), "/etc/hosts")
  assert.equal(resolveSessionPath("a.md", null), null)
  assert.equal(resolveSessionPath("~/a.md", "/home/u/w"), null)
  assert.equal(resolveSessionPath("a\nb", "/home/u/w"), null)
})
