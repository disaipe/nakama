/**
 * Таблица живого просмотра, которую правят прямо в ячейках (как в Obsidian и Notion).
 *
 * Ячейка: `contenteditable="plaintext-only"`: в фокусе в ней разметка ячейки (`**x**`),
 * вне фокуса оформленный текст. Каждый ввод сразу пишется в документ, меняется только
 * текст этой ячейки между `|`; колонки выравниваются пробелами при выходе из ячейки.
 * Ctrl+Z / Ctrl+Y: общая история документа. Разметкой таблица показывается, если её
 * выделили (поиск, выделение мышью) или нажали «Разметка» на панели таблицы.
 */
import { isolateHistory, redo, undo } from "@codemirror/commands"
import { syntaxTree } from "@codemirror/language"
import { EditorSelection, Facet, Prec, StateEffect, StateField, Transaction, type EditorState, type Extension, type Range } from "@codemirror/state"
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from "@codemirror/view"

import { docText } from "./doc-text.ts"
import { attachmentLink, readClip } from "./attachments.ts"
import type { CellFocus } from "./editor-ui.ts"
import { toggleWrapText, type Mark } from "./format.ts"
import { inlineHtml, type CellImage } from "./inline-html.ts"
import { formatTable, parseTable, splitRow, textLine, type Align } from "./table.ts"
import { runTableOp, tableAt, writeTable, type TableContext, type TableOp } from "./table-edit.ts"

export interface TableEnv {
  /** Живой просмотр включён. */
  on: () => boolean
  /** Фокус пришёл в ячейку или ушёл из таблицы (панель таблицы). */
  onCell: (cell: CellFocus | null) => void
  /** Окно ссылки для куска документа (Ctrl+K в ячейке). */
  openLink: (view: EditorView, from: number, to: number) => void
}

const tableEnv = Facet.define<TableEnv, TableEnv | null>({ combine: (v) => v[0] ?? null })

/** Картинки в ячейках: адрес файла (как под строками, editor-images.ts). Нет: от картинки остаётся подпись. */
export interface CellImages {
  /** Адрес для `<img>`; `null`: файл не найден. */
  resolve(ref: CellImage & { lineEnd: number }): Promise<string | null>
  /** Показывать ли `![[…]]` (настройка «Wiki-ссылки»). */
  wiki(): boolean
  /** Файлы или картинки изменились: перечитать. */
  subscribe(fn: () => void): () => void
}
export const cellImages = Facet.define<CellImages, CellImages | null>({ combine: (v) => v[0] ?? null })

/** Вставка файлов в ячейку (Ctrl+V скриншота или файла): тот же обработчик, что у редактора (editor-paste.ts). */
export interface CellPaste {
  save: (clip: { files: File[]; fileUris: boolean; image: boolean }) => Promise<string[]>
  docPath: () => string
}
export const cellPaste = Facet.define<CellPaste, CellPaste | null>({ combine: (v) => v[0] ?? null })

/** Показать ячейку вне фокуса: оформленный текст и картинки. */
function renderCell(view: EditorView, cell: HTMLElement, raw: string) {
  const images = view.state.facet(cellImages)
  cell.innerHTML = inlineHtml(raw, { images: !!images, wiki: images?.wiki() ?? false })
  if (images) loadImages(cell, images)
}

/** Заготовки `data-ml-cell-image` → `<img>` (или подпись ненайденного файла). */
function loadImages(cell: HTMLElement, images: CellImages) {
  for (const slot of cell.querySelectorAll<HTMLElement>("[data-ml-cell-image]")) {
    const d = slot.dataset
    const ref = {
      kind: d.kind === "wiki" ? ("wiki" as const) : ("md" as const),
      src: d.src ?? "",
      alt: d.alt ?? "",
      width: d.width ? Number(d.width) : undefined,
      height: d.height ? Number(d.height) : undefined,
      lineEnd: 0,
    }
    void images
      .resolve(ref)
      .catch(() => null)
      .then((url) => {
        // Ячейку успели перерисовать или взять в фокус (там разметка).
        if (!slot.isConnected) return
        if (!url) {
          const miss = document.createElement("span")
          miss.className = "ml-cm-image-missing"
          miss.textContent = `[${ref.alt || ref.src}]`
          slot.replaceChildren(miss)
          return
        }
        const img = document.createElement("img")
        img.src = url
        img.alt = ref.alt
        img.draggable = false
        if (ref.width) img.width = ref.width
        if (ref.height) img.height = ref.height
        slot.replaceChildren(img)
      })
  }
}

