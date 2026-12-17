import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "cn"

import { ResizeHandle } from "@/components/resize-handle"
import { COLLAPSE_EDGE, GROUP_MIN, leftWidth, splitEdge } from "@/lib/split"
import { focusGroup, setHiddenGroup, setSplitRatio, type Group } from "@/plugins/tabs"
import { GroupOutlet } from "@/plugins/ui/main-outlet"
import { useGroups, useTabScrollMemory, type GroupView } from "./use-tabs"

/**
 * Область контента: две группы вкладок рядом, граница служит ручкой. Правая половина в DOM всегда
 * (скрыта, пока область не разделена), левая не пересоздаётся: деление меняет только ширину, иначе
 * длинная страница (чат на тысячи сообщений) пересчитывала бы стили целиком. У каждой половины своя
 * прокрутка (запоминается по вкладкам); щелчок в половине даёт фокус её группе. Открыт раздел
 * (`PageSpec.section`): он один на всю область, вкладки не показываются. Спрятанная группа (`hidden`)
 * остаётся в DOM скрытой, вторая занимает всю область; ручку, дотянутую почти до края, группа у этого
 * края прячется, оттянутую обратно: возвращается.
 */
export function ContentArea({ home }: { home: ReactNode }) {
  const { t } = useTranslation()
  const { groups, focus, split: tabsSplit, hidden, ratio, section } = useGroups()
  // Обе группы на экране; разделена, но одна спрятана: вторая на всю область.
  const split = tabsSplit && !section && hidden === null
  const rightShown = tabsSplit && !section && hidden !== 1
  const row = useRef<HTMLDivElement>(null)
  const right = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState(0)
  // Доля на начало перетаскивания ручки: по пути к краю ширина меняется, а после сворачивания группа
  // должна вернуться к той, что была до него.
  const dragFrom = useRef<number | null>(null)

  useLayoutEffect(() => {
    const el = row.current
    if (!el) return
    const measure = () => setArea(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [section])

  // Граница групп для полосы вкладок: правая половина сдвигается при смене ширины и боковых панелей.
  useLayoutEffect(() => {
    const el = right.current
    if (!split || !el) {
      splitEdge.set(null)
      return
    }
    const measure = () => splitEdge.set(Math.round(el.getBoundingClientRect().left))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    window.addEventListener("resize", measure)
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", measure)
      splitEdge.set(null)
    }
  }, [split])

  const width = leftWidth(area, ratio)
  const leftStyle: CSSProperties = split && area > 0 ? { width, flex: "none" } : { flex: "1 1 0%" }
  // Ручка до края: группа у этого края прячется; обратно: обе на экране с долей, не меньше `GROUP_MIN`.
  const onHandle = (px: number) => {
    if (area <= 0) return
    if (px < COLLAPSE_EDGE || px > area - COLLAPSE_EDGE) {
      if (dragFrom.current !== null) setSplitRatio(dragFrom.current)
      return setHiddenGroup(px < COLLAPSE_EDGE ? 0 : 1)
    }
    setHiddenGroup(null)
    const clamped = Math.min(Math.max(px, GROUP_MIN), area - GROUP_MIN)
    setSplitRatio(Math.round((clamped / area) * 1000) / 1000)
  }
  if (section) return <SectionPane page={section} />
  return (
    <div
      ref={row}
      className="flex min-h-0 min-w-0 flex-1"
      data-testid="content-area"
      data-split={split || undefined}
      data-hidden-group={tabsSplit && hidden !== null ? hidden : undefined}
    >
      <div
        className={hidden === 0 && tabsSplit ? "hidden" : "relative flex min-h-0 min-w-0"}
        style={leftStyle}
        onPointerDownCapture={(e) => {
          if (!(e.target as HTMLElement).closest("[data-testid=split-resize]")) return
          dragFrom.current = ratio
          window.addEventListener("pointerup", () => (dragFrom.current = null), { once: true })
        }}
      >
        <Pane group={0} view={groups[0]} focused={focus === 0} split={split} leftPage={null} home={home} />
        {/* Ручка в DOM всегда (скрыта без деления): набор соседей левой половины не меняется. */}
        {
          <ResizeHandle
            edge="right"
            value={width}
            min={0}
            max={area}
            defaultValue={Math.round(area / 2)}
            onChange={onHandle}
            label={t("tabs.splitResize")}
            className={split ? undefined : "hidden"}
            data-testid="split-resize"
          />
        }
      </div>
      <div ref={right} className={rightShown ? cn("flex min-h-0 min-w-0 flex-1", split && "border-l") : "hidden"}>
        <Pane group={1} view={groups[1]} focused={focus === 1} split={split} leftPage={groups[0].active?.page ?? null} />
      </div>
    </div>
  )
}

/** Открытый раздел: страница пространства на всю область (её выдаёт `currentPage`), своя прокрутка. */
function SectionPane({ page }: { page: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  useTabScrollMemory(scroller, `section:${page}`)
  return (
    <div ref={scroller} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto" data-testid="content-area" data-section={page} data-content-group={0}>
      <div className="flex flex-1 flex-col gap-4 p-4">
        <GroupOutlet group={0} tab={null} focused leftPage={null} />
      </div>
    </div>
  )
}

function Pane({
  group,
  view,
  focused,
  split,
  leftPage,
  home,
}: {
  group: Group
  view: GroupView
  focused: boolean
  split: boolean
  leftPage: string | null
  home?: ReactNode
}) {
  const scroller = useRef<HTMLDivElement>(null)
  useTabScrollMemory(scroller, view.active?.id ?? null)
  return (
    <div
      ref={scroller}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
      data-group={group}
      data-content-group={group}
      data-focused={split && focused ? "" : undefined}
      // Фокус группы ставится по щелчку, не по фокусу ввода: поле, получившее фокус само (autoFocus страницы
      // в соседней группе), не должно уводить фокус группы.
      onPointerDownCapture={() => focusGroup(group)}
    >
      <div className="flex flex-1 flex-col gap-4 p-4">
        <GroupOutlet group={group} tab={view.active} focused={focused} leftPage={leftPage} home={home} />
      </div>
    </div>
  )
}
