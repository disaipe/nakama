/**
 * Вид абзаца для строк выделения (меню «Абзац» в контекстном меню редактора):
 * заголовок, список, задача, цитата, блок кода. Правка: только метки в начале строк,
 * остальной текст строк не трогается (байт в байт).
 */
import { syntaxTree } from "@codemirror/language"
import { EditorSelection, type ChangeSpec, type EditorState, type Line, type TransactionSpec } from "@codemirror/state"

import { docText } from "./doc-text.ts"
import { BLOCK_MARK, CONTAINER } from "./slash.ts"

export type BlockKind = "h1" | "h2" | "h3" | "bullet" | "numbered" | "task" | "quote"

const CODE_BLOCK = new Set(["FencedCode", "CodeBlock"])

/** Строка внутри блока кода (``` или отступ в 4 пробела). */
export function inCodeBlock(state: EditorState, pos: number): boolean {
  for (const side of [1, -1] as const) {
    for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) {
      if (CODE_BLOCK.has(n.name)) return true
    }
  }
  return false
}

/** Все строки выделений по порядку; конец выделения в начале строки эту строку не захватывает. */
function selectedLines(state: EditorState): Line[] {
  const seen = new Map<number, Line>()
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number
    let last = state.doc.lineAt(r.to).number
    if (last > first && state.doc.line(last).from === r.to) last--
    for (let n = first; n <= last; n++) seen.set(n, state.doc.line(n))
  }
  return [...seen.keys()].sort((a, b) => a - b).map((n) => seen.get(n)!)
}

/** Строки, которым меняется метка: непустые и не в коде; нет таких: строка курсора. */
function markLines(state: EditorState): Line[] {
  const lines = selectedLines(state)
  const body = lines.filter((l) => l.text.slice(CONTAINER.exec(l.text)![0].length).trim() !== "" && !inCodeBlock(state, l.from))
  if (body.length) return body
  const head = state.doc.lineAt(state.selection.main.head)
  return inCodeBlock(state, head.from) ? [] : [head]
}

/** Вид строки по её метке (контейнер, то есть отступ и `> `, не учитывается). */
export function lineKind(text: string): Exclude<BlockKind, "quote"> | null {
  const rest = text.slice(CONTAINER.exec(text)![0].length)
  const m = BLOCK_MARK.exec(rest)?.[0]
  if (!m) return null
  if (m.startsWith("#")) {
    const level = m.trimEnd().length
    return level === 1 ? "h1" : level === 2 ? "h2" : level === 3 ? "h3" : null
  }
  if (/^[-*+]\s+\[/.test(m)) return "task"
  if (/^[-*+]/.test(m)) return "bullet"
  return "numbered"
}

const isQuoted = (text: string) => /^\s*>/.test(text)

/** Вид, общий для всех строк выделения, иначе `null` (пункт меню отмечается галочкой). */
export function activeBlock(state: EditorState): BlockKind | null {
  const all = selectedLines(state)
  if (all.length && all.every((l) => isQuoted(l.text))) return "quote"
  const lines = markLines(state)
  if (!lines.length) return null
  const kind = lineKind(lines[0].text)
  return kind && lines.every((l) => lineKind(l.text) === kind) ? kind : null
}

const MARKS: Record<Exclude<BlockKind, "quote" | "numbered">, string> = {
  h1: "# ",
  h2: "## ",
  h3: "### ",
  bullet: "- ",
  task: "- [ ] ",
}

/** Положение курсоров после правки: вставка в начале строки сдвигает курсор за метку. */
function after(state: EditorState, changes: ChangeSpec[]): TransactionSpec {
  const set = state.changes(changes)
  const selection = EditorSelection.create(
    state.selection.ranges.map((r) => EditorSelection.range(set.mapPos(r.anchor, 1), set.mapPos(r.head, 1))),
    state.selection.mainIndex,
  )
  return { changes: set, selection, scrollIntoView: true, userEvent: "input.format" }
}

/**
 * Включить вид `kind` у строк выделения; если он уже у всех, снять.
 * Заголовок и списки заменяют прежнюю метку строки, цитата добавляет или снимает `> `.
 */
export function toggleBlock(state: EditorState, kind: BlockKind): TransactionSpec {
  const off = activeBlock(state) === kind
  const changes: ChangeSpec[] = []
  if (kind === "quote") {
    for (const line of selectedLines(state)) {
      if (off) {
        const m = /^(\s*)>( ?)/.exec(line.text)!
        changes.push({ from: line.from + m[1].length, to: line.from + m[0].length })
      } else {
        changes.push({ from: line.from, insert: line.text.trim() === "" ? ">" : "> " })
      }
    }
    return after(state, changes)
  }
  markLines(state).forEach((line, i) => {
    const container = CONTAINER.exec(line.text)![0]
    const old = BLOCK_MARK.exec(line.text.slice(container.length))?.[0] ?? ""
    const insert = off ? "" : kind === "numbered" ? `${i + 1}. ` : MARKS[kind]
    const from = line.from + container.length
    if (old !== insert) changes.push({ from, to: from + old.length, insert })
  })
  return after(state, changes)
}

/** Обернуть строки выделения в блок кода ```; отступ и `> ` первой строки повторяются у ограждений. */
export function wrapCodeBlock(state: EditorState): TransactionSpec {
  const lines = selectedLines(state)
  const first = lines[0]
  const last = lines[lines.length - 1]
  const container = CONTAINER.exec(first.text)![0]
  const fence = container + "```"
  const open = docText(`${fence}\n`)
  const close = docText(`\n${fence}`)
  // Курсор в конце последней строки остаётся перед закрывающим ограждением.
  const map = (p: number) => p + open.length + (p > last.to ? close.length : 0)
  return {
    changes: [
      { from: first.from, insert: open },
      { from: last.to, insert: close },
    ],
    selection: EditorSelection.create(
      state.selection.ranges.map((r) => EditorSelection.range(map(r.anchor), map(r.head))),
      state.selection.mainIndex,
    ),
    scrollIntoView: true,
    userEvent: "input.format",
  }
}
