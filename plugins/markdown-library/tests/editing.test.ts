// Тесты таблиц, ссылок, оформления и меню «/»: node --test tests/editing.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { ensureSyntaxTree } from "@codemirror/language"
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state"

import { toggleMark, toggleWrapText } from "../src/format.ts"
import { wikiTargets } from "../src/link-complete.ts"
import { displayUrl, formatUrl, headingLine, linkAt, linkEditSpec, pasteUrlSpec, slugOf, splitAnchor, unlinkSpec } from "../src/link-edit.ts"
import { inlineHtml } from "../src/inline-html.ts"
import { activeLines } from "../src/live-preview.ts"
import { filterItems, slashQuery, SLASH_ITEMS, tableSize, withBlockMark } from "../src/slash.ts"
import { tableAt } from "../src/table-edit.ts"
import { cellSource } from "../src/table-widget.ts"
import {
  cellAt,
  deleteColumn,
  deleteRow,
  displayWidth,
  formatTable,
  insertColumn,
  insertRow,
  moveColumn,
  moveRow,
  parseTable,
  setAlign,
  splitRow,
  tsvToTable,
} from "../src/table.ts"

function state(doc: string, anchor = 0, head = anchor) {
  const s = EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [markdown({ base: markdownLanguage })] })
  // Под нагрузкой первый разбор не успевает: дочитать и взять состояние с полным деревом.
  ensureSyntaxTree(s, doc.length, 5000)
  return s.update({}).state
}

/** Применить правку и вернуть текст и выделение. */
function apply(s: EditorState, spec: TransactionSpec | null) {
  assert.ok(spec, "ожидалась правка")
  const next = s.update(spec).state
  return { doc: next.doc.toString(), from: next.selection.main.from, to: next.selection.main.to }
}

// ---------- таблицы ----------

test("splitRow: крайние | необязательны, \\| не граница", () => {
  assert.deepEqual(splitRow("| a | b \\| c |").map((c) => c.text), ["a", "b \\| c"])
  assert.deepEqual(splitRow("a | b").map((c) => c.text), ["a", "b"])
  assert.deepEqual(splitRow("|  |x|").map((c) => c.text), ["", "x"])
  const [first] = splitRow("|  |x|")
  assert.equal(first.textFrom, 2)
})

test("parseTable + formatTable: выравнивание колонок и разделителя, широкие символы", () => {
  const m = parseTable(["| Имя | b |", "|:-|-:|", "| Длинное значение | 1 |", "| 中文 | 22 |"])!
  assert.deepEqual(m.aligns, ["left", "right"])
  assert.deepEqual(formatTable(m), [
    "| Имя              |   b |",
    "| :--------------- | --: |",
    "| Длинное значение |   1 |",
    "| 中文             |  22 |",
  ])
  assert.equal(displayWidth("中文"), 4)
  assert.equal(parseTable(["| a |", "| b |"]), null)
})

test("parseTable: лишние ячейки строки тела не теряются", () => {
  const m = parseTable(["| a | b |", "| - | - |", "| 1 | 2 | 3 |", "| x |"])!
  assert.deepEqual(m.rows, [["a", "b", ""], ["1", "2", "3"], ["x", "", ""]])
})

test("операции: строки, колонки, перенос, выравнивание", () => {
  const m = parseTable(["| a | b |", "| - | - |", "| 1 | 2 |", "| 3 | 4 |"])!
  assert.deepEqual(insertRow(m, 2).rows, [["a", "b"], ["1", "2"], ["", ""], ["3", "4"]])
  assert.deepEqual(deleteRow(m, 1).rows, [["a", "b"], ["3", "4"]])
  assert.equal(deleteRow(m, 0), m, "заголовок не удаляется")
  assert.deepEqual(insertColumn(m, 1).rows[0], ["a", "", "b"])
  assert.deepEqual(deleteColumn(m, 0).rows, [["b"], ["2"], ["4"]])
  assert.deepEqual(moveRow(m, 1, 1)!.rows, [["a", "b"], ["3", "4"], ["1", "2"]])
  assert.equal(moveRow(m, 1, -1), null, "тело не меняется местами с заголовком")
  const swapped = moveColumn(setAlign(m, 0, "center"), 0, 1)!
  assert.deepEqual(swapped.rows[1], ["2", "1"])
  assert.deepEqual(swapped.aligns, ["none", "center"])
})

