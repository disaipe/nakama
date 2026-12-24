// Тесты src/properties.ts: разбор свойств и точечные правки.
import assert from "node:assert/strict"
import { test } from "node:test"

import { addItems, addProp, countTags, formatValue, hasKey, parseProperties, quoteOf, removeItem, removeProp, renameKey, segmentsOf, setRaw, setText } from "../src/properties.ts"

type Edits = { from: number; to: number; insert: string }[]
const apply = (text: string, edits: Edits) => [...edits].sort((a, b) => b.from - a.from).reduce((s, e) => s.slice(0, e.from) + e.insert + s.slice(e.to), text)
const doc = (yaml: string) => `---\n${yaml}\n---\nтекст\n`
const prop = (text: string, key: string) => parseProperties(text).props.find((p) => p.key === key)!
/** Правка даёт ровно этот YAML и он снова разбирается. */
const gives = (text: string, edits: Edits, yaml: string) => {
  const next = apply(text, edits)
  assert.equal(next, doc(yaml))
  assert.equal(parseProperties(next).error, null)
}

const SAMPLE = `# о заметке
title: "Имя"  # комментарий
Связано: '[[A]]'
n: 1.0
пусто:
tags: [a, "b c"]
list:
  - x # первый
  - y
deep:
  k: v
text: |
  раз
  два`

test("разбор: виды значений, исходная запись чисел, кириллица в ключах", () => {
  const p = parseProperties(doc(SAMPLE))
  assert.equal(p.error, null)
  assert.deepEqual(p.props.map((x) => [x.key, x.kind, x.kind === "list" ? x.items : x.text]), [
    ["title", "text", "Имя"],
    ["Связано", "text", "[[A]]"],
    ["n", "text", "1.0"],
    ["пусто", "text", ""],
    ["tags", "list", ["a", "b c"]],
    ["list", "list", ["x", "y"]],
    ["deep", "complex", "k: v"],
    ["text", "complex", "| раз два"],
  ])
})

test("разбор: нет frontmatter, пустой, теги строкой, якоря и псевдонимы", () => {
  assert.equal(parseProperties("текст").block, null)
  assert.equal(parseProperties("---\nтекст").block, null)
  assert.deepEqual(parseProperties("---\n---\n"), { block: { from: 0, bodyFrom: 4, bodyTo: 4, to: 7 }, props: [], error: null })
  assert.deepEqual(prop(doc("tags: a, b"), "tags").items, ["a", "b"])
  assert.deepEqual(prop(doc("tags:"), "tags").items, [])
  assert.deepEqual(prop(doc("Tags: ['#x']"), "Tags").items, ["x"])
  assert.deepEqual(parseProperties(doc("a: &q 1\nb: *q\nc: !!str 2\nd: [1, [2]]\ne: [&z 1]")).props.map((x) => x.kind), ["complex", "complex", "complex", "complex", "complex"])
  assert.equal(parseProperties("\uFEFF" + doc("a: 1")).props[0].valueFrom, 8)
})

test("ошибки: код и строка файла", () => {
  const err = (yaml: string) => parseProperties(doc(yaml)).error
  assert.deepEqual(err("a: 1\nb: c: d"), { code: "BLOCK_AS_IMPLICIT_KEY", line: 3 })
  assert.deepEqual(err("a: 1\na: 2"), { code: "DUPLICATE_KEY", line: 3 })
  assert.equal(err('a: "x')?.code, "MISSING_CHAR")
  assert.equal(err("просто текст")?.code, "NOT_MAP")
  assert.equal(err("{a: 1}")?.code, "NOT_MAP")
})

test("значение: кавычки и комментарий остаются, соседние строки не меняются", () => {
  const text = doc(SAMPLE)
  const t = prop(text, "title")
  assert.equal(quoteOf(text, t), '"')
  gives(text, setText(t, "Другое", '"'), SAMPLE.replace('"Имя"', '"Другое"'))
  gives(text, setText(prop(text, "Связано"), "it's", "'"), SAMPLE.replace("'[[A]]'", "'it''s'"))
  gives(text, setText(prop(text, "пусто"), "да", ""), SAMPLE.replace("пусто:", "пусто: да"))
  gives(text, setText(prop(text, "n"), "", ""), SAMPLE.replace("n: 1.0", "n:"))
  gives(text, setText(t, "", '"'), SAMPLE.replace('title: "Имя"', "title:"))
  assert.equal(apply(text, setRaw(t, '"Имя"')), text)
})

test("запись значения читается обратно тем же текстом", () => {
  for (const flow of [false, true]) {
    for (const s of ["слово", "a: b", "a #b", "[[x]]", "- x", "@x", "it's", 'с "кавычками"', "a, b", "{", "*x", "&x", "!x", "| x", "2026-12-24", "5", "true", "~", "\\", "x:", "#x", "%", "?", "--- x", "a]"]) {
      const yaml = flow ? `list: [${formatValue(s, "", true)}]` : `k: ${formatValue(s)}`
      const p = parseProperties(doc(yaml))
      assert.equal(p.error, null, yaml)
      assert.equal(flow ? p.props[0].items[0] : p.props[0].text, s, yaml)
    }
  }
  assert.equal(formatValue("2026-12-24"), "2026-12-24")
  assert.equal(formatValue("https://example.com/a"), "https://example.com/a")
})

