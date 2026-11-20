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
