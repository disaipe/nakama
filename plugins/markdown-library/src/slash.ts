/**
 * Меню вставки «/» (как в Notion и Obsidian): заголовки, списки, цитата, выноски, код,
 * таблица, разделитель, ссылка, картинка, дата. Срабатывает на `/` в начале строки или
 * после пробела; в коде, frontmatter и адресах ссылок нет.
 */
import { startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete"
import { syntaxTree } from "@codemirror/language"
import { EditorSelection } from "@codemirror/state"
import type { EditorView } from "@codemirror/view"

import { docText } from "./doc-text.ts"
import { codeLanguages } from "./languages.ts"
import { formatTable, newTable, splitRow } from "./table.ts"
import { focusCell } from "./table-widget.ts"

export interface SlashEnv {
  t: (key: string, vars?: Record<string, string | number>) => string
  /** Открыть окно ссылки для вставки на место `at`. */
  openLink: (view: EditorView, mode: "link" | "image", at: number) => void
}

export interface SlashItem {
  id: string
  /** Значок в меню. */
  glyph: string
  /** Подсказка справа: какой разметкой это записывается. */
  hint: string
  /** Слова для поиска (en и ru независимо от языка интерфейса). */
  keywords: string[]
  run: (view: EditorView, range: { from: number; to: number }, env: SlashEnv, size?: { cols: number; rows: number }) => void
}

/** Оформленный пункт подсказки: значок рисует editor.ts. */
export interface GlyphCompletion extends Completion {
  glyph?: string
}

// ---------- разбор строки (чистые функции) ----------

/** Контейнер строки (отступ, `> ` цитаты) и метка блока (`# `, `- `, `1. `, `- [ ] `). */
export const CONTAINER = /^\s*(?:>\s?)*/
export const BLOCK_MARK = /^(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/

/** `/запрос` перед курсором: позиция `/` и запрос, иначе `null`. */
export function slashQuery(before: string): { at: number; query: string } | null {
  const m = /(?:^|[\s>])\/([^\s/]{0,24})$/u.exec(before)
  if (!m) return null
  return { at: before.length - m[1].length - 1, query: m[1] }
}

/** Размер таблицы в запросе: `table3x4`, `таблица 3х4`, `3x4`. */
export function tableSize(query: string): { rest: string; cols: number; rows: number } | null {
  const m = /^(.*?)(\d{1,2})[xх×*](\d{1,3})$/iu.exec(query)
  if (!m) return null
  const cols = Number(m[2])
  const rows = Number(m[3])
  if (cols < 1 || rows < 1 || cols > 20) return null
  return { rest: m[1], cols, rows }
}

/** Строка без `/запроса` с новой меткой блока `mark` (прежняя метка заменяется). */
export function withBlockMark(line: string, slashFrom: number, slashTo: number, mark: string): { text: string; cursor: number } {
  const before = line.slice(0, slashFrom)
  const full = before + line.slice(slashTo)
  const container = CONTAINER.exec(full)![0]
  const rest = full.slice(container.length)
  const old = BLOCK_MARK.exec(rest)?.[0] ?? ""
  const body = rest.slice(old.length)
  const text = container + mark + body
  const inBody = Math.max(0, before.length - container.length - old.length)
  return { text, cursor: container.length + mark.length + inBody }
}

/** Пункты, подходящие к запросу (порядок как в списке). */
export function filterItems(items: SlashItem[], query: string, label: (item: SlashItem) => string): SlashItem[] {
  const q = query.toLowerCase()
  if (!q) return items
  return items.filter((item) =>
    [...item.keywords, ...label(item).toLowerCase().split(/[\s:]+/), label(item).toLowerCase()].some((w) => w.startsWith(q)),
  )
}

// ---------- вставка ----------

/** Заменить метку блока строки (заголовок, список, цитата). */
function setMark(mark: string, quote = false) {
  return (view: EditorView, range: { from: number; to: number }) => {
    const line = view.state.doc.lineAt(range.from)
    const r = quote
      ? (() => {
          const before = line.text.slice(0, range.from - line.from)
          const full = before + line.text.slice(range.to - line.from)
          const container = CONTAINER.exec(full)![0]
          return { text: container + "> " + full.slice(container.length), cursor: before.length + 2 }
        })()
      : withBlockMark(line.text, range.from - line.from, range.to - line.from, mark)
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: r.text },
      selection: EditorSelection.cursor(line.from + r.cursor),
      scrollIntoView: true,
      userEvent: "input.slash",
    })
  }
}

/**
 * Вставить блок строк `lines` (без префикса контейнера): пустая строка заменяется блоком,
 * иначе блок под ней. `cursor`: [строка, столбец] или выделение внутри блока.
 * `blankBefore`: пустая строка перед блоком, если выше текст (разделитель под абзацем
 * стал бы заголовком).
 */
