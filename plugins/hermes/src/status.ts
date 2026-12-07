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

/** Фоновая работа после хода (`subagent.roster`): разбор в общем пакете. */
export { parseRoster, sameRoster, type LiveWork } from "@nakama/agent-chat/hermes/live-info.ts"
