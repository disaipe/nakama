/**
 * Вкладки над основной областью. У каждого пространства свой набор; закреплённые идут первыми
 * и не закрываются случайно (Ctrl+W, «Закрыть другие/все» их пропускают). Набор сохраняется
 * между запусками; вкладки выключенного плагина скрыты, но не забыты.
 *
 * Область контента делится на две группы вкладок (левая `0`, правая `1`), как группы редакторов
 * VS Code. Правая есть, пока в ней есть вкладки; закреплённая живёт в любой (`shownGroup`). Одна вкладка ресурса
 * на пространство: открытие ресурса из другой группы переходит на его вкладку. Группа в фокусе
 * получает новые вкладки и клавиши вкладок. Одну из двух групп можно спрятать (`hidden`): вторая
 * занимает всю область, вкладки спрятанной остаются (её страница не пересоздаётся), а переход на
 * её вкладку или открытие в ней возвращают её на прежнюю ширину.
 *
 * Открытая страница (`currentPage`): открытый раздел пространства (`PageSpec.section`), иначе
 * страница активной вкладки группы в фокусе; вкладок нет: страница пространства по умолчанию (или главная).
 *
 * Раздел (страница с `section`) вкладкой не бывает: он занимает всю область контента, полоса вкладок
 * остаётся без выделенной; переход на вкладку или открытие вкладки возвращает к вкладкам. У каждого
 * пространства свой открытый раздел, он сохраняется вместе с вкладками.
 *
 * У закреплённых общий порядок для всех пространств (`pinOrder`). Настройка `pinnedTabsScope`:
 * `space`: закреплённые видны только в своём пространстве, `all`: во всех, и там они настоящие
 * вкладки: страница открывается в текущем пространстве (терминал рядом с чатом Hermes), группа у
 * каждого пространства своя (`pinnedRight`); `launcher`: на полосе как `space`, закреплённые других
 * пространств в списке у ярлыка своего пространства (`stripLaunchers`, `launcherTabs`), переход
 * открывает их пространство. Страница плагина открывается в текущем пространстве,
 * если в нём уже есть её вкладка, иначе в своём.
 */
import type { TabOpenMode, TabOpenOptions } from "@nakama/plugin-api"

import { pinnedTabsScope, tabOpenStyle } from "@/lib/app-settings"
import { persistedStore } from "@/lib/persisted"
import { settingStore } from "@/lib/settings"
import { Store } from "@/lib/store"
import {
  activeSpace,
  currentPage,
  FILE_PAGE,
  HOME_SPACE,
  navigationRevision,
  pages,
  selectedSpace,
  spaces,
} from "./host"

export interface Tab {
  id: string
  /** Полный ключ страницы: `<pluginId>.<pageId>` или `FILE_PAGE`. */
  page: string
  /** Ресурс плагина (путь файла); `null`: страница без ресурсов, одна вкладка на страницу. */
  resource: string | null
  title?: string
  tooltip?: string
  pinned: boolean
  /** Временная (курсив): следующий документ «browse» откроется вместо неё. */
  preview: boolean
  /** Правая группа; нет: левая (и все сохранённые до групп). */
  group?: 1
}

export type Group = 0 | 1

interface SpaceTabs {
  tabs: Tab[]
  /** Активная вкладка левой группы. */
  active: string | null
  /** Активная вкладка правой группы. */
  side?: string | null
  /** Группа в фокусе (только пока правая есть). */
  focus?: Group
  /** Доля ширины левой группы. */
  ratio?: number
  /** Закреплённые других пространств, показанные здесь в правой группе (id). */
  pinnedRight?: string[]
  /** Открытый раздел (полный ключ страницы с `section`): показан вместо вкладок. */
  section?: string
  /** Спрятанная группа (только пока область разделена): `1`: правая свёрнута, `0`: правая развёрнута на всю область. */
  hidden?: Group
}

type Closed = Omit<Tab, "id" | "pinned" | "preview"> & { index: number }

const isTabs = (v: unknown): v is Record<string, SpaceTabs> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((s) => Array.isArray((s as SpaceTabs)?.tabs))

/** Вкладки всех пространств (сохраняются). */
export const tabState = persistedStore<Record<string, SpaceTabs>>("nakama.tabs", {}, isTabs)
/** Общий порядок закреплённых вкладок всех пространств (id); вкладки не из списка идут в конце. */
export const pinOrder = persistedStore<string[]>("nakama.pinned-order", [], (v): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string"),
)
/**
 * Ярлыки пространств на полосе вкладок (ключи, в порядке закрепления): щелчок открывает пространство.
 * Ярлык пространства выключенного плагина не виден, но помнится: вернётся вместе с плагином.
 */
