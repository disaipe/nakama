/**
 * События агента: строки `T*.events.jsonl` (пишет только MCP-сервер `nakama-tasks`) и файл
 * второго уровня `.nakama/task/result.json`. Диспетчер применяет их к задаче; событие попытки,
 * которая уже не идёт, устарело и не применяется (но строка считается прочитанной).
 *
 * Строка события (одна JSON-запись, `\n` в конце):
 * `{"v":1,"ts":"…","task":"T17","attempt":2,"type":"complete","summary":"…","changed_files":[…],"checks_run":[…]}`
 * Виды: `comment {text}`, `complete {summary, changed_files, checks_run}`, `block {reason, kind}`,
 * `create {id, title, body, role, parents, acceptance, checks}`, `link {parent, child}`.
 */
import { block, complete, isLive, isReview, type JournalEntry } from "./state.ts"
import { isFlowGoal, type NewTaskSpec, type Task } from "./task.ts"

export type BlockKind = "question" | "permission" | "login" | "other"

export type QueueEvent =
  | { type: "comment"; attempt: number; task?: string; ts?: string; text: string }
  | { type: "complete"; attempt: number; task?: string; ts?: string; summary: string; changedFiles: string[]; checksRun: string[]; failed?: boolean; changesRequested?: boolean }
  | { type: "block"; attempt: number; task?: string; ts?: string; reason: string; kind: BlockKind }
  | { type: "create"; attempt: number; task?: string; ts?: string; id: string; spec: NewTaskSpec }
  | { type: "link"; attempt: number; task?: string; ts?: string; parent: string; child: string }

const s = (v: unknown): string => (typeof v === "string" ? v : "")
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
const KINDS: BlockKind[] = ["question", "permission", "login", "other"]

/** Одна строка журнала событий; не событие (битая строка, другая версия, неизвестный вид): `null`. */
export function parseEvent(line: string): QueueEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.v !== undefined && o.v !== 1) return null
  if (typeof o.attempt !== "number" || !Number.isInteger(o.attempt)) return null
  const base = { attempt: o.attempt, ...(typeof o.task === "string" ? { task: o.task } : {}), ...(typeof o.ts === "string" ? { ts: o.ts } : {}) }
  switch (o.type) {
    case "comment":
      return s(o.text).trim() ? { ...base, type: "comment", text: s(o.text) } : null
    case "complete":
      return { ...base, type: "complete", summary: s(o.summary), changedFiles: list(o.changed_files), checksRun: list(o.checks_run), ...(o.verdict === "changes_requested" ? { changesRequested: true } : {}) }
    case "block":
      return { ...base, type: "block", reason: s(o.reason), kind: KINDS.includes(o.kind as BlockKind) ? (o.kind as BlockKind) : "other" }
    case "create": {
      const spec = createSpec(o)
      return spec ? { ...base, type: "create", id: s(o.id), spec } : null
    }
    case "link":
      return s(o.parent) && s(o.child) ? { ...base, type: "link", parent: s(o.parent), child: s(o.child) } : null
    default:
      return null
  }
}

/** Задача плана из события `create` или из `tasks` в `result.json`; без id, заголовка или критериев: `null`. */
function createSpec(o: Record<string, unknown>): NewTaskSpec | null {
  const acceptance = list(o.acceptance)
  if (!s(o.id) || !s(o.title).trim() || !acceptance.length) return null
  return { title: s(o.title), body: s(o.body), role: s(o.role) || "coder", parents: list(o.parents), acceptance, checks: list(o.checks) }
}

export interface Applied {
  task: Task
  journal: JournalEntry[]
  /** Задачи и связи от планировщика: файлы создаёт диспетчер. */
  creates: { id: string; spec: NewTaskSpec }[]
  links: { parent: string; child: string }[]
  /** Список изменённых файлов из исхода агента (для карточки). */
  changedFiles: string[] | null
}

/**
 * Применить новые строки журнала событий (после `task.eventsApplied`). Незаконченная последняя
 * строка (запись идёт) не читается до следующего раза. `alias`: номер попытки, с которым пишет
 * сервер сессии, продолженной следующей попыткой («вернуть с замечаниями»): аргументы сервера
 * заданы при создании сессии, его события считаются событиями текущей попытки.
 */
export function applyEvents(task: Task, text: string, at: string, alias?: number): Applied {
  const lines = text.split("\n")
  const full = lines.length - 1 // последний кусок без `\n`: запись не закончена
  const out: Applied = { task, journal: [], creates: [], links: [], changedFiles: null }
  for (let i = task.eventsApplied; i < full; i++) {
    const line = lines[i].replace(/\r$/, "")
    if (!line.trim()) continue
    const e = parseEvent(line)
    if (!e || (e.task && e.task !== task.id)) continue
    applyOne(out, aliased(out.task, e, alias), at)
  }
  out.task = { ...out.task, eventsApplied: Math.max(task.eventsApplied, full) }
  return out
}

