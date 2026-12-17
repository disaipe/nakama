/**
 * Дерево сессий слева (как секция «Сессии» плагина hermes): группы, свёрнутый список, поиск,
 * своё имя и закрепление. Чистые функции без `ctx` (кроме `TreeSettings`), с модульными тестами.
 */
import { nestBranches } from "./hermes/branches.ts"
import { moveProject, PROJECT_SORTS, splitByLane, type Lane, type Project, type ProjectSort } from "./hermes/projects-model.ts"
import type { SessionStatus } from "./session-status.ts"

/** Сколько последних сессий видно в свёрнутой группе (как в Hermes desktop). */
export const PREVIEW_COUNT = 3

/**
 * Какие сессии видны в группе: `recent`: последние `PREVIEW_COUNT` и важные (по умолчанию),
 * `active`: только важные (закреплённые, работающие, открытые, с вопросом или новым ответом), `all`: все.
 */
export type SessionsShown = "recent" | "active" | "all"
export const SESSIONS_SHOWN: readonly SessionsShown[] = ["recent", "active", "all"]

/** Режим из настроек; прежняя настройка «Показывать все сессии» переезжает без миграции. */
export function sessionsShown(value: unknown, legacyShowAll: boolean): SessionsShown {
  return SESSIONS_SHOWN.includes(value as SessionsShown) ? (value as SessionsShown) : legacyShowAll ? "all" : "recent"
}

/** Сколько неважных сессий показывать в свёрнутой группе. */
export function previewLimit(mode: SessionsShown): number {
  return mode === "active" ? 0 : PREVIEW_COUNT
}

/**
 * Свёрнутый список группы: закреплённые и первые `limit` остальных по порядку списка видны всегда,
 * «живые» (работают, открыты во вкладке) ниже них тоже; порядок списка не меняется. «Живая» сессия
 * среди первых `limit` занимает своё место: открыв видимую сессию, список не прибавляет следующую.
 * `hidden`: сколько скрыто. Одну сессию не прячем: строка «Показать ещё 1» заняла бы столько же места.
 */
export function previewSessions<S extends { id: string; pinned: boolean }>(sessions: S[], sticky: (s: S) => boolean, limit = PREVIEW_COUNT): { shown: S[]; hidden: number } {
  let rest = 0
  const shown = sessions.filter((s) => s.pinned || rest++ < limit || sticky(s))
  const hidden = sessions.length - shown.length
  return hidden > 1 ? { shown, hidden } : { shown: sessions, hidden: 0 }
}

/** Строка дерева: то, что нужно списку от сессии любого агента. */
export interface TreeSession {
  id: string
  /** Имя для показа (своё имя пользователя важнее имени от агента); пусто: «Новая сессия». */
  title: string
  /** Папка сессии: по ней группы. */
  cwd: string
  pinned: boolean
  /** Последняя активность, мс Unix (0: неизвестно). */
  lastActive: number
  /** Внешний источник сессии (у Hermes: `cron`, `telegram`…): своя группа, если они включены. */
  source?: string
  /** Сессия-родитель ветки: ветка стоит под ним с отметкой `├─`/`└─`. */
  parent?: string
  /** В архиве (своём, у плагина): своя группа «Архив» в конце, если архив показан. */
  archived?: boolean
}

/**
 * Проект (у Hermes: проекты Hermes, общие с Hermes desktop): сессии любого агента в его папках идут
 * в его группу с его именем, значком и цветом.
 */
export interface TreeProject {
  key: string
  name: string
  color: string | null
  /** Имя значка Hermes (`projectIcon`). */
  icon: string | null
  /** Главная папка: новая сессия из «+» у группы. */
  path: string
  folders: string[]
  /** Основной каталог репозитория и worktree: полосы внутри группы. */
  lanes: Lane[]
  /** Проект Hermes целиком (папки с основной, цвет, значок): меню правки проекта. */
  hermes?: Project
}

/** Чем дерево делит сессии сверх папок: проекты, источники, полосы worktree. */
export interface TreeGrouping {
  projects: readonly TreeProject[]
  /** Сессии внешних источников своими группами (иначе в группе папки). */
  splitSources: boolean
  /** Полосы worktree внутри проекта (если их две и больше). */
  byLane: boolean
  /** Порядок групп (кроме источников): по активности (по умолчанию), по имени, вручную. */
  sort?: ProjectSort
  /** Ручной порядок: ключи групп (`project:…`, `dir:…`); новых в нём нет: они сверху по активности. */
  order?: readonly string[]
  /** Скрытые проекты (ключи `TreeProject.key`): не видны вместе со своими сессиями, и в поиске. */
  hidden?: readonly string[]
}

