import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react"

import { segmentAt, type MapSegment } from "./diff-map.ts"

/** Ближайший предок со своей вертикальной прокруткой; нет: `null` (окно). */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p
  }
  return null
}

/** Отступ карты от закреплённой шапки diff и от низа области прокрутки, px. */
const GAP = 4
/** Допуск попадания по узкому участку, px. */
const SLACK = 4

interface Geometry {
  /** Где прилипает карта (под шапкой diff) и её высота, px. */
  top: number
  height: number
  /** Видимая часть diff в долях всей высоты. */
  from: number
  to: number
}

/**
 * Карта файла справа от diff (как обзорная линейка редакторов): участки правок по всей длине
 * показанных строк, рамка: видимая часть. Клик по участку: переход к нему, клик мимо или
 * перетаскивание: к этому месту. Прилипает под шапкой diff и высотой вписывается в видимую область.
 */
export function DiffMap({
  list,
  toolbar,
  rows,
  row,
  segments,
  hits,
  currentHit,
  bottomInset,
  label,
  onPick,
}: {
  /** Блок строк diff (полная высота `rows × row`). */
  list: RefObject<HTMLElement | null>
  /** Закреплённая шапка diff: под ней начинается видимая часть. */
  toolbar: () => HTMLElement | null
  rows: number
  row: number
  segments: readonly MapSegment[]
  /** Строки с совпадениями поиска. */
  hits: readonly number[]
  currentHit: number
  /** Сколько снизу занимает прилипшая полоса горизонтальной прокрутки, px. */
  bottomInset: number
  label: string
  /** Выбрана строка; `segment`: попали в участок правок. */
  onPick: (row: number, segment: MapSegment | null) => void
}) {
  const self = useRef<HTMLDivElement>(null)
  const [geo, setGeo] = useState<Geometry | null>(null)
  const insetRef = useRef(bottomInset)
  useLayoutEffect(() => {
    insetRef.current = bottomInset
  }, [bottomInset])

  useLayoutEffect(() => {
    const el = list.current
    const map = self.current
    if (!el || !map) return
    const scroller = scrollerOf(map)
    let frame = 0
    const measure = () => {
      const view = scroller?.getBoundingClientRect() ?? { top: 0 }
      const viewHeight = scroller ? scroller.clientHeight : window.innerHeight
      // Шапка diff прилипает со своим отступом (под шапкой приложения), видимая часть начинается под ней.
      const bar = toolbar()
      const head = bar ? (parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight : 0
      const total = Math.max(1, rows * row)
      const viewTop = view.top + head
      const viewBottom = view.top + viewHeight - insetRef.current
      const listTop = el.getBoundingClientRect().top
      const clamp = (v: number) => Math.min(1, Math.max(0, v))
      const next: Geometry = {
        top: head + GAP,
        height: Math.max(48, Math.min(total, viewBottom - viewTop - 2 * GAP)),
        from: clamp((viewTop - listTop) / total),
        to: clamp((viewBottom - listTop) / total),
      }
      setGeo((g) =>
        g && Math.abs(g.top - next.top) < 0.5 && Math.abs(g.height - next.height) < 0.5 && Math.abs(g.from - next.from) < 1e-4 && Math.abs(g.to - next.to) < 1e-4
          ? g
          : next,
      )
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    measure()
    // capture: прокрутка любого предка (область страницы, колонка) тоже сюда.
    window.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
    const ro = new ResizeObserver(schedule)
    ro.observe(el)
    if (scroller) ro.observe(scroller)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
      ro.disconnect()
    }
  }, [list, toolbar, rows, row, bottomInset])

  const rowAt = (clientY: number) => {
    const box = self.current?.getBoundingClientRect()
    if (!box || box.height === 0) return 0
    return Math.min(rows - 1, Math.max(0, Math.floor(((clientY - box.top) / box.height) * rows)))
  }
  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    const box = self.current?.getBoundingClientRect()
    const r = rowAt(e.clientY)
    const slack = box ? Math.ceil((SLACK / box.height) * rows) : 0
    onPick(r, segmentAt(segments, r, slack))
    // Перетаскивание по window (не setPointerCapture): курсор уходит с узкой полосы.
    const move = (ev: PointerEvent) => onPick(rowAt(ev.clientY), null)
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      document.documentElement.removeAttribute("data-resizing")
    }
    document.documentElement.setAttribute("data-resizing", "")
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  const pct = (n: number) => `${(n / Math.max(1, rows)) * 100}%`
  const lane = (s: MapSegment) => (s.lane === "old" ? { left: 0, width: "50%" } : s.lane === "new" ? { left: "50%", width: "50%" } : { left: 0, right: 0 })
  return (
    <div
      ref={self}
      className="git-diff-map sticky shrink-0 self-start"
      style={{ top: geo?.top ?? 0, height: geo?.height ?? 0 }}
      title={label}
      aria-hidden="true"
      data-git-diff-map
      data-segments={segments.filter((s) => s.kind !== "hunk").length}
      onPointerDown={onPointerDown}
    >
      {segments.map((s, k) => (
        <div
          key={k}
          className={`git-diff-map-${s.kind}`}
          style={{ position: "absolute", top: pct(s.start), height: pct(s.end - s.start), ...lane(s) }}
          data-git-map-segment={s.kind}
          data-start={s.start}
        />
      ))}
      {hits.map((h, k) => (
        <div key={`h${k}`} className={k === currentHit ? "git-diff-map-hit-current" : "git-diff-map-hit"} style={{ position: "absolute", top: pct(h), left: 0, right: 0 }} />
      ))}
      {geo && <div className="git-diff-map-view" style={{ position: "absolute", left: 0, right: 0, top: `${geo.from * 100}%`, height: `${(geo.to - geo.from) * 100}%` }} data-git-map-view />}
    </div>
  )
}
