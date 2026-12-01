/**
 * Служебные уведомления Hermes в истории сессии: конец фонового процесса, совпадение в его выводе,
 * итог субагентов, ответ задачи cron. Gateway вставляет их ходом «пользователя» (`role: user`,
 * `display_kind`: `process_complete`, `async_delegation_complete`, `internal_notification`;
 * у старых записей типа нет, узнаём по началу текста). Окно показывает их строкой, а не пузырём.
 * Чистые функции (тесты: `tests/notices.test.ts`).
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

const MACHINE_KINDS = new Set(["process_complete", "async_delegation_complete", "internal_notification"])
const FOOTER = /\s*\[INTERNAL NOTIFICATION \u2014 [^\]]*\]\s*$/
const LEGACY =
  /^(\[IMPORTANT: (Background process |\d+ background (processes|process results|subagent delegations) )|\[ASYNC DELEGATION|Cronjob Response: |\[Background process \S+ heartbeat #)/

/**
 * Служебное ли это сообщение: по типу Hermes; без типа (старые записи, очередь `session.info`,
 * где gateway типа не передаёт): по подписи `[INTERNAL NOTIFICATION …]` (после NOTIFICATION длинное тире, U+2014) в конце или начале текста.
 */
export function isMachineText(text: string, displayKind?: unknown): boolean {
  if (typeof displayKind === "string" && displayKind) return MACHINE_KINDS.has(displayKind)
  return FOOTER.test(text) || LEGACY.test(text.trimStart())
}

/** Заголовок пачки без собственных записей (записи идут следующими блоками). */
const BATCH_HEADER = /^\d+ background (processes completed\.|process results arrived while|subagent delegations completed)/
/** Сводная пачка процессов gateway: записи внутри самого блока. */
const COALESCED = /^\d+ background processes completed for this session\./

/** Записи одного служебного сообщения; пусто: показывать нечего (пульс процесса). */
export function parseMachine(raw: string): MachineEntry[] {
  const text = raw.replace(FOOTER, "").trim()
  if (/^\[Background process \S+ heartbeat #/.test(text)) return []
  if (text.startsWith("[ASYNC DELEGATION")) return [agents(text)]
  if (text.startsWith("Cronjob Response: ")) return [cron(text)]
  if (text.startsWith("[IMPORTANT: ")) {
    return text.split(/\n\n(?=\[(?:IMPORTANT: |ASYNC DELEGATION))/).flatMap((b): MachineEntry[] => {
      if (b.startsWith("[ASYNC DELEGATION")) return [agents(b)]
      if (/^\[Background process \S+ heartbeat #/.test(b)) return []
      const block = b.replace(/^\[IMPORTANT:\s*/, "").replace(/\]\s*$/, "")
      if (COALESCED.test(block)) return coalesced(block)
      if (BATCH_HEADER.test(block)) return []
      return [important(block)]
    })
  }
  return [other(text)]
}

/** `- proc_x: exit_code=0, reason=exited` + вывод: по записи на процесс (команды в этой форме нет). */
function coalesced(block: string): MachineEntry[] {
  const text = block.replace(/\n*If a result does not change the current conclusion, absorb it silently\.\s*$/, "")
  const heads = [...text.matchAll(/^- (\S+): exit_code=([^,\n]*), reason=(\S+)$/gm)]
  return heads.map((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length
    const code = m[2] === "None" ? NaN : Number(m[2])
    const exit = Number.isFinite(code) ? code : null
    const body = text.slice(m.index + m[0].length, end).trim()
    return { kind: "process", title: m[1], exit, failed: (exit !== null && exit !== 0) || /terminated|killed|timeout/.test(m[3]), body, markdown: false }
  })
}

function important(block: string): MachineEntry {
  const nl = block.indexOf("\n")
  const head = nl < 0 ? block : block.slice(0, nl)
  const rest = nl < 0 ? "" : block.slice(nl + 1)
  const command = /^Command: (.*)$/m.exec(rest)?.[1]?.trim() ?? ""
  const watch = /^Background process \S+ matched watch pattern "(.*)"\.$/.exec(head)
  if (watch) return { kind: "watch", title: command || head, pattern: watch[1], body: after(rest, "Matched output:"), markdown: false }
  const done = /^Background process \S+ (.+?) \(exit code ([^,)]+)(?:, SIGTERM)?\)\.$/.exec(head)
  if (done) {
    const code = Number(done[2])
    const exit = Number.isFinite(code) ? code : null
    return { kind: "process", title: command || head, exit, failed: (exit !== null && exit !== 0) || /terminated/.test(done[1]), body: after(rest, "Output:"), markdown: false }
  }
  return other(block)
}

/** Текст после строки-метки (`Output:`), иначе всё. */
function after(text: string, label: string): string {
  const i = text.indexOf(`\n${label}\n`)
  if (i >= 0) return text.slice(i + label.length + 2).trimEnd()
  if (text.startsWith(`${label}\n`)) return text.slice(label.length + 1).trimEnd()
  return text.trimEnd()
}

const TASK_RE = /^--- ([✓✗⚠]) TASK (\d+)\/(\d+)(?:: ([\s\S]*?))? {2}\(status=[^\n]*\) ---\r?\n/gm
const TRANSCRIPT_TAIL = /\n*Full live transcript \(complete tool\/assistant trace\): [^\n]*\s*$/

function agents(text: string): MachineEntry {
  const heads = [...text.matchAll(TASK_RE)]
  if (heads.length) {
    const parts = heads.map((m, i) => {
      const end = i + 1 < heads.length ? heads[i + 1].index : text.length
      const body = text.slice(m.index + m[0].length, end).replace(TRANSCRIPT_TAIL, "").trim()
      return `### ${m[1]} ${m[2]}/${m[3]}${m[4] ? `: ${oneLine(m[4])}` : ""}\n\n${body}`
    })
    return {
      kind: "agents",
      title: oneLine(heads[0][4] ?? ""),
      tasks: Number(heads[0][3]) || heads.length,
      failed: heads.some((m) => m[1] !== "✓"),
      body: parts.join("\n\n"),
      markdown: true,
    }
  }
  const goal = /^(?:Original goal|Task): (.*)$/m.exec(text)?.[1] ?? ""
  const result = /^--- (RESULT|ERROR) ---\r?\n/m.exec(text)
  const status = /^Status: (\S+)/m.exec(text)?.[1]
  const failed = text.startsWith("[ASYNC DELEGATION TASK FAILED") || (!!status && !/^(completed|success|done)$/.test(status)) || result?.[1] === "ERROR"
  const body = result ? text.slice(result.index + result[0].length) : /^Error: [\s\S]*/m.exec(text)?.[0] ?? ""
  return { kind: "agents", title: oneLine(goal), tasks: 1, failed, body: body.replace(TRANSCRIPT_TAIL, "").trim(), markdown: true }
}

function cron(text: string): MachineEntry {
  const name = /^Cronjob Response: (.*)$/m.exec(text)?.[1]?.trim() ?? ""
  const sep = /^-{5,}\r?\n/m.exec(text)
  let body = sep ? text.slice(sep.index + sep[0].length) : text.slice(text.indexOf("\n") + 1)
  body = body.replace(/\n*To stop or manage this job, send me a new message[^\n]*\s*$/, "").trim()
  return { kind: "cron", title: name, body, markdown: true }
}

function other(text: string): MachineEntry {
  const nl = text.indexOf("\n")
  return { kind: "other", title: oneLine(nl < 0 ? text : text.slice(0, nl)), body: nl < 0 ? "" : text.slice(nl + 1).trim(), markdown: true }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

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