export const pinnedSpaces = settingStore<string[]>("pinned-spaces", [], (v): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string"),
)

export function setSpacePinned(key: string, pinned: boolean) {
  const list = pinnedSpaces.get().filter((k) => k !== key)
  pinnedSpaces.set(pinned ? [...list, key] : list)
}

/** Ярлык на полосе вкладок; `auto`: его не закрепляли, он показан ради списка закреплённых вкладок. */
export interface StripLauncher {
  key: string
  auto: boolean
}

/**
 * Ярлыки на полосе: закреплённые пользователем, затем (`pinnedTabsScope = launcher`) пространства
 * с закреплёнными вкладками, кроме открытого, в общем порядке закреплённых.
 */
export function stripLaunchers(current = activeSpace()): StripLauncher[] {
  const out: StripLauncher[] = pinnedSpaces.get().map((key) => ({ key, auto: false }))
  if (pinnedTabsScope.get() !== "launcher") return out
  for (const p of allPinned()) {
    if (p.space === current || !spaceExists(p.space) || !pageExists(p.tab.page) || out.some((l) => l.key === p.space)) continue
    out.push({ key: p.space, auto: true })
  }
  return out
}

/**
 * Закреплённые вкладки пространства для списка у его ярлыка (`pinnedTabsScope = launcher`, не
 * открытое пространство: там они на полосе), в общем порядке закреплённых.
 */
export function launcherTabs(space: string, current = activeSpace()): Tab[] {
  if (pinnedTabsScope.get() !== "launcher" || space === current) return []
  return allPinned()
    .filter((p) => p.space === space && pageExists(p.tab.page))
    .map((p) => p.tab)
}

/** Закрытые вкладки пространств для Ctrl+Shift+T (только в этом запуске). */
const closedTabs = new Map<string, Closed[]>()
/** Меняется при любом изменении вкладок: для `ctx.tabs.subscribe`. */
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

/** Плагин выключен: его вкладки больше не «заняты». */
export function clearBusy(pagePrefix: string) {
  const cur = tabBusy.get()
  const next = new Set([...cur].filter((k) => !k.startsWith(pagePrefix)))
  if (next.size !== cur.size) tabBusy.set(next)
}

let seq = 0
const newId = () => `t${Date.now().toString(36)}${(seq++).toString(36)}`

/** Страница существует сейчас: ядра всегда, плагина, пока он включён. */
export const pageExists = (page: string) => page === FILE_PAGE || pages.get().some((p) => p.key === page)

/** Страница открывается разделом, а не вкладкой (`PageSpec.section`). */
const isSection = (page: string) => pages.get().some((p) => p.key === page && p.section)

/** Открытый раздел пространства (страница есть сейчас) или `null`. */
export function openSection(space = activeSpace()): string | null {
  const page = setOf(space).section
  return page && isSection(page) ? page : null
}

/** Без открытого раздела: вкладки снова на экране. */
function withoutSection(set: SpaceTabs): SpaceTabs {
  if (set.section === undefined) return set
  const { section: _, ...rest } = set
  return rest
}

/** Пространство страницы; у страниц ядра своего нет: они открываются в текущем. */
const spaceOfPage = (page: string) => pages.get().find((p) => p.key === page)?.space ?? null

const setOf = (space: string): SpaceTabs => tabState.get()[space] ?? { tabs: [], active: null }

/** Пространство есть сейчас: «Главная» всегда, плагина, пока он включён. */
const spaceExists = (space: string) => space === HOME_SPACE || spaces.get().some((s) => s.key === space)

interface Pinned {
  tab: Tab
  space: string
}

/** Закреплённые вкладки всех пространств в общем порядке (в том числе скрытые). */
function allPinned(): Pinned[] {
  const rank = new Map(pinOrder.get().map((id, i) => [id, i]))
  const list = Object.entries(tabState.get()).flatMap(([space, set]) => set.tabs.filter((t) => t.pinned).map((tab) => ({ tab, space })))
  const at = (p: Pinned) => rank.get(p.tab.id) ?? Infinity
  // Вкладки не из списка (до появления общего порядка) идут в конце, в прежнем порядке.
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => at(a.p) - at(b.p) || a.i - b.i)
    .map(({ p }) => p)
}

