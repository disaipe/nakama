/** Настройка CodeMirror для markdown: подсветка, тема на токенах приложения, клавиши. */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { yamlFrontmatter } from "@codemirror/lang-yaml"
import { HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language"
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search"
import { EditorState, Prec, type Extension } from "@codemirror/state"
import { drawSelection, dropCursor, EditorView, keymap, runScopeHandlers, type ViewUpdate } from "@codemirror/view"
import { tags as t } from "@lezer/highlight"

import { docText } from "./doc-text"
import { codeLanguages } from "./languages"
import { htmlToMarkdown } from "./paste"

const mono = "ui-monospace, SFMono-Regular, 'JetBrains Mono', Menlo, monospace"

/** Цвета: CSS-переменные из style.css: следуют за светлой/тёмной темой приложения. */
const highlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.6em", fontWeight: "700" },
  { tag: t.heading2, fontSize: "1.35em", fontWeight: "700" },
  { tag: t.heading3, fontSize: "1.15em", fontWeight: "650" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "650" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--syntax-link)", textDecoration: "underline" },
  { tag: t.url, color: "var(--muted-foreground)" },
  { tag: t.monospace, fontFamily: mono, fontSize: "0.92em" },
  { tag: t.quote, color: "var(--muted-foreground)" },
  // Служебные символы разметки: #, *, >, ```, [ ]( )
  { tag: [t.processingInstruction, t.contentSeparator, t.labelName], color: "var(--muted-foreground)" },
  // Код внутри блоков
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "var(--syntax-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syntax-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syntax-number)" },
  { tag: [t.comment, t.meta], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.tagName], color: "var(--syntax-type)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName], color: "var(--syntax-function)" },
  { tag: [t.special(t.variableName), t.standard(t.variableName)], color: "var(--syntax-function)" },
  { tag: t.inserted, color: "var(--syntax-inserted)" },
  { tag: t.deleted, color: "var(--syntax-deleted)" },
])

const theme = EditorView.theme({
  // Шрифт и размер из настроек плагина (CSS-переменные страницы, src/settings.ts).
  // marginLeft: см. .cm-line ниже.
  "&": { color: "var(--foreground)", backgroundColor: "transparent", fontSize: "var(--ml-font-size, var(--content-font-size))", marginLeft: "-2px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--ml-font, inherit)", lineHeight: "1.65" },
  ".cm-content": { padding: "8px 0 40vh", caretColor: "var(--foreground)" },
  // Курсор рисуется чуть левее начала строки (CodeMirror: margin-left −0.6px), а .cm-scroller
  // обрезает всё, что левее него. Строкам: 2px слева, а сам редактор сдвинут на 2px влево:
  // текст стоит ровно по краю колонки, курсор в начале строки (и на пустой) виден целиком.
  ".cm-line": { padding: "0 0 0 2px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection) !important",
  },
  // Слой выделения CodeMirror лежит под текстом, и непрозрачный фон строк (блок кода, inline-код,
  // выноски в живом режиме) его закрывает: выделение там не видно. Цвет выделения полупрозрачный,
  // поэтому слой можно класть поверх текста; щелчки проходят сквозь него.
  // z-index слоя CodeMirror ставит в style самого элемента (−1 − номер слоя): нужен !important.
  ".cm-selectionLayer": { zIndex: "1 !important", pointerEvents: "none" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in oklch, var(--highlight) 35%, transparent)" },
  ".cm-panels": { backgroundColor: "var(--background)", color: "var(--foreground)", borderColor: "var(--border)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-search": { fontSize: "13px", padding: "6px 4px" },
  ".cm-search input, .cm-search button": {
    border: "1px solid var(--border)",
    borderRadius: "6px",
    background: "transparent",
    color: "inherit",
    padding: "2px 8px",
  },
  ".cm-searchMatch": { backgroundColor: "color-mix(in oklch, var(--highlight) 35%, transparent)" },
  // Меню «/» и подсказки ссылок (editing.ts) как меню приложения (popover, accent).
  ".cm-tooltip": { border: "1px solid var(--border)", backgroundColor: "var(--popover)", color: "var(--popover-foreground)" },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    borderRadius: "8px",
    padding: "4px",
    boxShadow: "0 8px 24px -8px color-mix(in oklch, var(--overlay) 25%, transparent)",
    fontFamily: "var(--font-sans, inherit)",
    fontSize: "13px",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { maxHeight: "18rem", minWidth: "16rem", maxWidth: "min(28rem, 90vw)", fontFamily: "inherit" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "4px 8px",
    borderRadius: "6px",
    lineHeight: "1.4",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "var(--accent-foreground)" },
  ".cm-completionLabel": { flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis" },
  ".cm-completionDetail": { marginLeft: "auto", paddingLeft: "12px", fontStyle: "normal", fontFamily: mono, fontSize: "11px", color: "var(--muted-foreground)" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "600" },
  ".ml-ac-glyph": {
    display: "inline-flex",
    flex: "none",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    borderRadius: "6px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--background)",
    color: "var(--muted-foreground)",
    fontSize: "11px",
    fontWeight: "600",
  },
  ".cm-searchMatch-selected": { backgroundColor: "var(--selection)" },
})

/** Латинская буква или цифра физической клавиши: `KeyZ` → `z`. */
const latinOf = (code: string) => /^Key([A-Z])$/.exec(code)?.[1].toLowerCase() ?? /^Digit(\d)$/.exec(code)?.[1]

/**
 * Сочетания в любой раскладке. В русской Ctrl+Z приходит как «я», а WebKitGTK не даёт
 * CodeMirror кода клавиши, по которому тот нашёл бы латинскую букву, и Ctrl+Z, Ctrl+Y,
 * Ctrl+F не срабатывают. Повторяем событие как с латинской раскладки (по физической клавише).
 */
const layoutIndependentKeys = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      if (!(event.ctrlKey || event.metaKey)) return false
      if (event.key.length !== 1 || /^[\x20-\x7e]$/.test(event.key)) return false // латиница и именованные клавиши: сам CodeMirror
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
      // keyCode нужен CodeMirror для Shift-сочетаний (Ctrl+Shift+Z), в конструкторе его не задать.
      Object.defineProperty(copy, "keyCode", { value: key.toUpperCase().charCodeAt(0) })
      if (!runScopeHandlers(view, copy, "editor")) return false
      event.preventDefault()
      return true
    },
  }),
)

