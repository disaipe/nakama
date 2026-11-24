// Тесты src/paths.ts: node --test tests/paths.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { extOf, fileKind, renamedFileName } from "../src/paths.ts"

test("fileKind и extOf", () => {
  assert.equal(fileKind("a/Заметка.md"), "note")
  assert.equal(fileKind("b.MARKDOWN"), "note")
  assert.equal(fileKind("_attachments/x.PNG"), "image")
  assert.equal(fileKind("x.svg"), "image")
  assert.equal(fileKind("Doc.Pdf"), "pdf")
  assert.equal(fileKind("archive.tar.gz"), "other")
  assert.equal(fileKind("README"), "other")
  assert.equal(extOf("archive.tar.gz"), "gz")
  assert.equal(extOf("dir.v1/README"), "")
  assert.equal(extOf(".hidden"), "")
})

test("renamedFileName: расширение сохраняется", () => {
  assert.equal(renamedFileName("План.md", "Новый план"), "Новый план.md")
  assert.equal(renamedFileName("План.md", "x.markdown"), "x.markdown")
  assert.equal(renamedFileName("photo.png", "фото"), "фото.png")
  assert.equal(renamedFileName("photo.png", "фото.PNG"), "фото.PNG")
  assert.equal(renamedFileName("photo.png", "v1.2"), "v1.2.png")
  assert.equal(renamedFileName("README", "README2"), "README2")
  assert.equal(renamedFileName("a.pdf", ""), "")
})
