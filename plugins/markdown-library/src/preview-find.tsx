/**
 * Ctrl+F в режиме просмотра: общая панель `FindBar` над текстом, совпадения — по отрисованному тексту,
 * подсветка — прямоугольники поверх (CSS Custom Highlight в WebKitGTK не рисуется).
 */
import { useEffect, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { findInText, type FindState, type PluginContext } from "@nakama/plugin-api"
import { FindBar } from "@nakama/plugin-api/ui"
import { cn } from "cn"

/** Совпадения `re` в тексте под `root` (внутри одного текстового узла). */
function findRanges(root: HTMLElement, re: RegExp): Range[] {
  const out: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const m of findInText(node.nodeValue ?? "", re)) {
      const r = document.createRange()
      r.setStart(node, m.start)
      r.setEnd(node, m.end)
      out.push(r)
    }
  }
  return out
}

/** Прокрутить ближайший прокручиваемый предок так, чтобы совпадение оказалось посередине. */
function scrollToRange(r: Range) {
  let el = r.startContainer.parentElement
  while (el && !(el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) el = el.parentElement
  const box = r.getBoundingClientRect()
  if (!el) {
    window.scrollBy({ top: box.top - window.innerHeight / 2 })
    return
  }
  const view = el.getBoundingClientRect()
  el.scrollTop += box.top - (view.top + view.height / 2)
}

type Mark = { left: number; top: number; width: number; height: number; current: boolean }

export function createPreviewFind(ctx: PluginContext) {
  /** `target` — обёртка просмотра (position: relative), `content` — текст документа (меняется — искать заново). */
  return function PreviewFind({ target, find, content }: { target: RefObject<HTMLElement | null>; find: FindState; content: string }) {
    const [ranges, setRanges] = useState<Range[]>([])
    const [marks, setMarks] = useState<Mark[]>([])
    const [layout, setLayout] = useState(0)
    useEffect(() => {
      const root = target.current
      setRanges(root && find.open && find.pattern instanceof RegExp ? findRanges(root, find.pattern) : [])
    }, [find.open, find.pattern, content, target])
    // Раскладка просмотра меняется (картинки догрузились, ширина окна) — пересчитать прямоугольники.
    useEffect(() => {
      const root = target.current
      if (!root || !find.open) return
      const ro = new ResizeObserver(() => setLayout((n) => n + 1))
      ro.observe(root)
      return () => ro.disconnect()
    }, [target, find.open])
    const index = ranges.length ? Math.min(find.index, ranges.length - 1) : -1
    useEffect(() => {
      if (index >= 0) scrollToRange(ranges[index])
    }, [index, ranges])
    useEffect(() => {
      const root = target.current
      if (!root) return
      const origin = root.getBoundingClientRect()
      setMarks(
        ranges.flatMap((r, i) =>
          [...r.getClientRects()].map((q) => ({ left: q.left - origin.left, top: q.top - origin.top, width: q.width, height: q.height, current: i === index })),
        ),
      )
    }, [ranges, index, layout, target])
    if (!find.open) return null
    const step = (d: number) => ranges.length && find.setIndex((index + d + ranges.length) % ranges.length)
    return (
      <>
        <div className="sticky top-11 z-10 mb-2 flex justify-end" data-testid="ml-find">
          <FindBar ctx={ctx} state={find} total={ranges.length} onNext={() => step(1)} onPrev={() => step(-1)} className="w-fit max-w-full" />
        </div>
        {target.current &&
          createPortal(
            <div aria-hidden className="pointer-events-none absolute inset-0" data-ml-find-marks={ranges.length}>
              {marks.map((m, i) => (
                <div
                  key={i}
                  className={cn("absolute rounded-sm", m.current ? "bg-[oklch(0.75_0.17_60/0.55)] outline-2 outline-[oklch(0.75_0.17_60)]" : "bg-(--ml-match)")}
                  style={{ left: m.left, top: m.top, width: m.width, height: m.height }}
                />
              ))}
            </div>,
            target.current,
          )}
      </>
    )
  }
}