/** Событие попытки `alias` как событие текущей попытки. */
function aliased(task: Task, e: QueueEvent, alias: number | undefined): QueueEvent {
  const n = task.attempts[task.attempts.length - 1]?.n
  return alias !== undefined && n !== undefined && e.attempt === alias ? { ...e, attempt: n } : e
}

function applyOne(out: Applied, e: QueueEvent, at: string) {
  // Сессия цели живёт весь путь цели (обсуждение, итог, доработки в чате): её задачи плана и
  // комментарии принимаются и между попытками.
  const anytime = isFlowGoal(out.task) && (e.type === "create" || e.type === "link" || e.type === "comment")
  // Устаревшая попытка (её уже завершили, повторили или вернули): не применяется.
  if (!anytime && !isLive(out.task, e.attempt)) return
  switch (e.type) {
    case "comment":
      out.journal.push({ kind: "agent_comment", text: e.text })
      return
    case "complete": {
      // Вердикт «нужны доработки» значим только у проверки; у других задач это обычный исход.
      const changes = e.changesRequested && isReview(out.task)
      const step = complete(out.task, at, e.summary, e.failed ? "failed" : changes ? "changes_requested" : "complete")
      out.task = step.task
      out.journal.push(...step.journal)
      out.changedFiles = e.changedFiles
      return
    }
    case "block": {
      const step = block(out.task, e.reason || e.kind)
      out.task = step.task
      out.journal.push(...step.journal)
      return
    }
    case "create":
      out.creates.push({ id: e.id, spec: e.spec })
      return
    case "link":
      out.links.push({ parent: e.parent, child: e.child })
      return
  }
}

/**
 * `result.json` второго уровня (агент без MCP) в событие. Чужая задача или попытка, битый файл:
 * `null`. `needs_input`/`blocked`: ожидание; `failed`: исход с неудачей (на проверку человеку);
 * `changes_requested`: вердикт проверяющего «нужны доработки».
 */
export function resultEvent(json: string, task: Task): QueueEvent | null {
  let o: Record<string, unknown>
  try {
    const raw = JSON.parse(json) as unknown
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    o = raw as Record<string, unknown>
  } catch {
    return null
  }
  if (o.id !== undefined && o.id !== task.id) return null
  if (typeof o.attempt !== "number") return null
  const base = { attempt: o.attempt, task: task.id }
  const questions = list(o.open_questions)
  switch (o.status) {
    case "done":
    case "failed":
    case "changes_requested":
      return {
        ...base,
        type: "complete",
        summary: s(o.summary),
        changedFiles: list(o.changed_files),
        checksRun: list(o.checks_run),
        failed: o.status === "failed",
        ...(o.status === "changes_requested" ? { changesRequested: true } : {}),
      }
    case "blocked":
    case "needs_input":
      return { ...base, type: "block", reason: [s(o.summary), ...questions].filter((x) => x.trim()).join("; "), kind: o.status === "needs_input" ? "question" : "other" }
    default:
      return null
  }
}

/**
 * Все события `result.json`: задачи плана из `tasks` (планировщик без MCP) и исход. У цели с
 * задачами плана исход не применяется: её ход кончится «план готов».
 */
export function resultEvents(json: string, task: Task): QueueEvent[] {
  let o: Record<string, unknown>
  try {
    const raw = JSON.parse(json) as unknown
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return []
    o = raw as Record<string, unknown>
  } catch {
    return []
  }
  if (o.id !== undefined && o.id !== task.id) return []
  if (typeof o.attempt !== "number") return []
  const creates: QueueEvent[] = []
  if (task.kind === "goal" && Array.isArray(o.tasks)) {
    for (const x of o.tasks) {
      if (!x || typeof x !== "object" || Array.isArray(x)) continue
      const spec = createSpec(x as Record<string, unknown>)
      if (spec) creates.push({ attempt: o.attempt, task: task.id, type: "create", id: s((x as Record<string, unknown>).id), spec })
    }
  }
  if (creates.length) return creates
  const e = resultEvent(json, task)
  return e ? [e] : []
}

/** Применить одно событие (`result.json`) так же, как строки журнала событий. */
export function applyEvent(task: Task, e: QueueEvent | QueueEvent[], at: string, alias?: number): Applied {
  const out: Applied = { task, journal: [], creates: [], links: [], changedFiles: null }
  for (const x of Array.isArray(e) ? e : [e]) applyOne(out, aliased(out.task, x, alias), at)
  return out
}
