/**
 * Состояние сессии для точки в списке. Общая часть (ждёт ответа, работает, новый ответ, отметки
 * прочтения, подсчёт для отметки пространства) в пакете `@nakama/agent-chat/session-status.ts`;
 * здесь только своё у Hermes: подписка на сессию без вкладки и фоновая работа (`subagent.roster`).
 */

export {
  addWork,
  countWork,
  isUnread,
  MARKS_LIMIT,
  nextMarks,
  sessionStatus,
  type ReadMarks,
  type SessionStatus,
  type WorkCounts,
} from "@nakama/agent-chat/session-status.ts"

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