test("cellAt: колонка позиции в строке", () => {
  assert.equal(cellAt("| a | b |", 2), 0)
  assert.equal(cellAt("| a | b |", 5), 1)
  assert.equal(cellAt("| a | b |", 99), 1)
})

test("tableAt: таблица в цитате, строка и колонка курсора", () => {
  const doc = "текст\n\n> | a | b |\n> | - | - |\n> | 1 | 2 |\n"
  const pos = doc.indexOf("2")
  const t = tableAt(state(doc, pos), pos)!
  assert.equal(t.prefix, "> ")
  assert.equal(t.row, 1)
  assert.equal(t.col, 1)
  assert.equal(tableAt(state(doc, 1), 1), null)
})

test("tsvToTable: текст с табуляциями: таблица, | экранируется", () => {
  assert.deepEqual(tsvToTable("a\tb\n1\tx|y\n"), ["| a   | b    |", "| --- | ---- |", "| 1   | x\\|y |"])
  assert.equal(tsvToTable("одна строка\tбез второй"), null)
  assert.equal(tsvToTable("a\tb\n1\t2\t3"), null)
})

// ---------- ссылки ----------

test("linkAt: ссылка, картинка, wiki, адрес без подписи", () => {
  const doc = 'См. [Моя заметка](Папка/Моя%20заметка.md "t") и ![кот](cat.png), [[Другая|подпись]], https://x.ru'
  const s = state(doc)
  const l = linkAt(s, doc.indexOf("заметка]"))!
  assert.equal(l.kind, "link")
  assert.equal(l.text, "Моя заметка")
  assert.equal(l.url, "Папка/Моя%20заметка.md")
  assert.equal(linkAt(s, doc.indexOf("кот"))!.kind, "image")
  const w = linkAt(s, doc.indexOf("Другая"))!
  assert.equal(w.kind, "wiki")
  assert.equal(w.url, "Другая")
  assert.equal(w.text, "подпись")
  assert.equal(linkAt(s, doc.indexOf("x.ru"))!.kind, "url")
  assert.equal(linkAt(s, 1), null)
  assert.equal(linkAt(state("> [!note]\n> x"), 4), null, "[!note] выноски не ссылка")
})

test("linkEditSpec: новая ссылка, правка текста или адреса, остальное байт в байт", () => {
  const s = state("abc", 0, 3)
  assert.equal(apply(s, linkEditSpec(s, null, { from: 0, to: 3 }, { text: "abc", url: "Папка/Моя заметка.md" })).doc, "[abc](Папка/Моя%20заметка.md)")
  const doc = '[старый](a.md "заголовок")'
  const s2 = state(doc)
  const info = linkAt(s2, 2)!
  assert.equal(apply(s2, linkEditSpec(s2, info, info, { text: "новый [1]", url: info.url })).doc, '[новый \\[1\\]](a.md "заголовок")')
  assert.equal(apply(s2, linkEditSpec(s2, info, info, { text: "старый", url: "https://e.com/a b" })).doc, '[старый](<https://e.com/a b> "заголовок")')
  assert.equal(linkEditSpec(s2, info, info, { text: "старый", url: "a.md" }), null, "ничего не изменили, нет правки")
  const s3 = state("[[Цель]]")
  const w = linkAt(s3, 3)!
  assert.equal(apply(s3, linkEditSpec(s3, w, w, { text: "подпись", url: "Цель" })).doc, "[[Цель|подпись]]")
  const s4 = state("https://e.com")
  const u = linkAt(s4, 3)!
  assert.equal(apply(s4, linkEditSpec(s4, u, u, { text: "сайт", url: "https://e.com" })).doc, "[сайт](https://e.com)")
})

