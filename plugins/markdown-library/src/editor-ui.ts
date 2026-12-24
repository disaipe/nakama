/**
 * Связь редактора CodeMirror с панелями поверх него (React): окно ссылки, карточка ссылки,
 * панель таблицы. Расширения редактора открывают окно и сообщают о движении курсора,
 * страница рисует панели по этому состоянию.
 */
import type { LinkInfo } from "./link-edit.ts"
import { Observable } from "./observable"

export interface LinkRequest {
  mode: "link" | "image"
  /** Правка существующей ссылки; `null`: новая на месте `from..to`. */
  info: LinkInfo | null
  from: number
  to: number
  text: string
  url: string
}

/** Ячейка таблицы-виджета, в которой фокус: начало таблицы в документе, строка (0: заголовок), колонка. */
export interface CellFocus {
  table: number
  row: number
  col: number
}

export class EditorUi extends Observable {
  link: LinkRequest | null = null
  cell: CellFocus | null = null
  private queued = false

  setCell(cell: CellFocus | null) {
    const same = cell && this.cell && cell.table === this.cell.table && cell.row === this.cell.row && cell.col === this.cell.col
    if (same || (!cell && !this.cell)) return
    this.cell = cell
    this.notify()
  }

  openLink(req: LinkRequest) {
    this.link = req
    this.notify()
  }

  closeLink() {
    if (!this.link) return
    this.link = null
    this.notify()
  }

  /** Курсор, текст или раскладка редактора изменились: панели пересчитывают положение. */
  changed() {
    // Панель спрашивает координаты текста во время отрисовки, и CodeMirror может сообщить о новой
    // раскладке прямо из неё: уведомление после неё, одно на все изменения.
    if (this.queued) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      this.notify()
    })
  }
}
