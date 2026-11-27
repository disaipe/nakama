/**
 * Запомненные сессии: те, что пропали из обоих списков gateway, хотя не удалены и не в архиве.
 *
 * Canonical gateway Hermes отдаёт локальную сессию в `session.list scope=live`, пока держит её
 * открытой, а в `scope=stored` — только завершённую (`ended_at`). Сессию, которую gateway закрыл
 * по простою (`Agent cache idle-TTL evict`), но не завершил, нет ни в одном списке, пока к ней
 * не обратятся (Hermes desktop видит её, потому что читает `state.db` через REST). Плагин помнит
 * такие сессии сам: в списке они остаются, пока снова не придут от gateway или пока их не удалят,
 * не уберут в архив из nakama или пока открытие не ответит `not_found`.
 *
 * Чистые функции — без `ctx`, проверяются модульными тестами.
 */

export interface KeptRow {
  id: string
  title: string
  preview: string
  messages: number
  lastActive: number
  running: boolean
}

/** Сколько сессий помнить на подключение и профиль. */
export const KEPT_LIMIT = 50

/**
 * Новый список запомненных после обновления списков gateway.
 *
 * `prev` — сессии из прошлых списков gateway (без поиска), `kept` — запомненные до этого,
 * `feed` — пришедшие сейчас (`live` + первая страница `stored`). `exhausted` — сохранённые
 * пришли целиком: иначе сессия старше последней строки страницы могла просто уйти на следующую
 * страницу — такую не запоминать.
 */
export function nextKept<T extends KeptRow>(kept: readonly T[], prev: readonly T[], feed: readonly T[], storedPage: readonly T[], exhausted: boolean): T[] {
  const inFeed = new Set(feed.map((r) => r.id))
  const floor = exhausted || !storedPage.length ? -Infinity : Math.min(...storedPage.map((r) => r.lastActive))
  const out = new Map<string, T>()
  for (const r of kept) if (!inFeed.has(r.id)) out.set(r.id, r)
  for (const r of prev) {
    if (inFeed.has(r.id) || out.has(r.id)) continue
    if (r.lastActive < floor || !(r.messages > 0 || r.title)) continue
    out.set(r.id, { ...r, running: false })
  }
  return [...out.values()].sort((a, b) => b.lastActive - a.lastActive).slice(0, KEPT_LIMIT)
}

/** Запомненные, подходящие под поиск (gateway ищет по названию и id — так же). */
export function matchKept<T extends KeptRow>(kept: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...kept]
  return kept.filter((r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.preview.toLowerCase().includes(q))
}

/** Списки совпадают по составу и времени — записывать в настройки незачем. */
export function sameKept(a: readonly KeptRow[], b: readonly KeptRow[]): boolean {
  return a.length === b.length && a.every((r, i) => r.id === b[i].id && r.lastActive === b[i].lastActive && r.title === b[i].title)
}

/** Разобрать сохранённое в настройках: только строки нужной формы. */
export function parseKept<T extends KeptRow>(raw: unknown): T[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (r): r is T =>
      !!r && typeof r === "object" && typeof (r as KeptRow).id === "string" && !!(r as KeptRow).id && typeof (r as KeptRow).lastActive === "number" && typeof (r as KeptRow).title === "string",
  )
}
