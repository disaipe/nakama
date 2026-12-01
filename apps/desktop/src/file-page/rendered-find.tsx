/**
 * Поиск Ctrl+F по готовому тексту (Markdown) страницы «Файл»: общая панель `FindBar` и подсветка
 * совпадений поверх текста (Range → прямоугольники). Клавиша у группы в фокусе.
 */
import { useEffect, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { findInText, useFind, type PluginContext } from "@nakama/plugin-api"
import { FindBar } from "@nakama/plugin-api/ui"
import { cn } from "cn"

import i18n from "@/i18n"

/** `FindBar` берёт у контекста только язык подписей. */
const findCtx = { i18n: { get language() { return i18n.language } } } as unknown as PluginContext

export function RenderedFind({ root, content, focused }: { root: RefObject<HTMLDivElement | null>; content: string; focused: boolean }) {
  const find = useFind()
  const { show, close } = find
  const [ranges, setRanges] = useState<Range[]>([])
  const [marks, setMarks] = useState<{ left: number; top: number; width: number; height: number; current: boolean }[]>([])

  useEffect(() => {
    if (!focused) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.code !== "KeyF") return
      const a = document.activeElement
      // Поле ввода другого места (боковая панель): его Ctrl+F.
      if (a && a !== document.body && !root.current?.parentElement?.parentElement?.contains(a)) return
      e.preventDefault()
      show(window.getSelection()?.toString() || undefined)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [focused, show, root])
  useEffect(() => close, [content, close])

  // Текст и раскладка берутся из DOM после отрисовки: читать в следующем кадре.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = root.current
      const out: Range[] = []
      if (el && find.open && find.pattern instanceof RegExp) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement?.closest("[data-find-skip]")) continue
          for (const m of findInText(node.nodeValue ?? "", find.pattern)) {
            const r = document.createRange()
            r.setStart(node, m.start)
            r.setEnd(node, m.end)
            out.push(r)
          }
        }
      }
      setRanges(out)
    })
    return () => cancelAnimationFrame(frame)
  }, [find.open, find.pattern, content, root])
  const index = ranges.length ? Math.min(find.index, ranges.length - 1) : -1
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (index >= 0) ranges[index]!.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" })
      const el = root.current
      if (!el) return
      const o = el.getBoundingClientRect()
      setMarks(ranges.flatMap((r, i) => [...r.getClientRects()].map((q) => ({ left: q.left - o.left, top: q.top - o.top, width: q.width, height: q.height, current: i === index }))))
    })
    return () => cancelAnimationFrame(frame)
  }, [ranges, index, root])

  if (!find.open) return null
  const step = (d: number) => ranges.length && find.setIndex((index + d + ranges.length) % ranges.length)
  return (
    <>
      <div className="absolute top-2 right-4 z-10" data-file-find={ranges.length}>
        <FindBar ctx={findCtx} state={find} total={ranges.length} onNext={() => step(1)} onPrev={() => step(-1)} className="w-fit max-w-full" />
      </div>
      {root.current &&
        createPortal(
          <div aria-hidden className="pointer-events-none absolute inset-0" data-find-skip>
            {marks.map((m, i) => (
              <div
                key={i}
                className={cn("absolute rounded-sm", m.current ? "bg-highlight-current/55 outline-2 outline-highlight-current" : "bg-highlight/35")}
                style={{ left: m.left, top: m.top, width: m.width, height: m.height }}
              />
            ))}
          </div>,
          root.current,
        )}
    </>
  )
}