const inside = (cwd: string, folder: string) => {
  const f = folder.replace(/\/+$/, "")
  return !!f && (cwd === f || cwd.startsWith(`${f}/`))
}

/** Проект папки: самая глубокая папка проекта (или его полосы) над `cwd`. */
export function projectOf(projects: readonly TreeProject[], cwd: string): TreeProject | null {
  let best: { p: TreeProject; len: number } | null = null
  for (const p of projects) {
    for (const path of [...p.folders, ...p.lanes.map((l) => l.path)]) if (inside(cwd, path) && (!best || path.length > best.len)) best = { p, len: path.length }
  }
  return best?.p ?? null
}

/** Группа дерева: папка, проект или источник и её сессии. */
export interface TreeGroup<S extends TreeSession> {
  /** Ключ сворачивания и «Показать ещё»: `dir:<папка>`, `project:<ключ>`, `source:<источник>`. */
  key: string
  /** Папка новой сессии из «+» (у источника пусто: «+» нет). */
  cwd: string
  project?: TreeProject
  source?: string
  /** Группа «Архив»: сессии в архиве, всегда последняя. */
  archive?: boolean
  sessions: S[]
}

/** Ключ группы «Архив». */
export const ARCHIVE_GROUP = "archive"

/** Короткое имя папки для группы: последний компонент пути. */
export const folderName = (cwd: string) => cwd.replace(/\/+$/, "").split("/").pop() || cwd

/** Совпадает ли сессия с поиском: имя или папка, без учёта регистра. */
export function matchesQuery(s: TreeSession, query: string): boolean {
  const q = query.trim().toLowerCase()
  return !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q)
}

/**
 * Сессии по группам: проект (папка сессии под его папкой), иначе папка; с `splitSources` сессии
 * внешних источников своими группами в конце. Внутри закреплённые сверху, затем по активности,
 * ветки сразу под родителем. Группы по `grouping.sort`: по самой свежей сессии (при равенстве по
 * имени), по имени или вручную. Проекты без сессий видны (в них можно начать сессию), кроме поиска:
 * поиск оставляет только совпавшие. Сессий скрытого проекта не видно нигде.
 */
export function folderGroups<S extends TreeSession>(sessions: readonly S[], query = "", grouping?: TreeGrouping): TreeGroup<S>[] {
  const groups = new Map<string, TreeGroup<S>>()
  const hidden = new Set(grouping?.hidden ?? [])
  const searching = !!query.trim()
  if (!searching) for (const p of grouping?.projects ?? []) if (!hidden.has(p.key)) groups.set(`project:${p.key}`, { key: `project:${p.key}`, cwd: p.path, project: p, sessions: [] })
  for (const s of sessions) {
    if (!matchesQuery(s, query)) continue
    if (s.archived) {
      const at = groups.get(ARCHIVE_GROUP) ?? { key: ARCHIVE_GROUP, cwd: "", archive: true, sessions: [] }
      at.sessions.push(s)
      groups.set(ARCHIVE_GROUP, at)
      continue
    }
    const project = grouping ? projectOf(grouping.projects, s.cwd) : null
    const split = grouping?.splitSources && s.source
    if (!split && project && hidden.has(project.key)) continue
    const g: Omit<TreeGroup<S>, "sessions"> = split
      ? { key: `source:${s.source}`, cwd: "", source: s.source }
      : project
        ? { key: `project:${project.key}`, cwd: project.path, project }
        : { key: `dir:${s.cwd}`, cwd: s.cwd }
    const at = groups.get(g.key) ?? { ...g, sessions: [] }
    at.sessions.push(s)
    groups.set(g.key, at)
  }
  const order = (a: S, b: S) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive
  const latest = (list: S[]) => list.reduce((m, s) => Math.max(m, s.lastActive), 0)
  const name = (g: TreeGroup<S>) => g.project?.name ?? g.source ?? folderName(g.cwd)
  const byName = (a: TreeGroup<S>, b: TreeGroup<S>) => name(a).localeCompare(name(b), undefined, { numeric: true, sensitivity: "base" })
  const byActivity = (a: TreeGroup<S>, b: TreeGroup<S>) => latest(b.sessions) - latest(a.sessions) || byName(a, b)
  const rank = new Map((grouping?.order ?? []).map((k, i) => [k, i]))
  const compare =
    grouping?.sort === "name"
      ? byName
      : grouping?.sort === "manual"
        ? (a: TreeGroup<S>, b: TreeGroup<S>) => (rank.get(a.key) ?? -1) - (rank.get(b.key) ?? -1) || byActivity(a, b)
        : byActivity
  const parents = new Map(sessions.flatMap((s) => (s.parent ? [[s.id, s.parent] as [string, string]] : [])))
  return [...groups.values()]
    .map((g) => ({ ...g, sessions: nestBranches(g.sessions.sort(order), parents) }))
    .sort((a, b) => Number(!!a.archive) - Number(!!b.archive) || Number(!!a.source) - Number(!!b.source) || (a.source && b.source ? a.source.localeCompare(b.source) : compare(a, b)))
}