/** Пространство, в котором живёт вкладка. */
export function tabSpace(id: string): string | null {
  return Object.entries(tabState.get()).find(([, set]) => set.tabs.some((t) => t.id === id))?.[0] ?? null
}

/** Группа вкладки в её пространстве (закреплённой тоже). */
export const groupOf = (t: Tab): Group => (t.group === 1 ? 1 : 0)

/** Закреплённые других пространств, видимые в пространстве (`pinnedTabsScope = all`). */
function foreignPinned(space: string): Tab[] {
  if (pinnedTabsScope.get() !== "all") return []
  return allPinned()
    .filter((p) => p.space !== space && spaceExists(p.space) && pageExists(p.tab.page))
    .map((p) => p.tab)
}

/** Группа вкладки в пространстве: для своей её группа, для закреплённой другого место в этом пространстве. */
export function shownGroup(t: Tab, space = activeSpace()): Group {
  const home = tabSpace(t.id)
  if (home !== null && home !== space) return setOf(space).pinnedRight?.includes(t.id) ? 1 : 0
  return groupOf(t)
}

/** Вкладки пространства в группе (свои и закреплённые других), в том числе выключенных плагинов. */
function groupTabs(space: string, set: SpaceTabs, g: Group): Tab[] {
  const right = new Set(set.pinnedRight ?? [])
  return [...foreignPinned(space).filter((t) => (right.has(t.id) ? 1 : 0) === g), ...set.tabs.filter((t) => groupOf(t) === g)]
}

/** У пространства есть правая группа. */
const hasRight = (space: string) => groupTabs(space, setOf(space), 1).some((t) => pageExists(t.page))

const activeOf = (set: SpaceTabs, g: Group) => (g === 0 ? set.active : (set.side ?? null))
const withActive = (set: SpaceTabs, g: Group, id: string | null): SpaceTabs => (g === 0 ? { ...set, active: id } : { ...set, side: id })

/**
 * Видимые вкладки группы пространства: закреплённые первыми (свои или, при `pinnedTabsScope = all`,
 * всех пространств; группа: `shownGroup`), затем обычные этой группы.
 */
export function visibleTabs(space = activeSpace(), group: Group = 0): Tab[] {
  const set = setOf(space)
  const own = set.tabs.filter((t) => !t.pinned && groupOf(t) === group && pageExists(t.page))
  const everywhere = pinnedTabsScope.get() === "all"
  const right = new Set(set.pinnedRight ?? [])
  const pinned = allPinned()
    .filter((p) => (everywhere ? spaceExists(p.space) : p.space === space) && pageExists(p.tab.page))
    .filter((p) => (p.space === space ? groupOf(p.tab) : right.has(p.tab.id) ? 1 : 0) === group)
    .map((p) => p.tab)
  return [...pinned, ...own]
}

/** Область разделена: у пространства есть своя правая группа. */
export const isSplit = (space = activeSpace()) => hasRight(space)

/** Спрятанная группа пространства или `null` (обе на экране или область не разделена). */
export function hiddenGroup(space = activeSpace()): Group | null {
  const h = setOf(space).hidden
  return h !== undefined && isSplit(space) ? h : null
}

/** Группа в фокусе (правая только пока она есть; спрятанная фокуса не получает). */
export function focusedGroup(space = activeSpace()): Group {
  const hidden = hiddenGroup(space)
  if (hidden !== null) return hidden === 0 ? 1 : 0
  return setOf(space).focus === 1 && isSplit(space) ? 1 : 0
}

/** Доля ширины левой группы. */
export const splitRatio = (space = activeSpace()) => setOf(space).ratio ?? 0.5

/** Активная вкладка группы; открыт раздел: `null` (вкладки не на экране). */
export function activeTab(space = activeSpace(), group: Group = focusedGroup(space)): Tab | null {
  if (openSection(space)) return null
  const id = activeOf(setOf(space), group)
  return visibleTabs(space, group).find((t) => t.id === id) ?? null
}

/** Закреплённые стоят в начале массива: порядок внутри групп сохраняется. */
const ordered = (tabs: Tab[]) => [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)]

/** Порядок недавних активаций групп (как в VS Code): после закрытия активной выбирается предыдущая из них. */
const recent = new Map<string, string[]>()
const recentKey = (space: string, g: Group) => `${space}\0${g}`

/**
 * Согласовать группы: левая опустела, а правая нет, тогда правая становится левой; активная вкладка группы
 * выбирается из её вкладок (недавняя или первая); правой нет: фокус на левой. Фокус на спрятанной группе
 * (переход на её вкладку, открытие в ней) возвращает её на экран; без правой группы прятать нечего.
 */
