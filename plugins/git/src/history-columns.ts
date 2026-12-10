/**
 * Колонки истории коммитов справа от сообщения: «Автор», «Дата», «Хеш». Ширина: автоподбор по
 * содержимому или заданная перетаскиванием; скрытые колонки. Состояние вида (`ctx.state`,
 * ключ `historyColumns`), общее для всех репозиториев.
 */

export type HistoryColumn = "author" | "date" | "hash"

export const HISTORY_COLUMNS: readonly HistoryColumn[] = ["author", "date", "hash"]

export interface ColumnsState {
  /** Ширина, заданная вручную (px); нет ключа: автоподбор. */
  widths: Partial<Record<HistoryColumn, number>>
  hidden: HistoryColumn[]
}

export const COLUMNS_KEY = "historyColumns"
export const COLUMNS_DEFAULT: ColumnsState = Object.freeze({ widths: Object.freeze({}), hidden: Object.freeze([]) as unknown as HistoryColumn[] })

/** Пределы ширины колонки при перетаскивании, px. */
export const COLUMN_MIN = 48
export const COLUMN_MAX = 400
/** Автоширина автора не больше этого: длинное имя не забирает место у сообщения. */
export const AUTHOR_AUTO_MAX = 180

const isColumn = (v: unknown): v is HistoryColumn => HISTORY_COLUMNS.includes(v as HistoryColumn)

export const clampWidth = (w: number) => Math.round(Math.min(COLUMN_MAX, Math.max(COLUMN_MIN, w)))

/** Сохранённое значение → состояние; неверные поля отбрасываются. */
export function columnsOf(v: unknown): ColumnsState {
  if (!v || typeof v !== "object") return COLUMNS_DEFAULT
  const raw = v as { widths?: unknown; hidden?: unknown }
  const widths: ColumnsState["widths"] = {}
  if (raw.widths && typeof raw.widths === "object") {
    for (const [k, w] of Object.entries(raw.widths)) if (isColumn(k) && typeof w === "number" && Number.isFinite(w)) widths[k] = clampWidth(w)
  }
  const hidden = Array.isArray(raw.hidden) ? [...new Set(raw.hidden.filter(isColumn))] : []
  return { widths, hidden }
}

export function setWidth(s: ColumnsState, col: HistoryColumn, width: number | null): ColumnsState {
  const widths = { ...s.widths }
  if (width === null) delete widths[col]
  else widths[col] = clampWidth(width)
  return { ...s, widths }
}

export function toggleHidden(s: ColumnsState, col: HistoryColumn): ColumnsState {
  return { ...s, hidden: s.hidden.includes(col) ? s.hidden.filter((c) => c !== col) : [...s.hidden, col] }
}

export const autoAll = (s: ColumnsState): ColumnsState => ({ ...s, widths: {} })

/** Ширина при перетаскивании ручки на левой границе: влево (меньше `x`) колонка шире. */
export const dragWidth = (start: number, fromX: number, toX: number) => clampWidth(start + (fromX - toX))

/**
 * Автоширина: самый широкий текст колонки (и подпись заголовка), с запасом на округление;
 * `max`: верхний предел (автор).
 */
export function autoWidth(texts: Iterable<string>, header: string, measure: (text: string) => number, max = Infinity): number {
  let w = measure(header)
  const seen = new Set<string>()
  for (const t of texts) {
    if (seen.has(t)) continue
    seen.add(t)
    w = Math.max(w, measure(t))
  }
  return Math.ceil(Math.min(max, w)) + 2
}
