/**
 * Состояние сессии для точки в списке (как в Hermes desktop): ждёт ответа, работает, новый ответ.
 * Чистые функции без `ctx`, проверяются модульными тестами.
 *
 * «Новый ответ» считается здесь, а не в Hermes: gateway окна (`session.list`) отметку прочтения не
 * отдаёт. Отметка: `lastActive` сессии, который пользователь видел; сессия новее отметки и не
 * перед глазами считается непрочитанной. Сессия без отметки (первый запуск, старая) считается прочитанной.
 */

export type SessionStatus = "waiting" | "working" | "background" | "unread" | "idle"

/**
 * Главное состояние: вопрос к пользователю громче работы, ход громче субагентов и фоновых
 * процессов, оставшихся после хода (`subagent.roster`), а всё это громче нового ответа.
 */
export function sessionStatus(s: { waiting: boolean; running: boolean; background?: boolean; unread: boolean }): SessionStatus {
  return s.waiting ? "waiting" : s.running ? "working" : s.background ? "background" : s.unread ? "unread" : "idle"
}

/**
 * Держать ли подписку на сессию без вкладки. Вопросы агента (`clarify.request`, `approval.request`)
 * gateway шлёт событием только подписчикам сессии: отписаться от работающей значит пропустить вопрос
 * (в списке осталась бы крутилка вместо «ждёт ответа»). Отписываться, когда работа кончилась.
 */
export function keepSubscribed(s: { loading: boolean; running: boolean; waiting: boolean; background: boolean }) {
  return s.loading || s.running || s.waiting || s.background
}

/** Работа после хода: субагенты и фоновые процессы сессии. */
export interface LiveWork {
  subagents: number
  background: number
}

/** Ответ `subagent.roster` → id сессии → счётчики (пустые записи не в счёт). */
export function parseRoster(raw: unknown): Map<string, LiveWork> {
  const out = new Map<string, LiveWork>()
  const list = raw && typeof raw === "object" ? (raw as { sessions?: unknown }).sessions : null
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || typeof r !== "object") continue
    const { session_id: id, subagents, background } = r as Record<string, unknown>
    const w = { subagents: typeof subagents === "number" ? subagents : 0, background: typeof background === "number" ? background : 0 }
    if (typeof id === "string" && id && (w.subagents > 0 || w.background > 0)) out.set(id, w)
  }
  return out
}

/** Те же счётчики: чтобы не перерисовывать список на каждом опросе. */
export function sameRoster(a: Map<string, LiveWork>, b: Map<string, LiveWork>) {
  if (a.size !== b.size) return false
  for (const [id, w] of a) {
    const o = b.get(id)
    if (!o || o.subagents !== w.subagents || o.background !== w.background) return false
  }
  return true
}

export type ReadMarks = Record<string, number>

export const isUnread = (marks: ReadMarks, id: string, lastActive: number) => marks[id] !== undefined && lastActive > marks[id]

/** Сколько отметок хранить: старые сессии, ушедшие из списка, забываются (станут «прочитанными»). */
export const MARKS_LIMIT = 500

/**
 * Отметки после обновления списка: новые сессии прочитаны, видимую сейчас (`seen`) прочитать.
 * `null`: ничего не изменилось (не писать настройки).
 */
export function nextMarks(marks: ReadMarks, rows: { id: string; lastActive: number }[], seen: (id: string) => boolean): ReadMarks | null {
  let next: ReadMarks | null = null
  for (const r of rows) {
    const m = marks[r.id]
    if (m === undefined || (r.lastActive > m && seen(r.id))) (next ??= { ...marks })[r.id] = r.lastActive
  }
  const all = next ?? marks
  const ids = Object.keys(all)
  if (ids.length <= MARKS_LIMIT) return next
  // Сверх предела: оставить сессии из списка и самые свежие из остальных.
  const listed = new Set(rows.map((r) => r.id))
  const keep = ids.sort((a, b) => Number(listed.has(b)) - Number(listed.has(a)) || all[b] - all[a]).slice(0, MARKS_LIMIT)
  return Object.fromEntries(keep.map((id) => [id, all[id]]))
}

/** Сколько сессий в работе (ход, субагенты, фоновые процессы) и ждут ответа пользователя. */
export interface WorkCounts {
  working: number
  waiting: number
}

/** Подсчёт по состояниям сессий; новый ответ и покой не в счёт. */
export function countWork(statuses: Iterable<SessionStatus>): WorkCounts {
  const c = { working: 0, waiting: 0 }
  for (const s of statuses) {
    if (s === "waiting") c.waiting++
    else if (s === "working" || s === "background") c.working++
  }
  return c
}

/** Сумма по профилям и подключениям. */
export const addWork = (a: WorkCounts, b: WorkCounts): WorkCounts => ({ working: a.working + b.working, waiting: a.waiting + b.waiting })
