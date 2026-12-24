/**
 * Таблицы в редакторе: Tab / Shift+Tab: по ячейкам, Enter: строка ниже, Alt+стрелки:
 * перенос строк и колонок, операции панели таблицы. Колонки выравниваются только у таблицы,
 * которую правят, и только изменившиеся строки (остальной файл не трогается).
 */
import { syntaxTree } from "@codemirror/language"
import { isolateHistory } from "@codemirror/commands"
import { EditorSelection, Prec, type EditorState, type Extension, type Text } from "@codemirror/state"
import { keymap, type EditorView } from "@codemirror/view"

import { docText } from "./doc-text.ts"
import {
  cellAt,
  deleteColumn,
  deleteRow,
  formatTable,
  insertColumn,
  insertRow,
  modelRow,
  moveColumn,
  moveRow,
  parseTable,
  setAlign,
  splitRow,
  textLine,
  type Align,
  type TableModel,
} from "./table.ts"

export interface TableContext {
  /** Начало первой и конец последней строки таблицы. */
  from: number
  to: number
  /** Общий префикс строк (`> ` цитаты, отступ списка). */
  prefix: string
  model: TableModel
  /** Строка модели (0: заголовок) и колонка курсора. */
  row: number
  col: number
}

/** Таблица под позицией `pos` или `null`. */
export function tableAt(state: EditorState, pos: number): TableContext | null {
  let node = syntaxTree(state).resolveInner(pos, -1)
  while (node.name !== "Table" && node.parent) node = node.parent
  if (node.name !== "Table") {
    node = syntaxTree(state).resolveInner(pos, 1)
    while (node.name !== "Table" && node.parent) node = node.parent
    if (node.name !== "Table") return null
  }
  const first = state.doc.lineAt(node.from)
  const last = state.doc.lineAt(node.to)
  const prefix = first.text.slice(0, node.from - first.from)
  const lines: string[] = []
  for (let n = first.number; n <= last.number; n++) {
    const text = state.doc.line(n).text
    // Строки с другим префиксом (не та цитата, другой отступ): не трогаем таблицу.
    if (!text.startsWith(prefix)) return null
    lines.push(text.slice(prefix.length))
  }
  const model = parseTable(lines)
  if (!model) return null
  const cursor = state.doc.lineAt(pos)
  const lineIndex = cursor.number - first.number
  const col = Math.min(cellAt(lines[lineIndex], pos - cursor.from - prefix.length), model.aligns.length - 1)
  return { from: first.from, to: last.to, prefix, model, row: modelRow(lineIndex), col }
}

/**
 * Записать таблицу `model` на место `t` и поставить курсор в ячейку (`row`, `col`).
 * Меняются только строки, текст которых стал другим. `select: false`: курсор редактора
 * не трогать (правка из ячеек таблицы-виджета).
 */
export function writeTable(view: EditorView, t: TableContext, model: TableModel, row: number, col: number, select = true) {
  const { state } = view
  const lines = formatTable(model).map((l) => t.prefix + l)
  const first = state.doc.lineAt(t.from).number
  const old = state.doc.lineAt(t.to).number - first + 1
  const changes: { from: number; to: number; insert: string | Text }[] = []
  const common = Math.min(old, lines.length)
  for (let i = 0; i < common; i++) {
    const line = state.doc.line(first + i)
    if (line.text !== lines[i]) changes.push({ from: line.from, to: line.to, insert: lines[i] })
  }
  if (lines.length > old) changes.push({ from: t.to, to: t.to, insert: docText("\n" + lines.slice(old).join("\n")) })
  else if (lines.length < old) changes.push({ from: state.doc.line(first + lines.length - 1).to, to: t.to, insert: "" })
  if (!select) {
    // Операция над таблицей: свой шаг отмены (не склеивается с набором в ячейке).
    if (changes.length) view.dispatch({ changes, userEvent: "input.table", annotations: isolateHistory.of("full") })
    return
  }
  // Позиция курсора в новом тексте таблицы.
  const index = textLine(Math.min(row, model.rows.length - 1))
  let offset = t.from
  for (let i = 0; i < index; i++) offset += lines[i].length + 1
  const cells = splitRow(lines[index].slice(t.prefix.length))
  const cell = cells[Math.min(col, cells.length - 1)]
  const anchor = offset + t.prefix.length + cell.textFrom
  const head = offset + t.prefix.length + cell.textTo
  // Текст ячейки выделяется (как в редакторах таблиц): Tab, и сразу набирать новое значение.
  view.dispatch({
    changes,
    selection: EditorSelection.single(anchor, head),
    scrollIntoView: true,
    userEvent: changes.length ? "input.table" : "select",
  })
}

export type TableOp =
  | "rowAbove"
  | "rowBelow"
  | "deleteRow"
  | "colLeft"
  | "colRight"
  | "deleteCol"
  | "format"
  | "rowUp"
  | "rowDown"
  | "colBack"
  | "colForward"
  | `align-${Align}`