export function insertBlock(
  view: EditorView,
  range: { from: number; to: number },
  lines: string[],
  cursor: { line: number; from: number; to?: number },
  blankBefore = false,
) {
  const { state } = view
  const line = state.doc.lineAt(range.from)
  const rest = line.text.slice(0, range.from - line.from) + line.text.slice(range.to - line.from)
  const container = CONTAINER.exec(rest)![0]
  const empty = rest.slice(container.length).trim() === ""
  const prevText = empty ? (line.number > 1 ? state.doc.line(line.number - 1).text : "") : rest
  const lead = blankBefore && prevText.slice(CONTAINER.exec(prevText)![0].length).trim() !== "" ? [container.trimEnd()] : []
  const block = [...lead, ...lines.map((l) => container + l)]
  let from: number
  let to: number
  let insert: string
  if (empty) {
    from = line.from
    to = line.to
    insert = block.join("\n")
  } else {
    // Убрать `/запрос` и вставить блок под строкой.
    from = line.from
    to = line.to
    insert = rest.trimEnd() + "\n" + block.join("\n")
  }
  const startLine = empty ? 0 : 1
  const before = insert.split("\n").slice(0, startLine + lead.length + cursor.line)
  const lineStart = from + before.reduce((n, l) => n + l.length + 1, 0)
  const anchor = lineStart + container.length + cursor.from
  const head = cursor.to === undefined ? anchor : lineStart + container.length + cursor.to
  view.dispatch({
    changes: { from, to, insert: docText(insert) },
    selection: EditorSelection.range(anchor, head),
    scrollIntoView: true,
    userEvent: "input.slash",
  })
}

function insertText(view: EditorView, range: { from: number; to: number }, text: string) {
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: EditorSelection.cursor(range.from + text.length),
    userEvent: "input.slash",
  })
}

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

const CALLOUTS = [
  { type: "note", glyph: "ℹ", keywords: ["note", "info", "заметка", "примечание", "инфо"] },
  { type: "tip", glyph: "✦", keywords: ["tip", "hint", "совет", "подсказка"] },
  { type: "important", glyph: "!", keywords: ["important", "важно"] },
  { type: "warning", glyph: "⚠", keywords: ["warning", "предупреждение", "внимание"] },
  { type: "caution", glyph: "⛔", keywords: ["caution", "danger", "осторожно", "опасно"] },
]

export const CALLOUT_TYPES = CALLOUTS.map((c) => c.type)

export const SLASH_ITEMS: SlashItem[] = [
  { id: "h1", glyph: "H1", hint: "#", keywords: ["h1", "heading", "title", "заголовок"], run: setMark("# ") },
  { id: "h2", glyph: "H2", hint: "##", keywords: ["h2", "heading", "subtitle", "заголовок", "подзаголовок"], run: setMark("## ") },
  { id: "h3", glyph: "H3", hint: "###", keywords: ["h3", "heading", "заголовок"], run: setMark("### ") },
  { id: "bullet", glyph: "•", hint: "-", keywords: ["list", "bullet", "ul", "список", "маркированный"], run: setMark("- ") },
  { id: "numbered", glyph: "1.", hint: "1.", keywords: ["numbered", "ordered", "ol", "list", "нумерованный", "список"], run: setMark("1. ") },
  { id: "task", glyph: "☐", hint: "- [ ]", keywords: ["task", "todo", "checkbox", "check", "задача", "задачи", "чекбокс", "дело"], run: setMark("- [ ] ") },
  { id: "quote", glyph: "❝", hint: ">", keywords: ["quote", "blockquote", "цитата"], run: setMark("", true) },
  ...CALLOUTS.map(
    (c): SlashItem => ({
      id: `callout-${c.type}`,
      glyph: c.glyph,
      hint: `> [!${c.type}]`,
      keywords: ["callout", "admonition", "выноска", ...c.keywords],
      run: (view, range) => insertBlock(view, range, [`> [!${c.type}]`, "> "], { line: 1, from: 2 }),
    }),
  ),
  {
    id: "code",
    glyph: "</>",
    hint: "```",
    keywords: ["code", "codeblock", "fence", "snippet", "код", "блок"],
    run: (view, range) => {
      insertBlock(view, range, ["```", "", "```"], { line: 0, from: 3 })
      // Сразу выбор языка (после того как закроется это меню).
      setTimeout(() => startCompletion(view))
    },
  },
  {
    id: "table",
    glyph: "⊞",
    hint: "| |",
    keywords: ["table", "grid", "таблица", "сетка"],
    run: (view, range, env, size) => {
      const cols = size?.cols ?? 3
      const rows = size?.rows ?? 2
      const lines = formatTable(newTable(cols, rows, (i) => env.t("table.column", { n: i + 1 })))
      const first = splitRow(lines[0])[0]
      // Курсор в первую ячейку: в живом просмотре таблица сразу таблицей (фокус в ячейку),
      // иначе разметка с выделенной подписью первой колонки.
      insertBlock(view, range, lines, { line: 0, from: first.textFrom }, true)
      const head = view.state.selection.main.head
      const table = view.state.doc.lineAt(head).from
      setTimeout(() => {
        if (!focusCell(view, table, 0, 0, "all")) view.dispatch({ selection: EditorSelection.range(head, head + first.text.length) })
      })
    },
  },
  {
    id: "divider",
    glyph: "─",
    hint: "---",
    keywords: ["divider", "hr", "line", "separator", "rule", "разделитель", "линия", "черта"],
    run: (view, range) => insertBlock(view, range, ["---", ""], { line: 1, from: 0 }, true),
  },
  {
    id: "link",
    glyph: "↗",
    hint: "[](…)",
    keywords: ["link", "url", "note", "page", "ссылка", "заметка", "страница"],
    run: (view, range, env) => {
      insertText(view, range, "")
      env.openLink(view, "link", range.from)
    },
  },
  {
    id: "image",
    glyph: "▣",
    hint: "![](…)",
    keywords: ["image", "picture", "img", "photo", "картинка", "изображение", "фото", "рисунок"],
    run: (view, range, env) => {
      insertText(view, range, "")
      env.openLink(view, "image", range.from)
    },
  },
  {
    id: "date",
    glyph: "◷",
    hint: today(),
    keywords: ["date", "today", "дата", "сегодня"],
    run: (view, range) => insertText(view, range, today()),
  },
]

