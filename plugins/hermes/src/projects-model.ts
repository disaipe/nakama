/**
 * Проекты Hermes (общие с Hermes desktop): папки проекта и раскладка сессий по проектам.
 * Чистые функции — без `ctx`, проверяются модульными тестами.
 */

import { HERMES_SOURCE, sourceKey, sourceLabel } from "./sources.ts"

export interface Project {
  id: string
  name: string
  primaryPath: string | null
  folders: { path: string; primary: boolean }[]
  archived: boolean
  color: string | null
  /** Значок (имя Hermes, codicon). */
  icon: string | null
}

/** Ровно то, что нужно для раскладки из строки сессии. */
export interface GroupableSession {
  id: string
  cwd: string
  pinned: boolean
  lastActive: number
  /** Источник сессии; нет — сам Hermes. */
  source?: string
}

export interface SessionGroup<S> {
  /** `null` — сессии без проекта (или группа источника). */
  project: Project | null
  /** Группа источника (`telegram`, `cron`…): сессии не из самого Hermes; `null` — проект или «без проекта». */
  source: string | null
  sessions: S[]
}

/** Ключ группы для свёрнутых/раскрытых: id проекта, `__none__` или `source:<источник>`. */
export function groupKey(g: { project: Project | null; source: string | null }): string {
  return g.source ? `source:${g.source}` : (g.project?.id ?? "__none__")
}

const inside = (cwd: string, folder: string) => {
  const f = folder.replace(/\/+$/, "")
  return cwd === f || cwd.startsWith(`${f}/`)
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {})

export function toProject(raw: unknown): Project | null {
  const p = obj(raw)
  const id = str(p.id)
  if (!id) return null
  const folders = (Array.isArray(p.folders) ? p.folders : []).map(obj).flatMap((f) => (str(f.path) ? [{ path: str(f.path), primary: f.is_primary === true }] : []))
  return {
    id,
    name: str(p.name) || str(p.slug) || id,
    primaryPath: str(p.primary_path) || folders.find((f) => f.primary)?.path || folders[0]?.path || null,
    folders,
    archived: p.archived === true,
    color: str(p.color) || null,
    icon: str(p.icon) || null,
  }
}

/**
 * Полоса проекта (как в Hermes desktop): основной каталог репозитория (ветка) или его worktree.
 * Hermes строит их по папкам сессий (`projects.tree` → `repos[].groups[]`).
 */
export interface Lane {
  id: string
  label: string
  path: string
  /** Основной каталог репозитория (не отдельный worktree). */
  main: boolean
}

/** `projects.tree` → полосы каждого проекта (в порядке Hermes: основной каталог первым). */
export function projectLanes(tree: unknown): Map<string, Lane[]> {
  const out = new Map<string, Lane[]>()
  for (const raw of Array.isArray(obj(tree).projects) ? (obj(tree).projects as unknown[]) : []) {
    const p = obj(raw)
    if (p.isNoProject === true || !str(p.id)) continue
    const lanes: Lane[] = []
    for (const repo of Array.isArray(p.repos) ? p.repos : []) {
      for (const g of Array.isArray(obj(repo).groups) ? (obj(repo).groups as unknown[]).map(obj) : []) {
        if (!str(g.id) || !str(g.path) || g.isKanban === true) continue
        lanes.push({ id: str(g.id), label: str(g.label) || str(g.path), path: str(g.path), main: g.isMain === true })
      }
    }
    out.set(str(p.id), lanes)
  }
  return out
}

/** Полоса сессии: самая глубокая из полос, внутри которой её папка (worktree внутри репозитория — свой). */
export function laneFor(lanes: Lane[], cwd: string): Lane | null {
  let best: Lane | null = null
  for (const l of lanes) if (inside(cwd, l.path) && (!best || l.path.length > best.path.length)) best = l
  return best
}

/**
 * Сессии проекта по полосам: группировать есть смысл только при двух полосах и больше (иначе `null`).
 * Все полосы — и без видимых сессий (в каждой можно начать новую); сессии вне полос — первой
 * группой без заголовка. Порядок сессий внутри полосы — как в списке.
 */
