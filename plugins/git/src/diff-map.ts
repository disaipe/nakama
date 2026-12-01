/**
 * Карта diff: участки правок по всей длине показанных строк для полосы справа от diff.
 * Строка описывается метками полос: одна колонка: `full`, две колонки: `old` (слева) и `new` (справа).
 */

export type MapLane = "full" | "old" | "new"
export type MapKind = "add" | "del" | "hunk"

export interface MapMark {
  lane: MapLane
  kind: MapKind
}

/** Подряд идущие строки `[start, end)` с одной меткой. */
export interface MapSegment extends MapMark {
  start: number
  end: number
}

/** Слить метки строк в участки: соседние строки с одинаковой полосой и видом образуют один участок. */
export function mapSegments(rows: readonly (readonly MapMark[])[]): MapSegment[] {
  const out: MapSegment[] = []
  // Последний открытый участок каждой полосы и вида.
  const open = new Map<string, MapSegment>()
  rows.forEach((marks, i) => {
    for (const m of marks) {
      const key = `${m.lane}:${m.kind}`
      const seg = open.get(key)
      if (seg && seg.end === i) seg.end = i + 1
      else {
        const next = { ...m, start: i, end: i + 1 }
        out.push(next)
        open.set(key, next)
      }
    }
  })
  return out.sort((a, b) => a.start - b.start)
}

/** Участок правок (не заголовок ханка), в который попадает строка `row`; допуск `slack` строк. */
export function segmentAt(segments: readonly MapSegment[], row: number, slack = 0): MapSegment | null {
  let best: MapSegment | null = null
  let distance = Infinity
  for (const s of segments) {
    if (s.kind === "hunk") continue
    const d = row < s.start ? s.start - row : row >= s.end ? row - s.end + 1 : 0
    if (d <= slack && d < distance) {
      best = s
      distance = d
    }
  }
  return best
}
