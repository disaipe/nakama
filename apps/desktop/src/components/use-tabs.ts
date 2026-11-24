import { useEffect, useLayoutEffect, useRef } from "react"

import { useStore } from "@/lib/use-store"
import { pages, selectedSpace, spaces } from "@/plugins/host"
import { activeTab, tabState, visibleTabs, type Tab } from "@/plugins/tabs"

/** Видимые вкладки открытого пространства и активная; перерисовка при любом их изменении. */
export function useTabs(): { tabs: Tab[]; active: Tab | null } {
  useStore(tabState)
  useStore(selectedSpace)
  useStore(spaces)
  useStore(pages)
  return { tabs: visibleTabs(), active: activeTab() }
}

/** Прокрутка страницы запоминается для каждой вкладки и возвращается при переключении. */
export function useTabScrollMemory(activeId: string | null) {
  const positions = useRef(new Map<string, number>())
  const current = useRef(activeId)
  useEffect(() => {
    const onScroll = () => {
      if (current.current) positions.current.set(current.current, window.scrollY)
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => window.removeEventListener("scroll", onScroll)
  }, [])
  useLayoutEffect(() => {
    current.current = activeId
    // Позицию читаем сейчас: событие прокрутки от смены содержимого придёт позже и её перезапишет.
    const y = (activeId && positions.current.get(activeId)) || 0
    const frame = requestAnimationFrame(() => window.scrollTo(0, y))
    return () => cancelAnimationFrame(frame)
  }, [activeId])
}