function normalize(space: string, set: SpaceTabs): SpaceTabs {
  let next: SpaceTabs = set
  // Место закреплённых других пространств учитывается только пока они здесь видны.
  if (next.pinnedRight?.length) {
    const foreign = new Set(foreignPinned(space).map((t) => t.id))
    const keep = next.pinnedRight.filter((id) => foreign.has(id))
    if (keep.length !== next.pinnedRight.length) next = { ...next, pinnedRight: keep }
  }
  const inGroup = (g: Group) => groupTabs(space, next, g)
  if (inGroup(0).length === 0 && inGroup(1).length > 0) {
    const tabs = next.tabs.map(({ group: _, ...t }) => t)
    next = { ...next, tabs, pinnedRight: [], active: next.side ?? null, side: null, focus: 0, hidden: undefined }
    recent.set(recentKey(space, 0), recent.get(recentKey(space, 1)) ?? [])
    recent.delete(recentKey(space, 1))
  }
  for (const g of [0, 1] as const) {
    const own = inGroup(g)
    const id = activeOf(next, g)
    if (id !== null && own.some((t) => t.id === id)) continue
    const back = [...(recent.get(recentKey(space, g)) ?? [])].reverse().find((r) => own.some((t) => t.id === r))
    next = withActive(next, g, back ?? own[0]?.id ?? null)
  }
  if (inGroup(1).length === 0) next = { ...next, side: null, focus: 0, hidden: undefined }
  if (next.hidden !== undefined && (next.focus ?? 0) === next.hidden) next = { ...next, hidden: undefined }
  if (next.pinnedRight?.length === 0) {
    const { pinnedRight: _, ...rest } = next
    next = rest
  }
  if ("hidden" in next && next.hidden === undefined) {
    const { hidden: _, ...rest } = next
    next = rest
  }
  return next
}

function update(space: string, fn: (set: SpaceTabs) => SpaceTabs) {
  const next = normalize(space, fn(setOf(space)))
  for (const g of [0, 1] as const) {
    const id = activeOf(next, g)
    if (!id) continue
    const key = recentKey(space, g)
    const list = (recent.get(key) ?? []).filter((x) => x !== id && next.tabs.some((t) => t.id === x))
    recent.set(key, [...list, id].slice(-50))
  }
  const { tabs, ...rest } = next
  tabState.set({ ...tabState.get(), [space]: { ...rest, tabs: ordered(tabs) } })
  sync()
}

/**
 * Вкладки страниц-разделов (сохранённые до того, как страница стала разделом) удаляются из всех
 * пространств: раздел вкладкой не бывает.
 */
function dropSectionTabs() {
  const all = tabState.get()
  let next: Record<string, SpaceTabs> | null = null
  for (const [space, set] of Object.entries(all)) {
    if (!set.tabs.some((t) => isSection(t.page))) continue
    next ??= { ...all }
    next[space] = normalize(space, { ...set, tabs: set.tabs.filter((t) => !isSection(t.page)) })
  }
  if (next) tabState.set(next)
}