export function splitByLane<S extends { cwd: string }>(sessions: S[], lanes: Lane[]): { lane: Lane | null; sessions: S[] }[] | null {
  if (lanes.length < 2) return null
  const by = new Map<string | null, S[]>([[null, []], ...lanes.map((l) => [l.id, []] as [string, S[]])])
  for (const s of sessions) by.get(laneFor(lanes, s.cwd)?.id ?? null)!.push(s)
  const rest = by.get(null)!
  return [...(rest.length ? [{ lane: null, sessions: rest }] : []), ...lanes.map((l) => ({ lane: l, sessions: by.get(l.id)! }))]
}

/** `projects.tree` → проект каждой сессии (группа «без проекта» не в счёт). */
export function sessionProjects(tree: unknown): Map<string, string> {
  const out = new Map<string, string>()
  for (const raw of Array.isArray(obj(tree).projects) ? (obj(tree).projects as unknown[]) : []) {
    const p = obj(raw)
    if (p.isNoProject === true || !str(p.id)) continue
    for (const sid of Array.isArray(p.sessionIds) ? p.sessionIds : []) if (typeof sid === "string") out.set(sid, str(p.id))
  }
  return out
}

/**
 * Проект папки: самая глубокая из папок проектов, внутри которой лежит `cwd`. С `lanes` — и папки
 * полос: worktree рядом с репозиторием (вне папок проекта) Hermes тоже относит к проекту.
 */
export function projectForCwd(projects: Project[], cwd: string, lanes?: Map<string, Lane[]>): Project | null {
  let best: { p: Project; len: number } | null = null
  for (const p of projects) {
    if (p.archived) continue
    const paths = [...p.folders.map((f) => f.path), ...(lanes?.get(p.id) ?? []).map((l) => l.path)]
    for (const path of paths) if (inside(cwd, path) && (!best || path.length > best.len)) best = { p, len: path.length }
  }
  return best?.p ?? null
}

/** Порядок проектов в секции: по последней активности, по имени, вручную (перетаскиванием). */
export type ProjectSort = "activity" | "name" | "manual"
export const PROJECT_SORTS: readonly ProjectSort[] = ["activity", "name", "manual"]

export interface ProjectView {
  sort: ProjectSort
  /** Ручной порядок: id проектов всех профилей (чужие и удалённые не мешают). */
  order: string[]
  /** Сессии не из самого Hermes (Telegram, cron…) — своими группами под проектами, а не в проектах. */
  splitSources?: boolean
  /** Скрытые проекты: не видны вместе со своими сессиями (и в поиске). */
  hidden?: string[]
}

const byName = (a: Project, b: Project) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })

/**
 * Дерево секции: «без проекта» первой, затем проекты. Проект сессии — из `projects.tree`, новой (её там
 * ещё нет) — по папке. Проекты — по `view`: по активности (пустые — в конце по имени), по имени или
 * вручную (новые, которых нет в сохранённом порядке, — сверху, по активности). В группе — закреплённые
 * сверху, затем по активности. При поиске пустые группы не показываются. С `splitSources` сессии
 * других источников идут не в проекты, а в группы источников после проектов (по активности).
 */
export function groupSessions<S extends GroupableSession>(
  sessions: S[],
  projects: Project[],
  assigned: Map<string, string>,
  searching: boolean,
  view: ProjectView = { sort: "activity", order: [] },
  lanes?: Map<string, Lane[]>,
): SessionGroup<S>[] {
  const live = projects.filter((p) => !p.archived)
  const hidden = new Set(view.hidden ?? [])
  const byId = new Map(live.map((p) => [p.id, p]))
  const groups = new Map<string | null, S[]>(live.map((p) => [p.id, []]))
  groups.set(null, [])
  const bySource = new Map<string, S[]>()
  for (const s of sessions) {
    const src = view.splitSources ? sourceKey(s.source) : HERMES_SOURCE
    if (src !== HERMES_SOURCE) {
      bySource.set(src, [...(bySource.get(src) ?? []), s])
      continue
    }
    const pid = assigned.get(s.id)
    const project = (pid && byId.get(pid)) || projectForCwd(live, s.cwd, lanes)
    // Сессия скрытого проекта не уходит в «Без проекта» — она скрыта вместе с ним.
    if (project && hidden.has(project.id)) continue
    groups.get(project?.id ?? null)!.push(s)
  }
  const order = (a: S, b: S) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive
  const latest = (list: S[]) => list.reduce((m, s) => Math.max(m, s.lastActive), 0)
  const byActivity = (a: SessionGroup<S>, b: SessionGroup<S>) => latest(b.sessions) - latest(a.sessions) || byName(a.project!, b.project!)
  const rank = new Map(view.order.map((id, i) => [id, i]))
  const compare =
    view.sort === "name"
      ? (a: SessionGroup<S>, b: SessionGroup<S>) => byName(a.project!, b.project!)
      : view.sort === "manual"
        ? (a: SessionGroup<S>, b: SessionGroup<S>) => (rank.get(a.project!.id) ?? -1) - (rank.get(b.project!.id) ?? -1) || byActivity(a, b)
        : byActivity
  const inProjects: SessionGroup<S>[] = live.filter((p) => !hidden.has(p.id)).map((p) => ({ project: p as Project | null, source: null, sessions: groups.get(p.id)!.sort(order) })).sort(compare)
  // «Без проекта» — первой: последние разговоры «на ходу» обычно без папки проекта.
  const result: SessionGroup<S>[] = [{ project: null, source: null, sessions: groups.get(null)!.sort(order) }, ...inProjects]
  const sources = [...bySource].map(([source, list]) => ({ project: null, source, sessions: list.sort(order) }))
  sources.sort((a, b) => latest(b.sessions) - latest(a.sessions) || sourceLabel(a.source).localeCompare(sourceLabel(b.source)))
  return [...result, ...sources].filter((g) => g.sessions.length > 0 || (!searching && g.project !== null))
}