test("unlinkSpec, pasteUrlSpec", () => {
  const s = state("x [a\\]b](u.md) y")
  assert.equal(apply(s, unlinkSpec(linkAt(s, 4)!)).doc, "x a]b y")
  const s2 = state("текст ссылки", 0, 5)
  assert.equal(apply(s2, pasteUrlSpec(s2, "https://e.com/x")).doc, "[текст](https://e.com/x) ссылки")
  assert.equal(pasteUrlSpec(state("текст", 0, 0), "https://e.com"), null, "без выделения: обычная вставка")
  assert.equal(pasteUrlSpec(state("текст", 0, 5), "не адрес"), null)
})

test("formatUrl, displayUrl, якоря", () => {
  assert.equal(formatUrl("Папка/Моя заметка (1).md"), "Папка/Моя%20заметка%20%281%29.md")
  assert.equal(formatUrl("a%20b.md"), "a%20b.md", "закодированное не второй раз")
  assert.equal(formatUrl("100% готово.md"), "100%25%20готово.md")
  assert.equal(displayUrl("Моя%20заметка.md"), "Моя заметка.md")
  assert.deepEqual(splitAnchor("note.md#Раздел%20один"), { path: "note.md", anchor: "Раздел один" })
  assert.equal(slugOf("Раздел один!"), "раздел-один")
  const text = "# Начало\n```\n# не заголовок\n```\n## Раздел один\n"
  assert.equal(headingLine(text, "раздел-один"), 4)
  assert.equal(headingLine(text, "Раздел один"), 4)
  assert.equal(headingLine(text, "не заголовок"), -1)
})

test("wikiTargets: имя, если единственное, иначе путь", () => {
  assert.deepEqual(wikiTargets(["a/Note.md", "b/Note.md", "c/Other.md", "img/p.png"]), [
    { path: "a/Note.md", target: "a/Note" },
    { path: "b/Note.md", target: "b/Note" },
    { path: "c/Other.md", target: "Other" },
    { path: "img/p.png", target: "p.png" },
  ])
})

// ---------- оформление ----------

test("toggleMark: выделение, слово под курсором, снять повторно", () => {
  const s = state("один два", 0, 4)
  const bold = apply(s, toggleMark(s, "**"))
  assert.equal(bold.doc, "**один** два")
  assert.deepEqual([bold.from, bold.to], [2, 6])
  const s2 = state(bold.doc, bold.from, bold.to)
  assert.equal(apply(s2, toggleMark(s2, "**")).doc, "один два")
  const s3 = state("один два", 6)
  assert.equal(apply(s3, toggleMark(s3, "*")).doc, "один *два*")
  const s4 = state("a  ", 2)
  const empty = apply(s4, toggleMark(s4, "~~"))
  assert.equal(empty.doc, "a ~~~~ ")
  assert.equal(empty.from, 4)
  const s5 = state(" x ", 0, 3)
  assert.equal(apply(s5, toggleMark(s5, "**")).doc, " **x** ", "пробелы по краям снаружи")
})

// ---------- меню «/» ----------

test("slashQuery: в начале строки и после пробела, не внутри слова и адреса", () => {
  assert.deepEqual(slashQuery("/таб"), { at: 0, query: "таб" })
  assert.deepEqual(slashQuery("текст /h"), { at: 6, query: "h" })
  assert.deepEqual(slashQuery("> /"), { at: 2, query: "" })
  assert.equal(slashQuery("a/b"), null)
  assert.equal(slashQuery("https://x"), null)
})

test("filterItems и tableSize: поиск на обоих языках, размер таблицы", () => {
  const label = (i: { id: string }) => i.id
  assert.deepEqual(filterItems(SLASH_ITEMS, "табл", label).map((i) => i.id), ["table"])
  assert.deepEqual(filterItems(SLASH_ITEMS, "task", label).map((i) => i.id), ["task"])
  assert.ok(filterItems(SLASH_ITEMS, "выноска", label).length === 5)
  assert.deepEqual(tableSize("таблица4x3"), { rest: "таблица", cols: 4, rows: 3 })
  assert.deepEqual(tableSize("2х2"), { rest: "", cols: 2, rows: 2 })
  assert.equal(tableSize("h1"), null)
})

