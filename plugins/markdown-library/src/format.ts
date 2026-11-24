/**
 * Оформление выделения: Ctrl+B — жирный, Ctrl+I — курсив, Ctrl+Shift+X — зачёркнутый.
 * Повторное нажатие снимает оформление. Разметка — по синтаксическому дереву markdown.
 */
import { syntaxTree } from "@codemirror/language"
import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from "@codemirror/state"

export type Mark = "**" | "*" | "~~" | "`"

const NODE: Record<Mark, { node: string; mark: string }> = {
  "**": { node: "StrongEmphasis", mark: "EmphasisMark" },
  "*": { node: "Emphasis", mark: "EmphasisMark" },
  "~~": { node: "Strikethrough", mark: "StrikethroughMark" },
  "`": { node: "InlineCode", mark: "CodeMark" },
}

/** Узел оформления `mark`, внутри которого лежит диапазон. */
function enclosing(state: EditorState, from: number, to: number, mark: Mark) {
  const want = NODE[mark].node
  for (const side of [1, -1] as const) {
    const start = syntaxTree(state).resolveInner(from, side)
    for (let n: typeof start | null = start; n; n = n.parent) {
      if (n.name === want && n.from <= from && n.to >= to) return n
    }
  }
  return null
}

const WORD = /[\p{L}\p{N}_]/u

/** Слово под курсором (буквы, цифры, `_`) или `null`. */
function wordAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const line = state.doc.lineAt(pos)
  const text = line.text
  let a = pos - line.from
  let b = a
  while (a > 0 && WORD.test(text[a - 1])) a--
  while (b < text.length && WORD.test(text[b])) b++
  return a === b ? null : { from: line.from + a, to: line.from + b }
}

/** Главное выделение (или курсор) внутри оформления `mark` — `toggleMark` его снимет. */
export function markActive(state: EditorState, mark: Mark): boolean {
  const { from, to } = state.selection.main
  return enclosing(state, from, to, mark) !== null
}

/** Включить или снять оформление `mark` у каждого выделения. */
export function toggleMark(state: EditorState, mark: Mark): TransactionSpec {
  const spec = state.changeByRange((range) => {
    const node = enclosing(state, range.from, range.to, mark)
    if (node) {
      // Снять: убрать первую и последнюю метку узла.
      const marks: { from: number; to: number }[] = []
      for (let c = node.firstChild; c; c = c.nextSibling) if (c.name === NODE[mark].mark) marks.push({ from: c.from, to: c.to })
      if (marks.length >= 2) {
        const open = marks[0]
        const close = marks[marks.length - 1]
        const changes: ChangeSpec[] = [
          { from: open.from, to: open.to },
          { from: close.from, to: close.to },
        ]
        const shift = (p: number) => (p >= close.to ? p - (open.to - open.from) - (close.to - close.from) : p >= open.to ? p - (open.to - open.from) : Math.min(p, open.from))
        return { changes, range: EditorSelection.range(shift(range.anchor), shift(range.head)) }
      }
    }
    let { from, to } = range
    if (range.empty) {
      const word = wordAt(state, range.head)
      if (!word) {
        // Пустое место — пара меток, курсор между ними.
        return { changes: { from, insert: mark + mark }, range: EditorSelection.cursor(from + mark.length) }
      }
      from = word.from
      to = word.to
    } else {
      // `** текст**` — не жирный: пробелы по краям выделения оставляем снаружи.
      const text = state.sliceDoc(from, to)
      from += text.length - text.trimStart().length
      to -= text.length - text.trimEnd().length
      if (from >= to) return { range }
    }
    const len = mark.length
    const changes = [
      { from, insert: mark },
      { from: to, insert: mark },
    ]
    return {
      changes,
      range: range.empty ? EditorSelection.cursor(range.head + len) : EditorSelection.range(from + len, to + len),
    }
  })
  return { ...spec, scrollIntoView: true, userEvent: "input.format" }
}

/**
 * То же для простого текста (ячейка таблицы): включить или снять `mark` у `start..end`.
 * Возвращает новый текст и выделение в нём.
 */
export function toggleWrapText(text: string, start: number, end: number, mark: Mark): { text: string; start: number; end: number } {
  const len = mark.length
  // Метки вокруг выделения — снять.
  if (text.slice(start - len, start) === mark && text.slice(end, end + len) === mark) {
    return { text: text.slice(0, start - len) + text.slice(start, end) + text.slice(end + len), start: start - len, end: end - len }
  }
  const inner = text.slice(start, end)
  if (inner.length > 2 * len && inner.startsWith(mark) && inner.endsWith(mark)) {
    return { text: text.slice(0, start) + inner.slice(len, -len) + text.slice(end), start, end: end - 2 * len }
  }
  if (start === end) {
    let a = start
    let b = end
    while (a > 0 && WORD.test(text[a - 1])) a--
    while (b < text.length && WORD.test(text[b])) b++
    if (a === b) return { text: text.slice(0, start) + mark + mark + text.slice(end), start: start + len, end: start + len }
    return { text: text.slice(0, a) + mark + text.slice(a, b) + mark + text.slice(b), start: start + len, end: start + len }
  }
  const a = start + (inner.length - inner.trimStart().length)
  const b = end - (inner.length - inner.trimEnd().length)
  if (a >= b) return { text, start, end }
  return { text: text.slice(0, a) + mark + text.slice(a, b) + mark + text.slice(b), start: a + len, end: b + len }
}
