import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { useTranslation } from "react-i18next"
import {
  ArrowLeftToLineIcon,
  ArrowRightToLineIcon,
  ChevronDownIcon,
  Columns2Icon,
  Maximize2Icon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PinIcon,
  PinOffIcon,
  XIcon,
} from "lucide-react"
import { cn } from "cn"
import type { MenuItem } from "@nakama/plugin-api"

import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage } from "@/components/ui/breadcrumb"
import { pinnedTabsScope } from "@/lib/app-settings"
import { useStore } from "@/lib/use-store"
import {
  activeSpace,
  contextMenu,
  guardMenu,
  navigationRevision,
  pages,
  FILE_PAGE,
  reportPluginError,
  resolveLabel,
  selectedSpace,
  spaceBadges,
  spaces,
} from "@/plugins/host"
import {
  activate,
  activeTab,
  canMoveToGroup,
  closeTabs,
  cycle,
  focusedGroup,
  hiddenGroup,
  isSplit,
  keepTab,
  moveTab,
  moveToGroup,
  openSpace,
  pinnedSpaces,
  reopenClosed,
  isTabBusy,
  launcherTabs,
  setHiddenGroup,
  setPinned,
  setSpacePinned,
  stripLaunchers,
  tabBusy,
  tabSpace,
  toggleMaximized,
  visibleTabs,
  type Group,
  type StripLauncher,
  type Tab,
} from "@/plugins/tabs"
import { BadgePill } from "./space-badge"
import { useSpaces, type SpaceView } from "./use-spaces"
import { splitEdge } from "@/lib/split"
import { useGroups, type GroupView } from "./use-tabs"
import { Spinner } from "@nakama/plugin-api/ui"

/** Текст вкладки: свой (имя файла) или заголовок страницы. */
function useTitle(): (tab: Tab) => string {
  const { t } = useTranslation()
  const all = useStore(pages)
  useStore(navigationRevision) // заголовок-функция страницы могла измениться
  return (tab) => {
    if (tab.title) return tab.title
    if (tab.page === FILE_PAGE) return t("file.title")
    const entry = all.find((p) => p.key === tab.page)
    return entry ? resolveLabel(entry.pluginId, entry.title) : tab.page
  }
}

/**
 * Клавиши вкладок (группы в фокусе): Ctrl+W (в `[data-capture-keys]`: Ctrl+Shift+W), Ctrl+Tab /
 * Ctrl+Shift+Tab, Ctrl+PageDown / PageUp, Ctrl+Shift+T, Ctrl+\: перенести вкладку в другую группу,
 * Ctrl+Shift+\: развернуть группу в фокусе на всю область (вторая прячется) и вернуть обе.
 */
function useTabKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return
      // Открыт диалог, вкладки под ним не трогаем.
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
      else if (e.code === "Backslash" && e.shiftKey) {
        if (isSplit()) act(toggleMaximized)
      } else if (e.code === "Backslash" && !e.shiftKey && !captured) {
        const tab = activeTab()
        if (tab && canMoveToGroup(tab)) act(() => moveToGroup(tab.id, focusedGroup() === 0 ? 1 : 0))
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])
}

/**
 * Полоса вкладок в шапке (как в VS Code): ярлыки пространств, закреплённые первыми, перетаскивание, меню,
 * средняя кнопка. Область разделена: две полосы, каждая над своей группой (граница по `splitEdge`).
 * `title`: вкладок нет: вместо них заголовок открытой страницы.
 */
