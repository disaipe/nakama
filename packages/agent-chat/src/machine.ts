/**
 * Служебные уведомления агента в ленте (конец фонового процесса, совпадение в его выводе, итог
 * субагентов, ответ задачи по расписанию): записи и группы подряд идущих. Разбор текста своего
 * агента делает драйвер (Hermes: `notices.ts` плагина). Чистые функции.
 */

export type NoticeKind = "process" | "watch" | "agents" | "cron" | "other"

export interface MachineEntry {
  kind: NoticeKind
  /** Команда процесса, цель субагента, имя задачи cron, первая строка прочего. */
  title: string
  /** Код выхода процесса (`null`: неизвестен). */
  exit?: number | null
  /** Строка совпадения у `watch`. */
  pattern?: string
  /** Число задач у субагентов. */
  tasks?: number
  failed?: boolean
  /** Вывод процесса (как есть) или отчёт (Markdown). */
  body: string
  markdown: boolean
}

/** Записи подряд идущих уведомлений; `time`: время сообщения. */
export interface MachineRun<T> {
  entries: { entry: MachineEntry; time?: number; key: string }[]
  first: T
}

/**
 * Подряд идущие уведомления (без других сообщений между ними) образуют одну группу.
 * `machine(item)` даёт записи и время уведомления или `null` для прочих сообщений.
 */
export function groupRuns<T extends { id: string }>(
  items: readonly T[],
  machine: (item: T) => { entries: MachineEntry[]; time?: number } | null,
): (T | MachineRun<T>)[] {
  const out: (T | MachineRun<T>)[] = []
  let run: MachineRun<T> | null = null
  for (const it of items) {
    const m = machine(it)
    if (!m) {
      run = null
      out.push(it)
      continue
    }
    if (!m.entries.length) continue
    const entries = m.entries.map((entry, i) => ({ entry, time: m.time, key: `${it.id}:${i}` }))
    if (run) run.entries.push(...entries)
    else {
      run = { entries, first: it }
      out.push(run)
    }
  }
  return out
}

export const isRun = <T>(x: T | MachineRun<T>): x is MachineRun<T> => typeof x === "object" && x !== null && "entries" in x && "first" in x

/** Сводка группы: число записей каждого вида и число неудачных. */
export function runSummary(entries: readonly { entry: MachineEntry }[]): { counts: Partial<Record<NoticeKind, number>>; failed: number } {
  const counts: Partial<Record<NoticeKind, number>> = {}
  let failed = 0
  for (const { entry } of entries) {
    counts[entry.kind] = (counts[entry.kind] ?? 0) + 1
    if (entry.failed) failed++
  }
  return { counts, failed }
}
