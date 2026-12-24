import type { SearchGroup } from "./library"

export type Result = { query: string; groups: SearchGroup[]; truncated: boolean }

/** Последний поиск: возврат из заметки «Назад» показывает те же результаты. */
export const last: { query: string; result: Result | null } = { query: "", result: null }

/** Запрос, с которым откроется экран поиска (касание тега). */
export function presetSearch(query: string) {
  last.query = query
  last.result = null
}
