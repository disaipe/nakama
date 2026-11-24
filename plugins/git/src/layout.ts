import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from "react"

/** Окно шире `lg` (64rem) — колонки страницы стоят рядом. */
const WIDE = "(min-width: 64rem)"
export function useWide(): boolean {
  return useSyncExternalStore(
    (fn) => {
      const mq = window.matchMedia(WIDE)
      mq.addEventListener("change", fn)
      return () => mq.removeEventListener("change", fn)
    },
    () => window.matchMedia(WIDE).matches,
  )
}

/** Текущая ширина элемента (0, пока не измерена). */
export function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    setWidth(el.clientWidth)
    return () => observer.disconnect()
  }, [ref])
  return width
}

/**
 * Область прокрутки страницы — самый внешний предок со своей прокруткой (область контента
 * приложения); нет — `null` (окно). Не ближайший: у `overflow-x-auto` вычисленный overflowY тоже `auto`.
 */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  let found: HTMLElement | null = null
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) found = p
  }
  return found
}

/**
 * Высота элемента, при которой область прокрутки не прокручивается: элемент дотягивается до её низа
 * от своего места (над ним — шапка страницы, баннеры), под ним — только поля страницы.
 * Пересчёт — при изменении окна и размеров содержимого. `null` — выключено.
 */
export function useFitHeight(ref: RefObject<HTMLElement | null>, enabled: boolean, min = 320): number | null {
  const [height, setHeight] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!enabled || !el) {
      setHeight(null)
      return
    }
    const scroller = scrollerOf(el)
    const page = document.scrollingElement ?? document.documentElement
    let frame = 0
    // Под элементом — нижние отступы его предков до области прокрутки (поля страницы); элемент — последний в своих блоках.
    let below = 0
    const chain: HTMLElement[] = []
    for (let p = el.parentElement; p; p = p.parentElement) {
      const cs = getComputedStyle(p)
      below += parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth)
      chain.push(p)
      if (p === scroller) break
    }
    const measure = () => {
      const viewTop = scroller ? scroller.getBoundingClientRect().top : 0
      const viewHeight = scroller ? scroller.clientHeight : window.innerHeight
      const top = el.getBoundingClientRect().top - viewTop + (scroller ?? page).scrollTop
      const next = Math.max(min, Math.floor(viewHeight - top - below))
      setHeight((h) => (h !== null && Math.abs(h - next) < 1 ? h : next))
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    measure()
    // Блок над элементом вырос (баннер) — растут и предки: следим за всей цепочкой до области прокрутки.
    const observer = new ResizeObserver(schedule)
    for (const p of chain) observer.observe(p)
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", schedule)
    }
  }, [ref, enabled, min])
  return height
}