/** Показать таблицу, начинающуюся в `pos`, разметкой (`on`) или снова таблицей. */
export const setRawTable = StateEffect.define<{ pos: number; on: boolean }>()

/** Перестроить таблицы (настройку переключили; состояние живёт дольше вида). */
export const refreshTables = StateEffect.define<null>()

interface Tables {
  deco: DecorationSet
  /** Таблицы-виджеты: начало первой и конец последней строки. */
  ranges: { from: number; to: number }[]
  /** Начала таблиц, показанных разметкой по кнопке (пока в них курсор). */
  raw: number[]
}

const touches = (state: EditorState, from: number, to: number, nonEmpty: boolean) =>
  state.selection.ranges.some((r) => (!nonEmpty || !r.empty) && r.to >= from && r.from <= to)

function build(state: EditorState, raw: number[]): Tables {
  const env = state.facet(tableEnv)
  if (!env?.on()) return { deco: Decoration.none, ranges: [], raw: [] }
  const deco: Range<Decoration>[] = []
  const ranges: { from: number; to: number }[] = []
  const keep: number[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Table") {
        const first = state.doc.lineAt(node.from)
        const last = state.doc.lineAt(node.to)
        // По кнопке «Разметка» пока курсор в таблице; выделение всегда.
        if (raw.includes(first.from) && touches(state, first.from, last.to, false)) {
          keep.push(first.from)
          return false
        }
        if (touches(state, first.from, last.to, true)) return false
        const prefix = first.text.slice(0, node.from - first.from)
        const lines: string[] = []
        for (let n = first.number; n <= last.number; n++) {
          const text = state.doc.line(n).text
          if (!text.startsWith(prefix)) return false
          lines.push(text.slice(prefix.length))
        }
        const model = parseTable(lines)
        if (!model) return false
        deco.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(first.from, last.to), model.rows, model.aligns), block: true }).range(first.from, last.to))
        ranges.push({ from: first.from, to: last.to })
        return false
      }
      // Таблицы бывают только в блоках верхнего уровня, цитатах и списках.
      return ["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"].includes(node.name)
    },
  })
  return { deco: Decoration.set(deco, true), ranges, raw: keep }
}

export const tablesField = StateField.define<Tables>({
  create: (state) => build(state, []),
  update(value, tr) {
    let raw = value.raw.map((p) => tr.changes.mapPos(p))
    let changed = tr.docChanged || !!tr.selection || syntaxTree(tr.startState) !== syntaxTree(tr.state)
    for (const e of tr.effects) {
      if (e.is(setRawTable)) {
        raw = e.value.on ? [...raw, e.value.pos] : raw.filter((p) => p !== e.value.pos)
        changed = true
      } else if (e.is(refreshTables)) changed = true
    }
    return changed ? build(tr.state, raw) : { ...value, raw }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
})

/** Таблица под `pos` показана разметкой по кнопке. */
export const isRawTable = (state: EditorState, pos: number) => state.field(tablesField, false)?.raw.includes(pos) ?? false

// ---------- каретка в ячейке ----------

function caretOf(cell: HTMLElement): { start: number; end: number } | null {
  const sel = getSelection()
  if (!sel || !sel.rangeCount || !cell.contains(sel.anchorNode)) return null
  const r = sel.getRangeAt(0)
  const offset = (node: Node, off: number) => {
    const pre = document.createRange()
    pre.setStart(cell, 0)
    pre.setEnd(node, off)
    return pre.toString().length
  }
  return { start: offset(r.startContainer, r.startOffset), end: offset(r.endContainer, r.endOffset) }
}

function setCaret(cell: HTMLElement, start: number, end = start) {
  const sel = getSelection()
  if (!sel) return
  const locate = (target: number): [Node, number] => {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
    let left = target
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const len = n.nodeValue?.length ?? 0
      if (left <= len) return [n, left]
      left -= len
    }
    return [cell, cell.childNodes.length]
  }
  const r = document.createRange()
  r.setStart(...locate(start))
  r.setEnd(...locate(end))
  sel.removeAllRanges()
  sel.addRange(r)
}

