/**
 * Строки ленты чата для виртуального списка: сообщение, группа подряд идущих уведомлений
 * (`groupRuns`) или свёрнутый ход работы (`foldSteps`). Ключ строки: id сообщения (у группы
 * первого сообщения): по нему список помнит измеренную высоту, когда сверху догружаются ранние.
 */
import type { MachineRun } from "./machine.ts"

/** Подряд идущие промежуточные реплики хода одной строкой «Ход работы». */
export interface StepsRun<T> {
  steps: T[]
  first: T
}

export type Row<T> = T | MachineRun<T> | StepsRun<T>

const isRun = <T>(x: Row<T>): x is MachineRun<T> => typeof x === "object" && x !== null && "entries" in x && "first" in x
export const isSteps = <T>(x: Row<T>): x is StepsRun<T> => typeof x === "object" && x !== null && "steps" in x && "first" in x

export const rowKey = <T extends { id: string }>(row: Row<T>): string => (isRun(row) || isSteps(row) ? row.first.id : row.id)

/** Номер строки с сообщением `itemId` (сообщение внутри группы: номер группы); нет: `-1`. */
export function rowIndexOf<T extends { id: string }>(rows: readonly Row<T>[], itemId: string): number {
  return rows.findIndex((row) =>
    isRun(row)
      ? row.first.id === itemId || row.entries.some((e) => e.key.startsWith(`${itemId}:`))
      : isSteps(row)
        ? row.steps.some((s) => s.id === itemId)
        : row.id === itemId,
  )
}

/**
 * Сворачивает подряд идущие строки-сообщения из `steps` (промежуточные реплики, `interimSteps`)
 * в одну строку `StepsRun`. Остальные строки как есть; другое сообщение между репликами
 * начинает новую строку.
 */
export function foldSteps<T extends { id: string }>(rows: readonly Row<T>[], steps: ReadonlySet<string>): Row<T>[] {
  if (!steps.size) return rows as Row<T>[]
  const out: Row<T>[] = []
  let run: StepsRun<T> | null = null
  for (const row of rows) {
    if (isRun(row) || isSteps(row) || !steps.has(row.id)) {
      run = null
      out.push(row)
    } else if (run) run.steps.push(row)
    else {
      run = { steps: [row], first: row }
      out.push(run)
    }
  }
  return out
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
 * (инструмент, уведомление, ход работы): одна строка; текст по числу строк при ~90 знаках в строке.
 */
export function estimateRow(row: Row<{ id: string; kind: string; text?: string }>): number {
  const CARD = 41
  if (isRun(row) || isSteps(row)) return CARD
  if (row.kind === "tool" || row.kind === "notice" || row.kind === "machine") return CARD
  const lines = (row.text ?? "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 90)), 0)
  return Math.min(4000, 36 + lines * 22)
}
