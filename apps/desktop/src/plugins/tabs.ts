/**
 * Вкладки над основной областью. У каждого пространства свой набор; закреплённые идут первыми
 * и не закрываются случайно (Ctrl+W, «Закрыть другие/все» их пропускают). Набор сохраняется
 * между запусками; вкладки выключенного плагина скрыты, но не забыты.
 *
 * Открытая страница (`currentPage`) — страница активной вкладки; вкладок нет — страница
 * пространства по умолчанию (или главная).
 */
import type { TabOpenMode } from "@nakama/plugin-api"

import { tabOpenStyle } from "@/lib/app-settings"
import { persistedStore } from "@/lib/persisted"
import { Store } from "@/lib/store"
import {
  activeSpace,
  currentPage,
  navigationRevision,
  pages,
  pluginInfoId,
  PLUGINS_PAGE,
  selectedSpace,
  spaces,
} from "./host"

export interface Tab {
  id: string
  /** Полный ключ страницы: `<pluginId>.<pageId>`, `PLUGINS_PAGE`, `pluginInfoPage(id)`. */
  page: string
  /** Ресурс плагина (путь файла); `null` — страница без ресурсов, одна вкладка на страницу. */
  resource: string | null
  title?: string
  tooltip?: string
  pinned: boolean
  /** Временная (курсив): следующий документ «browse» откроется вместо неё. */
  preview: boolean
}

interface SpaceTabs {
  tabs: Tab[]
  active: string | null
}

type Closed = Omit<Tab, "id" | "pinned" | "preview"> & { index: number }

const isTabs = (v: unknown): v is Record<string, SpaceTabs> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((s) => Array.isArray((s as SpaceTabs)?.tabs))

/** Вкладки всех пространств (сохраняются). */
export const tabState = persistedStore<Record<string, SpaceTabs>>("nakama.tabs", {}, isTabs)
/** Закрытые вкладки пространств — для Ctrl+Shift+T (только в этом запуске). */
const closedTabs = new Map<string, Closed[]>()
/** Меняется при любом изменении вкладок — для `ctx.tabs.subscribe`. */
export const tabsRevision = new Store(0)

/** Занятые вкладки (`<page>\0<resource>`): индикатор работы, не сохраняется между запусками. */
export const tabBusy = new Store<ReadonlySet<string>>(new Set())
const busyKey = (page: string, resource: string) => `${page}\0${resource}`

export function setTabBusy(page: string, resource: string, busy: boolean) {
  const key = busyKey(page, resource)
  const cur = tabBusy.get()
  if (cur.has(key) === busy) return
  const next = new Set(cur)
  if (busy) next.add(key)
  else next.delete(key)
  tabBusy.set(next)
}

export const isTabBusy = (busy: ReadonlySet<string>, tab: { page: string; resource: string | null }) =>
  tab.resource !== null && busy.has(busyKey(tab.page, tab.resource))

/** Плагин выключен — его вкладки больше не «заняты». */
export function clearBusy(pagePrefix: string) {
  const cur = tabBusy.get()
  const next = new Set([...cur].filter((k) => !k.startsWith(pagePrefix)))
  if (next.size !== cur.size) tabBusy.set(next)
}

let seq = 0
const newId = () => `t${Date.now().toString(36)}${(seq++).toString(36)}`

/** Страница существует сейчас: ядра — всегда, плагина — пока он включён. */
export const pageExists = (page: string) => page === PLUGINS_PAGE || pluginInfoId(page) !== null || pages.get().some((p) => p.key === page)

/** Пространство страницы; у страниц ядра своего нет — они открываются в текущем. */
const spaceOfPage = (page: string) => pages.get().find((p) => p.key === page)?.space ?? null

const setOf = (space: string): SpaceTabs => tabState.get()[space] ?? { tabs: [], active: null }

/** Видимые вкладки пространства: закреплённые первыми. */
export function visibleTabs(space = activeSpace()): Tab[] {
  return setOf(space).tabs.filter((t) => pageExists(t.page))
}

export function activeTab(space = activeSpace()): Tab | null {
  const set = setOf(space)
  return visibleTabs(space).find((t) => t.id === set.active) ?? null
}

/** Закреплённые — в начале массива: порядок внутри групп сохраняется. */
const ordered = (tabs: Tab[]) => [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)]

/** Порядок недавних активаций (как в VS Code): после закрытия активной — предыдущая из них. */
const recent = new Map<string, string[]>()

function update(space: string, fn: (set: SpaceTabs) => SpaceTabs) {
  const next = fn(setOf(space))
  if (next.active) {
    const list = (recent.get(space) ?? []).filter((id) => id !== next.active && next.tabs.some((t) => t.id === id))
    recent.set(space, [...list, next.active].slice(-50))
  }
  tabState.set({ ...tabState.get(), [space]: { tabs: ordered(next.tabs), active: next.active } })
  sync()
}

