/**
 * Незавершённые сессии из `projects.tree`, которых нет в списках gateway.
 *
 * Canonical gateway Hermes отдаёт локальную сессию в `session.list scope=live`, пока держит её
 * открытой, а в `scope=stored` только завершённую (`ended_at`). Сессию, которую gateway закрыл
 * по простою (`Agent cache idle-TTL evict`), но не завершил, нет ни в одном списке, пока к ней
 * не обратятся. `projects.tree` читает `state.db` целиком (без архива, детей, cron и мессенджеров),
 * из него берём строки с пустым `ended_at`: завершённые уже приходят в `stored` постранично.
 *
 * Чистые функции без `ctx`, проверяются модульными тестами.
 */

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {})

/** Строки сессий `projects.tree` (`previewSessions[]` всех проектов), без завершённых и архивных; без повторов. */
export function openTreeSessions(tree: unknown): Record<string, unknown>[] {
  const projects = obj(tree).projects
  const seen = new Set<string>()
  const out: Record<string, unknown>[] = []
  for (const p of Array.isArray(projects) ? projects : []) {
    const list = obj(p).previewSessions
    for (const r of Array.isArray(list) ? list.map(obj) : []) {
      const id = typeof r.id === "string" ? r.id : ""
      if (!id || seen.has(id) || r.ended_at != null || r.archived === true) continue
      seen.add(id)
      out.push(r)
    }
  }
  return out
}

/** Строки, подходящие под поиск (gateway ищет по названию и id так же, плюс начало первого сообщения). */
export function matchRows<T extends { id: string; title: string; preview: string }>(rows: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...rows]
  return rows.filter((r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.preview.toLowerCase().includes(q))
}
