import { useLayoutEffect, useRef, type ReactNode } from "react"

/**
 * Однострочный текст, который не помещается по ширине: при наведении на родителя
 * (или его выделении с клавиатуры — `data-highlighted`) плавно доезжает до конца
 * (стили — `.marquee` в `src/index.css`). Помещается — обычный текст без анимации.
 * Полный текст — в подсказке `title`.
 */
export function MarqueeText({ children, title }: { children: ReactNode; title?: string }) {
  const outer = useRef<HTMLSpanElement>(null)
  const inner = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const o = outer.current
    const i = inner.current
    if (!o || !i) return
    const measure = () => {
      const shift = i.scrollWidth - o.clientWidth
      if (shift > 1) {
        o.dataset.overflow = ""
        o.style.setProperty("--marquee-shift", `-${shift}px`)
        // ~80 px/с, но не быстрее полусекунды.
        o.style.setProperty("--marquee-duration", `${Math.max(0.5, shift / 80)}s`)
        o.title = title ?? i.textContent ?? ""
      } else {
        delete o.dataset.overflow
        o.removeAttribute("title")
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(o)
    return () => observer.disconnect()
  }, [title, children])
  return (
    <span ref={outer} className="marquee min-w-0 flex-1 overflow-hidden" data-marquee>
      <span ref={inner} className="inline-block whitespace-nowrap">
        {children}
      </span>
    </span>
  )
}