/** Открытая страница — по активной вкладке открытого пространства. */
export function sync() {
  const space = activeSpace()
  const tab = activeTab(space)
  const fallback = spaces.get().find((s) => s.key === space)?.page ?? null
  const page = tab ? tab.page : fallback !== null && pageExists(fallback) ? fallback : null
  currentPage.set(page)
  navigationRevision.update((n) => n + 1)
  tabsRevision.update((n) => n + 1)
}

/** Переключиться на пространство: его активная вкладка становится открытой страницей. */
export function openSpace(key: string) {
  if (key !== activeSpace() && !spaces.get().some((s) => s.key === key) && key !== "core.home") return
  selectedSpace.set(key)
  sync()
}

/** Куда вставить новую вкладку: после активной, но не среди закреплённых. */
function insertIndex(tabs: Tab[], active: string | null) {
  const pinned = tabs.filter((t) => t.pinned).length
  const i = tabs.findIndex((t) => t.id === active)
  return Math.max(pinned, i + 1)
}

export interface OpenSpec {
  page: string
  resource?: string | null
  title?: string
  tooltip?: string
}

/** Открыть вкладку (или перейти на открытую). Пространство страницы становится открытым. */
export function openTab(spec: OpenSpec, how: TabOpenMode = "keep") {
  const resource = spec.resource ?? null
  const space = spaceOfPage(spec.page) ?? activeSpace()
  if (space !== activeSpace()) selectedSpace.set(space)
  const style = tabOpenStyle.get()
  update(space, (set) => {
    const describe = (t: Tab): Tab => ({
      ...t,
      ...(spec.title !== undefined && { title: spec.title }),
      ...(spec.tooltip !== undefined && { tooltip: spec.tooltip }),
    })
    const existing = set.tabs.find((t) => t.page === spec.page && t.resource === resource)
    if (existing) {
      const tabs = set.tabs.map((t) => (t === existing ? describe({ ...t, preview: t.preview && how === "browse" }) : t))
      return { tabs, active: existing.id }
    }
    const fresh: Tab = { id: newId(), page: spec.page, resource, title: spec.title, tooltip: spec.tooltip, pinned: false, preview: false }
    const active = set.tabs.find((t) => t.id === set.active && pageExists(t.page))
    // Заменить на месте: временную вкладку (VS Code) или текущую вкладку того же вида (Obsidian).
    let replace: Tab | undefined
    if (resource !== null && how !== "new") {
      if (style === "preview" && how === "browse") {
        replace = set.tabs.find((t) => t.preview && !t.pinned)
        fresh.preview = true
      } else if (style === "explicit" && active && !active.pinned && active.page === spec.page) {
        replace = active
      }
    }
    if (replace) {
      const target = replace
      return { tabs: set.tabs.map((t) => (t === target ? fresh : t)), active: fresh.id }
    }
    const tabs = [...set.tabs]
    tabs.splice(insertIndex(tabs, set.active), 0, fresh)
    return { tabs, active: fresh.id }
  })
}

export function activate(id: string) {
  update(activeSpace(), (set) => ({ ...set, active: id }))
}

/** Временная вкладка → постоянная (двойной клик по вкладке, первая правка). */
export function keepTab(match: (t: Tab) => boolean) {
  for (const space of Object.keys(tabState.get())) {
    if (setOf(space).tabs.some((t) => match(t) && t.preview)) {
      update(space, (set) => ({ ...set, tabs: set.tabs.map((t) => (match(t) ? { ...t, preview: false } : t)) }))
    }
  }
}

export function setPinned(id: string, pinned: boolean) {
  update(activeSpace(), (set) => {
    const tab = set.tabs.find((t) => t.id === id)
    if (!tab) return set
    // Закреплённая — в конец закреплённых, откреплённая — в начало обычных.
    const rest = set.tabs.filter((t) => t !== tab)
    const at = rest.filter((t) => t.pinned).length
    rest.splice(at, 0, { ...tab, pinned, preview: false })
    return { ...set, tabs: rest }
  })
}

/** После закрытия активной — недавно активная из оставшихся, иначе соседняя справа или слева. */
function closeIds(space: string, ids: Set<string>) {
  if (ids.size === 0) return
  update(space, (set) => {
    const visible = set.tabs.filter((t) => pageExists(t.page))
    const closed = closedTabs.get(space) ?? []
    visible.forEach((t, index) => {
      if (ids.has(t.id)) closed.push({ page: t.page, resource: t.resource, title: t.title, tooltip: t.tooltip, index })
    })
    closedTabs.set(space, closed.slice(-20))
    let active = set.active
    if (active && ids.has(active)) {
      const left = new Set(visible.filter((t) => !ids.has(t.id)).map((t) => t.id))
      const previous = [...(recent.get(space) ?? [])].reverse().find((id) => left.has(id))
      const i = visible.findIndex((t) => t.id === active)
      const after = visible.slice(i + 1).find((t) => !ids.has(t.id))
      const before = visible.slice(0, i).reverse().find((t) => !ids.has(t.id))
      active = previous ?? (after ?? before)?.id ?? null
    }
    return { tabs: set.tabs.filter((t) => !ids.has(t.id)), active }
  })
}

