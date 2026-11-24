import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react"
import { useTranslation } from "react-i18next"
import { LoaderCircleIcon, PinIcon, XIcon } from "lucide-react"
import { cn } from "cn"
import type { MenuItem } from "@nakama/plugin-api"

import { pinnedTabsScope } from "@/lib/app-settings"
import { useStore } from "@/lib/use-store"
import {
  contextMenu,
  guardMenu,
  navigationRevision,
  pages,
  pluginInfoId,
  plugins,
  PLUGINS_PAGE,
  reportPluginError,
  resolveLabel,
} from "@/plugins/host"
import {
  activate,
  activeTab,
  closeTabs,
  cycle,
  keepTab,
  moveTab,
  reopenClosed,
  isTabBusy,
  setPinned,
  tabBusy,
  tabSpace,
  type Tab,
} from "@/plugins/tabs"
import { useSpaces } from "./use-spaces"
import { useTabs } from "./use-tabs"

/** Текст вкладки: свой (имя файла) или заголовок страницы. */
function useTitle(): (tab: Tab) => string {
  const { t } = useTranslation()
  const list = useStore(plugins)
  const all = useStore(pages)
  useStore(navigationRevision) // заголовок-функция страницы могла измениться
  return (tab) => {
    if (tab.title) return tab.title
    if (tab.page === PLUGINS_PAGE) return t("plugins.title")
    const info = pluginInfoId(tab.page)
    if (info) return list.find((p) => p.id === info)?.manifest?.name ?? info
    const entry = all.find((p) => p.key === tab.page)
    return entry ? resolveLabel(entry.pluginId, entry.title) : tab.page
  }
}

/** Клавиши вкладок: Ctrl+W (в `[data-capture-keys]` — Ctrl+Shift+W), Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+PageDown / PageUp, Ctrl+Shift+T. */
function useTabKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return
      // Открыт диалог — вкладки под ним не трогаем.
      if (document.querySelector("[role=dialog], [role=alertdialog]")) return
      const act = (fn: () => void) => {
        e.preventDefault()
        e.stopPropagation()
        fn()
      }
      // Элемент с data-capture-keys (терминал) забирает Ctrl+W себе; вкладку там закрывает Ctrl+Shift+W.
      const captured = e.target instanceof Element && e.target.closest("[data-capture-keys]") !== null
      if (e.code === "KeyW" && e.shiftKey === captured) act(() => closeTabs("one", activeTab()?.id ?? null))
      else if (e.code === "Tab") act(() => cycle(e.shiftKey ? -1 : 1))
      else if (e.code === "PageDown" && !e.shiftKey) act(() => cycle(1))
      else if (e.code === "PageUp" && !e.shiftKey) act(() => cycle(-1))
      else if (e.code === "KeyT" && e.shiftKey) act(reopenClosed)
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])
}

