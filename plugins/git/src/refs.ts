/**
 * Метки у коммитов истории: ветки, удалённые ветки, теги, worktree, HEAD — чистая логика
 * без React и ctx (тесты в Node). Типы повторяют `GitRef`/`GitWorktree` структурно.
 */

export interface RefLike {
  short: string
  kind: "branch" | "remote" | "tag"
  oid: string
  annotated: boolean
  message: string | null
}

export interface WorktreeLike {
  path: string
  head: string | null
}

export type Badge =
  /** Локальная ветка; `remotes` — удалённые репозитории, где ветка с тем же именем на том же коммите. */
  | { kind: "branch"; name: string; remotes: string[]; current: boolean }
  | { kind: "remote"; name: string }
  | { kind: "tag"; name: string; annotated: boolean; message: string | null }
  /** Другой рабочий каталог репозитория, у которого HEAD на этом коммите. */
  | { kind: "worktree"; name: string; path: string }
  /** HEAD открытого рабочего каталога без ветки (detached). */
  | { kind: "head" }

const baseName = (path: string) => path.slice(path.replace(/\/+$/, "").lastIndexOf("/") + 1) || path

/** Удалённая ветка `origin/feature/x` → [`origin`, `feature/x`]. */
function splitRemote(short: string): [string, string] {
  const i = short.indexOf("/")
  return i === -1 ? [short, ""] : [short.slice(0, i), short.slice(i + 1)]
}

export interface BadgeContext {
  /** Открытый рабочий каталог: его ветка и HEAD. */
  current: { path: string; branch: string | null; head: string | null }
  worktrees: readonly WorktreeLike[]
}

/**
 * Метки по коммитам. Локальная ветка и удалённая с тем же именем на одном коммите —
 * одна метка (`main` + облачко `origin`). Порядок: текущая ветка, HEAD, ветки,
 * удалённые, теги, другие worktree.
 */
export function badgesByCommit(refs: readonly RefLike[], ctx: BadgeContext): Map<string, Badge[]> {
  const byOid = new Map<string, RefLike[]>()
  for (const r of refs) {
    const list = byOid.get(r.oid)
    if (list) list.push(r)
    else byOid.set(r.oid, [r])
  }
  const out = new Map<string, Badge[]>()
  const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })

  for (const [oid, list] of byOid) {
    const remotes = list.filter((r) => r.kind === "remote")
    const merged = new Set<string>()
    const branches = list
      .filter((r) => r.kind === "branch")
      .sort((a, b) => cmp(a.short, b.short))
      .map((b): Badge => {
        const same = remotes.filter((r) => splitRemote(r.short)[1] === b.short)
        same.forEach((r) => merged.add(r.short))
        return {
          kind: "branch",
          name: b.short,
          remotes: same.map((r) => splitRemote(r.short)[0]).sort(cmp),
          current: b.short === ctx.current.branch,
        }
      })
    // Текущая ветка — первой.
    branches.sort((a, b) => Number(b.kind === "branch" && b.current) - Number(a.kind === "branch" && a.current))
    const rest: Badge[] = remotes
      .filter((r) => !merged.has(r.short))
      .sort((a, b) => cmp(a.short, b.short))
      .map((r) => ({ kind: "remote", name: r.short }))
    const tags: Badge[] = list
      .filter((r) => r.kind === "tag")
      .sort((a, b) => cmp(a.short, b.short))
      .map((t) => ({ kind: "tag", name: t.short, annotated: t.annotated, message: t.message }))
    out.set(oid, [...branches, ...rest, ...tags])
  }

  const add = (oid: string, badge: Badge, first = false) => {
    const list = out.get(oid) ?? []
    if (first) {
      // После текущей ветки (если она тут есть), но раньше остальных.
      const i = list.findIndex((b) => !(b.kind === "branch" && b.current))
      list.splice(i === -1 ? list.length : i, 0, badge)
    } else list.push(badge)
    out.set(oid, list)
  }
  if (ctx.current.head && !ctx.current.branch) add(ctx.current.head, { kind: "head" }, true)
  // Открытый рабочий каталог не помечаем: его HEAD — кольцо в графе.
  for (const wt of ctx.worktrees) {
    if (!wt.head || wt.path === ctx.current.path) continue
    add(wt.head, { kind: "worktree", name: baseName(wt.path), path: wt.path })
  }
  return out
}

/** Выбранные ветки, которые ещё есть: удалённые с тех пор отбрасываются. Порядок — как в списке ссылок. */
export function existingBranches(selected: readonly string[], refs: readonly { name: string; kind: RefLike["kind"] }[]): string[] {
  const want = new Set(selected)
  return refs.filter((r) => r.kind !== "tag" && want.has(r.name)).map((r) => r.name)
}