/** HTML из буфера (таблицы, списки, ссылки) в markdown; Ctrl+Shift+V: простой текст. */
function richPaste(): Extension {
  let plainUntil = 0
  return EditorView.domEventHandlers({
    keydown(event) {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyV") plainUntil = Date.now() + 1000
      return false
    },
    paste(event, view) {
      if (Date.now() < plainUntil) {
        plainUntil = 0
        return false
      }
      const html = event.clipboardData?.getData("text/html")
      const md = html ? htmlToMarkdown(html) : null
      if (md === null) return false
      event.preventDefault()
      // Таблица, список, заголовок посреди строки перестают быть собой: блок начинаем с новой строки
      // и отделяем от текста, который остаётся после курсора.
      const { state } = view
      const { from, to } = state.selection.main
      const block = md.includes("\n") || /^(#{1,6} |[-*] |\d+\. |\||>)/.test(md)
      const before = block && from > state.doc.lineAt(from).from ? "\n" : ""
      const after = block && to < state.doc.lineAt(to).to ? "\n" : ""
      view.dispatch(state.replaceSelection(docText(before + md + after)), { userEvent: "input.paste", scrollIntoView: true })
      return true
    },
  })
}

/** Переводы строк файла: CRLF сохраняются как CRLF, иначе LF. */
export function lineSeparatorOf(text: string): string | undefined {
  return text.includes("\r\n") ? "\r\n" : undefined
}

export function createEditorState(
  doc: string,
  lineSeparator: string | undefined,
  onUpdate: (update: ViewUpdate) => void,
  extra: Extension = [],
): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      lineSeparator ? EditorState.lineSeparator.of(lineSeparator) : [],
      // Обычная вставка и перетаскивание текста: переводы строк как в файле.
      EditorView.clipboardInputFilter.of((text, state) => text.replace(/\r\n?|\n/g, state.lineBreak)),
      extra,
      layoutIndependentKeys,
      richPaste(),
      history(),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      highlightSelectionMatches(),
      search({ top: true }),
      EditorView.lineWrapping,
      // Курсор не уходит под плашку со сведениями в правом нижнем углу.
      EditorView.scrollMargins.of(() => ({ bottom: 56 })),
      // Frontmatter (--- … ---) разбирается как YAML, а не как заголовок и текст.
      yamlFrontmatter({ content: markdown({ base: markdownLanguage, codeLanguages }) }),
      syntaxHighlighting(highlight),
      theme,
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.updateListener.of(onUpdate),
      EditorView.contentAttributes.of({ spellcheck: "true", "data-testid": "ml-editor" }),
    ],
  })
}
