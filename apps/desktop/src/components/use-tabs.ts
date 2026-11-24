import { useEffect, useLayoutEffect, useRef, type RefObject } from "react"

import { pinnedTabsScope } from "@/lib/app-settings"
import { useStore } from "@/lib/use-store"
import { pages, selectedSpace, spaces } from "@/plugins/host"
import { activeTab, pinOrder, tabState, visibleTabs, type Tab } from "@/plugins/tabs"

/** Видимые вкладки открытого пространства и активная; перерисовка при любом их изменении. */
export function useTabs(): { tabs: Tab[]; active: Tab | null } {
  useStore(tabState)
  useStore(pinOrder)
  useStore(pinnedTabsScope)
  useStore(selectedSpace)
  useStore(spaces)
  useStore(pages)
  return { tabs: visibleTabs(), active: activeTab() }
}

/** Прокрутка области контента `scroller` запоминается для каждой вкладки и возвращается при переключении. */
export function useTabScrollMemory(scroller: RefObject<HTMLElement | null>, activeId: string | null) {
  const positions = useRef(new Map<string, number>())
  const current = useRef(activeId)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = () => {
      if (current.current) positions.current.set(current.current, el.scrollTop)
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => el.removeEventListener("scroll", onScroll)
  }, [scroller])
  useLayoutEffect(() => {
    current.current = activeId
    // Позицию читаем сейчас: событие прокрутки от смены содержимого придёт позже и её перезапишет.
    const y = (activeId && positions.current.get(activeId)) || 0
    const frame = requestAnimationFrame(() => scroller.current?.scrollTo(0, y))
    return () => cancelAnimationFrame(frame)
  }, [scroller, activeId])
}
