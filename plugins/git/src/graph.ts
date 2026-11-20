/**
 * Раскладка графа истории по дорожкам — чистая логика без React и ctx (тесты в Node).
 *
 * Коммиты приходят в topo-порядке (дети раньше родителей). Каждая дорожка «ждёт»
 * коммит: первый родитель продолжает дорожку коммита, остальные родители слияния
 * получают свободную дорожку (или уже ждущую их). Раскладка жадная и идёт сверху
 * вниз, поэтому уже разложенные строки не меняются при подгрузке следующей порции —
 * `GraphLayout.push` просто продолжает с того же состояния.
 *
 * Строка описывает только свои отрезки; на границах строк концы совпадают по дорожке,
 * поэтому строки можно рисовать по отдельности (виртуальный список).
 */

export interface GraphCommit {
  oid: string
  parents: readonly string[]
}

/** Отрезок на дорожке `x` цвета `color` (номер цвета дорожки, не ограничен). */
export interface Segment {
  x: number
  color: number
}

export interface GraphRow {
  /** Дорожка узла коммита. */
  col: number
  color: number
  /** Линии от верха строки к узлу (дети этого коммита). */
  up: Segment[]
  /** Линии от узла к низу строки (родители). */
  down: Segment[]
  /** Линии, проходящие строку насквозь (чужие ветки). */
  through: Segment[]
  /** Сколько дорожек занято в строке (ширина графа). */
  width: number
}

export class GraphLayout {
  /** Какой коммит ждёт дорожка; `null` — свободна. */
  private lanes: (string | null)[] = []
  private colors: number[] = []
  private nextColor = 0
  readonly rows: GraphRow[] = []

  private free(): number {
    const i = this.lanes.indexOf(null)
    if (i !== -1) return i
    this.lanes.push(null)
    this.colors.push(0)
    return this.lanes.length - 1
  }

  push(commits: readonly GraphCommit[]): this {
    for (const c of commits) this.rows.push(this.place(c))
    return this
  }

  private place(c: GraphCommit): GraphRow {
    const before = [...this.lanes]
    const up: Segment[] = []
    let col = before.indexOf(c.oid)
    if (col === -1) {
      // Верхушка ветки: её никто не ждал — новая дорожка своего цвета.
      col = this.free()
      this.colors[col] = this.nextColor++
    } else {
      before.forEach((oid, k) => {
        if (oid !== c.oid) return
        up.push({ x: k, color: this.colors[k] })
        // Несколько детей сходятся в этот коммит — лишние дорожки освобождаются.
        if (k !== col) this.lanes[k] = null
      })
    }
    const color = this.colors[col]
    const through: Segment[] = []
    before.forEach((oid, k) => {
      if (k !== col && oid !== null && oid !== c.oid) through.push({ x: k, color: this.colors[k] })
    })

    const down: Segment[] = []
    const [first, ...rest] = c.parents
    this.lanes[col] = first ?? null
    if (first !== undefined) down.push({ x: col, color })
    for (const p of rest) {
      let j = this.lanes.indexOf(p)
      if (j === -1) {
        j = this.free()
        this.lanes[j] = p
        this.colors[j] = this.nextColor++
      }
      down.push({ x: j, color: this.colors[j] })
    }

    // Пустые дорожки справа не держим — граф не расширяется без нужды.
    while (this.lanes.length > 0 && this.lanes[this.lanes.length - 1] === null) {
      this.lanes.pop()
      this.colors.pop()
    }
    const xs = [col, ...up.map((s) => s.x), ...down.map((s) => s.x), ...through.map((s) => s.x)]
    return { col, color, up, down, through, width: Math.max(...xs) + 1 }
  }
}
