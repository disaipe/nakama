/**
 * Состояние сессии для точки в списке (как в Hermes desktop): ждёт ответа, работает, новый ответ.
 * Чистые функции без `ctx`, проверяются модульными тестами. Общие для всех агентов: у Hermes к ним
 * добавляется фоновая работа (`subagent.roster`, в плагине hermes).
 *
 * «Новый ответ» считает клиент, а не агент: ни gateway Hermes, ни ACP отметку прочтения не отдают.
 * Отметка: `lastActive` сессии, который пользователь видел; сессия новее отметки и не перед глазами
 * считается непрочитанной. Сессия без отметки (первый запуск, старая) считается прочитанной.
 */

export type SessionStatus = "waiting" | "working" | "background" | "unread" | "idle"

/**
 * Главное состояние: вопрос к пользователю громче работы, ход громче субагентов и фоновых
 * процессов, оставшихся после хода, а всё это громче нового ответа.
 */
export function sessionStatus(s: { waiting: boolean; running: boolean; background?: boolean; unread: boolean }): SessionStatus {
  return s.waiting ? "waiting" : s.running ? "working" : s.background ? "background" : s.unread ? "unread" : "idle"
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

/** Сумма по профилям, подключениям и агентам. */
export const addWork = (a: WorkCounts, b: WorkCounts): WorkCounts => ({ working: a.working + b.working, waiting: a.waiting + b.waiting })
