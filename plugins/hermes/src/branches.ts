/**
 * Ветки сессий (`/branch`, «Ветка в новый чат»): родитель каждой ветки и вложение веток под родителя
 * в списке — как `flattenSessionsWithBranches` Hermes desktop (`apps/desktop/src/lib/session-branch-tree.ts`).
 *
 * Связь отдаёт только `projects.tree` (`previewSessions[]`, строки `_project_tree_row`), а `session.list` — нет.
 * Ветку узнаём по `_branched_from`: `parent_session_id` есть и у продолжения после сжатия, и у `/new`
 * (`_reset_from`) — это не ветки.
 */

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {})

/** `projects.tree` → id ветки → id родителя (видимый id его разговора). */
export function branchParents(tree: unknown): Map<string, string> {
  const rows = (Array.isArray(obj(tree).projects) ? (obj(tree).projects as unknown[]) : []).flatMap((p) => {
    const list = obj(p).previewSessions
    return Array.isArray(list) ? list.map(obj) : []
  })
  // Родитель мог сжаться после ветвления: его старый id — в `_lineage_ids` нынешней строки.
  const visible = new Map<string, string>()
  for (const r of rows) {
    const id = str(r.id)
    if (!id) continue
    for (const alias of [str(r._lineage_root_id), ...(Array.isArray(r._lineage_ids) ? r._lineage_ids.map(str) : [])]) {
      if (alias && !visible.has(alias)) visible.set(alias, id)
    }
    visible.set(id, id)
  }
  const out = new Map<string, string>()
  for (const r of rows) {
    const id = str(r.id)
    const from = str(r._branched_from)
    if (!id || !from || str(r._reset_from)) continue
    const parent = visible.get(from) ?? from
    if (parent !== id) out.set(id, parent)
  }
  return out
}

export interface BranchSession {
  id: string
  pinned: boolean
  lastActive: number
}

/**
 * Ветки — сразу под родителем (ветка ветки — под своей веткой), свежие ветки выше. Корни сохраняют
 * порядок списка (закреплённые сверху), но группа «родитель + ветки» поднимается по самой свежей
 * сессии в ней: ответ в ветке поднимает и родителя. Родителя нет в списке — ветка остаётся корнем.
 */
export function nestBranches<S extends BranchSession>(sessions: S[], parentOf: Map<string, string>): S[] {
  if (sessions.length < 2 || parentOf.size === 0) return sessions
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const children = new Map<string, S[]>()
  const nested = new Set<string>()
  for (const s of sessions) {
    const p = parentOf.get(s.id)
    if (!p || p === s.id || !byId.has(p)) continue
    nested.add(s.id)
    children.set(p, [...(children.get(p) ?? []), s])
  }
  if (!nested.size) return sessions
  for (const list of children.values()) list.sort((a, b) => b.lastActive - a.lastActive)
  const memo = new Map<string, number>()
  const recency = (s: S): number => {
    const known = memo.get(s.id)
    if (known !== undefined) return known
    memo.set(s.id, s.lastActive) // защита от цикла
    const max = (children.get(s.id) ?? []).reduce((m, c) => Math.max(m, recency(c)), s.lastActive)
    memo.set(s.id, max)
    return max
  }
  const roots = sessions.map((s, index) => ({ s, index })).filter(({ s }) => !nested.has(s.id))
  roots.sort((a, b) => Number(b.s.pinned) - Number(a.s.pinned) || recency(b.s) - recency(a.s) || a.index - b.index)
  const out: S[] = []
  const seen = new Set<string>()
  const emit = (s: S) => {
    if (seen.has(s.id)) return
    seen.add(s.id)
    out.push(s)
    for (const c of children.get(s.id) ?? []) emit(c)
  }
  for (const { s } of roots) emit(s)
  // Цикл родителей (не должно быть) — ничего не теряем.
  for (const s of sessions) if (!seen.has(s.id)) out.push(s)
  return out
}

/** Отметка ветки в показанном списке: `├─` / `└─` у ветки, чей родитель показан выше; `depth` — уровень (1 — ветка корня). */
export interface BranchStem {
  last: boolean
  depth: number
}

/** Отметки для уже упорядоченного `nestBranches` и, возможно, урезанного («Показать ещё») списка. */
export function branchStems<S extends { id: string }>(shown: S[], parentOf: Map<string, string>): Map<string, BranchStem | null> {
  const ids = new Set(shown.map((s) => s.id))
  const lastChild = new Map<string, string>()
  for (const s of shown) {
    const p = parentOf.get(s.id)
    if (p && ids.has(p)) lastChild.set(p, s.id)
  }
  const depth = new Map<string, number>()
  const out = new Map<string, BranchStem | null>()
  for (const s of shown) {
    const p = parentOf.get(s.id)
    // Родитель стоит выше (порядок nestBranches), его уровень уже известен.
    const d = p && ids.has(p) ? (depth.get(p) ?? 0) + 1 : 0
    depth.set(s.id, d)
    out.set(s.id, d && p ? { last: lastChild.get(p) === s.id, depth: d } : null)
  }
  return out
}