test("withBlockMark: метка блока заменяется, цитата и отступ сохраняются", () => {
  assert.deepEqual(withBlockMark("/h1", 0, 3, "# "), { text: "# ", cursor: 2 })
  assert.deepEqual(withBlockMark("- пункт /h2", 8, 11, "## "), { text: "## пункт ", cursor: 9 })
  assert.deepEqual(withBlockMark("> 1. текст /task", 11, 16, "- [ ] "), { text: "> - [ ] текст ", cursor: 14 })
})

// ---------- живой просмотр ----------

test("activeLines и inlineHtml", () => {
  const s = state("a\nb\nc", 2, 5)
  assert.deepEqual([...activeLines(s)], [2, 3])
  assert.equal(inlineHtml("**ж** *к* `<b>` [t](u) ~~x~~ a\\|b"), '<strong>ж</strong> <em>к</em> <code class="ml-lp-inline-code">&lt;b&gt;</code> <span class="ml-lp-link">t</span> <del>x</del> a|b')
})

// ---------- ячейки таблицы-виджета ----------

test("cellSource: | экранируется, \\| нет, перенос как <br>", () => {
  assert.equal(cellSource("a|b"), "a\\|b")
  assert.equal(cellSource("a\\|b"), "a\\|b")
  assert.equal(cellSource("||"), "\\|\\|")
  assert.equal(cellSource("a\\\\|b"), "a\\\\\\|b", "\\\\ перед |: сама косая, | экранируется")
  assert.equal(cellSource("раз\nдва"), "раз<br>два")
})

test("toggleWrapText: слово под кареткой, выделение, снять повторно", () => {
  assert.deepEqual(toggleWrapText("один два", 1, 1, "**"), { text: "**один** два", start: 3, end: 3 })
  const on = toggleWrapText("один два", 5, 8, "*")
  assert.deepEqual(on, { text: "один *два*", start: 6, end: 9 })
  assert.deepEqual(toggleWrapText(on.text, on.start, on.end, "*"), { text: "один два", start: 5, end: 8 })
  assert.deepEqual(toggleWrapText("a ", 2, 2, "~~"), { text: "a ~~~~", start: 4, end: 4 })
  assert.deepEqual(toggleWrapText("**x**", 0, 5, "**"), { text: "x", start: 0, end: 1 })
})

test("inlineHtml: картинки ячейки таблицы", () => {
  const slots = (html: string) => [...html.matchAll(/<span class="ml-cell-image" data-ml-cell-image ([^>]*)><\/span>/g)].map((m) => m[1])
  // Без `images`: как раньше, подпись.
  assert.equal(inlineHtml("![кот](a.png)"), "кот")
  assert.deepEqual(slots(inlineHtml("x ![кот](a.png) y", { images: true })), ['data-kind="md" data-src="a.png" data-alt="кот"'])
  assert.deepEqual(slots(inlineHtml("![](<my pic.png>) ![](https://e.x/i)", { images: true })), [
    'data-kind="md" data-src="my pic.png" data-alt=""',
    'data-kind="md" data-src="https://e.x/i" data-alt=""',
  ])
  assert.deepEqual(slots(inlineHtml('![a](pasted%2001.png "t")', { images: true })), ['data-kind="md" data-src="pasted%2001.png" data-alt="a"'])
  // Не картинка и картинка в коде: как раньше.
  assert.equal(inlineHtml("![d](doc.md)", { images: true }), "d")
  assert.equal(inlineHtml("`![](a.png)`", { images: true }), '<code class="ml-lp-inline-code">![](a.png)</code>')
  // Wiki: только при настройке; `\|` размера в таблице.
  assert.deepEqual(slots(inlineHtml("![[a.png\\|300]]", { images: true, wiki: true })), ['data-kind="wiki" data-src="a.png" data-alt="a.png" data-width="300"'])
  assert.deepEqual(slots(inlineHtml("![[a.png]]", { images: true, wiki: false })), [])
  assert.deepEqual(slots(inlineHtml("![[note]]", { images: true, wiki: true })), [])
  // Кавычки в пути экранированы.
  assert.deepEqual(slots(inlineHtml('![<b>](a".png)', { images: true })), ['data-kind="md" data-src="a&quot;.png" data-alt="&lt;b&gt;"'])
})
