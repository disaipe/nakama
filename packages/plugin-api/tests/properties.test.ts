// Тесты src/properties.ts: свойства отдельно от текста при показе файла.
import assert from "node:assert/strict"
import { test } from "node:test"

import { segmentsOf, splitProperties } from "../src/properties.ts"

test("splitProperties: свойства отдельно от текста, CRLF и BOM", () => {
  for (const text of ["---\na: 1\n---\n# Текст\n", "---\r\na: 1\r\n---\r\n# Текст\r\n", "\uFEFF---\na: 1\n---\n# Текст\n"]) {
    const d = splitProperties(text)
    assert.deepEqual(d.model?.props.map((p) => [p.key, p.text]), [["a", "1"]])
    assert.equal(d.body, "# Текст\n")
  }
})

test("splitProperties: без свойств текст прежний, черта в начале остаётся чертой", () => {
  for (const text of ["# Текст\r\n", "", "---\nпросто текст\n---\nещё\n", "---\nне закрыто\n"]) {
    assert.deepEqual(splitProperties(text), { model: null, yaml: "", body: text })
  }
})

test("splitProperties: YAML с ошибкой: текст как в файле", () => {
  const d = splitProperties("---\ntitle: a: b\n---\nтекст")
  assert.equal(d.model?.error?.code, "BLOCK_AS_IMPLICIT_KEY")
  assert.equal(d.yaml, "title: a: b")
  assert.equal(d.body, "текст")
})

test("segmentsOf: подпись wiki-ссылки", () => {
  const label = (s: string) => segmentsOf(s, true)[0].text
  assert.equal(label("[[Папка/Имя.md#Раздел]]"), "Папка/Имя › Раздел")
  assert.equal(label("[[#Раздел]]"), "Раздел")
  assert.equal(label("[[Имя|подпись]]"), "подпись")
})