/** Открытая страница: открытый раздел, иначе страница активной вкладки открытого пространства. */
export function sync() {
  dropSectionTabs()
  const space = activeSpace()
  const section = openSection(space)
  const tab = activeTab(space)
  const fallback = spaces.get().find((s) => s.key === space)?.page ?? null
  const page = section ?? (tab ? tab.page : fallback !== null && pageExists(fallback) ? fallback : null)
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

/** Куда вставить новую вкладку группы: после её активной (нет: в конец), но не среди закреплённых. */
function insertIndex(tabs: Tab[], active: string | null) {
  const pinned = tabs.filter((t) => t.pinned).length
  const i = tabs.findIndex((t) => t.id === active)
  return Math.max(pinned, i < 0 ? tabs.length : i + 1)
}

export interface OpenSpec {
  page: string
  resource?: string | null
  title?: string
  tooltip?: string
}

/**
 * Открыть вкладку (или перейти на открытую) в группе в фокусе, с `side` в соседней (область
 * делится). Вкладка ресурса уже есть в другой группе: переход на неё, а с `side` она переезжает в
 * соседнюю. Где: страница ядра и страница, у которой в открытом пространстве уже есть вкладка
 * (своя или закреплённая другого), в открытом; иначе открывается пространство страницы.
 */
export function openTab(spec: OpenSpec, how: TabOpenMode = "keep", where: TabOpenOptions = {}) {
  const resource = spec.resource ?? null
  const current = activeSpace()
  // Раздел: на всю область контента своего пространства, без вкладки.
  if (isSection(spec.page)) {
    const space = spaceOfPage(spec.page) ?? current
    if (space !== current) selectedSpace.set(space)
    update(space, (set) => ({ ...set, section: spec.page }))
    return
  }
  // Закреплённая другого пространства, видимая здесь, переход на неё здесь, второй вкладки нет.
  const foreign = where.space === "page" ? undefined : foreignPinned(current).find((t) => t.page === spec.page && t.resource === resource)
  if (foreign) {
    if (resource !== null && (spec.title !== undefined || spec.tooltip !== undefined)) describeTab(spec.page, resource, { title: spec.title, tooltip: spec.tooltip })
    const focus = focusedGroup(current)
    const g: Group = where.side ? (isSplit(current) ? (focus === 1 ? 0 : 1) : 1) : shownGroup(foreign, current)
    update(current, (set) => ({ ...withActive(placeForeign(withoutSection(set), foreign.id, g), g, foreign.id), focus: g }))
    return
  }
  const same = (t: Tab) => t.page === spec.page && t.resource === resource
  /** Вкладка ресурса в другом пространстве, чем `target` (у ресурса одна вкладка). */
  const elsewhere = (target: string) =>
    setOf(target).tabs.some(same)
      ? null
      : (Object.keys(tabState.get())
          .filter((s) => s !== target && spaceExists(s))
          .map((s) => ({ space: s, tab: setOf(s).tabs.find(same) }))
          .find((x): x is { space: string; tab: Tab } => !!x.tab) ?? null)
  let space: string
  let moving: { space: string; tab: Tab } | null = null
  if (where.space) {
    // Пространство задано: вкладка ресурса из другого переезжает туда.
    space = where.space === "current" ? current : (spaceOfPage(spec.page) ?? current)
    moving = elsewhere(space)
  } else {
    // Ресурс уже открыт в другом пространстве: переход туда.
    const there = resource !== null ? elsewhere(current) : null
    const hosted = setOf(current).tabs.some((t) => t.page === spec.page) || foreignPinned(current).some((t) => t.page === spec.page)
    space = there?.space ?? (hosted ? current : (spaceOfPage(spec.page) ?? current))
  }
  if (space !== current) selectedSpace.set(space)
  const focus = focusedGroup(space)
  const target: Group = where.side ? (isSplit(space) ? (focus === 1 ? 0 : 1) : 1) : where.group ? (where.group === "right" ? 1 : 0) : focus
  const style = tabOpenStyle.get()
  update(space, (open) => {
    const set = withoutSection(open)
    const describe = (t: Tab): Tab => ({
      ...t,
      ...(spec.title !== undefined && { title: spec.title }),
      ...(spec.tooltip !== undefined && { tooltip: spec.tooltip }),
    })
    const existing = set.tabs.find((t) => t.page === spec.page && t.resource === resource)
    if (existing) {
      // Закреплённая остаётся в своей группе: её переносят только явно.
      const g: Group = where.side && !existing.pinned ? target : groupOf(existing)
      const tabs = set.tabs.map((t) => {
        if (t !== existing) return t
        const next = describe({ ...t, preview: t.preview && how === "browse" })
        if (g === 1) return { ...next, group: 1 as const }
        const { group: _, ...left } = next
        return left
      })
      return { ...withActive({ ...set, tabs }, g, existing.id), focus: g }
    }
    const fresh: Tab = moving
      ? (({ group: _, ...t }) => ({ ...describe(t), preview: false, ...(target === 1 && { group: 1 as const }) }))(moving.tab)
      : { id: newId(), page: spec.page, resource, title: spec.title, tooltip: spec.tooltip, pinned: false, preview: false, ...(target === 1 && { group: 1 as const }) }
    const own = (t: Tab) => groupOf(t) === target
    const active = set.tabs.find((t) => t.id === activeOf(set, target) && pageExists(t.page))
    // Заменить на месте (в своей группе): временную вкладку, текущую вкладку той же страницы или (`replace`) вкладку этой страницы.
    // Переехавшая из другого пространства ничего не заменяет.
    let replace: Tab | undefined
    if (!moving && resource !== null && how === "replace") {
      const mine = (t: Tab) => t.page === spec.page && !t.pinned && own(t)
      replace = active && mine(active) ? active : [...set.tabs].reverse().find(mine)
    } else if (!moving && resource !== null && how !== "new") {
      if (style === "preview" && how === "browse") {
        replace = set.tabs.find((t) => t.preview && !t.pinned && own(t))
        fresh.preview = true
      } else if (style === "explicit" && active && !active.pinned && active.page === spec.page) {
        replace = active
      }
    }
    if (replace) {
      const old = replace
      return { ...withActive({ ...set, tabs: set.tabs.map((t) => (t === old ? fresh : t)) }, target, fresh.id), focus: target }
    }
    const tabs = [...set.tabs]
    const anchor = activeOf(set, target) ?? [...tabs].reverse().find(own)?.id ?? null
    tabs.splice(insertIndex(tabs, anchor), 0, fresh)
    return { ...withActive({ ...set, tabs }, target, fresh.id), focus: target }
  })
  // Сначала вставка здесь, потом удаление там: в промежутке ресурс не пропадает из `tabs.list`
  // (иначе плагин закрыл бы сеанс вкладки).
  if (moving) {
    update(moving.space, (set) => ({ ...set, tabs: set.tabs.filter((t) => t.id !== moving.tab.id) }))
    if (moving.tab.pinned) refreshOthers(moving.space)
  }
}

/** Закреплённую другого пространства поставить в группу `g` этого пространства. */
function placeForeign(set: SpaceTabs, id: string, g: Group): SpaceTabs {
  const rest = (set.pinnedRight ?? []).filter((x) => x !== id)
  return { ...set, pinnedRight: g === 1 ? [...rest, id] : rest }
}

/**
 * Перейти на вкладку (открытый раздел закрывается). Закреплённая другого пространства, видимая здесь, открывается здесь; другая
 * вкладка другого пространства в нём.
 */
export function activate(id: string) {
  const current = activeSpace()
  const foreign = foreignPinned(current).find((t) => t.id === id)
  if (foreign) {
    const g = shownGroup(foreign, current)
    update(current, (set) => ({ ...withActive(withoutSection(set), g, id), focus: g }))
    return
  }
  const space = tabSpace(id) ?? current
  if (space !== current) selectedSpace.set(space)
  const tab = setOf(space).tabs.find((t) => t.id === id)
  const g = tab ? groupOf(tab) : 0
  update(space, (set) => ({ ...withActive(withoutSection(set), g, id), focus: g }))
}

/** Фокус на группе (щелчок в её половине). */
export function focusGroup(g: Group) {
  const space = activeSpace()
  if (focusedGroup(space) === g || (g === 1 && !isSplit(space)) || hiddenGroup(space) === g) return
  update(space, (set) => ({ ...set, focus: g }))
}

/**
 * Спрятать группу `g` (вторая на всю область, фокус на ней) или `null`: вернуть обе с прежней долей.
 * Область не разделена: ничего.
 */
export function setHiddenGroup(g: Group | null) {
  const space = activeSpace()
  if (hiddenGroup(space) === g || !isSplit(space)) return
  if (g === null) update(space, (set) => ({ ...set, hidden: undefined }))
  else update(space, (set) => ({ ...withoutSection(set), hidden: g, focus: g === 0 ? 1 : 0 }))
}

/** Развернуть группу в фокусе на всю область; одна уже спрятана: вернуть обе. */
export function toggleMaximized() {
  const space = activeSpace()
  if (!isSplit(space)) return
  setHiddenGroup(hiddenGroup(space) !== null ? null : focusedGroup(space) === 0 ? 1 : 0)
}

/**
 * Перенести вкладку в другую группу (правой нет: область делится). Закреплённая остаётся
 * закреплённой и на своём месте общего порядка; закреплённая другого пространства меняет место
 * только в открытом пространстве.
 */
export function moveToGroup(id: string, g: Group) {
  const current = activeSpace()
  if (foreignPinned(current).some((t) => t.id === id)) {
    update(current, (set) => ({ ...withActive(placeForeign(withoutSection(set), id, g), g, id), focus: g }))
    return
  }
  const space = tabSpace(id)
  if (!space) return
  update(space, (set) => {
    const tab = set.tabs.find((t) => t.id === id)
    if (!tab || groupOf(tab) === g) return set
    const { group: _, ...left } = tab
    const moved: Tab = g === 1 ? { ...left, group: 1 } : left
    let tabs: Tab[]
    if (tab.pinned) tabs = set.tabs.map((t) => (t === tab ? moved : t))
    else {
      tabs = set.tabs.filter((t) => t !== tab)
      tabs.splice(insertIndex(tabs, activeOf(set, g)), 0, moved)
    }
    if (space !== activeSpace()) return { ...set, tabs }
    return { ...withActive(withoutSection({ ...set, tabs }), g, id), focus: g }
  })
}

/**
 * Перенести можно, если группы не сольются обратно: из правой всегда; в правую, если область уже
 * разделена или слева остаётся другая вкладка.
 */
export function canMoveToGroup(tab: Tab, space = activeSpace()) {
  return shownGroup(tab, space) === 1 || isSplit(space) || visibleTabs(space, 0).some((t) => t.id !== tab.id)
}

/** Доля ширины левой группы (ручка между группами). */
export function setSplitRatio(ratio: number) {
  const space = activeSpace()
  const set = setOf(space)
  if (set.ratio === ratio) return
  tabState.set({ ...tabState.get(), [space]: { ...set, ratio } })
  tabsRevision.update((n) => n + 1)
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
  const space = tabSpace(id)
  if (!space) return
  // Закреплённая идёт в конец общего порядка закреплённых, откреплённая в начало обычных своего пространства.
  const order = allPinned()
    .map((p) => p.tab.id)
    .filter((x) => x !== id)
  pinOrder.set(pinned ? [...order, id] : order)
  update(space, (set) => {
    const tab = set.tabs.find((t) => t.id === id)
    if (!tab) return set
    const rest = set.tabs.filter((t) => t !== tab)
    const at = rest.filter((t) => t.pinned).length
    // Группа не меняется: закреплённая остаётся там, где её закрепили.
    rest.splice(at, 0, { ...tab, pinned, preview: false })
    return { ...set, tabs: rest }
  })
  refreshOthers(space)
}

/** Закреплённая пропала из других пространств или появилась в них: согласовать их группы. */
function refreshOthers(space: string) {
  if (pinnedTabsScope.get() !== "all") return
  for (const other of Object.keys(tabState.get())) if (other !== space) update(other, (set) => set)
}

/** После закрытия активной выбирается недавно активная из оставшихся, иначе соседняя справа или слева. */
function closeIds(space: string, ids: Set<string>) {
  if (ids.size === 0) return
  const closedPinned = setOf(space).tabs.some((t) => t.pinned && ids.has(t.id))
  update(space, (set) => {
    const visible = set.tabs.filter((t) => pageExists(t.page))
    const closed = closedTabs.get(space) ?? []
    visible.forEach((t, index) => {
      if (ids.has(t.id)) closed.push({ page: t.page, resource: t.resource, title: t.title, tooltip: t.tooltip, index })
    })
    closedTabs.set(space, closed.slice(-20))
    let next: SpaceTabs = { ...set, tabs: set.tabs.filter((t) => !ids.has(t.id)) }
    for (const g of [0, 1] as const) {
      const active = activeOf(set, g)
      if (!active || !ids.has(active)) continue
      const mine = visible.filter((t) => groupOf(t) === g)
      const left = new Set(mine.filter((t) => !ids.has(t.id)).map((t) => t.id))
      const previous = [...(recent.get(recentKey(space, g)) ?? [])].reverse().find((id) => left.has(id))
      const i = mine.findIndex((t) => t.id === active)
      const after = mine.slice(i + 1).find((t) => !ids.has(t.id))
      const before = mine.slice(0, i).reverse().find((t) => !ids.has(t.id))
      next = withActive(next, g, previous ?? (after ?? before)?.id ?? null)
    }
    return next
  })
  if (closedPinned) refreshOthers(space)
}

/** Закрыть вкладки группы вкладки `id` (нет: группы в фокусе); закреплённые не закрываются (их сначала открепляют). */
export function closeTabs(which: "one" | "others" | "right" | "all", id: string | null) {
  const space = activeSpace()
  const tab = id ? [...visibleTabs(space, 0), ...visibleTabs(space, 1)].find((t) => t.id === id) : undefined
  const tabs = visibleTabs(space, tab ? shownGroup(tab, space) : focusedGroup(space))
  const i = tabs.findIndex((t) => t.id === id)
  const pick =
    which === "one" ? tabs.filter((t) => t.id === id) : which === "others" ? tabs.filter((t) => t.id !== id) : which === "right" ? tabs.slice(i + 1) : tabs
  closeIds(space, new Set(pick.filter((t) => !t.pinned).map((t) => t.id)))
}

/** Ctrl+Shift+T: вернуть последнюю закрытую вкладку на прежнее место. */
export function reopenClosed() {
  const space = activeSpace()
  const closed = closedTabs.get(space) ?? []
  // Вкладку выключенного плагина вернуть нельзя: берём последнюю доступную.
  let k = closed.length - 1
  while (k >= 0 && !pageExists(closed[k].page)) k--
  if (k < 0) return
  const [c] = closed.splice(k, 1)
  const g = focusedGroup(space)
  update(space, (open) => {
    const set = withoutSection(open)
    const existing = set.tabs.find((t) => t.page === c.page && t.resource === c.resource)
    if (existing) return { ...withActive(set, groupOf(existing), existing.id), focus: groupOf(existing) }
    const tab: Tab = { id: newId(), page: c.page, resource: c.resource, title: c.title, tooltip: c.tooltip, pinned: false, preview: false, ...(g === 1 && { group: 1 as const }) }
    const tabs = [...set.tabs]
    const pinned = tabs.filter((t) => t.pinned).length
    tabs.splice(Math.min(tabs.length, Math.max(pinned, c.index)), 0, tab)
    return { ...withActive({ ...set, tabs }, g, tab.id), focus: g }
  })
}

/** Ctrl+Tab / Ctrl+Shift+Tab: по кругу. */
export function cycle(step: 1 | -1) {
  const tabs = visibleTabs(activeSpace(), focusedGroup())
  if (tabs.length === 0) return
  const i = tabs.findIndex((t) => t.id === activeTab()?.id)
  activate(tabs[(i + step + tabs.length) % tabs.length].id)
}

/** Перетаскивание: вкладку `id` на место `to` среди видимых (внутри своей группы). */
export function moveTab(id: string, to: number) {
  const space = activeSpace()
  // Закреплённая может быть из другого пространства: её группа здесь по `shownGroup`.
  const own = setOf(space).tabs.find((t) => t.id === id) ?? allPinned().find((p) => p.tab.id === id)?.tab
  const strip = visibleTabs(space, own ? shownGroup(own, space) : 0)
  const moved = strip.find((t) => t.id === id)
  if (!moved) return
  if (moved.pinned) {
    // Общий порядок: видимые закреплённые меняются местами между собой, скрытые остаются на своих.
    const shown = strip.filter((t) => t.pinned).map((t) => t.id)
    const next = shown.filter((x) => x !== id)
    next.splice(Math.min(to, next.length), 0, id)
    const slots = new Set(shown)
    let k = 0
    pinOrder.set(allPinned().map(({ tab }) => (slots.has(tab.id) ? next[k++] : tab.id)))
    tabsRevision.update((n) => n + 1)
    return
  }
  update(space, (set) => {
    const tab = set.tabs.find((t) => t.id === id)
    if (!tab) return set
    const rest = set.tabs.filter((t) => t !== tab)
    // Позицию считаем по видимым: скрытые вкладки (плагин выключен) и закреплённые других пространств.
    const anchor = strip.filter((t) => t.id !== id)[to]
    const own = anchor && rest.find((t) => t.id === anchor.id)
    const want = own ? rest.indexOf(own) : anchor ? 0 : rest.length
    rest.splice(Math.max(rest.filter((t) => t.pinned).length, want), 0, tab)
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

/** Группы открытого пространства на экране (спрятанная не считается). */
const shownGroups = (space: string): Group[] => ([0, 1] as const).filter((g) => hiddenGroup(space) !== g)

/** Страница на экране: активная вкладка одной из видимых групп открытого пространства. */
export function pageShown(page: string): boolean {
  const space = activeSpace()
  return shownGroups(space).some((g) => activeTab(space, g)?.page === page)
}

/** Ресурсы страницы на экране: активные вкладки видимых групп открытого пространства. */
export function shownResources(page: string): string[] {
  const space = activeSpace()
  const out: string[] = []
  for (const g of shownGroups(space)) {
    const tab = activeTab(space, g)
    if (tab?.page === page && tab.resource !== null) out.push(tab.resource)
  }
  return out
}

/** Ресурс активной вкладки страницы: в группе в фокусе, иначе в другой (если она на экране). */
export function activeResource(page: string): string | null {
  const g = focusedGroup()
  const groups: Group[] = hiddenGroup() === null ? [g, g === 0 ? 1 : 0] : [g]
  for (const group of groups) {
    const tab = activeTab(activeSpace(), group)
    if (tab?.page === page) return tab.resource
  }
  return null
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