export function TabStrip({ title: pageTitle }: { title?: string }) {
  const { t } = useTranslation()
  const { groups, focus, split: divided, hidden } = useGroups()
  // Обе группы на экране; одна спрятана: одна полоса на всю ширину и ярлык спрятанной у её края.
  const split = divided && hidden === null
  const shown: Group = hidden === 0 ? 1 : 0
  const spaceList = useSpaces()
  useStore(pinnedSpaces)
  useStore(pinnedTabsScope)
  // Ярлыки зависят от закреплённых вкладок и открытого пространства: перерисовка через `useGroups`.
  const launchers = stripLaunchers()
    .map((l) => ({ ...l, space: spaceList.find((s) => s.key === l.key) }))
    .filter((l): l is StripLauncher & { space: SpaceView } => !!l.space)
  const edge = useStore(splitEdge)
  const left = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)
  useTabKeys()

  // Левая полоса кончается там, где начинается правая группа: черта между полосами стоит ровно над
  // её левой границей (8 = `gap-1` полосы + `mx-1` черты), вкладки справа с тем же отступом, что слева.
  useLayoutEffect(() => {
    const el = left.current
    if (!split || edge === null || !el) return setWidth(null)
    setWidth(Math.max(120, Math.round(edge - el.getBoundingClientRect().left - 8)))
  }, [split, edge])

  const heading = (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList>
        <BreadcrumbItem>
          <BreadcrumbPage className="line-clamp-1">{pageTitle}</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  )
  const tabs = groups[shown].tabs
  if (tabs.length === 0 && !divided && launchers.length === 0) return pageTitle === undefined ? null : heading

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-1">
      <div ref={left} className="flex h-full min-w-0 items-center gap-1" style={split && width !== null ? { width, flex: "none" } : { flex: "1 1 0%" }}>
        {launchers.length > 0 && (
          <div className="flex shrink-0 items-center gap-1 py-1" data-testid="space-launchers">
            {launchers.map((l) => (
              <SpaceLauncher key={l.key} space={l.space} auto={l.auto} />
            ))}
            <div className="mx-1 h-4 w-px bg-border" aria-hidden />
          </div>
        )}
        {hidden === 0 && <HiddenGroupChip group={0} view={groups[0]} />}
        {tabs.length === 0 && pageTitle !== undefined && heading}
        <GroupStrip key={shown} group={shown} view={groups[shown]} focused={focus === shown} split={split} divided={divided} />
      </div>
      {hidden === 1 && <HiddenGroupChip group={1} view={groups[1]} />}
      {split && (
        <>
          <div className="mx-1 h-full w-px shrink-0 bg-border" aria-hidden />
          <GroupStrip group={1} view={groups[1]} focused={focus === 1} split={split} divided={divided} />
          <button
            type="button"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            title={`${t("tabs.collapseRight")} (Ctrl+Shift+\\)`}
            aria-label={t("tabs.collapseRight")}
            data-testid="collapse-right"
            onClick={() => setHiddenGroup(1)}
          >
            <PanelRightCloseIcon className="size-4" />
          </button>
        </>
      )}
    </div>
  )
}

/**
 * Ярлык спрятанной группы у края полосы: активная вкладка, число вкладок и признак работы; щелчок
 * возвращает обе группы.
 */
function HiddenGroupChip({ group, view }: { group: Group; view: GroupView }) {
  const { t } = useTranslation()
  const busy = useStore(tabBusy)
  const title = useTitle()
  const label = t(group === 1 ? "tabs.showRight" : "tabs.showLeft")
  const working = view.tabs.some((tab) => isTabBusy(busy, tab))
  const Icon = group === 1 ? PanelRightOpenIcon : PanelLeftOpenIcon
  const name = view.active ? title(view.active) : null
  return (
    <button
      type="button"
      className={cn(
        "flex h-8 max-w-56 min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-dashed px-2 text-sm text-muted-foreground outline-none select-none",
        "hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        group === 0 && "mr-1",
      )}
      title={`${label} (Ctrl+Shift+\\)${view.tabs.length ? `\n${view.tabs.map(title).join("\n")}` : ""}`}
      aria-label={label}
      data-testid="hidden-group"
      data-group={group}
      onClick={() => setHiddenGroup(null)}
    >
      {working ? <Spinner className="size-3.5 shrink-0" data-tab-busy aria-label={t("tabs.busy")} /> : <Icon className="size-3.5 shrink-0" aria-hidden />}
      {name && <span className="truncate">{name}</span>}
      {view.tabs.length > 1 && <span className="shrink-0 text-xs tabular-nums">· {view.tabs.length}</span>}
    </button>
  )
}

/**
 * Полоса вкладок одной группы. `split`: обе группы на экране, `divided`: у пространства есть правая
 * группа (может быть спрятана). Двойной щелчок по пустому месту полосы разворачивает её группу на всю
 * область, повторный возвращает обе.
 */