/** Закрыть вкладки; закреплённые — нет (их сначала открепляют). */
export function closeTabs(which: "one" | "others" | "right" | "all", id: string | null) {
  const space = activeSpace()
  const tabs = visibleTabs(space)
  const i = tabs.findIndex((t) => t.id === id)
  const pick =
    which === "one" ? tabs.filter((t) => t.id === id) : which === "others" ? tabs.filter((t) => t.id !== id) : which === "right" ? tabs.slice(i + 1) : tabs
  closeIds(space, new Set(pick.filter((t) => !t.pinned).map((t) => t.id)))
}

/** Ctrl+Shift+T — вернуть последнюю закрытую вкладку на прежнее место. */
export function reopenClosed() {
  const space = activeSpace()
  const closed = closedTabs.get(space) ?? []
  // Вкладку выключенного плагина вернуть нельзя — берём последнюю доступную.
  let k = closed.length - 1
  while (k >= 0 && !pageExists(closed[k].page)) k--
  if (k < 0) return
  const [c] = closed.splice(k, 1)
  update(space, (set) => {
    const existing = set.tabs.find((t) => t.page === c.page && t.resource === c.resource)
    if (existing) return { ...set, active: existing.id }
    const tab: Tab = { id: newId(), page: c.page, resource: c.resource, title: c.title, tooltip: c.tooltip, pinned: false, preview: false }
    const tabs = [...set.tabs]
    const pinned = tabs.filter((t) => t.pinned).length
    tabs.splice(Math.min(tabs.length, Math.max(pinned, c.index)), 0, tab)
    return { tabs, active: tab.id }
  })
}

/** Ctrl+Tab / Ctrl+Shift+Tab — по кругу. */
export function cycle(step: 1 | -1) {
  const tabs = visibleTabs()
  if (tabs.length === 0) return
  const i = tabs.findIndex((t) => t.id === activeTab()?.id)
  activate(tabs[(i + step + tabs.length) % tabs.length].id)
}

/** Перетаскивание: вкладку `id` — на место `to` среди видимых (внутри своей группы). */
export function moveTab(id: string, to: number) {
  update(activeSpace(), (set) => {
    const tab = set.tabs.find((t) => t.id === id)
    if (!tab) return set
    const rest = set.tabs.filter((t) => t !== tab)
    // Скрытые вкладки (плагин выключен) не видны — позицию считаем по видимым.
    const anchor = rest.filter((t) => pageExists(t.page))[to]
    const want = anchor ? rest.indexOf(anchor) : rest.length
    const pinned = rest.filter((t) => t.pinned).length
    const at = tab.pinned ? Math.min(want, pinned) : Math.max(pinned, want)
    rest.splice(at, 0, tab)
    return { ...set, tabs: rest }
  })
}

const under = (resource: string, prefix: string) => resource === prefix || resource.startsWith(`${prefix}/`)

/** Плагин: вкладки его страницы во всех пространствах. */
function eachSpace(fn: (space: string, set: SpaceTabs) => SpaceTabs | null) {
  for (const space of Object.keys(tabState.get())) {
    const next = fn(space, setOf(space))
    if (next) update(space, () => next)
  }
}

export function tabResources(page: string): string[] {
  return Object.values(tabState.get()).flatMap((s) => s.tabs.filter((t) => t.page === page && t.resource !== null).map((t) => t.resource!))
}

export function activeResource(page: string): string | null {
  const tab = activeTab()
  return tab?.page === page ? tab.resource : null
}

export function describeTab(page: string, resource: string, d: { title?: string; tooltip?: string }) {
  eachSpace((_, set) =>
    set.tabs.some((t) => t.page === page && t.resource === resource)
      ? { ...set, tabs: set.tabs.map((t) => (t.page === page && t.resource === resource ? { ...t, ...d } : t)) }
      : null,
  )
}

export function retargetTabs(page: string, from: string, to: string, describe: (resource: string) => { title?: string; tooltip?: string }) {
  eachSpace((_, set) => {
    if (!set.tabs.some((t) => t.page === page && t.resource !== null && under(t.resource, from))) return null
    const tabs = set.tabs.map((t) => {
      if (t.page !== page || t.resource === null || !under(t.resource, from)) return t
      const resource = to + t.resource.slice(from.length)
      return { ...t, resource, ...describe(resource) }
    })
    return { ...set, tabs }
  })
}

/** Ресурс удалён: его вкладки закрываются, в том числе закреплённые. */
export function closeResource(page: string, resource: string) {
  for (const space of Object.keys(tabState.get())) {
    const ids = setOf(space).tabs.filter((t) => t.page === page && t.resource !== null && under(t.resource, resource)).map((t) => t.id)
    closeIds(space, new Set(ids))
  }
}