test("список в строку: добавить и убрать", () => {
  const text = doc(SAMPLE)
  const t = prop(text, "tags")
  gives(text, addItems(text, t, ["d", "a", "e, f"]), SAMPLE.replace('"b c"]', '"b c", d, "e, f"]'))
  gives(text, removeItem(text, t, 0), SAMPLE.replace('a, "b c"', '"b c"'))
  gives(text, removeItem(text, t, 1), SAMPLE.replace(', "b c"', ""))
  const one = doc("tags: [a]")
  gives(one, removeItem(one, prop(one, "tags"), 0), "tags: []")
  const none = doc("tags: []\nx: 1")
  gives(none, addItems(none, prop(none, "tags"), ["a"]), "tags: [a]\nx: 1")
})

test("список строками: добавить и убрать", () => {
  const text = doc(SAMPLE)
  const l = prop(text, "list")
  gives(text, addItems(text, l, ["z"]), SAMPLE.replace("  - y", "  - y\n  - z"))
  gives(text, removeItem(text, l, 0), SAMPLE.replace("  - x # первый\n", ""))
  gives(text, removeItem(text, l, 1), SAMPLE.replace("\n  - y", ""))
  const one = doc("tags:\n- a\nx: 1")
  gives(one, removeItem(one, prop(one, "tags"), 0), "tags: []\nx: 1")
  const note = doc("tags: # мои\n- a\nx: 1")
  gives(note, removeItem(note, prop(note, "tags"), 0), "tags: [] # мои\nx: 1")
})

test("теги одним значением и пустые", () => {
  const text = doc("tags: a, b")
  gives(text, addItems(text, prop(text, "tags"), ["c"]), "tags: [a, b, c]")
  gives(text, removeItem(text, prop(text, "tags"), 0), "tags: [b]")
  const empty = doc("tags:")
  gives(empty, addItems(empty, prop(empty, "tags"), ["два слова"]), "tags: [два слова]")
})

test("имя: замена, кавычки, занятое имя", () => {
  const text = doc("a: 1\nb: 2")
  const p = parseProperties(text)
  gives(text, renameKey(p.props[0], "новое имя"), "новое имя: 1\nb: 2")
  gives(text, renameKey(p.props[0], "a: b"), '"a: b": 1\nb: 2')
  assert.equal(hasKey(p, "b", p.props[0]), true)
  assert.equal(hasKey(p, "a", p.props[0]), false)
})

test("удаление: все строки свойства, последнее вместе с блоком", () => {
  const text = doc(SAMPLE)
  const p = parseProperties(text)
  gives(text, removeProp(text, p, prop(text, "list")), SAMPLE.replace("list:\n  - x # первый\n  - y\n", ""))
  gives(text, removeProp(text, p, prop(text, "text")), SAMPLE.replace("\ntext: |\n  раз\n  два", ""))
  const one = doc("a: 1")
  assert.equal(apply(one, removeProp(one, parseProperties(one), prop(one, "a"))), "текст\n")
  const note = doc("# важно\na: 1")
  gives(note, removeProp(note, parseProperties(note), prop(note, "a")), "# важно")
})

test("новое свойство: в конец блока; без frontmatter блок появляется, удаление возвращает файл", () => {
  const text = doc("a: 1")
  gives(text, addProp(text, parseProperties(text), "b"), "a: 1\nb:")
  for (const plain of ["текст\n", "", "\uFEFFтекст"]) {
    const next = apply(plain, addProp(plain, parseProperties(plain), "tags"))
    const p = parseProperties(next)
    assert.deepEqual(p.props.map((x) => x.key), ["tags"])
    assert.equal(apply(next, removeProp(next, p, p.props[0])), plain)
  }
})

test("segmentsOf: адреса и wiki внутри текста", () => {
  const seg = (s: string, wiki = true) => segmentsOf(s, wiki).map((x) => [x.text, x.link?.kind ?? null, x.link?.url ?? null])
  assert.deepEqual(seg("см. [[Папка/Имя#Р|подпись]], https://e.com/a."), [
    ["см. ", null, null],
    ["подпись", "wiki", "Папка/Имя#Р"],
    [", ", null, null],
    ["https://e.com/a", "url", "https://e.com/a"],
    [".", null, null],
  ])
  assert.deepEqual(seg("[[A]]", false), [["[[A]]", null, null]])
  assert.deepEqual(seg(""), [])
})

test("countTags: документы, регистр, порядок", () => {
  assert.deepEqual(countTags([["a", "b"], ["B", "b"], ["b"]]), [{ tag: "b", count: 3 }, { tag: "a", count: 1 }])
})
