// Правки с новыми строками в файле с CRLF: переводы строк как в файле, курсор там же, где с LF.
import assert from "node:assert/strict"
import { test } from "node:test"

import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { ensureSyntaxTree } from "@codemirror/language"
import { EditorState, type TransactionSpec } from "@codemirror/state"
import type { EditorView } from "@codemirror/view"

import { wrapCodeBlock } from "../src/block-format.ts"
import { docText } from "../src/doc-text.ts"
import { insertBlock } from "../src/slash.ts"
import { runTableOp } from "../src/table-edit.ts"

/** Одна и та же правка в файле с LF и с CRLF. */
function both(doc: string, at: number, run: (view: EditorView) => void) {
  const [lf, crlf] = ["\n", "\r\n"].map((sep) => {
    const s = EditorState.create({
      doc: doc.replace(/\n/g, sep),
      selection: { anchor: at },
      extensions: [markdown({ base: markdownLanguage }), EditorState.lineSeparator.of(sep)],
    })
    ensureSyntaxTree(s, s.doc.length, 5000)
    const view = {
      state: s.update({}).state,
      dispatch(spec: TransactionSpec) {
        this.state = this.state.update(spec).state
      },
    }
    run(view as unknown as EditorView)
    return view.state
  })
  assert.notEqual(lf.sliceDoc(), doc)
  assert.equal(crlf.sliceDoc(), lf.sliceDoc().replace(/\n/g, "\r\n"))
  assert.deepEqual(crlf.selection.toJSON(), lf.selection.toJSON())
}

const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |\n\nтекст\n"

test("таблица: новая строка", () => both(TABLE, 24, (v) => assert.ok(runTableOp(v, "rowBelow"))))

test("меню «/»: блок вместо пустой строки и под текстом", () => {
  for (const at of [0, 6]) both("\nабзац\nещё\n", at, (v) => insertBlock(v, { from: at, to: at }, ["```", "", "```"], { line: 1, from: 0 }))
})

test("блок кода вокруг строк", () => both("раз\nдва\nтри\n", 5, (v) => v.dispatch(wrapCodeBlock(v.state))))

test("docText: любые переводы строк, длина считает их одним символом", () => {
  const t = docText("a\r\nb\nc\rd")
  assert.equal(t.lines, 4)
  assert.equal(t.length, 7)
})
