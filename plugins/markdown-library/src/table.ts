/**
 * Таблицы GFM в исходном тексте: разбор строк, выравнивание колонок и операции
 * (строки, колонки, выравнивание). Чистые функции — правку в редактор вносит table-edit.ts.
 *
 * Ячейки хранятся как есть (с экранированием `\|`, разметкой) — меняются только пробелы
 * вокруг них и строка-разделитель.
 */

export type Align = "none" | "left" | "center" | "right"

export interface TableModel {
  /** Строки таблицы: 0 — заголовок, дальше — тело (разделитель не хранится). */
  rows: string[][]
  aligns: Align[]
}

export interface Cell {
  /** Границы ячейки между `|` (от начала строки, без префикса). */
  from: number
  to: number
  /** Текст без пробелов по краям. */
  text: string
  /** Начало текста (или середина пустой ячейки). */
  textFrom: number
  textTo: number
}

/** Позиции `|`, не экранированных обратной косой (`\|`). */
function pipes(line: string): number[] {
  const out: number[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i++
      continue
    }
    if (line[i] === "|") out.push(i)
  }
  return out
}

/** Ячейки строки таблицы: крайние `|` необязательны (как в GFM). */
export function splitRow(line: string): Cell[] {
  const bars = pipes(line)
  const lead = line.length - line.trimStart().length
  const end = line.trimEnd().length
  // Ведущая и завершающая `|` — не границы ячеек.
  const start = line[lead] === "|" ? lead + 1 : lead
  const stop = end - 1 >= start && bars.includes(end - 1) ? end - 1 : end
  const inner = bars.filter((b) => b >= start && b < stop)
  const bounds = [start, ...inner.flatMap((b) => [b, b + 1]), stop]
  const cells: Cell[] = []
  for (let i = 0; i + 1 < bounds.length; i += 2) {
    const from = bounds[i]
    const to = bounds[i + 1]
    const raw = line.slice(from, to)
    const text = raw.trim()
    const textFrom = text ? from + raw.indexOf(text) : Math.min(to, from + 1)
    cells.push({ from, to, text, textFrom, textTo: textFrom + text.length })
  }
  return cells
}

const DELIMITER_CELL = /^:?-+:?$/

export function isDelimiterRow(line: string): boolean {
  const cells = splitRow(line)
  return cells.length > 0 && cells.every((c) => DELIMITER_CELL.test(c.text)) && line.includes("-")
}

function alignOf(cell: string): Align {
  const l = cell.startsWith(":")
  const r = cell.endsWith(":")
  return l && r ? "center" : r ? "right" : l ? "left" : "none"
}

/** Таблица из строк (без префикса цитаты/списка) или `null`, если это не таблица. */
export function parseTable(lines: string[]): TableModel | null {
  if (lines.length < 2 || !isDelimiterRow(lines[1])) return null
  const head = splitRow(lines[0]).map((c) => c.text)
  const delim = splitRow(lines[1]).map((c) => c.text)
  const body = lines.slice(2).map((l) => splitRow(l).map((c) => c.text))
  // Лишние ячейки в строках тела GFM не показывает, но это данные пользователя:
  // колонок столько, сколько ячеек в самой длинной строке.
  const cols = Math.max(head.length, delim.length, ...body.map((r) => r.length))
  const pad = (r: string[]) => [...r, ...Array<string>(cols - r.length).fill("")]
  return {
    rows: [pad(head), ...body.map(pad)],
    aligns: pad(delim).map((c) => (c ? alignOf(c) : "none")),
  }
}

/** Ширина строки на экране моноширинным шрифтом: широкие символы (CJK, эмодзи) — 2, комбинируемые — 0. */
export function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if ((c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || c === 0xfe0f || c === 0x20e3) continue
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd)
    w += wide ? 2 : 1
  }
  return w
}

function pad(text: string, width: number, align: Align): string {
  const gap = width - displayWidth(text)
  if (gap <= 0) return text
  if (align === "right") return " ".repeat(gap) + text
  if (align === "center") return " ".repeat(Math.floor(gap / 2)) + text + " ".repeat(Math.ceil(gap / 2))
  return text + " ".repeat(gap)
}

