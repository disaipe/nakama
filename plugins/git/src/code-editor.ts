/**
 * Редактор файла в просмотре изменений (CodeMirror 6 + @codemirror/merge), без React:
 *
 * - `split` — две колонки: слева версия для сравнения (только чтение), справа файл;
 * - `unified` — одна колонка: удалённые строки между редактируемыми, у блока — «Откатить»;
 * - `file` — весь файл, изменённые строки отмечены на полях, удаления — чертой.
 *
 * Переводы строк файла сохраняются: CRLF-файл правится с разделителем `\r\n`.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { getOriginalDoc, goToNextChunk, goToPreviousChunk, MergeView, originalDocChangeEffect, unifiedMergeView } from "@codemirror/merge"
import { indentOnInput, syntaxHighlighting } from "@codemirror/language"
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search"
import { ChangeSet, EditorSelection, EditorState, Prec, type Extension } from "@codemirror/state"
import { drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers, runScopeHandlers } from "@codemirror/view"

import { lineSeparatorOf } from "./edit-session.ts"
import { highlighter, languageFor } from "./highlight.ts"

export type EditorLayout = "split" | "unified" | "file"

export interface EditorOptions {
  parent: HTMLElement
  /** Путь файла — для подсветки по расширению. */
  file: string
  text: string
  base: string
  layout: EditorLayout
  /** Сворачивать неизменённые участки (выключен «Весь файл»). */
  collapse: boolean
  labels: { revert: string }
  onChange: () => void
  onSave: () => void
}

export interface CodeEditor {
  /** Редактор файла (в двух колонках — правый). */
  view: EditorView
  text(): string
  /** Заменить текст (версия с диска); остаётся в истории правок. */
  setText(text: string): void
  /** Новая версия для сравнения. */
  setBase(text: string): void
  /** Следующий или предыдущий блок изменений. */
  goChunk(dir: 1 | -1): void
  openSearch(): void
  destroy(): void
}

const theme = EditorView.theme({
  // Шрифт, размер и высота строки — как у просмотра diff (font-mono text-xs leading-5 обёртки).
  "&": { fontSize: "inherit", color: "var(--foreground)", backgroundColor: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit" },
  ".cm-content": { caretColor: "var(--foreground)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  ".cm-gutters": { backgroundColor: "var(--background)", color: "var(--muted-foreground)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 4px", minWidth: "3ch" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in oklch, var(--primary) 25%, transparent) !important",
  },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in oklch, oklch(0.83 0.16 85) 35%, transparent)" },
  ".cm-panels": { backgroundColor: "var(--background)", color: "var(--foreground)", borderColor: "var(--border)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-search": { fontSize: "13px", padding: "6px 4px", fontFamily: "var(--font-sans, inherit)" },
  ".cm-search input, .cm-search button": {
    border: "1px solid var(--border)",
    borderRadius: "6px",
    background: "transparent",
    color: "inherit",
    padding: "2px 8px",
  },
  ".cm-searchMatch": { backgroundColor: "color-mix(in oklch, oklch(0.83 0.16 85) 45%, transparent)" },
  ".cm-searchMatch-selected": { backgroundColor: "color-mix(in oklch, oklch(0.75 0.18 55) 75%, transparent)" },
})

/** Латинская буква или цифра физической клавиши: `KeyZ` → `z`. */
const latinOf = (code: string) => /^Key([A-Z])$/.exec(code)?.[1].toLowerCase() ?? /^Digit(\d)$/.exec(code)?.[1]

/**
 * Сочетания в любой раскладке (как в markdown-library): в русской Ctrl+Z приходит как «я», и
 * WebKitGTK не даёт CodeMirror кода клавиши — повторяем событие с латинской буквой.
 */
const layoutIndependentKeys = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      if (!(event.ctrlKey || event.metaKey)) return false
      if (event.key.length !== 1 || /^[\x20-\x7e]$/.test(event.key)) return false
      const latin = latinOf(event.code)
      if (!latin) return false
      const key = event.shiftKey ? latin.toUpperCase() : latin
      const copy = new KeyboardEvent("keydown", {
        key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
      })
      Object.defineProperty(copy, "keyCode", { value: key.toUpperCase().charCodeAt(0) })
      if (!runScopeHandlers(view, copy, "editor")) return false
      event.preventDefault()
      return true
    },
  }),
)

