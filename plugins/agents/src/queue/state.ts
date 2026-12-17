/**
 * Машина состояний задачи: чистые функции «задача → новая задача + записи журнала». Диспетчер
 * пишет результат в файл (`updateTaskText`), сам файл здесь не читается.
 *
 * ```
 * backlog → ready → running → review → done
 *             ▲        │ ↘ waiting (вопрос, разрешение, вход, нет модели)
 *             │        ↘ failed (попытки кончились)
 *             └── «вернуть с замечаниями», «повторить»
 * ```
 */
import { isFlowGoal, type Attempt, type AttemptOutcome, type Lang, type ReviewFixes, type Task, type TaskStatus } from "./task.ts"

/** Сколько попыток после падения агента, затем `failed`. */
export const MAX_ATTEMPTS = 3

const ALLOWED: Record<TaskStatus, TaskStatus[]> = {
  backlog: ["ready", "failed"],
  ready: ["backlog", "running", "failed"],
  running: ["waiting", "review", "ready", "failed"],
  waiting: ["running", "review", "ready", "failed"],
  review: ["done", "ready", "failed"],
  done: [],
  failed: ["ready"],
}

export const canMove = (from: TaskStatus, to: TaskStatus): boolean => from === to || ALLOWED[from].includes(to)

export class TransitionError extends Error {
  readonly from: TaskStatus
  readonly to: TaskStatus
  constructor(from: TaskStatus, to: TaskStatus) {
    super(`task transition ${from} -> ${to} is not allowed`)
    this.from = from
    this.to = to
  }
}

/** Запись журнала: текст строки собирает `journalText` на языке файла. */
export type JournalEntry =
  | { kind: "approved"; after?: string[] }
  | { kind: "unapproved" }
  | { kind: "started"; attempt: number; role: string; agent: string | null; model: string | null }
  | { kind: "agent_comment"; text: string }
  | { kind: "agent_complete"; attempt: number; summary: string }
  | { kind: "agent_failed"; attempt: number; summary: string }
  | { kind: "agent_changes"; attempt: number; summary: string }
  | { kind: "fixes_requested"; fix: string; auto: boolean }
  | { kind: "no_result"; attempt: number }
  | { kind: "planned"; attempt: number; count: number }
  | { kind: "waiting"; reason: string }
  | { kind: "resumed" }
  | { kind: "crashed"; attempt: number; retry: boolean }
  | { kind: "stopped"; attempt: number }
  | { kind: "accepted" }
  | { kind: "returned"; comment: string }
  | { kind: "rejected"; comment: string }
  | { kind: "retry" }
  | { kind: "user_comment"; text: string }
  | { kind: "goal_return" }
  | { kind: "created"; queued: boolean; idea?: boolean; goal?: boolean }
  | { kind: "discussion" }
  | { kind: "plan_requested" }
  | { kind: "result"; attempt: number }
  | { kind: "finished"; commit: string | null; merged: string | null; noCommit?: boolean }
  | { kind: "sessions"; mode: "archive" | "delete"; count: number; failed: number }