/** Скрыть проект или вернуть его в список (`on` — скрыть). */
export function toggleHidden(list: string[], id: string, on: boolean): string[] {
  const rest = list.filter((x) => x !== id)
  return on ? [...rest, id] : rest
}

/**
 * Ручной порядок после перестановки: `shown` — проекты в том порядке, как они видны сейчас;
 * `id` встаёт перед `target` (или после, `after`). Проекты, которых сейчас нет (другой профиль),
 * остаются в сохранённом порядке после видимых.
 */
export function moveProject(saved: string[], shown: string[], id: string, target: string, after: boolean): string[] {
  if (id === target || !shown.includes(id) || !shown.includes(target)) return [...shown, ...saved.filter((x) => !shown.includes(x))]
  const rest = shown.filter((x) => x !== id)
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id)
  return [...rest, ...saved.filter((x) => !shown.includes(x))]
}

/** «Выше» / «Ниже»: сдвиг на одну позицию среди видимых; у края — без изменений. */
export function shiftProject(saved: string[], shown: string[], id: string, delta: -1 | 1): string[] {
  const i = shown.indexOf(id)
  const target = shown[i + delta]
  if (i < 0 || target === undefined) return [...shown, ...saved.filter((x) => !shown.includes(x))]
  return moveProject(saved, shown, id, target, delta > 0)
}

/** Сколько последних сессий видно в свёрнутом проекте (как в Hermes desktop). */
export const PREVIEW_COUNT = 3

/**
 * Какие сессии видны в проекте: `recent` — последние `PREVIEW_COUNT` и важные (по умолчанию),
 * `active` — только важные (закреплённые, работающие, открытые, с вопросом или новым ответом), `all` — все.
 */
export type SessionsShown = "recent" | "active" | "all"
export const SESSIONS_SHOWN: readonly SessionsShown[] = ["recent", "active", "all"]

/** Режим из настроек; прежняя настройка «Показывать все сессии» переезжает без миграции. */
export function sessionsShown(value: unknown, legacyShowAll: boolean): SessionsShown {
  return SESSIONS_SHOWN.includes(value as SessionsShown) ? (value as SessionsShown) : legacyShowAll ? "all" : "recent"
}

/** Сколько неважных сессий показывать в свёрнутом проекте. */
export function previewLimit(mode: SessionsShown): number {
  return mode === "active" ? 0 : PREVIEW_COUNT
}

/**
 * Свёрнутый список группы: закреплённые и «живые» (работают, открыты во вкладке) видны всегда,
 * из остальных — первые `limit`; порядок списка не меняется. `hidden` — сколько скрыто. Одну
 * сессию не прячем: строка «Показать ещё 1» заняла бы столько же места.
 */
export function previewSessions<S extends { id: string; pinned: boolean }>(sessions: S[], sticky: (s: S) => boolean, limit = PREVIEW_COUNT): { shown: S[]; hidden: number } {
  let rest = 0
  const shown = sessions.filter((s) => s.pinned || sticky(s) || rest++ < limit)
  const hidden = sessions.length - shown.length
  return hidden > 1 ? { shown, hidden } : { shown: sessions, hidden: 0 }
}
