// Тесты вида абзаца и отметок оформления для контекстного меню: node --test tests/block-format.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { ensureSyntaxTree } from "@codemirror/language"
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state"

import { activeBlock, inCodeBlock, lineKind, toggleBlock, wrapCodeBlock } from "../src/block-format.ts"
import { markActive } from "../src/format.ts"

function state(doc: string, anchor = 0, head = anchor, crlf = false) {
  const s = EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, head),
    extensions: [markdown({ base: markdownLanguage }), crlf ? EditorState.lineSeparator.of("\r\n") : []],
  })
  ensureSyntaxTree(s, doc.length, 5000)
  return s.update({}).state
}

function apply(s: EditorState, spec: TransactionSpec) {
  const next = s.update(spec).state
  return { doc: next.sliceDoc(), from: next.selection.main.from, to: next.selection.main.to }
}

/** Выделение от начала `a` до конца `b` (подстроки документа). */
const between = (doc: string, a: string, b: string) => state(doc, doc.indexOf(a), doc.indexOf(b) + b.length)

test("lineKind: метки строк, контейнер не мешает", () => {
  assert.equal(lineKind("# a"), "h1")
  assert.equal(lineKind("### a"), "h3")
  assert.equal(lineKind("#### a"), null)
  assert.equal(lineKind("- a"), "bullet")
  assert.equal(lineKind("* [x] a"), "task")
  assert.equal(lineKind("  > 2. a"), "numbered")
  assert.equal(lineKind("просто"), null)
})

test("toggleBlock: заголовок ставится и снимается, курсор остаётся в тексте", () => {
  const doc = "слово\n"
  const on = apply(state(doc, 2), toggleBlock(state(doc, 2), "h2"))
  assert.equal(on.doc, "## слово\n")
  assert.equal(on.from, 5)
  const s = state(on.doc, on.from)
  assert.equal(activeBlock(s), "h2")
  assert.equal(apply(s, toggleBlock(s, "h2")).doc, doc)
  // Другой уровень: замена метки, а не вторая метка.
  assert.equal(apply(s, toggleBlock(s, "h1")).doc, "# слово\n")
})

test("toggleBlock: списки по строкам выделения, пустые строки пропускаются", () => {
  const doc = "a\n\nb\nc\nхвост"
  const s = between(doc, "a", "c")
  assert.equal(apply(s, toggleBlock(s, "bullet")).doc, "- a\n\n- b\n- c\nхвост")
  assert.equal(apply(s, toggleBlock(s, "numbered")).doc, "1. a\n\n2. b\n3. c\nхвост")
  assert.equal(apply(s, toggleBlock(s, "task")).doc, "- [ ] a\n\n- [ ] b\n- [ ] c\nхвост")
  // Конец выделения в начале строки эту строку не захватывает.
  const t = state(doc, 0, doc.indexOf("c"))
  assert.equal(apply(t, toggleBlock(t, "bullet")).doc, "- a\n\n- b\nc\nхвост")
})

test("toggleBlock: смешанные строки: сначала включить у всех, повтор снимает", () => {
  const doc = "- a\nb"
  const s = between(doc, "-", "b")
  assert.equal(activeBlock(s), null)
  const on = apply(s, toggleBlock(s, "bullet")).doc
  assert.equal(on, "- a\n- b")
  const s2 = state(on, 0, on.length)
  assert.equal(activeBlock(s2), "bullet")
  assert.equal(apply(s2, toggleBlock(s2, "bullet")).doc, "a\nb")
  // Задача → список: метка заменяется целиком.
  const s3 = state("- [x] сделано", 8)
  assert.equal(apply(s3, toggleBlock(s3, "bullet")).doc, "- сделано")
})

test("toggleBlock: цитата добавляет и снимает `> ` у всех строк, пустые получают `>`", () => {
  const doc = "a\n\nb"
  const s = state(doc, 0, doc.length)
  const on = apply(s, toggleBlock(s, "quote")).doc
  assert.equal(on, "> a\n>\n> b")
  const s2 = state(on, 0, on.length)
  assert.equal(activeBlock(s2), "quote")
  assert.equal(apply(s2, toggleBlock(s2, "quote")).doc, doc)
})

test("toggleBlock: внутри цитаты метка ставится после `> `; CRLF и прочий текст байт в байт", () => {
  const doc = "> a\r\n> b\r\n"
  const s = state(doc, 0, doc.indexOf("b") + 1, true)
  assert.equal(apply(s, toggleBlock(s, "bullet")).doc, "> - a\r\n> - b\r\n")
})

test("toggleBlock: строки блока кода не трогаются", () => {
  const doc = "a\n```\ncode\n```\nb"
  const s = state(doc, 0, doc.length)
  assert.equal(apply(s, toggleBlock(s, "bullet")).doc, "- a\n```\ncode\n```\n- b")
  assert.ok(inCodeBlock(s, doc.indexOf("code")))
  assert.ok(!inCodeBlock(s, 0))
})

test("wrapCodeBlock: ограждения вокруг строк, выделение остаётся на тексте", () => {
  const doc = "до\nx = 1\ny = 2\nпосле"
  const s = between(doc, "x", "2")
  const r = apply(s, wrapCodeBlock(s))
  assert.equal(r.doc, "до\n```\nx = 1\ny = 2\n```\nпосле")
  assert.equal(r.doc.slice(r.from, r.to), "x = 1\ny = 2")
  // Пустая строка: пустой блок, курсор внутри.
  const e = state("a\n\nb", 2)
  const re = apply(e, wrapCodeBlock(e))
  assert.equal(re.doc, "a\n```\n\n```\nb")
  assert.equal(re.from, 6)
  // CRLF документа даёт CRLF у ограждений.
  const c = state("q\r\n", 0, 1, true)
  assert.equal(apply(c, wrapCodeBlock(c)).doc, "```\r\nq\r\n```\r\n")
})

test("markActive: курсор или выделение внутри оформления", () => {
  const doc = "a **жирный** и *курсив* `код` ~~нет~~"
  assert.ok(markActive(state(doc, doc.indexOf("жир") + 2), "**"))
  assert.ok(markActive(between(doc, "**", "й**"), "**"))
  assert.ok(!markActive(state(doc, 0), "**"))
  assert.ok(markActive(state(doc, doc.indexOf("курсив") + 1), "*"))
  assert.ok(!markActive(state(doc, doc.indexOf("курсив") + 1), "**"))
  assert.ok(markActive(state(doc, doc.indexOf("код") + 1), "`"))
  assert.ok(markActive(state(doc, doc.indexOf("нет") + 1), "~~"))
})