const LABELS: Record<Lang, (e: JournalEntry) => string> = {
  ru: (e) => {
    switch (e.kind) {
      case "approved":
        return e.after?.length ? `одобрена, ждёт ${e.after.join(", ")}` : "одобрена, в очереди"
      case "unapproved":
        return "одобрение снято, снова в плане"
      case "started":
        return `запущена попытка ${e.attempt} (${e.role}: ${[e.agent, e.model].filter(Boolean).join(", ") || "по умолчанию"})`
      case "agent_comment":
        return `агент: ${e.text}`
      case "agent_complete":
        return `агент: готово, попытка ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "agent_failed":
        return `агент: не получилось, попытка ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "agent_changes":
        return `проверка: нужны доработки, попытка ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "fixes_requested":
        return `${e.auto ? "доработка поставлена сама" : "отправлена на доработку"}: ${e.fix}, проверка повторится после неё`
      case "no_result":
        return `ход попытки ${e.attempt} кончился без исхода, на проверку`
      case "planned":
        return `план готов, попытка ${e.attempt}: задач ${e.count}, ждут одобрения`
      case "waiting":
        return `ждёт ответа: ${e.reason}`
      case "resumed":
        return "ответ получен, работа продолжается"
      case "crashed":
        return `попытка ${e.attempt} прервана${e.retry ? ", будет новая" : ", попытки кончились"}`
      case "stopped":
        return `попытка ${e.attempt} остановлена`
      case "accepted":
        return "принята"
      case "returned":
        return `возвращена с замечаниями${e.comment ? `: ${e.comment}` : ""}`
      case "rejected":
        return `отклонена${e.comment ? `: ${e.comment}` : ""}`
      case "retry":
        return "повтор, снова в очереди"
      case "user_comment":
        return `вы: ${e.text}`
      case "goal_return":
        return "подзадачи закрыты, цель снова у планировщика"
      case "created":
        return e.idea ? "цель записана в идеи" : e.goal ? "цель поставлена" : e.queued ? "поставлена, в очереди" : "поставлена в план"
      case "discussion":
        return "начато обсуждение цели"
      case "plan_requested":
        return "обсуждение закончено, планировщик составляет план"
      case "result":
        return `итог готов, попытка ${e.attempt}`
      case "finished":
        return [e.noCommit ? "цель закрыта без коммита" : "цель закрыта", e.commit && `коммит ${e.commit}`, e.merged && `слита в ${e.merged}`].filter(Boolean).join(", ")
      case "sessions":
        return `сессии ${e.mode === "archive" ? "в архиве" : "удалены"}: ${e.count}${e.failed ? `, не вышло: ${e.failed}` : ""}`
    }
  },
  en: (e) => {
    switch (e.kind) {
      case "approved":
        return e.after?.length ? `approved, waits for ${e.after.join(", ")}` : "approved, queued"
      case "unapproved":
        return "approval withdrawn, back to plan"
      case "started":
        return `attempt ${e.attempt} started (${e.role}: ${[e.agent, e.model].filter(Boolean).join(", ") || "default"})`
      case "agent_comment":
        return `agent: ${e.text}`
      case "agent_complete":
        return `agent: done, attempt ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "agent_failed":
        return `agent: failed, attempt ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "agent_changes":
        return `review: changes requested, attempt ${e.attempt}${e.summary ? `: ${e.summary}` : ""}`
      case "fixes_requested":
        return `${e.auto ? "fix task queued automatically" : "sent for fixes"}: ${e.fix}, the review repeats after it`
      case "no_result":
        return `attempt ${e.attempt} turn ended without an outcome, to review`
      case "planned":
        return `plan ready, attempt ${e.attempt}: ${e.count} tasks wait for approval`
      case "waiting":
        return `waiting: ${e.reason}`
      case "resumed":
        return "answered, work continues"
      case "crashed":
        return `attempt ${e.attempt} interrupted${e.retry ? ", will retry" : ", no attempts left"}`
      case "stopped":
        return `attempt ${e.attempt} stopped`
      case "accepted":
        return "accepted"
      case "returned":
        return `returned with remarks${e.comment ? `: ${e.comment}` : ""}`
      case "rejected":
        return `rejected${e.comment ? `: ${e.comment}` : ""}`
      case "retry":
        return "retry, queued again"
      case "user_comment":
        return `you: ${e.text}`
      case "goal_return":
        return "subtasks closed, goal back to the planner"
      case "created":
        return e.idea ? "goal saved to ideas" : e.goal ? "goal created" : e.queued ? "created, queued" : "created in the plan"
      case "discussion":
        return "goal discussion started"
      case "plan_requested":
        return "discussion over, the planner is making the plan"
      case "result":
        return `result ready, attempt ${e.attempt}`
      case "finished":
        return [e.noCommit ? "goal closed without a commit" : "goal closed", e.commit && `commit ${e.commit}`, e.merged && `merged into ${e.merged}`].filter(Boolean).join(", ")
      case "sessions":
        return `sessions ${e.mode === "archive" ? "archived" : "deleted"}: ${e.count}${e.failed ? `, failed: ${e.failed}` : ""}`
    }
  },
}

/** Строка журнала: `HH:MM текст` (время уже отформатировано вызывающим). */
export const journalText = (e: JournalEntry, time: string, lang: Lang = "ru"): string => `${time} ${LABELS[lang](e).replace(/\s*\r?\n\s*/g, " ")}`

export interface Step {
  task: Task
  journal: JournalEntry[]
}

function move(task: Task, to: TaskStatus, patch: Partial<Task> = {}): Task {
  if (!canMove(task.status, to)) throw new TransitionError(task.status, to)
  return { ...task, ...patch, status: to }
}

export const currentAttempt = (task: Task): Attempt | null => task.attempts[task.attempts.length - 1] ?? null

/** Идёт ли попытка `n` сейчас (события другой попытки устарели). */
export function isLive(task: Task, n: number): boolean {
  const a = currentAttempt(task)
  return !!a && a.n === n && a.outcome === null && (task.status === "running" || task.status === "waiting")
}

function endAttempt(task: Task, outcome: AttemptOutcome, at: string, summary?: string | null): Attempt[] {
  const a = currentAttempt(task)
  if (!a) return task.attempts
  return [...task.attempts.slice(0, -1), { ...a, outcome, ended: at, summary: summary ?? a.summary }]
}

/** «Запустить план» или одобрение одной задачи. `after`: незакрытые зависимости (ждёт их). */
export function approve(task: Task, after: string[] = []): Step {
  return { task: move(task, "ready"), journal: [{ kind: "approved", after }] }
}

/** Снять одобрение: задача из очереди обратно в «План» (ещё не запущена). */
export function unapprove(task: Task): Step {
  if (task.status !== "ready") throw new TransitionError(task.status, "backlog")
  return { task: move(task, "backlog"), journal: [{ kind: "unapproved" }] }
}

/** Комментарий человека в журнал, статус не меняется. */
export function comment(task: Task, text: string): Step {
  return { task, journal: [{ kind: "user_comment", text }] }
}

/** Цель: доработки после проверки сами или по кнопке (шапка цели). */
export function setReviewFixes(goal: Task, mode: ReviewFixes): Step {
  if (goal.kind !== "goal") throw new TransitionError(goal.status, goal.status)
  return { task: { ...goal, reviewFixes: mode }, journal: [] }
}

/** Роль, агент, модель задачи (панель карточки): действуют со следующей попытки. */
export function reassign(task: Task, patch: Partial<Pick<Task, "role" | "agent" | "model" | "effort">>): Step {
  return { task: { ...task, ...patch }, journal: [] }
}

/**
 * Сессия для новой попытки: прежняя, если задачу вернули с замечаниями (`resume`); после
 * падения, остановки и «повторить» из `failed` нужна новая.
 */
export const reuseSession = (task: Task): string | null => (task.status === "ready" ? task.resume : null)

export interface AttemptStart {
  agent: string | null
  model: string | null
  session: string | null
  worktree: string | null
  started: string
}

export function startAttempt(task: Task, s: AttemptStart): Step {
  const n = (currentAttempt(task)?.n ?? 0) + 1
  const attempt: Attempt = { n, ...s, ended: null, outcome: null, summary: null }
  return {
    task: move(task, "running", { attempts: [...task.attempts, attempt], waiting: null, resume: null }),
    journal: [{ kind: "started", attempt: n, role: task.role, agent: s.agent, model: s.model }],
  }
}

export type CompleteOutcome = "complete" | "failed" | "changes_requested"

/**
 * Агент сообщил исход (`task_complete` или `result.json`): на проверку. `changes_requested`:
 * вердикт проверяющего «нужны доработки», замечания в `summary`.
 */
export function complete(task: Task, at: string, summary: string, outcome: CompleteOutcome = "complete"): Step {
  const n = currentAttempt(task)?.n ?? 0
  const entry: JournalEntry =
    outcome === "failed" ? { kind: "agent_failed", attempt: n, summary } : outcome === "changes_requested" ? { kind: "agent_changes", attempt: n, summary } : { kind: "agent_complete", attempt: n, summary }
  return {
    task: move(task, "review", { attempts: endAttempt(task, outcome, at, summary || null), waiting: null }),
    journal: [entry],
  }
}

/** Задача проверки (роль `reviewer`): вердикт, доработки по замечаниям, запрет правок. */
export const isReview = (t: Pick<Task, "role" | "kind">): boolean => t.kind !== "goal" && t.role === "reviewer"

/** Сколько раз проверка уже возвращала работу (вердикт «нужны доработки»). */
export const fixRounds = (t: Task): number => t.attempts.filter((a) => a.outcome === "changes_requested").length

/**
 * «На доработку»: задача `fix` (уже создана) исправляет замечания проверки; проверка снова в
 * очереди, ждёт её и идёт в той же сессии проверяющего.
 */
export function requestFixes(review: Task, fix: string, auto = false): Step {
  if (review.status !== "review") throw new TransitionError(review.status, "ready")
  return {
    task: move(review, "ready", {
      parents: review.parents.includes(fix) ? review.parents : [...review.parents, fix],
      fixes: [...review.fixes, fix],
      resume: currentAttempt(review)?.session ?? null,
    }),
    journal: [{ kind: "fixes_requested", fix, auto }],
  }
}

/**
 * Ход кончился, исхода нет: на проверку с последним ответом агента (сказанное «готово» не исход).
 * `planned`: задач плана цели ждут одобрения («план готов»); `result`: задачи цели закрыты, и
 * это ход итога (ответ планировщика: итог цели).
 */
export function turnEnded(task: Task, at: string, lastReply: string | null, planned = 0, result = false): Step {
  const n = currentAttempt(task)?.n ?? 0
  if (task.kind === "goal" && planned === 0 && result) {
    return {
      task: move(task, "review", { attempts: endAttempt(task, "complete", at, lastReply), waiting: null }),
      journal: [{ kind: "result", attempt: n }],
    }
  }
  // Планировщик просто заканчивает ход: у цели с задачами плана это «план готов», а не сбой.
  if (task.kind === "goal" && planned > 0) {
    return {
      task: move(task, "review", { attempts: endAttempt(task, "planned", at, lastReply), waiting: null }),
      journal: [{ kind: "planned", attempt: n, count: planned }],
    }
  }
  return {
    task: move(task, "review", { attempts: endAttempt(task, "no_result", at, lastReply), waiting: null }),
    journal: [{ kind: "no_result", attempt: n }],
  }
}

export function block(task: Task, reason: string): Step {
  if (task.status === "waiting" && task.waiting === reason) return { task, journal: [] }
  return { task: move(task, "waiting", { waiting: reason }), journal: [{ kind: "waiting", reason }] }
}

export function resume(task: Task): Step {
  if (task.status !== "waiting") return { task, journal: [] }
  return { task: move(task, "running", { waiting: null }), journal: [{ kind: "resumed" }] }
}

/** Процесс агента упал или сессия потеряна: новая попытка, пока их меньше `max`, иначе `failed`. */
export function crash(task: Task, at: string, max = MAX_ATTEMPTS): Step {
  const n = currentAttempt(task)?.n ?? 0
  const retry = task.attempts.length < max
  return {
    task: move(task, retry ? "ready" : "failed", { attempts: endAttempt(task, "crashed", at), waiting: null }),
    journal: [{ kind: "crashed", attempt: n, retry }],
  }
}

/** «Остановить»: попытка прервана человеком, задача снова в очереди не встаёт (в `failed`). */
export function stop(task: Task, at: string): Step {
  const n = currentAttempt(task)?.n ?? 0
  return { task: move(task, "failed", { attempts: endAttempt(task, "stopped", at), waiting: null }), journal: [{ kind: "stopped", attempt: n }] }
}

export function accept(task: Task): Step {
  return { task: move(task, "done"), journal: [{ kind: "accepted" }] }
}

/** «Вернуть с замечаниями»: снова в очередь, следующая попытка в той же сессии (`reuseSession`). */
export function returnTask(task: Task, comment: string): Step {
  if (task.status !== "review") throw new TransitionError(task.status, "ready")
  return { task: move(task, "ready", { resume: currentAttempt(task)?.session ?? null }), journal: [{ kind: "returned", comment }] }
}

export function reject(task: Task, comment: string): Step {
  if (task.status !== "review") throw new TransitionError(task.status, "failed")
  return { task: move(task, "failed"), journal: [{ kind: "rejected", comment }] }
}

/** «Повторить» из `failed`: снова в очередь, новая сессия. */
export function retry(task: Task): Step {
  if (task.status !== "failed") throw new TransitionError(task.status, "ready")
  return { task: move(task, "ready", { resume: null }), journal: [{ kind: "retry" }] }
}

/**
 * Возврат цели планировщику (решение 10): цель на проверке, все её подзадачи закрыты (`done` или
 * `failed`), и хотя бы одна закрылась после начала последней попытки цели (иначе возврат уже был).
 * Следующая попытка идёт в той же сессии планировщика.
 */
export function goalReturnDue(goal: Task, children: Task[]): boolean {
  // Цель новой версии могла получить план прямо в обсуждении (задачи одобрены, цель в `backlog`).
  const waits = goal.status === "review" || (isFlowGoal(goal) && goal.status === "backlog")
  if (goal.kind !== "goal" || !waits || !children.length) return false
  if (children.some((c) => c.status !== "done" && c.status !== "failed")) return false
  const since = Date.parse(currentAttempt(goal)?.started ?? "")
  if (Number.isNaN(since)) return true
  return children.some((c) => {
    const end = Date.parse(currentAttempt(c)?.ended ?? "")
    return !Number.isNaN(end) && end > since
  })
}

export function returnGoal(goal: Task): Step {
  return { task: move(goal, "ready", { resume: currentAttempt(goal)?.session ?? goal.session }), journal: [{ kind: "goal_return" }] }
}

/** Сессия цели открыта (обсуждение): ключ в цель, статус не меняется. */
export function discussion(goal: Task, session: string): Step {
  return { task: { ...goal, session }, journal: [{ kind: "discussion" }] }
}

/**
 * «Составить план»: цель в очередь планировщику, ход в сессии цели (обсуждение в ней же). Цели без
 * сессии (идея): новая сессия.
 */
export function planGoal(goal: Task): Step {
  if (goal.kind !== "goal" || goal.status !== "backlog") throw new TransitionError(goal.status, "ready")
  return { task: move(goal, "ready", { resume: goal.session }), journal: [{ kind: "plan_requested" }] }
}

/** Итог цели принят: закоммичено (короткий хеш) и, если было, слито в ветку. */
export function finishGoal(goal: Task, info: { commit: string | null; merged: string | null; noCommit?: boolean }): Step {
  return { task: move(goal, "done"), journal: [{ kind: "finished", ...info }] }
}

/** Запись в журнал закрытой цели: что сделано с сессиями её задач. */
export function sessionsNote(goal: Task, mode: "archive" | "delete", count: number, failed: number): Step {
  return { task: goal, journal: [{ kind: "sessions", mode, count, failed }] }
}

/**
 * Сессии цели: задач плана (все попытки, без повторов) и, отдельно, самой цели (обсуждение, план,
 * итог). Сессия, общая с целью, относится к цели.
 */
export function goalSessions(goal: Task, all: readonly Task[]): { tasks: string[]; goal: string[] } {
  const own = new Set([goal.session, ...goal.attempts.map((a) => a.session)].filter((s): s is string => !!s))
  const tasks = new Set<string>()
  for (const t of all) if (t.parentGoal === goal.id) for (const a of t.attempts) if (a.session && !own.has(a.session)) tasks.add(a.session)
  return { tasks: [...tasks], goal: [...own] }
}
