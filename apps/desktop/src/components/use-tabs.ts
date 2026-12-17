import { useEffect, useLayoutEffect, useRef, type RefObject } from "react"

import { pinnedTabsScope } from "@/lib/app-settings"
import { useStore } from "@/lib/use-store"
import { activeSpace, pages, selectedSpace, spaces } from "@/plugins/host"
import { activeTab, focusedGroup, hiddenGroup, isSplit, openSection, pinOrder, splitRatio, tabState, visibleTabs, type Group, type Tab } from "@/plugins/tabs"

function useTabsRevision() {
  useStore(tabState)
  useStore(pinOrder)
  useStore(pinnedTabsScope)
  useStore(selectedSpace)
  useStore(spaces)
  useStore(pages)
}

/** Видимые вкладки группы в фокусе и её активная; перерисовка при любом изменении вкладок. */
export function useTabs(): { tabs: Tab[]; active: Tab | null } {
  useTabsRevision()
  const g = focusedGroup()
  return { tabs: visibleTabs(activeSpace(), g), active: activeTab(activeSpace(), g) }
}

export interface GroupView {
  tabs: Tab[]
  active: Tab | null
}

/**
 * Обе группы открытого пространства: вкладки, активные, фокус, разделена ли область и доля левой;
 * `hidden`: спрятанная группа (вторая на всю область); `section`: открытый раздел (тогда активных нет:
 * вкладки не на экране).
 */
export function useGroups(): {
  groups: [GroupView, GroupView]
  focus: Group
  split: boolean
  hidden: Group | null
  ratio: number
  section: string | null
} {
  useTabsRevision()
  const space = activeSpace()
  const view = (g: Group): GroupView => ({ tabs: visibleTabs(space, g), active: activeTab(space, g) })
  return {
    groups: [view(0), view(1)],
    focus: focusedGroup(space),
    split: isSplit(space),
    hidden: hiddenGroup(space),
    ratio: splitRatio(space),
    section: openSection(space),
  }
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