// ---------- подсказки CodeMirror ----------

const NO_SLASH = new Set(["FencedCode", "CodeBlock", "InlineCode", "HTMLBlock", "CommentBlock", "URL", "Link", "Image", "Frontmatter"])

function blocked(context: CompletionContext): boolean {
  for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(context.state).resolveInner(context.pos, -1); n; n = n.parent) {
    if (NO_SLASH.has(n.name)) return true
  }
  return false
}

/** Источник подсказок «/». */
export function slashSource(env: SlashEnv) {
  const label = (item: SlashItem) => env.t(`slash.${item.id}`)
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const q = slashQuery(line.text.slice(0, context.pos - line.from))
    if (!q || blocked(context)) return null
    const size = tableSize(q.query)
    const items = filterItems(SLASH_ITEMS, q.query, label)
    const sized = size ? filterItems(SLASH_ITEMS, size.rest, label).filter((i) => i.id === "table") : []
    const options: GlyphCompletion[] = [...sized, ...items.filter((i) => !sized.includes(i))].map((item) => ({
      label: item.id === "table" && size ? env.t("slash.tableSize", { cols: size.cols, rows: size.rows }) : label(item),
      detail: item.hint,
      glyph: item.glyph,
      type: "slash",
      apply: (view, _c, from, to) => item.run(view, { from, to }, env, item.id === "table" && size ? size : undefined),
    }))
    if (!options.length) return null
    return { from: line.from + q.at, to: context.pos, options, filter: false }
  }
}

/** Язык блока кода: курсор сразу после открывающих ``` . */
export function codeLanguageSource(env: SlashEnv) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const m = /^(\s*(?:>\s?)*)(```|~~~)([\w+#.-]*)$/.exec(line.text.slice(0, context.pos - line.from))
    if (!m || line.text.length !== context.pos - line.from) return null
    // Только открывающая строка: под ней должен быть код, а не текст до неё.
    const node = syntaxTree(context.state).resolveInner(line.from + m[1].length, 1)
    if (node.name !== "CodeMark" && node.parent?.name !== "FencedCode" && node.name !== "FencedCode") return null
    const fence = node.name === "FencedCode" ? node : node.parent
    if (fence && fence.from !== line.from + m[1].length) return null
    const into = (view: EditorView, insert: string, from: number, to: number) => {
      view.dispatch({ changes: { from, to, insert }, userEvent: "input.complete" })
      // Курсор на первую строку кода.
      const next = view.state.doc.lineAt(from + insert.length).number + 1
      if (next <= view.state.doc.lines) view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(next).to) })
    }
    const options: GlyphCompletion[] = [
      { label: env.t("slash.plainText"), glyph: "¶", type: "lang", apply: (view, _c, from, to) => into(view, "", from, to) },
      ...[...codeLanguages.map((l) => ({ name: l.name, id: l.alias[0] ?? l.name.toLowerCase() })), { name: "Mermaid", id: "mermaid" }].map(
        (l): GlyphCompletion => ({ label: l.id, detail: l.name, glyph: "</>", type: "lang", apply: (view, _c, from, to) => into(view, l.id, from, to) }),
      ),
    ]
    return { from: context.pos - m[3].length, to: context.pos, options, validFor: /^[\w+#.-]*$/ }
  }
}