/** Общее для обеих сторон: подсветка, номера строк. */
function common(file: string): Extension {
  return [theme, lineNumbers(), syntaxHighlighting(highlighter), languageFor(file) ?? []]
}

/** Сторона, которую правят. */
function editable(o: EditorOptions, sep: string | undefined, extra: Extension): Extension {
  return [
    sep ? EditorState.lineSeparator.of(sep) : [],
    common(o.file),
    layoutIndependentKeys,
    history(),
    drawSelection(),
    highlightActiveLineGutter(),
    indentOnInput(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([
      { key: "Mod-s", run: () => (o.onSave(), true), preventDefault: true },
      { key: "F7", run: goToNextChunk, shift: goToPreviousChunk, preventDefault: true },
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) o.onChange()
    }),
    EditorView.contentAttributes.of({ "data-testid": "git-editor-content", spellcheck: "false" }),
    extra,
  ]
}

function revertButton(label: string) {
  const b = document.createElement("button")
  b.type = "button"
  b.className = "git-editor-revert"
  b.title = label
  b.setAttribute("aria-label", label)
  b.textContent = "⟲"
  return b
}

/** Перейти к блоку изменений и показать его посередине. */
function goChunk(view: EditorView, dir: 1 | -1) {
  ;(dir === 1 ? goToNextChunk : goToPreviousChunk)(view)
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: "center" }) })
}

export function mountEditor(o: EditorOptions): CodeEditor {
  const sep = lineSeparatorOf(o.text)
  const collapse = o.collapse ? { margin: 3, minSize: 4 } : undefined
  const replaceAll = (view: EditorView, text: string) =>
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: EditorSelection.cursor(Math.min(view.state.selection.main.head, text.length)) })

  if (o.layout === "split") {
    // Строки переносятся: у двух колонок одна прокрутка по вертикали, а по горизонтали
    // каждая колонка прокручивалась бы отдельно, с полосой в самом низу.
    const merge = new MergeView({
      a: {
        doc: o.base,
        extensions: [common(o.file), EditorView.lineWrapping, EditorState.readOnly.of(true), EditorView.editable.of(false)],
      },
      b: { doc: o.text, extensions: [editable(o, sep, EditorView.lineWrapping)] },
      parent: o.parent,
      revertControls: "a-to-b",
      renderRevertControl: () => revertButton(o.labels.revert),
      collapseUnchanged: collapse,
      gutter: true,
    })
    const view = merge.b
    return {
      view,
      text: () => view.state.sliceDoc(),
      setText: (text) => replaceAll(view, text),
      setBase: (text) => merge.a.dispatch({ changes: { from: 0, to: merge.a.state.doc.length, insert: text } }),
      goChunk: (dir) => goChunk(view, dir),
      openSearch: () => openSearchPanel(view),
      destroy: () => merge.destroy(),
    }
  }

  const file = o.layout === "file"
  const merge = unifiedMergeView({
    original: o.base,
    gutter: true,
    highlightChanges: !file,
    syntaxHighlightDeletions: true,
    collapseUnchanged: file ? undefined : collapse,
    // «Откатить» у блока; «принять» в unified-виде переносит правку в версию для сравнения —
    // здесь это бессмысленно (она из индекса), поэтому кнопки нет.
    mergeControls: file
      ? false
      : (type, action) => {
          if (type === "accept") return document.createElement("span")
          const b = revertButton(o.labels.revert)
          b.addEventListener("mousedown", action)
          return b
        },
  })
  const view = new EditorView({
    parent: o.parent,
    state: EditorState.create({ doc: o.text, extensions: [editable(o, sep, merge)] }),
  })
  return {
    view,
    text: () => view.state.sliceDoc(),
    setText: (text) => replaceAll(view, text),
    setBase: (text) => {
      const old = getOriginalDoc(view.state)
      const changes = ChangeSet.of([{ from: 0, to: old.length, insert: text }], old.length)
      view.dispatch({ effects: originalDocChangeEffect(view.state, changes) })
    },
    goChunk: (dir) => goChunk(view, dir),
    openSearch: () => openSearchPanel(view),
    destroy: () => view.destroy(),
  }
}
