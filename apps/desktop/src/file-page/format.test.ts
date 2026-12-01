import assert from "node:assert/strict"
import test from "node:test"

import { fileKind, joinText, localLink, splitText } from "./format.ts"

test("вид файла по имени", () => {
  assert.equal(fileKind("/a/b.PNG"), "image")
  assert.equal(fileKind("/a/page.htm"), "html")
  assert.equal(fileKind("/a/План.md"), "markdown")
  assert.equal(fileKind("/a/main.rs"), "text")
  assert.equal(fileKind("/a/Makefile"), "text")
  assert.equal(fileKind("/a/.env"), "text")
})

test("BOM и CRLF возвращаются байт в байт", () => {
  for (const raw of ["\uFEFFa\r\nб\r\n", "a\nb", "a\r\nb\nc", "", "\uFEFF"]) {
    const { format, text } = splitText(raw)
    assert.equal(joinText(format, text), raw, JSON.stringify(raw))
  }
  assert.deepEqual(splitText("\uFEFFx\r\n").format, { bom: true, eol: "\r\n" })
  assert.deepEqual(splitText("x\n").format, { bom: false, eol: "\n" })
})

test("ссылки Markdown: локальные абсолютным путём, внешние и якоря дают null", () => {
  assert.equal(localLink("b.md", "/d/a.md"), "/d/b.md")
  assert.equal(localLink("../x/%D0%BF.md#h", "/d/e/a.md"), "/d/x/п.md")
  assert.equal(localLink("/etc/hosts", "/d/a.md"), "/etc/hosts")
  assert.equal(localLink("https://e.com", "/d/a.md"), null)
  assert.equal(localLink("mailto:a@b", "/d/a.md"), null)
  assert.equal(localLink("#top", "/d/a.md"), null)
})