/** Полоса вкладок в шапке (как в VS Code): закреплённые первыми, перетаскивание, меню, средняя кнопка. */
export function TabStrip() {
  const { t } = useTranslation()
  const busy = useStore(tabBusy)
  const { tabs, active } = useTabs()
  const title = useTitle()
  const all = useStore(pages)
  const spaceList = useSpaces()
  // Закреплённые видны во всех пространствах — у них иконка своего пространства.
  const everywhere = useStore(pinnedTabsScope) === "all"
  const strip = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: string; x: number; moved: boolean } | null>(null)
  useTabKeys()

  // Активная вкладка всегда видна.
  useEffect(() => {
    if (!active) return
    strip.current?.querySelector(`[data-tab-id="${active.id}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [active, tabs.length])

  if (tabs.length === 0) return null

  const menu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault()
    const i = tabs.indexOf(tab)
    const items: MenuItem[] = [
      tab.pinned
        ? { label: t("tabs.unpin"), icon: PinIcon, onSelect: () => setPinned(tab.id, false) }
        : { label: t("tabs.pin"), icon: PinIcon, onSelect: () => setPinned(tab.id, true) },
      { type: "separator" },
      { label: t("tabs.close"), icon: XIcon, shortcut: "Ctrl+W", disabled: tab.pinned, onSelect: () => closeTabs("one", tab.id) },
      { label: t("tabs.closeOthers"), disabled: !tabs.some((x) => x !== tab && !x.pinned), onSelect: () => closeTabs("others", tab.id) },
      { label: t("tabs.closeRight"), disabled: !tabs.slice(i + 1).some((x) => !x.pinned), onSelect: () => closeTabs("right", tab.id) },
      { label: t("tabs.closeAll"), disabled: !tabs.some((x) => !x.pinned), onSelect: () => closeTabs("all", null) },
    ]
    // Пункты плагина страницы (например, «Показать в библиотеке»).
    const page = all.find((p) => p.key === tab.page)
    if (page?.tabMenu) {
      try {
        const extra = guardMenu(page.tabMenu(tab.resource), (fn) => () => {
          try {
            fn()
          } catch (err) {
            reportPluginError(page.pluginId, err)
          }
        })
        if (extra.length) items.push({ type: "separator" }, ...extra)
      } catch (err) {
        reportPluginError(page.pluginId, err)
      }
    }
    contextMenu.set({ pluginId: page?.pluginId ?? "core", x: e.clientX, y: e.clientY, items, returnFocus: e.currentTarget as HTMLElement })
  }

  // Перетаскивание: после сдвига на 5 px вкладка едет за указателем внутри своей группы.
  const onPointerDown = (e: ReactPointerEvent, tab: Tab) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-tab-action]")) return
    drag.current = { id: tab.id, x: e.clientX, moved: false }
    const onMove = (ev: PointerEvent) => {
      const d = drag.current
      if (!d) return
      if (!d.moved && Math.abs(ev.clientX - d.x) < 5) return
      d.moved = true
      document.documentElement.dataset.draggingTab = ""
      const els = [...(strip.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [])]
      const from = els.findIndex((el) => el.dataset.tabId === d.id)
      let to = els.findIndex((el) => {
        const r = el.getBoundingClientRect()
        return ev.clientX < r.left + r.width / 2
      })
      if (to < 0) to = els.length
      if (to > from) to -= 1
      if (to !== from) moveTab(d.id, to)
    }
    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      delete document.documentElement.dataset.draggingTab
      // Клик после перетаскивания не считается.
      setTimeout(() => (drag.current = null))
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  return (
    <div
      ref={strip}
      role="tablist"
      aria-label={t("tabs.label")}
      className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1"
      data-testid="tab-strip"
      onWheel={(e) => {
        if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY
      }}
    >
      {tabs.map((tab, i) => {
        const isActive = tab.id === active?.id
        const text = title(tab)
        const pinnedEnd = tab.pinned && !tabs[i + 1]?.pinned
        const space = everywhere && tab.pinned ? spaceList.find((s) => s.key === tabSpace(tab.id)) : undefined
        const SpaceIcon = space?.icon
        return (
          <div
            key={tab.id}
            role="tab"
            tabIndex={isActive ? 0 : -1}
            aria-selected={isActive}
            title={space ? `${tab.tooltip ?? text}\n${t("tabs.space", { name: space.label })}` : (tab.tooltip ?? text)}
            className={cn(
              "group/tab flex h-8 max-w-56 min-w-0 shrink-0 cursor-default items-center gap-1 rounded-md pr-1 pl-2.5 text-sm text-muted-foreground outline-none select-none",
              "hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              isActive && "bg-accent text-foreground",
              pinnedEnd && "mr-2",
            )}
            data-tab-id={tab.id}
            data-page={tab.page}
            data-resource={tab.resource ?? undefined}
            data-active={isActive || undefined}
            data-pinned={tab.pinned || undefined}
            data-preview={tab.preview || undefined}
            data-space={space?.key}
            onClick={() => !drag.current?.moved && activate(tab.id)}
            onDoubleClick={() => keepTab((x) => x.id === tab.id)}
            onAuxClick={(e) => {
              if (e.button === 1 && !tab.pinned) {
                e.preventDefault()
                closeTabs("one", tab.id)
              }
            }}
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onPointerDown={(e) => onPointerDown(e, tab)}
            onContextMenu={(e) => menu(e, tab)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault()
                const next = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]
                activate(next.id)
                requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>(`[data-tab-id="${next.id}"]`)?.focus())
              }
            }}
          >
            {isTabBusy(busy, tab) && (
              <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" data-tab-busy aria-label={t("tabs.busy")} />
            )}
            {SpaceIcon && <SpaceIcon className="size-3.5 shrink-0" aria-hidden data-tab-space-icon />}
            <span className={cn("truncate", tab.preview && "italic")}>{text}</span>
            {tab.pinned ? (
              <button
                type="button"
                tabIndex={-1}
                className="flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-foreground/10"
                aria-label={t("tabs.unpin")}
                title={t("tabs.unpin")}
                data-tab-action="unpin"
                onClick={(e) => {
                  e.stopPropagation()
                  setPinned(tab.id, false)
                }}
              >
                <PinIcon className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-sm opacity-0 group-hover/tab:opacity-100 hover:bg-foreground/10 focus-visible:opacity-100",
                  isActive && "opacity-100",
                )}
                aria-label={t("tabs.close")}
                title={t("tabs.close")}
                data-tab-action="close"
                onClick={(e) => {
                  e.stopPropagation()
                  closeTabs("one", tab.id)
                }}
              >
                <XIcon className="size-3.5" />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