/** Ключи переставляемых групп (все, кроме источников и архива) в показанном порядке. */
export const movableGroups = (groups: readonly TreeGroup<TreeSession>[]) => groups.flatMap((g) => (g.source || g.archive ? [] : [g.key]))

/** Ручной порядок после перетаскивания или «Выше»/«Ниже» (`moveProject` Hermes на ключах групп). */
export { moveProject as moveGroup, shiftProject as shiftGroup, PROJECT_SORTS as GROUP_SORTS, type ProjectSort as GroupSort } from "./hermes/projects-model.ts"

/** Полосы проекта для показанных строк (`null`: без полос). */
export function groupLanes<S extends TreeSession>(group: TreeGroup<S>, rows: S[], grouping?: TreeGrouping): { lane: Lane | null; sessions: S[] }[] | null {
  return group.project && grouping?.byLane ? splitByLane(rows, group.project.lanes) : null
}

/** Полоса проекта в дереве: все её сессии, показанные строки и сколько скрыто в свёрнутом списке. */
export interface LanePart<S extends TreeSession> {
  lane: Lane | null
  /** Ключ сворачивания и «Показать ещё» полосы: `lane:<ключ группы>:<id полосы>` (сессии вне полос: пустой id). */
  key: string
  sessions: S[]
  rows: S[]
  hidden: number
}

/**
 * Полосы проекта со своим свёрнутым списком у каждой: последние `limit` и «живые» считаются внутри
 * полосы, иначе свежие сессии одной полосы вытесняют из списка все остальные. `full(key)`: полоса
 * раскрыта целиком («Показать ещё» или режим «Все»). `null`: без полос.
 */
export function laneParts<S extends TreeSession>(group: TreeGroup<S>, grouping: TreeGrouping | undefined, sticky: (s: S) => boolean, limit: number, full: (key: string) => boolean): LanePart<S>[] | null {
  return (
    groupLanes(group, group.sessions, grouping)?.map(({ lane, sessions }) => {
      const key = `lane:${group.key}:${lane?.id ?? ""}`
      const preview = previewSessions(sessions, sticky, limit)
      return { lane, key, sessions, rows: full(key) ? sessions : preview.shown, hidden: preview.hidden }
    }) ?? null
  )
}

/**
 * Самое громкое состояние скрытых строк (свёрнутая группа: точка на заголовке). Крутилку на
 * заголовке группы Hermes не рисует (`withWorking: false`), у полос и подключений рисует.
 */
export function loudest(statuses: readonly SessionStatus[], withWorking = false): SessionStatus {
  const order: SessionStatus[] = withWorking ? ["waiting", "working", "background", "unread"] : ["waiting", "background", "unread"]
  return order.find((x) => statuses.includes(x)) ?? "idle"
}

/** Своё у сессии, чего нет в протоколе агента: закрепление и имя (хранит плагин). */
export interface SessionMeta {
  pinned?: boolean
  title?: string
  /** В архиве плагина (у агентов без своего архива): в дереве только в группе «Архив». */
  archived?: boolean
}

export type SessionMetaMap = Record<string, SessionMeta>

/** Изменить запись: пустая запись удаляется (настройки не копят мусор). */
export function patchMeta(map: SessionMetaMap, id: string, patch: SessionMeta): SessionMetaMap {
  const next: SessionMeta = { ...map[id], ...patch }
  if (!next.pinned) delete next.pinned
  if (!next.title?.trim()) delete next.title
  if (!next.archived) delete next.archived
  const out = { ...map }
  if (Object.keys(next).length) out[id] = next
  else delete out[id]
  return out
}