function GroupStrip({ group, view, focused, split, divided }: { group: Group; view: GroupView; focused: boolean; split: boolean; divided: boolean }) {
  const { t } = useTranslation()
  const busy = useStore(tabBusy)
  const { tabs, active } = view
  const title = useTitle()
  const all = useStore(pages)
  const spaceList = useSpaces()
  const launchers = useStore(pinnedSpaces)
  // Закреплённые видны во всех пространствах, у них иконка своего пространства.
  const everywhere = useStore(pinnedTabsScope) === "all"
  const strip = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: string; x: number; moved: boolean } | null>(null)

  // Активная вкладка всегда видна.
  useEffect(() => {
    if (!active) return
    strip.current?.querySelector(`[data-tab-id="${active.id}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [active, tabs.length])

  const menu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault()
    const i = tabs.indexOf(tab)
    // Пространство вкладки показано ярлыком на полосу (закреплённая может быть из чужого пространства).
    const space = spaceList.find((s) => s.key === (tabSpace(tab.id) ?? activeSpace()))
    const spacePinned = !!space && launchers.includes(space.key)
    const other: Group = group === 0 ? 1 : 0
    const items: MenuItem[] = [
      tab.pinned
        ? { label: t("tabs.unpin"), icon: PinIcon, onSelect: () => setPinned(tab.id, false) }
        : { label: t("tabs.pin"), icon: PinIcon, onSelect: () => setPinned(tab.id, true) },
      ...(space
        ? [
            spacePinned
              ? { label: t("tabs.unpinSpace", { name: space.label }), icon: PinOffIcon, onSelect: () => setSpacePinned(space.key, false) }
              : { label: t("tabs.pinSpace", { name: space.label }), icon: PinIcon, onSelect: () => setSpacePinned(space.key, true) },
          ]
        : []),
      {
        label: t(other === 1 ? "tabs.moveRight" : "tabs.moveLeft"),
        icon: other === 1 ? ArrowRightToLineIcon : ArrowLeftToLineIcon,
        shortcut: "Ctrl+\\",
        disabled: !canMoveToGroup(tab),
        onSelect: () => moveToGroup(tab.id, other),
      },
      ...(divided
        ? [
            split
              ? { label: t("tabs.maximizeGroup"), icon: Maximize2Icon, shortcut: "Ctrl+Shift+\\", onSelect: () => setHiddenGroup(other) }
              : { label: t("tabs.showBoth"), icon: Columns2Icon, shortcut: "Ctrl+Shift+\\", onSelect: () => setHiddenGroup(null) },
          ]
        : []),
      { type: "separator" },
      { label: t("tabs.close"), icon: XIcon, shortcut: "Ctrl+W", disabled: tab.pinned, onSelect: () => closeTabs("one", tab.id) },
      { label: t("tabs.closeOthers"), disabled: !tabs.some((x) => x !== tab && !x.pinned), onSelect: () => closeTabs("others", tab.id) },
      { label: t("tabs.closeRight"), disabled: !tabs.slice(i + 1).some((x) => !x.pinned), onSelect: () => closeTabs("right", tab.id) },
      { label: t("tabs.closeAll"), disabled: !tabs.some((x) => !x.pinned), onSelect: () => closeTabs("all", tab.id) },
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

  // Перетаскивание: после сдвига на 5 px вкладка едет за указателем внутри своей группы; над полосой
  // другой группы, переезжает в неё.
  const onPointerDown = (e: ReactPointerEvent, tab: Tab) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-tab-action]")) return
    drag.current = { id: tab.id, x: e.clientX, moved: false }
    const onMove = (ev: PointerEvent) => {
      const d = drag.current
      if (!d) return
      if (!d.moved && Math.abs(ev.clientX - d.x) < 5) return
      d.moved = true
      document.documentElement.dataset.draggingTab = ""
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-tab-group]")
      const into = over ? (Number(over.dataset.tabGroup) as Group) : null
      const cur = tabSpace(d.id) !== null ? document.querySelector<HTMLElement>(`[data-tab-id="${d.id}"]`)?.closest<HTMLElement>("[data-tab-group]") : null
      const from = cur ? (Number(cur.dataset.tabGroup) as Group) : group
      if (into !== null && into !== from) {
        const moving = visibleTabsOf(d.id)
        if (moving && canMoveToGroup(moving)) moveToGroup(d.id, into)
        return
      }
      const host = cur ?? strip.current
      const els = [...(host?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [])]
      const at = els.findIndex((el) => el.dataset.tabId === d.id)
      let to = els.findIndex((el) => {
        const r = el.getBoundingClientRect()
        return ev.clientX < r.left + r.width / 2
      })
      if (to < 0) to = els.length
      if (to > at) to -= 1
      if (to !== at) moveTab(d.id, to)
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
      className={cn("no-scrollbar flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1", split && !focused && "opacity-80")}
      data-testid={group === 0 ? "tab-strip" : "tab-strip-right"}
      data-tab-group={group}
      data-focused={focused || undefined}
      onWheel={(e) => {
        if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY
      }}
      onDoubleClick={(e) => {
        if (!divided || e.target !== e.currentTarget) return
        setHiddenGroup(hiddenGroup() === null ? (group === 0 ? 1 : 0) : null)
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
              // Активная вкладка группы без фокуса бледнее: видно, куда откроется следующая.
              isActive && (focused || !split ? "bg-accent text-foreground" : "bg-accent/50 text-foreground"),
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
              <Spinner className="size-3.5 shrink-0 text-muted-foreground" data-tab-busy aria-label={t("tabs.busy")} />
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

/** Вкладка по id в открытом пространстве (для перетаскивания между группами). */
function visibleTabsOf(id: string): Tab | undefined {
  return [...visibleTabs(activeSpace(), 0), ...visibleTabs(activeSpace(), 1)].find((t) => t.id === id)
}

/**
 * Ярлык пространства на полосе вкладок: название и отметка пространства (число, крутящийся значок);
 * щелчок: открыть пространство с его последней вкладкой. Ctrl+W и «Закрыть все» его не трогают.
 * При `pinnedTabsScope = launcher` у ярлыка другого пространства с закреплёнными вкладками есть
 * стрелка с их числом: она открывает их список. `auto`: ярлык не закрепляли, он показан ради списка.
 */
function SpaceLauncher({ space, auto }: { space: SpaceView; auto: boolean }) {
  const { t } = useTranslation()
  const badge = useStore(spaceBadges).get(space.key)
  const busy = useStore(tabBusy)
  const title = useTitle()
  useStore(selectedSpace)
  const current = activeSpace() === space.key
  // Закреплённые вкладки пространства, убранные с полосы в список (открытое пространство: их нет).
  const hidden = launcherTabs(space.key)
  const hiddenBusy = hidden.some((tab) => isTabBusy(busy, tab))
  const Icon = space.icon
  const pinItem: MenuItem = auto
    ? { label: t("tabs.pinSpace", { name: space.label }), icon: PinIcon, onSelect: () => setSpacePinned(space.key, true) }
    : { label: t("tabs.unpinSpace", { name: space.label }), icon: PinOffIcon, onSelect: () => setSpacePinned(space.key, false) }

  const openList = (anchor: HTMLElement) => {
    const r = anchor.getBoundingClientRect()
    const items: MenuItem[] = [
      ...hidden.map(
        (tab): MenuItem => ({
          label: title(tab),
          icon: isTabBusy(busy, tab) ? Spinner : Icon,
          onSelect: () => activate(tab.id),
          aside: { label: t("tabs.unpin"), icon: PinOffIcon, onSelect: () => setPinned(tab.id, false) },
        }),
      ),
      { type: "separator" },
      { label: t("tabs.openSpace", { name: space.label }), icon: Icon, onSelect: () => openSpace(space.key) },
      ...(auto ? [pinItem] : []),
    ]
    contextMenu.set({ pluginId: "core", x: r.left, y: r.bottom, items, returnFocus: anchor })
  }

  return (
    <div
      className={cn(
        "flex h-8 max-w-56 min-w-0 shrink-0 items-center rounded-md text-sm text-muted-foreground select-none",
        current && "bg-accent text-foreground",
      )}
      data-launcher={space.key}
      data-auto={auto || undefined}
    >
      <button
        type="button"
        className={cn(
          "flex h-full min-w-0 items-center gap-1.5 rounded-md px-2.5 outline-none",
          "hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          hidden.length > 0 && "rounded-r-none pr-1.5",
        )}
        title={[t("tabs.openSpace", { name: space.label }), badge?.tooltip].filter(Boolean).join("\n")}
        aria-current={current || undefined}
        data-space-launcher={space.key}
        data-active={current || undefined}
        onClick={() => openSpace(space.key)}
        onContextMenu={(e) => {
          e.preventDefault()
          // Пункты плагина пространства (сеансы терминала и т. п.) над «Открепить».
          const entry = spaces.get().find((s) => s.key === space.key)
          let own: MenuItem[] = []
          try {
            own = entry?.menu?.() ?? []
          } catch (err) {
            if (entry?.pluginId) reportPluginError(entry.pluginId, err)
          }
          contextMenu.set({
            pluginId: entry?.pluginId ?? "core",
            x: e.clientX,
            y: e.clientY,
            items: [...own, ...(own.length ? [{ type: "separator" } as const] : []), pinItem],
            returnFocus: e.currentTarget,
          })
        }}
      >
        {badge?.busy || hiddenBusy ? (
          <Spinner className="size-3.5 shrink-0" data-launcher-busy aria-label={t("tabs.busy")} />
        ) : (
          <Icon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span className={cn("truncate", auto && "italic")}>{space.label}</span>
        {badge && <BadgePill badge={badge} space={space.key} />}
      </button>
      {hidden.length > 0 && (
        <>
          <div className="h-4 w-px shrink-0 bg-border" aria-hidden />
          <button
            type="button"
            className={cn(
              "flex h-full shrink-0 items-center gap-0.5 rounded-md rounded-l-none pr-1.5 pl-1 text-xs tabular-nums outline-none",
              "hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            )}
            title={t("tabs.pinnedList", { name: space.label })}
            aria-label={t("tabs.pinnedList", { name: space.label })}
            aria-haspopup="menu"
            data-launcher-tabs={space.key}
            onClick={(e) => openList(e.currentTarget)}
          >
            {hidden.length}
            <ChevronDownIcon className="size-3.5" aria-hidden />
          </button>
        </>
      )}
    </div>
  )
}
