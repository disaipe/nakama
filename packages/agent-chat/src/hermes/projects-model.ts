/**
 * Проекты Hermes (общие с Hermes desktop): папки проекта и раскладка сессий по проектам.
 * Чистые функции без `ctx`, проверяются модульными тестами.
 */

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

/** Рабочий каталог репозитория из `git worktree list`: основной или связанный worktree. */
export interface RepoWorktree {
  path: string
  /** Короткое имя ветки; `null`: detached HEAD. */
  branch: string | null
  main: boolean
}

/** Worktree задач канбана Hermes (`<репозиторий>/.worktrees/t_<hex>`): у Hermes одна общая полоса, её дерево не показывает. */
const KANBAN_WORKTREE = /\/\.worktrees\/t_[0-9a-f]+\/?$/

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path

/**
 * Полосы проекта и worktree без сессий (как Hermes desktop берёт их из `git worktree list`): Hermes
 * строит полосы только по папкам сессий. Репозиторий относится к проекту, если его основной каталог
 * лежит в одной из папок проекта. Связанный worktree без полосы встаёт в конец полосой с именем
 * своего каталога (id: путь, как у Hermes); основной каталог без полосы: первой полосой с именем
 * ветки. Нет связанных worktree: полосы как были.
 */
export function withWorktreeLanes(lanes: readonly Lane[], folders: readonly string[], repos: readonly (readonly RepoWorktree[])[]): Lane[] {
  const out = [...lanes]
  const has = (path: string) => out.some((l) => l.path.replace(/\/+$/, "") === path.replace(/\/+$/, ""))
  for (const list of repos) {
    const main = list.find((w) => w.main)
    if (!main || !folders.some((f) => inside(main.path, f))) continue
    const linked = list.filter((w) => !w.main && !KANBAN_WORKTREE.test(w.path) && !has(w.path))
    if (!linked.length) continue
    if (!has(main.path)) {
      const branch = main.branch ?? "main"
      out.unshift({ id: `${main.path}::branch::${branch}`, label: branch, path: main.path, main: true })
    }
    for (const w of linked) out.push({ id: w.path, label: baseName(w.path), path: w.path, main: false })
  }
  return out
}

/** Полоса сессии: самая глубокая из полос, внутри которой её папка (worktree внутри репозитория образует свою). */
export function laneFor(lanes: Lane[], cwd: string): Lane | null {
  let best: Lane | null = null
  for (const l of lanes) if (inside(cwd, l.path) && (!best || l.path.length > best.path.length)) best = l
  return best
}

/**
 * Куда перенести сессию внутри проекта: полосы по одной на папку (у основного каталога Hermes делает
 * полосу на ветку: берётся первая), `current`: полоса папки сессии. Меньше двух папок: пусто.
 */
export function laneTargets(lanes: readonly Lane[], cwd: string): (Lane & { current: boolean })[] {
  const seen = new Set<string>()
  const targets = lanes.filter((l) => !seen.has(l.path) && !!seen.add(l.path))
  if (targets.length < 2) return []
  const current = laneFor(targets, cwd)?.id
  return targets.map((l) => ({ ...l, current: l.id === current }))
}

/**
 * Сессии проекта по полосам: группировать есть смысл только при двух полосах и больше (иначе `null`).
 * Все полосы, и без видимых сессий (в каждой можно начать новую); сессии вне полос первой
 * группой без заголовка. Порядок сессий внутри полосы как в списке.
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

/** Порядок проектов в секции: по последней активности, по имени, вручную (перетаскиванием). */
export type ProjectSort = "activity" | "name" | "manual"
export const PROJECT_SORTS: readonly ProjectSort[] = ["activity", "name", "manual"]

/**
 * Ручной порядок после перестановки: `shown`: проекты в том порядке, как они видны сейчас;
 * `id` встаёт перед `target` (или после, `after`). Проекты, которых сейчас нет (другой профиль),
 * остаются в сохранённом порядке после видимых.
 */
export function moveProject(saved: string[], shown: string[], id: string, target: string, after: boolean): string[] {
  if (id === target || !shown.includes(id) || !shown.includes(target)) return [...shown, ...saved.filter((x) => !shown.includes(x))]
  const rest = shown.filter((x) => x !== id)
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id)
  return [...rest, ...saved.filter((x) => !shown.includes(x))]
}

/** «Выше» / «Ниже»: сдвиг на одну позицию среди видимых; у края без изменений. */
export function shiftProject(saved: string[], shown: string[], id: string, delta: -1 | 1): string[] {
  const i = shown.indexOf(id)
  const target = shown[i + delta]
  if (i < 0 || target === undefined) return [...shown, ...saved.filter((x) => !shown.includes(x))]
  return moveProject(saved, shown, id, target, delta > 0)
}

/** Свёрнутый список группы и режим показа: общие с другими агентами (пакет `@nakama/agent-chat`). */
export { PREVIEW_COUNT, previewLimit, previewSessions, SESSIONS_SHOWN, sessionsShown, type SessionsShown } from "../session-tree.ts"