/** Флажок фильтра «Вида»: ключ в списке скрытых есть: убрать, нет: добавить. */
export function toggleHidden(hidden: readonly string[], key: string): string[] {
  return hidden.includes(key) ? hidden.filter((x) => x !== key) : [...hidden, key]
}

/**
 * Ключи общего кода чата, которые прежние версии хранили в `ctx.settings`, а теперь это
 * состояние вида (`ctx.state`): свёрнутые и раскрытые группы дерева, черновики, стек работ,
 * отметки прочтения. Плагин и телефон переносят их `ctx.state.moveFromSettings`.
 */
export const CHAT_STATE_KEYS = ["collapsedGroups", "expandedGroups", "drafts", "workOpen", "readMarks"] as const

type KeyValue = { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void }

/**
 * Вид дерева сессий: сворачивание групп и «Показать ещё» в состоянии вида (`state`), режим
 * показа, фильтры и порядок проектов в настройках плагина (как у hermes).
 */
export class TreeSettings {
  private readonly settings: KeyValue
  private readonly state: KeyValue
  private readonly changed: () => void

  constructor(settings: KeyValue, changed: () => void, state: KeyValue = settings) {
    this.settings = settings
    this.state = state
    this.changed = changed
  }

  collapsed(): string[] {
    return this.state.get<string[]>("collapsedGroups", [])
  }

  toggle(key: string) {
    const list = this.collapsed()
    this.state.set("collapsedGroups", list.includes(key) ? list.filter((x) => x !== key) : [...list, key])
    this.changed()
  }

  expanded(): string[] {
    return this.state.get<string[]>("expandedGroups", [])
  }

  setExpanded(key: string, on: boolean) {
    const list = this.expanded().filter((x) => x !== key)
    this.state.set("expandedGroups", on ? [...list, key] : list)
    this.changed()
  }

  /** Внешние источники своими группами (по умолчанию да, как в hermes). */
  splitSources(): boolean {
    return this.settings.get<boolean>("splitSources", true)
  }

  setSplitSources(on: boolean) {
    this.settings.set("splitSources", on)
    this.changed()
  }

  /** Полосы worktree в проекте (по умолчанию да). */
  byLane(): boolean {
    return this.settings.get<boolean>("groupByWorktree", true)
  }

  setByLane(on: boolean) {
    this.settings.set("groupByWorktree", on)
    this.changed()
  }

  /** Группа «Архив» в дереве («Вид» → «Показать архив»); по умолчанию скрыта. */
  showArchive(): boolean {
    return this.settings.get<boolean>("showArchive", false)
  }

  setShowArchive(on: boolean) {
    this.settings.set("showArchive", on)
    this.changed()
  }

  /** Скрытые источники: их сессий не видно нигде, кроме сессии текущей вкладки. */
  hiddenSources(): string[] {
    return this.settings.get<string[]>("hiddenSources", [])
  }

  setHiddenSources(list: string[]) {
    this.settings.set("hiddenSources", list)
    this.changed()
  }

  /** Порядок групп («Вид» → «Порядок групп»), как «Порядок проектов» у hermes. */
  sort(): ProjectSort {
    const v = this.settings.get<string>("projectSort", "activity")
    return (PROJECT_SORTS as readonly string[]).includes(v) ? (v as ProjectSort) : "activity"
  }

  /** Сменить порядок; ручной начинается с того, что видно сейчас (`shown`). */
  setSort(sort: ProjectSort, shown: string[]) {
    if (sort === "manual") this.settings.set("projectOrder", moveProject(this.order(), shown, "", "", false))
    this.settings.set("projectSort", sort)
    this.changed()
  }

  order(): string[] {
    return this.settings.get<string[]>("projectOrder", [])
  }

  /** Перетаскивание и «Выше»/«Ниже»: порядок становится ручным. */
  reorder(order: string[]) {
    this.settings.set("projectOrder", order)
    this.settings.set("projectSort", "manual")
    this.changed()
  }

  /** Скрытые проекты (ключи `TreeProject.key`). */
  hiddenProjects(): string[] {
    const v = this.settings.get<unknown>("hiddenProjects", [])
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  }

  setProjectHidden(key: string, on: boolean) {
    const rest = this.hiddenProjects().filter((x) => x !== key)
    this.settings.set("hiddenProjects", on ? [...rest, key] : rest)
    this.changed()
  }

  shown(): SessionsShown {
    return sessionsShown(this.settings.get<unknown>("sessionsShown", null), false)
  }

  setShown(mode: SessionsShown) {
    this.settings.set("sessionsShown", mode)
    this.changed()
  }
}
