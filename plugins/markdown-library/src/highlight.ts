/** Подсветка кода в просмотре теми же разборщиками, что и в редакторе: цвета совпадают. */
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight"

// С расширением: файл импортируют и тесты под node --test.
import { findLanguage } from "./languages.ts"

/** Классы токенов; цвета — в style.css (переменные --ml-*, как у редактора). */
const highlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword], class: "ml-tok-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted], class: "ml-tok-string" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "ml-tok-number" },
  { tag: [t.comment, t.meta, t.processingInstruction], class: "ml-tok-comment" },
  { tag: [t.typeName, t.className, t.tagName], class: "ml-tok-type" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName, t.special(t.variableName), t.standard(t.variableName)],
    class: "ml-tok-function",
  },
  { tag: t.deleted, class: "ml-tok-deleted" },
  { tag: [t.heading, t.strong], class: "ml-tok-strong" },
  { tag: t.emphasis, class: "ml-tok-em" },
  { tag: [t.link, t.url], class: "ml-tok-link" },
])

export interface Token {
  text: string
  /** Классы `ml-tok-*`; нет — простой текст. */
  cls?: string
}

/** Код, разбитый на куски с классами, или `null`, если язык неизвестен. Склеенные куски = исходный код. */
export function tokenize(code: string, info: string): Token[] | null {
  const language = findLanguage(info)
  if (!language) return null
  const tree = language.language.parser.parse(code)
  const out: Token[] = []
  let pos = 0
  highlightTree(tree, highlighter, (from, to, cls) => {
    if (from > pos) out.push({ text: code.slice(pos, from) })
    out.push({ text: code.slice(from, to), cls })
    pos = to
  })
  if (pos < code.length) out.push({ text: code.slice(pos) })
  return out
}

/** Куски по строкам (для блока кода с номерами): переводы строк не входят ни в одну строку. */
export function splitLines(tokens: readonly Token[]): Token[][] {
  const lines: Token[][] = [[]]
  for (const tok of tokens) {
    const parts = tok.text.split("\n")
    parts.forEach((text, i) => {
      if (i > 0) lines.push([])
      if (text) lines[lines.length - 1].push(tok.cls ? { text, cls: tok.cls } : { text })
    })
  }
  // Завершающий перевод строки — не пустая строка в конце.
  if (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop()
  return lines
}