/** Каретка на первой (`-1`) или последней (`1`) строке текста ячейки. */
function atEdge(cell: HTMLElement, dir: -1 | 1): boolean {
  const sel = getSelection()
  if (!sel || !sel.rangeCount || !sel.isCollapsed) return false
  const rect = sel.getRangeAt(0).getClientRects()[0]
  if (!rect) return true
  const box = cell.getBoundingClientRect()
  const cs = getComputedStyle(cell)
  const line = parseFloat(cs.lineHeight) || 20
  return dir < 0 ? rect.top < box.top + parseFloat(cs.paddingTop) + line * 0.5 : rect.bottom > box.bottom - parseFloat(cs.paddingBottom) - line * 0.5
}

// ---------- ячейки и документ ----------

const boxes = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLElement>("[data-ml-live-table]")]

function boxAt(view: EditorView, pos: number): HTMLElement | null {
  return boxes(view).find((b) => b.isConnected && view.posAtDOM(b) === pos) ?? null
}

/** Поставить фокус в ячейку таблицы-виджета, начинающейся в `table`. */
export function focusCell(view: EditorView, table: number, row: number, col: number, caret: "start" | "end" | "all" = "end"): boolean {
  const box = boxAt(view, table)
  const cell = box?.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`)
  if (!cell) return false
  cell.focus()
  const len = cell.textContent?.length ?? 0
  if (caret === "all") setCaret(cell, 0, len)
  else setCaret(cell, caret === "start" ? 0 : len)
  return true
}

const ctxOf = (view: EditorView, box: HTMLElement): TableContext | null => (box.isConnected ? tableAt(view.state, view.posAtDOM(box)) : null)

/** Текст ячейки для записи: переносы как `<br>`, `|` как `\|`. */
export function cellSource(text: string): string {
  let out = ""
  let slashes = 0
  for (const ch of text.replace(/\r?\n/g, "<br>")) {
    // `|` после чётного числа `\` означает границу ячейки: экранировать.
    if (ch === "|" && slashes % 2 === 0) out += "\\"
    slashes = ch === "\\" ? slashes + 1 : 0
    out += ch
  }
  return out
}

/** Записать текст ячейки в документ: меняется только текст между `|`. */
function writeCell(view: EditorView, box: HTMLElement, row: number, col: number, value: string, isolate = false) {
  const t = ctxOf(view, box)
  if (!t) return
  const { state } = view
  const line = state.doc.line(state.doc.lineAt(t.from).number + textLine(row))
  const cells = splitRow(line.text.slice(t.prefix.length))
  const cell = cells[col]
  if (!cell) {
    // В строке меньше ячеек, чем колонок, дописать строку целиком.
    const model = { rows: t.model.rows.map((r) => [...r]), aligns: t.model.aligns }
    model.rows[row][col] = value
    writeTable(view, t, model, row, col, false)
    return
  }
  if (cell.text === value) return
  const base = line.from + t.prefix.length
  view.dispatch({
    changes: { from: base + cell.textFrom, to: base + cell.textTo, insert: value },
    userEvent: "input.type",
    // Оформление (Ctrl+B): отдельный шаг отмены.
    annotations: isolate ? isolateHistory.of("full") : [],
  })
}

/**
 * Выровнять колонки таблицы (при выходе из ячейки). Не шаг истории: Ctrl+Z отменяет набор,
 * а не пробелы выравнивания (при следующем выходе колонки выровняются снова).
 */
function align(view: EditorView, box: HTMLElement) {
  const t = ctxOf(view, box)
  if (!t) return
  const lines = formatTable(t.model).map((l) => t.prefix + l)
  const { doc } = view.state
  const first = doc.lineAt(t.from).number
  const changes: { from: number; to: number; insert: string }[] = []
  lines.forEach((text, i) => {
    const line = doc.line(first + i)
    if (line.text !== text) changes.push({ from: line.from, to: line.to, insert: text })
  })
  if (changes.length) view.dispatch({ changes, annotations: Transaction.addToHistory.of(false) })
}

/** Выйти из таблицы в текст: `1`: на строку под ней, `-1`: над ней. */
export function leaveTable(view: EditorView, table: number, dir: -1 | 1) {
  const t = tableAt(view.state, table)
  if (!t) return
  const { doc } = view.state
  if (dir > 0) {
    if (t.to < doc.length) view.dispatch({ selection: EditorSelection.cursor(doc.lineAt(t.to + 1).from), scrollIntoView: true })
    else view.dispatch({ changes: { from: t.to, insert: docText("\n") }, selection: EditorSelection.cursor(t.to + 1), scrollIntoView: true })
  } else if (t.from > 0) view.dispatch({ selection: EditorSelection.cursor(t.from - 1), scrollIntoView: true })
  else view.dispatch({ changes: { from: 0, insert: docText("\n") }, selection: EditorSelection.cursor(0), scrollIntoView: true })
  view.focus()
}

const MARK_KEYS: Record<string, Mark> = { KeyB: "**", KeyI: "*" }

function makeCell(view: EditorView, box: HTMLElement, row: number, col: number, raw: string, alignment: Align): HTMLElement {
  const cell = document.createElement(row === 0 ? "th" : "td")
  cell.contentEditable = "plaintext-only"
  cell.spellcheck = true
  cell.dataset.row = String(row)
  cell.dataset.col = String(col)
  cell.dataset.raw = raw
  cell.setAttribute("data-ml-cell", "")
  renderCell(view, cell, raw)
  if (alignment !== "none") cell.style.textAlign = alignment
  let composing = false
  const env = () => view.state.facet(tableEnv)
  const tablePos = () => view.posAtDOM(box)
  const write = (isolate = false) => {
    const text = cell.textContent ?? ""
    const source = cellSource(text)
    if (source !== text) {
      // `|` и перенос строки записаны иначе: показать в ячейке так же, каретку сдвинуть.
      const caret = caretOf(cell)
      cell.textContent = source
      if (caret) setCaret(cell, caret.start + (source.length - text.length))
    }
    const value = source.trim()
    cell.dataset.raw = value
    writeCell(view, box, row, col, value, isolate)
  }
  cell.addEventListener("focus", () => {
    const value = cell.dataset.raw ?? ""
    // В фокусе разметка ячейки; если она совпадает с видимым текстом, каретка остаётся где щёлкнули.
    if (cell.textContent !== value) {
      cell.textContent = value
      setCaret(cell, value.length)
    }
    env()?.onCell({ table: tablePos(), row, col })
  })
  cell.addEventListener("blur", () => {
    composing = false
    renderCell(view, cell, cell.dataset.raw ?? "")
    env()?.onCell(null)
    // Ячейку могли убрать вместе со строкой (это происходит внутри обновления редактора):
    // выравнивание после него.
    setTimeout(() => {
      if (box.isConnected) align(view, box)
    })
  })
  cell.addEventListener("paste", (e) => {
    // Файл или скриншот: сохранить во вложения и вставить ссылку; текст вставляется как обычно.
    const paste = view.state.facet(cellPaste)
    const clip = paste && e.clipboardData && readClip(e.clipboardData)
    if (!clip) return
    e.preventDefault()
    const caret = caretOf(cell)
    void paste.save(clip).then((paths) => {
      const insert = paths.length ? paths.map((p) => attachmentLink(paste.docPath(), p)).join(" ") : clip.plain.replace(/\r?\n/g, " ")
      if (!insert) return
      if (document.activeElement === cell) {
        document.execCommand("insertText", false, insert)
        return
      }
      // Фокус ушёл, пока файл сохранялся: вставить туда, где была каретка.
      const raw = cell.dataset.raw ?? ""
      const at = caret ?? { start: raw.length, end: raw.length }
      writeCell(view, box, row, col, (raw.slice(0, at.start) + insert + raw.slice(at.end)).trim(), true)
    })
  })
  cell.addEventListener("compositionstart", () => (composing = true))
  cell.addEventListener("compositionend", () => {
    composing = false
    write()
  })
  cell.addEventListener("input", () => {
    if (!composing) write()
  })
  cell.addEventListener("keydown", (e) => {
    if (composing || e.isComposing) return
    const t = ctxOf(view, box)
    if (!t) return
    const rows = t.model.rows.length
    const cols = t.model.aligns.length
    const go = (r: number, c: number, caret: "start" | "end" = "end") => {
      e.preventDefault()
      focusCell(view, t.from, r, c, caret)
    }
    const op = (o: TableOp) => {
      e.preventDefault()
      const at = runTableOp(view, o, { ...t, row, col }, false)
      if (at) focusCell(view, t.from, at.row, at.col)
    }
    const mod = e.ctrlKey || e.metaKey
    if (e.key === "Tab") {
      if (e.shiftKey) {
        if (col > 0) go(row, col - 1)
        else if (row > 0) go(row - 1, cols - 1)
        else e.preventDefault()
      } else if (col < cols - 1) go(row, col + 1)
      else if (row < rows - 1) go(row + 1, 0)
      else {
        // Tab в последней ячейке: новая строка, фокус в её первую ячейку.
        e.preventDefault()
        if (runTableOp(view, "rowBelow", { ...t, row, col }, false)) focusCell(view, t.from, row + 1, 0)
      }
    } else if (e.key === "Enter" && !mod && !e.altKey) {
      if (e.shiftKey) {
        // Перенос строки в ячейке: `<br>`.
        e.preventDefault()
        document.execCommand("insertText", false, "<br>")
      } else if (row < rows - 1) go(row + 1, col)
      else if (row > 0 && t.model.rows[row].every((c) => !c) && !(cell.textContent ?? "").trim()) {
        // Пустая последняя строка: убрать и выйти под таблицу.
        e.preventDefault()
        runTableOp(view, "deleteRow", { ...t, row, col }, false)
        leaveTable(view, t.from, 1)
      } else op("rowBelow")
    } else if (e.key === "Escape") {
      e.preventDefault()
      leaveTable(view, t.from, 1)
    } else if (e.altKey && !mod && e.key.startsWith("Arrow")) {
      op(({ ArrowUp: "rowUp", ArrowDown: "rowDown", ArrowLeft: "colBack", ArrowRight: "colForward" } as Record<string, TableOp>)[e.key])
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && !e.shiftKey) {
      const dir = e.key === "ArrowUp" ? -1 : 1
      if (!atEdge(cell, dir)) return
      const r = row + dir
      if (r < 0 || r >= rows) {
        e.preventDefault()
        leaveTable(view, t.from, dir)
      } else go(r, col)
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !mod && !e.shiftKey) {
      const caret = caretOf(cell)
      const len = cell.textContent?.length ?? 0
      if (!caret || caret.start !== caret.end) return
      if (e.key === "ArrowLeft" && caret.start === 0 && (col > 0 || row > 0)) go(col > 0 ? row : row - 1, col > 0 ? col - 1 : cols - 1)
      else if (e.key === "ArrowRight" && caret.start === len && (col < cols - 1 || row < rows - 1)) go(col < cols - 1 ? row : row + 1, col < cols - 1 ? col + 1 : 0, "start")
    } else if (mod && !e.altKey && (MARK_KEYS[e.code] && !e.shiftKey || (e.code === "KeyX" && e.shiftKey))) {
      e.preventDefault()
      const caret = caretOf(cell) ?? { start: 0, end: 0 }
      const r = toggleWrapText(cell.textContent ?? "", caret.start, caret.end, e.code === "KeyX" ? "~~" : MARK_KEYS[e.code])
      cell.textContent = r.text
      setCaret(cell, r.start, r.end)
      write(true)
    } else if (mod && !e.altKey && e.code === "KeyK") {
      e.preventDefault()
      const caret = caretOf(cell) ?? { start: 0, end: 0 }
      const text = cell.textContent ?? ""
      const lead = text.length - text.trimStart().length
      const line = view.state.doc.line(view.state.doc.lineAt(t.from).number + textLine(row))
      const c = splitRow(line.text.slice(t.prefix.length))[col]
      if (!c) return
      const base = line.from + t.prefix.length + c.textFrom
      const clamp = (n: number) => base + Math.max(0, Math.min(c.text.length, n - lead))
      env()?.openLink(view, clamp(caret.start), clamp(caret.end))
    } else if (mod && !e.altKey && (e.code === "KeyZ" || e.code === "KeyY")) {
      // Отмена и повтор общей историей документа (правки ячеек в ней).
      e.preventDefault()
      if (e.code === "KeyY" || e.shiftKey) redo(view)
      else undo(view)
    }
  })
  return cell
}

function fill(view: EditorView, box: HTMLElement, rows: string[][], aligns: Align[]) {
  const table = document.createElement("table")
  rows.forEach((row, r) => {
    const tr = document.createElement("tr")
    row.forEach((raw, c) => tr.append(makeCell(view, box, r, c, raw, aligns[c])))
    table.append(tr)
  })
  box.replaceChildren(table)
}

const unsubscribes = new WeakMap<HTMLElement, () => void>()

class TableWidget extends WidgetType {
  source: string
  rows: string[][]
  aligns: Align[]
  constructor(source: string, rows: string[][], aligns: Align[]) {
    super()
    this.source = source
    this.rows = rows
    this.aligns = aligns
  }
  eq(other: TableWidget) {
    return other.source === this.source
  }
  toDOM(view: EditorView) {
    const box = document.createElement("div")
    box.className = "ml-lp-table"
    box.setAttribute("data-ml-live-table", "")
    fill(view, box, this.rows, this.aligns)
    const images = view.state.facet(cellImages)
    // Картинку изменили на диске: перечитать картинки в ячейках вне фокуса.
    const reload = () => {
      for (const cell of box.querySelectorAll<HTMLElement>("[data-ml-cell]")) {
        if (cell !== document.activeElement && cell.querySelector("[data-ml-cell-image]")) renderCell(view, cell, cell.dataset.raw ?? "")
      }
    }
    if (images) unsubscribes.set(box, images.subscribe(reload))
    return box
  }
  destroy(dom: HTMLElement) {
    unsubscribes.get(dom)?.()
    unsubscribes.delete(dom)
  }
  /** Текст поменялся (набор в ячейке, отмена): обновить на месте, не сбивая фокус и каретку. */
  updateDOM(box: HTMLElement, view: EditorView) {
    const cells = [...box.querySelectorAll<HTMLElement>("[data-ml-cell]")]
    const sameShape = box.querySelectorAll("tr").length === this.rows.length && cells.length === this.rows.reduce((n, r) => n + r.length, 0)
    const focused = cells.find((c) => c === document.activeElement)
    if (!sameShape) {
      const at = focused && { row: Number(focused.dataset.row), col: Number(focused.dataset.col) }
      fill(view, box, this.rows, this.aligns)
      if (at) box.querySelector<HTMLElement>(`[data-row="${at.row}"][data-col="${Math.min(at.col, this.aligns.length - 1)}"]`)?.focus()
      return true
    }
    for (const cell of cells) {
      const r = Number(cell.dataset.row)
      const c = Number(cell.dataset.col)
      const raw = this.rows[r][c]
      cell.style.textAlign = this.aligns[c] === "none" ? "" : this.aligns[c]
      if (cell === focused) {
        // Своя правка: текст уже тот; чужая (отмена, повтор): заменить, каретку в конец.
        if ((cell.textContent ?? "").trim() !== raw) {
          cell.textContent = raw
          setCaret(cell, raw.length)
        }
        cell.dataset.raw = raw
      } else if (cell.dataset.raw !== raw) {
        cell.dataset.raw = raw
        renderCell(view, cell, raw)
      }
    }
    return true
  }
  ignoreEvent() {
    return true
  }
  get estimatedHeight() {
    return (this.rows.length + 1) * 32
  }
}

/**
 * Курсор редактора оказался внутри таблицы-виджета (стрелки из текста, правка ссылки,
 * отмена), там его не видно: перенести фокус в ячейку.
 */
const cursorIntoCell = EditorView.updateListener.of((u) => {
  if (!(u.docChanged || u.selectionSet || u.focusChanged) || document.activeElement !== u.view.contentDOM) return
  const main = u.state.selection.main
  if (!main.empty) return
  const range = u.state.field(tablesField).ranges.find((r) => r.from <= main.head && main.head <= r.to)
  if (!range) return
  const prev = u.startState.selection.main.head
  const t = tableAt(u.state, main.head)
  if (!t) return
  const row = prev > range.to ? t.model.rows.length - 1 : prev < range.from ? 0 : t.row
  const col = prev > range.to || prev < range.from ? 0 : t.col
  setTimeout(() => focusCell(u.view, range.from, row, col))
})

/**
 * ↑ / ↓ из текста: CodeMirror перепрыгивает блочный виджет целиком; если на пути таблица,
 * фокус в её ближнюю строку (первую сверху, последнюю снизу).
 */
function vertical(dir: -1 | 1) {
  return (view: EditorView) => {
    const sel = view.state.selection
    if (sel.ranges.length > 1 || !sel.main.empty) return false
    const head = sel.main.head
    const next = view.moveVertically(sel.main, dir > 0).head
    const ranges = view.state.field(tablesField).ranges
    const hit = dir > 0 ? ranges.find((r) => r.from > head && r.from <= next + 1) : ranges.find((r) => r.to < head && r.to >= next - 1)
    if (!hit) return false
    const t = tableAt(view.state, hit.from)
    if (!t) return false
    return focusCell(view, hit.from, dir > 0 ? 0 : t.model.rows.length - 1, 0)
  }
}

export function editableTables(env: TableEnv): Extension {
  return [
    tableEnv.of(env),
    tablesField,
    cursorIntoCell,
    Prec.high(
      keymap.of([
        { key: "ArrowUp", run: vertical(-1) },
        { key: "ArrowDown", run: vertical(1) },
      ]),
    ),
  ]
}
