/**
 * История переходов между документами (кнопки «Назад» / «Вперёд»), своя у каждой группы вкладок
 * (0: левая, 1: правая). Как в браузере: список записей и индекс текущей; переход в новое место
 * отрезает «вперёд». Живёт в памяти плагина, между запусками не сохраняется.
 *
 * Запись: ресурс вкладки документа (`<корень>/<путь>`) и строка курсора, на которой с неё ушли.
 */
import { mappedPath } from "./links.ts"
import { Observable } from "./observable.ts"

export interface NavEntry {
  resource: string
  /** Строка курсора (с 0), на которой ушли с документа; нет: не запоминалась. */
  line?: number
}

interface GroupHistory {
  entries: NavEntry[]
  /** Текущая запись; -1: до первой (все записи «вперёд»). */
  index: number
}

/** Есть ли файл записи; по умолчанию: всё есть. */
export type Exists = (resource: string) => boolean

const always: Exists = () => true

export class NavHistory extends Observable {
  /** Предел длины истории группы: старые записи уходят. */
  readonly limit: number
  private groups = new Map<number, GroupHistory>()

  constructor(limit = 100) {
    super()
    this.limit = limit
  }

  private of(group: number): GroupHistory {
    let g = this.groups.get(group)
    if (!g) {
      g = { entries: [], index: -1 }
      this.groups.set(group, g)
    }
    return g
  }

  /** Записи и индекс группы (копия, для проверок и отладки). */
  snapshot(group: number): { entries: NavEntry[]; index: number } {
    const g = this.of(group)
    return { entries: g.entries.map((e) => ({ ...e })), index: g.index }
  }

  /** Текущая запись группы. */
  current(group: number): NavEntry | null {
    const g = this.of(group)
    return g.entries[g.index] ?? null
  }

  /**
   * Группа показала документ `resource`. Повтор текущей записи ничего не добавляет (возврат на
   * страницу, перерисовка, сам переход «Назад»); иначе «вперёд» отрезается и запись добавляется.
   */
  visit(group: number, resource: string, line?: number): boolean {
    const g = this.of(group)
    if (g.entries[g.index]?.resource === resource) return false
    g.entries = g.entries.slice(0, g.index + 1)
    g.entries.push(line === undefined ? { resource } : { resource, line })
    if (g.entries.length > this.limit) g.entries = g.entries.slice(g.entries.length - this.limit)
    g.index = g.entries.length - 1
    this.notify()
    return true
  }

  /**
   * Запомнить строку курсора документа `resource`, с которого уходят. Запись ищется рядом с текущей:
   * уход мог уже попасть в историю (новая запись после неё или переход назад / вперёд).
   */
  rememberLine(group: number, resource: string, line: number) {
    const g = this.of(group)
    for (const i of [g.index, g.index - 1, g.index + 1]) {
      const e = g.entries[i]
      if (e?.resource === resource) {
        e.line = line
        return
      }
    }
  }

  /** Запись может стать целью перехода: файл есть, и это не тот же документ, что сейчас. */
  private target(g: GroupHistory, e: NavEntry, exists: Exists) {
    return e.resource !== g.entries[g.index]?.resource && exists(e.resource)
  }

  canBack(group: number, exists: Exists = always): boolean {
    const g = this.of(group)
    return g.entries.slice(0, Math.max(g.index, 0)).some((e) => this.target(g, e, exists))
  }

  canForward(group: number, exists: Exists = always): boolean {
    const g = this.of(group)
    return g.entries.slice(g.index + 1).some((e) => this.target(g, e, exists))
  }

  /**
   * Шаг назад. Записи без файла по пути выбрасываются (и повтор текущего документа, оказавшийся
   * рядом после этого); нет цели: `null`, индекс прежний.
   */
  back(group: number, exists: Exists = always): NavEntry | null {
    const g = this.of(group)
    let changed = false
    let i = g.index - 1
    while (i >= 0 && !this.target(g, g.entries[i], exists)) {
      g.entries.splice(i, 1)
      g.index--
      i--
      changed = true
    }
    if (i >= 0) {
      g.index = i
      changed = true
    }
    if (changed) {
      this.normalize(g)
      this.notify()
    }
    return i >= 0 ? g.entries[g.index] : null
  }

  /** Шаг вперёд, как `back`. */
  forward(group: number, exists: Exists = always): NavEntry | null {
    const g = this.of(group)
    let changed = false
    const i = g.index + 1
    while (i < g.entries.length && !this.target(g, g.entries[i], exists)) {
      g.entries.splice(i, 1)
      changed = true
    }
    const found = i < g.entries.length
    if (found) g.index = i
    if (found || changed) {
      this.normalize(g)
      this.notify()
    }
    return found ? g.entries[g.index] : null
  }

  /** Файл или папка `from` переименованы (перенесены) в `to`: записи всех групп на новые пути. */
  retarget(from: string, to: string) {
    let changed = false
    for (const g of this.groups.values()) {
      let moved = false
      for (const e of g.entries) {
        const next = mappedPath(e.resource, { from, to, kind: "file" })
        if (next !== e.resource) {
          e.resource = next
          moved = true
        }
      }
      if (moved) this.normalize(g)
      changed ||= moved
    }
    if (changed) this.notify()
  }

  /** Выбросить записи всех групп, для которых `pred` истинно (удалённый файл, убранная папка). */
  drop(pred: (resource: string) => boolean) {
    let changed = false
    for (const g of this.groups.values()) {
      const kept: NavEntry[] = []
      let index = -1
      g.entries.forEach((e, i) => {
        if (!pred(e.resource)) kept.push(e)
        // Текущая выброшена: текущей становится предыдущая оставшаяся.
        if (i === g.index) index = kept.length - 1
      })
      if (kept.length === g.entries.length) continue
      g.entries = kept
      g.index = index
      this.normalize(g)
      changed = true
    }
    if (changed) this.notify()
  }

  /** Подряд идущие одинаковые записи (после переименования, удаления между ними) склеить в одну. */
  private normalize(g: GroupHistory) {
    const out: NavEntry[] = []
    let index = g.index
    g.entries.forEach((e, i) => {
      if (out.length && out[out.length - 1].resource === e.resource) {
        if (i <= g.index) index--
        // Строка курсора: у склеенной текущей своя.
        if (i === g.index) out[out.length - 1] = e
        return
      }
      out.push(e)
    })
    g.entries = out
    g.index = Math.min(index, out.length - 1)
  }
}