/** Строки таблицы с выровненными колонками: `| a   | b |`. */
export function formatTable(model: TableModel): string[] {
  const cols = model.aligns.length
  const widths = Array.from({ length: cols }, (_, c) => Math.max(3, ...model.rows.map((r) => displayWidth(r[c] ?? ""))))
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`
  const delim = model.aligns.map((a, c) => {
    const w = widths[c]
    if (a === "center") return `:${"-".repeat(w - 2)}:`
    if (a === "left") return `:${"-".repeat(w - 1)}`
    if (a === "right") return `${"-".repeat(w - 1)}:`
    return "-".repeat(w)
  })
  const rows = model.rows.map((r) => line(r.map((cell, c) => pad(cell, widths[c], model.aligns[c]))))
  return [rows[0], line(delim), ...rows.slice(1)]
}

/** Номер строки текста таблицы (0 — заголовок, 1 — разделитель) → номер строки модели. */
export const modelRow = (lineIndex: number) => (lineIndex <= 1 ? 0 : lineIndex - 1)
/** Номер строки модели → номер строки текста. */
export const textLine = (row: number) => (row === 0 ? 0 : row + 1)

/** Колонка, в которой стоит позиция `offset` строки (за краями — крайняя). */
export function cellAt(line: string, offset: number): number {
  const cells = splitRow(line)
  for (let i = 0; i < cells.length; i++) if (offset <= cells[i].to) return i
  return Math.max(0, cells.length - 1)
}

const clone = (m: TableModel): TableModel => ({ rows: m.rows.map((r) => [...r]), aligns: [...m.aligns] })
const emptyRow = (m: TableModel) => Array<string>(m.aligns.length).fill("")

/** Новая строка тела перед строкой `at` (1 … rows.length). */
export function insertRow(m: TableModel, at: number): TableModel {
  const out = clone(m)
  out.rows.splice(Math.max(1, at), 0, emptyRow(m))
  return out
}

/** Удалить строку тела; заголовок не удаляется. */
export function deleteRow(m: TableModel, row: number): TableModel {
  if (row < 1 || row >= m.rows.length) return m
  const out = clone(m)
  out.rows.splice(row, 1)
  return out
}

/** Новая колонка перед колонкой `at`. */
export function insertColumn(m: TableModel, at: number): TableModel {
  const out = clone(m)
  out.rows.forEach((r) => r.splice(at, 0, ""))
  out.aligns.splice(at, 0, "none")
  return out
}

/** Удалить колонку; последняя остаётся. */
export function deleteColumn(m: TableModel, col: number): TableModel {
  if (m.aligns.length <= 1) return m
  const out = clone(m)
  out.rows.forEach((r) => r.splice(col, 1))
  out.aligns.splice(col, 1)
  return out
}

/** Поменять строки тела `row` и `row + dir`; заголовок на месте. */
export function moveRow(m: TableModel, row: number, dir: -1 | 1): TableModel | null {
  const to = row + dir
  if (row < 1 || to < 1 || to >= m.rows.length) return null
  const out = clone(m)
  ;[out.rows[row], out.rows[to]] = [out.rows[to], out.rows[row]]
  return out
}

/** Поменять колонки `col` и `col + dir` (вместе с выравниванием). */
export function moveColumn(m: TableModel, col: number, dir: -1 | 1): TableModel | null {
  const to = col + dir
  if (to < 0 || to >= m.aligns.length) return null
  const out = clone(m)
  const swap = <T>(a: T[]) => ([a[col], a[to]] = [a[to], a[col]])
  out.rows.forEach(swap)
  swap(out.aligns)
  return out
}

export function setAlign(m: TableModel, col: number, align: Align): TableModel {
  const out = clone(m)
  out.aligns[col] = align
  return out
}

/** Пустая таблица `cols × rows` (строки тела) с подписями колонок. */
export function newTable(cols: number, rows: number, header: (i: number) => string): TableModel {
  return {
    rows: [Array.from({ length: cols }, (_, i) => header(i)), ...Array.from({ length: rows }, () => Array<string>(cols).fill(""))],
    aligns: Array<Align>(cols).fill("none"),
  }
}

/**
 * Текст с табуляциями (копия из таблицы, где нет HTML) → таблица markdown или `null`.
 * Первая строка — заголовок; `|` в ячейках экранируется.
 */
export function tsvToTable(text: string): string[] | null {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")
  if (lines.length < 2 || !lines.every((l) => l.includes("\t"))) return null
  const rows = lines.map((l) => l.split("\t").map((c) => c.trim().replace(/\|/g, "\\|")))
  const cols = rows[0].length
  if (cols < 2 || !rows.every((r) => r.length === cols)) return null
  return formatTable({ rows, aligns: Array<Align>(cols).fill("none") })
}
