/**
 * Строки ленты чата для виртуального списка: сообщение или группа подряд идущих уведомлений
 * (`groupRuns`). Ключ строки: id сообщения (у группы первого уведомления): по нему список
 * помнит измеренную высоту, когда сверху догружаются ранние сообщения.
 */
import type { MachineRun } from "./notices.ts"

export type Row<T> = T | MachineRun<T>

const isRun = <T>(x: Row<T>): x is MachineRun<T> => typeof x === "object" && x !== null && "entries" in x && "first" in x

export const rowKey = <T extends { id: string }>(row: Row<T>): string => (isRun(row) ? row.first.id : row.id)

/** Номер строки с сообщением `itemId` (уведомление внутри группы: номер группы); нет: `-1`. */
export function rowIndexOf<T extends { id: string }>(rows: readonly Row<T>[], itemId: string): number {
  return rows.findIndex((row) => (isRun(row) ? row.first.id === itemId || row.entries.some((e) => e.key.startsWith(`${itemId}:`)) : row.id === itemId))
}

/**
 * Где окажется якорь после того, как сверху добавились строки: прокрутка, при которой строка
 * `key` стоит на том же месте экрана (`delta`: её верх минус прокрутка до добавления).
 * `starts`: верх каждой строки в новом списке. Строки нет: `null`.
 */
export function anchoredOffset(keys: readonly string[], starts: readonly number[], anchor: { key: string; delta: number }): number | null {
  const i = keys.indexOf(anchor.key)
  return i < 0 ? null : Math.max(0, starts[i]! - anchor.delta)
}

/**
 * Расчётная высота строки до измерения, px (с отступом между строками). Чем ближе к настоящей,
 * тем меньше двигается лента, когда строка, входящая в экран, измеряется. Свёрнутые карточки
 * (инструмент, уведомление): одна строка; текст по числу строк при ~90 знаках в строке.
 */
export function estimateRow(row: Row<{ id: string; kind: string; text?: string }>): number {
  const CARD = 41
  if (isRun(row)) return CARD
  if (row.kind === "tool" || row.kind === "notice" || row.kind === "machine") return CARD
  const lines = (row.text ?? "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 90)), 0)
  return Math.min(4000, 36 + lines * 22)
}
