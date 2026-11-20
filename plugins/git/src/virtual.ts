import { useLayoutEffect, useState } from "react"

/**
 * Строки виртуального списка, попадающие в окно: `[start, end)`. Страница прокручивается
 * целиком (не список), поэтому положение берётся от окна.
 */
export function useVisibleRange(
  ref: React.RefObject<HTMLElement | null>,
  count: number,
  row: number,
  overscan = 15,
): [number, number] {
  const [range, setRange] = useState<[number, number]>([0, Math.min(count, 60)])
  useLayoutEffect(() => {
    let frame = 0
    const measure = () => {
      const el = ref.current
      if (!el) return
      const top = el.getBoundingClientRect().top
      const start = Math.max(0, Math.floor(-top / row) - overscan)
      const end = Math.min(count, Math.ceil((window.innerHeight - top) / row) + overscan)
      setRange((r) => (r[0] === start && r[1] === end ? r : [start, end]))
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    measure()
    // capture: прокрутка любого предка (область страницы) тоже сюда.
    window.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
    }
  }, [ref, count, row, overscan])
  return range
}