/**
 * Операция над таблицей `t` (по умолчанию под курсором). Возвращает ячейку, где
 * продолжать (`null`: курсор не в таблице или операция невозможна). `select: false`:
 * курсор редактора не трогать (таблица-виджет сама поставит фокус в ячейку).
 */
export function runTableOp(
  view: EditorView,
  op: TableOp,
  t: TableContext | null = tableAt(view.state, view.state.selection.main.head),
  select = true,
): { row: number; col: number } | null {
  if (!t) return null
  const { model, row, col } = t
  let next: TableModel | null = model
  let r = row
  let c = col
  switch (op) {
    case "rowAbove":
      next = insertRow(model, Math.max(1, row))
      r = Math.max(1, row)
      break
    case "rowBelow":
      next = insertRow(model, row + 1)
      r = row + 1
      break
    case "deleteRow":
      if (row === 0 || model.rows.length <= 2) return null
      next = deleteRow(model, row)
      r = Math.min(row, next.rows.length - 1)
      break
    case "colLeft":
      next = insertColumn(model, col)
      break
    case "colRight":
      next = insertColumn(model, col + 1)
      c = col + 1
      break
    case "deleteCol":
      if (model.aligns.length <= 1) return null
      next = deleteColumn(model, col)
      c = Math.min(col, next.aligns.length - 1)
      break
    case "rowUp":
    case "rowDown":
      next = moveRow(model, row, op === "rowUp" ? -1 : 1)
      r = row + (op === "rowUp" ? -1 : 1)
      break
    case "colBack":
    case "colForward":
      next = moveColumn(model, col, op === "colBack" ? -1 : 1)
      c = col + (op === "colBack" ? -1 : 1)
      break
    case "format":
      break
    default:
      next = setAlign(model, col, op.slice("align-".length) as Align)
  }
  if (!next) return null
  writeTable(view, t, next, r, c, select)
  return { row: r, col: c }
}

/** Курсор (без выделения нескольких строк) в таблице. */
function inTable(view: EditorView): TableContext | null {
  const sel = view.state.selection
  if (sel.ranges.length > 1) return null
  const { from, to } = sel.main
  if (view.state.doc.lineAt(from).number !== view.state.doc.lineAt(to).number) return null
  return tableAt(view.state, sel.main.head)
}

function nextCell(view: EditorView): boolean {
  const t = inTable(view)
  if (!t) return false
  const cols = t.model.aligns.length
  if (t.col < cols - 1) writeTable(view, t, t.model, t.row, t.col + 1)
  else if (t.row < t.model.rows.length - 1) writeTable(view, t, t.model, t.row + 1, 0)
  else writeTable(view, t, insertRow(t.model, t.row + 1), t.row + 1, 0)
  return true
}

function prevCell(view: EditorView): boolean {
  const t = inTable(view)
  if (!t) return false
  if (t.col > 0) writeTable(view, t, t.model, t.row, t.col - 1)
  else if (t.row > 0) writeTable(view, t, t.model, t.row - 1, t.model.aligns.length - 1)
  else writeTable(view, t, t.model, 0, 0)
  return true
}

/** Enter: ячейка ниже; в последней строке новая строка; в пустой последней выйти из таблицы. */
function nextRow(view: EditorView): boolean {
  const t = inTable(view)
  if (!t || !view.state.selection.main.empty) return false
  const last = t.model.rows.length - 1
  if (t.row < last) {
    writeTable(view, t, t.model, t.row + 1, t.col)
    return true
  }
  if (t.row > 0 && t.model.rows[t.row].every((c) => !c)) {
    // Пустую строку убрать, курсор на новую строку под таблицей.
    const line = view.state.doc.lineAt(view.state.selection.main.head)
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: t.prefix.trimEnd() },
      selection: EditorSelection.cursor(line.from + t.prefix.trimEnd().length),
      scrollIntoView: true,
      userEvent: "input.table",
    })
    return true
  }
  writeTable(view, t, insertRow(t.model, t.row + 1), t.row + 1, t.col)
  return true
}

const op = (o: TableOp) => (view: EditorView) => !!inTable(view) && runTableOp(view, o) !== null

/** Клавиши таблиц: выше обычных (Tab: отступ, Alt+↑: перенос строки), ниже подсказок. */
export function tableKeys(): Extension {
  return Prec.high(
    keymap.of([
      { key: "Tab", run: nextCell, shift: prevCell },
      { key: "Enter", run: nextRow },
      { key: "Alt-ArrowUp", run: op("rowUp") },
      { key: "Alt-ArrowDown", run: op("rowDown") },
      { key: "Alt-ArrowLeft", run: op("colBack") },
      { key: "Alt-ArrowRight", run: op("colForward") },
    ]),
  )
}
