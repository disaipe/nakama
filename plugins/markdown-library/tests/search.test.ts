// Тесты src/search.ts: node --test tests/search.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { findInText, linksTo, snippet } from "../src/search.ts"

test("findInText: без учёта регистра, по строкам, с лимитом", () => {
  const m = findInText("Машина\r\nремонт машины\nМАШИНА и машина", "машин")
  assert.deepEqual(m.map((x) => [x.line, x.col]), [[0, 0], [1, 7], [2, 0], [2, 9]])
  assert.equal(findInText("aaa", "a", 2).length, 2)
  assert.equal(findInText("x", "").length, 0)
})

test("snippet: окно вокруг совпадения", () => {
  const text = "начало " + "x".repeat(200) + " ИСКОМОЕ слово " + "y".repeat(200)
  const [m] = findInText(text, "искомое")
  const s = snippet(m, 60)
  assert.equal(s.hit, "ИСКОМОЕ")
  assert.ok(s.before.startsWith("…") && s.after.endsWith("…"))
  assert.ok((s.before + s.hit + s.after).length <= 64)
  assert.deepEqual(snippet(findInText("короткая строка", "стр")[0]), { before: "короткая ", hit: "стр", after: "ока" })
})

test("linksTo: ссылки-пути, wiki, код не считается", () => {
  const files = ["Заметки/a.md", "Вложения/фото 1.png", "Другие папки/фото 1.png", "b.md"]
  const text = [
    "# Заголовок",
    "![](../Вложения/фото%201.png) и [x](</Вложения/фото 1.png>)",
    "`![](../Вложения/фото%201.png)`",
    "![[фото 1.png|200]] [ссылка](b.md)",
    "![](../Другие%20папки/фото%201.png)",
  ].join("\n")
  const m = linksTo(text, "Заметки/a.md", "Вложения/фото 1.png", files)
  assert.deepEqual(m.map((x) => [x.line, x.col]), [[1, 0], [1, 32], [3, 0]])
  assert.equal(m[2].text, "![[фото 1.png|200]] [ссылка](b.md)")
  // Одноимённые на одной глубине: [[фото 1.png]] — более короткий путь (Вложения/…).
  assert.deepEqual(linksTo("[[b]] [B](../b.md)", "Заметки/a.md", "b.md", files).map((x) => x.col), [0, 6])
})
