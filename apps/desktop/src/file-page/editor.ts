/**
 * Редактор страницы «Файл» (CodeMirror 6): подсветка по расширению, номера строк, история правок,
 * поиск Ctrl+F (панель CodeMirror), строки из ссылки выделены и в середине экрана. Переводы строк
 * файла сохраняются: редактор делит и соединяет строки только переводом из файла (текст через
 * `sliceDoc`: `doc.toString()` соединяет строки `\n`).
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { markdown } from "@codemirror/lang-markdown"
import { php } from "@codemirror/lang-php"
import { python } from "@codemirror/lang-python"
import { rust } from "@codemirror/lang-rust"
import { PostgreSQL, sql } from "@codemirror/lang-sql"
import { yaml } from "@codemirror/lang-yaml"
import { bracketMatching, indentOnInput, LanguageSupport, StreamLanguage, syntaxHighlighting, type StreamParser } from "@codemirror/language"
import { c, cpp, csharp, java, kotlin } from "@codemirror/legacy-modes/mode/clike"
import { diff } from "@codemirror/legacy-modes/mode/diff"
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile"
import { go } from "@codemirror/legacy-modes/mode/go"
import { shell } from "@codemirror/legacy-modes/mode/shell"
import { toml } from "@codemirror/legacy-modes/mode/toml"
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search"
import { Annotation, EditorSelection, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state"
import { Decoration, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view"
import { tagHighlighter, tags as t } from "@lezer/highlight"

import { fileName } from "./format"

const legacy = (parser: StreamParser<unknown>) => () => new LanguageSupport(StreamLanguage.define(parser))

/** Расширение файла → язык (разборщик создаётся при первом использовании). */
const factories: Record<string, () => LanguageSupport> = {
  ts: () => javascript({ jsx: true, typescript: true }),
  js: () => javascript({ jsx: true }),
  json: () => json(),
  css: () => css(),
  html: () => html(),
  python: () => python(),
  rust: () => rust(),
  sql: () => sql({ dialect: PostgreSQL }),
  yaml: () => yaml(),
  markdown: () => markdown(),
  php: () => php(),
  c: legacy(c),
  cpp: legacy(cpp),
  java: legacy(java),
  kotlin: legacy(kotlin),
  csharp: legacy(csharp),
  go: legacy(go),
  shell: legacy(shell),
  toml: legacy(toml),
  diff: legacy(diff),
  dockerfile: legacy(dockerFile),
}

const aliases: Record<string, string> = {
  tsx: "ts",
  mts: "ts",
  cts: "ts",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  scss: "css",
  htm: "html",
  xml: "html",
  svg: "html",
  vue: "html",
  py: "python",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  patch: "diff",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
}

const cache = new Map<string, LanguageSupport>()

/** Язык файла по имени (`Dockerfile`, `.bashrc`, `.env*`: по имени целиком). */
export function languageForPath(path: string): LanguageSupport | null {
  const name = fileName(path).toLowerCase()
  let key: string
  if (name === "dockerfile" || name.startsWith("dockerfile.")) key = "dockerfile"
  else if (/^\.?(bashrc|zshrc|profile|bash_profile)$/.test(name) || name.startsWith(".env")) key = "shell"
  else {
    const dot = name.lastIndexOf(".")
    const ext = dot > 0 ? name.slice(dot + 1) : ""
    key = aliases[ext] ?? ext
  }
  const make = factories[key]
  if (!make) return null
  let lang = cache.get(key)
  if (!lang) cache.set(key, (lang = make()))
  return lang
}

/** Классы токенов; цвета: токены темы `--syntax-*` (index.css). */
const highlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword], class: "fp-tok-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "fp-tok-string" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "fp-tok-number" },
  { tag: [t.comment, t.meta, t.processingInstruction], class: "fp-tok-comment" },
  { tag: [t.typeName, t.className, t.tagName], class: "fp-tok-type" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName], class: "fp-tok-function" },
  { tag: [t.heading], class: "fp-tok-heading" },
  { tag: [t.link, t.url], class: "fp-tok-link" },
  { tag: [t.inserted], class: "fp-tok-inserted" },
  { tag: [t.deleted], class: "fp-tok-deleted" },
])

const theme = EditorView.theme({
  "&": { backgroundColor: "transparent", color: "var(--foreground)", fontSize: "var(--content-font-size, 14px)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono, ui-monospace, monospace)", lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--foreground)" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--muted-foreground)", border: "none" },
  ".cm-activeLine": { backgroundColor: "color-mix(in oklab, var(--foreground) 4%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--foreground)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "color-mix(in oklab, var(--primary) 22%, transparent) !important" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in oklab, var(--highlight, yellow) 40%, transparent)" },
  ".cm-searchMatch-selected": { backgroundColor: "color-mix(in oklab, var(--highlight-current, orange) 55%, transparent)" },
  ".cm-panels": { backgroundColor: "var(--background)", color: "var(--foreground)", borderColor: "var(--border)" },
  ".cm-panel input, .cm-panel button": { fontSize: "0.85em" },
  ".fp-line-hit": { backgroundColor: "color-mix(in oklab, var(--highlight, yellow) 30%, transparent)" },
})

export interface EditorOptions {
  text: string
  eol: "\r\n" | "\n"
  path: string
  /** Перенос длинных строк (Markdown). */
  wrap: boolean
  /** Строки из ссылки (1…): выделить и показать в середине. */
  line?: number
  endLine?: number
  onChange: (text: string) => void
}

/** Подсветка строк из ссылки: неизменная, пока вид живёт. */
function lineHits(state: EditorState, from: number, to: number): Extension {
  const b = new RangeSetBuilder<Decoration>()
  const mark = Decoration.line({ class: "fp-line-hit" })
  for (let n = from; n <= to && n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    b.add(line.from, line.from, mark)
  }
  return EditorView.decorations.of(b.finish())
}

/** Создать редактор в `parent`. */
export function createEditor(parent: HTMLElement, o: EditorOptions): EditorView {
  const lang = languageForPath(o.path)
  const extensions: Extension[] = [
    EditorState.lineSeparator.of(o.eol),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    history(),
    drawSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
    syntaxHighlighting(highlighter),
    theme,
    EditorView.updateListener.of((u) => {
      // Текст с диска (файл изменили снаружи) не правка: сохранять нечего.
      if (u.docChanged && !u.transactions.some((tr) => tr.annotation(fromDisk))) o.onChange(u.state.sliceDoc())
    }),
  ]
  if (o.wrap) extensions.push(EditorView.lineWrapping)
  if (lang) extensions.push(lang)
  let state = EditorState.create({ doc: o.text, extensions })
  if (o.line && o.line <= state.doc.lines) {
    const end = Math.max(o.line, Math.min(o.endLine ?? o.line, state.doc.lines))
    state = EditorState.create({ doc: o.text, extensions: [...extensions, lineHits(state, o.line, end)], selection: EditorSelection.cursor(state.doc.line(o.line).from) })
  }
  const view = new EditorView({ state, parent })
  if (o.line && o.line <= view.state.doc.lines) {
    view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(o.line).from, { y: "center" }) })
  }
  return view
}

/** Отметка транзакции «текст с диска»: обработчик правок её пропускает. */
const fromDisk = Annotation.define<boolean>()

/** Заменить текст редактора (файл изменили снаружи), курсор на том же месте, если оно ещё есть. */
export function replaceText(view: EditorView, text: string) {
  const head = view.state.selection.main.head
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: fromDisk.of(true) })
  view.dispatch({ selection: EditorSelection.cursor(Math.min(head, view.state.doc.length)), annotations: fromDisk.of(true) })
}
