/**
 * Откат и ветка с выбранного сообщения: сообщение окна → строка снимка Hermes (`session.resume`).
 * Чистые функции (тесты: `tests/message-actions.test.ts`).
 *
 * У сообщения из истории id: `r<row_id>`, это и есть номер строки Hermes. У только что пришедшего
 * номера нет: его ход ищется по порядку с конца среди ходов человека, с проверкой текста.
 */
import type { Item } from "@nakama/agent-chat/chat-model.ts"
import { isUserTurn, retryText, userDisplayText, type SnapshotRow } from "./slash.ts"

/** Номер строки Hermes из id сообщения окна (`r123` → 123). */
export function rowIdOf(itemId: string): number | null {
  const m = /^r(\d+)$/.exec(itemId)
  return m ? Number(m[1]) : null
}

/** Ход человека, который уже принят (не ждёт очереди и не провалился). */
const sentUser = (it: Item) => it.kind === "user" && !it.queued && !it.failed

/** Какой по счёту с конца ход человека сообщение `index` (1: последний); `null`: не ход человека. */
export function userOrdinal(items: readonly Item[], index: number): number | null {
  if (!items[index] || !sentUser(items[index])) return null
  let n = 0
  for (let i = index; i < items.length; i++) if (sentUser(items[i])) n++
  return n
}

/** Ход человека, на который отвечает сообщение `index` (ближайший выше); `-1`: нет. */
export function questionOf(items: readonly Item[], index: number): number {
  for (let i = index - 1; i >= 0; i--) if (sentUser(items[i])) return i
  return -1
}

/** Следующий ход человека после сообщения `index`; `-1`: нет. */
export function nextQuestion(items: readonly Item[], index: number): number {
  for (let i = index + 1; i < items.length; i++) if (sentUser(items[i])) return i
  return -1
}

const shownText = (row: SnapshotRow) => userDisplayText(retryText(row.content) ?? "").trim()

/** Строка снимка для хода человека `items[index]`; `null`: не нашлась (история изменилась, не сохранено). */
export function findUserRow(rows: readonly SnapshotRow[], items: readonly Item[], index: number): SnapshotRow | null {
  const item = items[index]
  const ordinal = userOrdinal(items, index)
  if (!item || item.kind !== "user" || ordinal == null) return null
  const turns = rows.filter(isUserTurn)
  const rowId = rowIdOf(item.id)
  if (rowId != null) return turns.find((r) => r.row_id === rowId) ?? null
  const row = turns[turns.length - ordinal]
  if (!row) return null
  // Текст сверяется, если он есть с обеих сторон (у картинок текста может не быть).
  const a = shownText(row)
  const b = item.text.trim()
  return !a || !b || a === b ? row : null
}

/**
 * Граница ветки от ответа `items[index]`: номер последней строки, которая войдёт в копию;
 * `null`: копировать весь разговор (после ответа ходов человека нет); `undefined`: граница не нашлась.
 * Ответ из истории: по своему номеру; только что пришедший: конец его хода (строка перед следующим вопросом).
 */
export function branchThrough(rows: readonly SnapshotRow[], items: readonly Item[], index: number): number | null | undefined {
  const own = items[index] ? rowIdOf(items[index].id) : null
  if (own != null) return rows.some((r) => r.row_id === own) ? own : undefined
  const next = nextQuestion(items, index)
  if (next < 0) return null
  const target = findUserRow(rows, items, next)
  if (!target) return undefined
  const at = rows.indexOf(target)
  for (let i = at - 1; i >= 0; i--) if (Number.isSafeInteger(rows[i].row_id)) return rows[i].row_id as number
  return undefined
}

/** Последний ответ агента в каждом ходе (у него кнопки «Ветка отсюда», «Ответить заново»). */
export function turnAnswers(items: readonly Item[]): Set<string> {
  const out = new Set<string>()
  let last: string | null = null
  // Ответ на служебное уведомление (конец процесса) не ответ на вопрос человека: без действий.
  let machine = false
  for (const it of items) {
    if (it.kind === "assistant") last = it.streaming || machine ? null : it.id
    else if (it.kind === "user" || it.kind === "machine") {
      if (last) out.add(last)
      last = null
      machine = it.kind === "machine"
    }
  }
  if (last) out.add(last)
  return out
}
