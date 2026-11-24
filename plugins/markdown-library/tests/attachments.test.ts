// Тесты src/attachments.ts: node --test tests/attachments.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { attachmentLink, encodeLinkPath, hasFileUris, hasOnlyFileUris, movedKeys, numberedName, pastedName, relativePath } from "../src/attachments.ts"

test("relativePath", () => {
  assert.equal(relativePath("Личное/Машина.md", "Личное/_attachments/a.png"), "_attachments/a.png")
  assert.equal(relativePath("Личное/Машина.md", "a.png"), "../a.png")
  assert.equal(relativePath("a/b/c.md", "a/x/y.png"), "../x/y.png")
  assert.equal(relativePath("note.md", "att/a.png"), "att/a.png")
  assert.equal(relativePath("note.md", "a.png"), "a.png")
})

test("encodeLinkPath и attachmentLink", () => {
  assert.equal(encodeLinkPath("Pasted image 1.png"), "Pasted%20image%201.png")
  assert.equal(encodeLinkPath("а (1)%.pdf"), "а%20%281%29%25.pdf")
  assert.equal(attachmentLink("Личное/Машина.md", "Личное/_att/Фото 1.png"), "![](_att/Фото%201.png)")
  assert.equal(attachmentLink("n.md", "docs/Счёт [2].pdf"), "[Счёт \\[2\\].pdf](docs/Счёт%20[2].pdf)")
})

test("pastedName: своё имя или «Pasted image …»", () => {
  const now = new Date(2026, 10, 20, 15, 3, 9)
  assert.equal(pastedName("", "image/png", now), "Pasted image 20261120150309.png")
  assert.equal(pastedName("image.png", "image/png", now), "Pasted image 20261120150309.png")
  assert.equal(pastedName("", "image/jpeg", now), "Pasted image 20261120150309.jpg")
  assert.equal(pastedName("отчёт.pdf", "application/pdf", now), "отчёт.pdf")
  assert.equal(pastedName("a/b.png", "image/png", now), "a_b.png")
})

test("numberedName", () => {
  assert.equal(numberedName("a.png", 0), "a.png")
  assert.equal(numberedName("a.tar.gz", 2), "a.tar 2.gz")
  assert.equal(numberedName("README", 1), "README 1")
})

test("hasFileUris", () => {
  assert.ok(hasFileUris("file:///home/u/a.png\r\n"))
  assert.ok(hasFileUris("# comment\nfile:///x"))
  assert.ok(!hasFileUris("https://example.com/x.png"))
})

test("movedKeys: переименование и удаление", () => {
  const m = { "/n/a.md": "full", "/n/dir/b.md": "column", "/n/dir2/c.md": "full" }
  assert.deepEqual(movedKeys(m, "/n/dir", "/n/new"), { "/n/a.md": "full", "/n/new/b.md": "column", "/n/dir2/c.md": "full" })
  assert.deepEqual(movedKeys(m, "/n/a.md", null), { "/n/dir/b.md": "column", "/n/dir2/c.md": "full" })
})

test("hasOnlyFileUris: текст — только адреса file://", () => {
  assert.ok(hasOnlyFileUris("file:///home/u/a.png"))
  assert.ok(hasOnlyFileUris("file:///a\nfile:///b\n"))
  assert.ok(!hasOnlyFileUris("см. file:///a"))
  assert.ok(!hasOnlyFileUris(""))
})
