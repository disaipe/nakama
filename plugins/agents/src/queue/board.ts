/**
 * Доска «Задачи» (этап 4а плана `docs/plans/agent-queue.md`, макет v1): раскладка задач по
 * колонкам, группы целей в «Плане», строка состояния карточки, кнопки по статусу и счётчики
 * изменений из текста `git diff`. Чистые функции: страница только рисует их результат.
 */
import { busyFolder, openParents } from "./schedule.ts"
import { currentAttempt, isReview } from "./state.ts"
import { isFlowGoal, taskNumber, type Task, type TaskStatus } from "./task.ts"

/** Колонки слева направо; «Готово» и «Не выполнено» делят последнюю колонку (как в макете). */
export const COLUMNS = ["plan", "queue", "running", "waiting", "review", "done"] as const
export type ColumnId = (typeof COLUMNS)[number]

export const columnOf = (s: TaskStatus): ColumnId =>
  s === "backlog" ? "plan" : s === "ready" ? "queue" : s === "running" ? "running" : s === "waiting" ? "waiting" : s === "review" ? "review" : "done"

/** Группа «Плана»: задачи одной цели (`goal: null`: задачи без цели). */
export interface PlanGroup {
  goal: Task | null
  tasks: Task[]
}

export interface Board {
  plan: PlanGroup[]
  queue: Task[]
  running: Task[]
  waiting: Task[]
  review: Task[]
  done: Task[]
  failed: Task[]
}

const byPriority = (a: Task, b: Task) => b.priority - a.priority || taskNumber(a.id) - taskNumber(b.id) || a.id.localeCompare(b.id)
const byNumber = (a: Task, b: Task) => taskNumber(a.id) - taskNumber(b.id) || a.id.localeCompare(b.id)
/** Закрытые: новые сверху (по концу последней попытки, иначе по номеру). */
const byEnded = (a: Task, b: Task) => (Date.parse(currentAttempt(b)?.ended ?? "") || 0) - (Date.parse(currentAttempt(a)?.ended ?? "") || 0) || taskNumber(b.id) - taskNumber(a.id)

/**
 * Задачи по колонкам. `goal`: показывать только эту цель и её задачи (фильтр «Все цели»).
 * Задачи плана группируются по `parent_goal`; у цели, которая сама в работе, группа всё равно в
 * «Плане» (её задачи ждут одобрения), заголовок группы: сама цель.
 */
export function layoutBoard(all: Task[], goal: string | null = null): Board {
  const tasks = goal ? all.filter((t) => t.id === goal || t.parentGoal === goal) : all
  const byId = new Map(all.map((t) => [t.id, t]))
  const board: Board = { plan: [], queue: [], running: [], waiting: [], review: [], done: [], failed: [] }
  const groups = new Map<string, PlanGroup>()
  const loose: Task[] = []
  for (const t of tasks) {
    // Одобрена, но ждёт незакрытые зависимости: в «Плане» под своей целью, а не в «Очереди».
    const status = t.status === "ready" && openParents(t, byId).length ? "backlog" : t.status
    switch (status) {
      case "backlog": {
        // Цель в «Плане» (её ещё не запускали): своя группа, даже без задач.
        if (t.kind === "goal") {
          const g = groups.get(t.id) ?? { goal: t, tasks: [] }
          g.goal = t
          groups.set(t.id, g)
        } else if (t.parentGoal) {
          const g = groups.get(t.parentGoal) ?? { goal: byId.get(t.parentGoal) ?? null, tasks: [] }
          g.tasks.push(t)
          groups.set(t.parentGoal, g)
        } else loose.push(t)
        break
      }
      case "ready":
        board.queue.push(t)
        break
      case "running":
        board.running.push(t)
        break
      case "waiting":
        board.waiting.push(t)
        break
      case "review":
        board.review.push(t)
        break
      case "done":
        board.done.push(t)
        break
      case "failed":
        board.failed.push(t)
        break
    }
  }
  const goals = [...groups.entries()].sort((a, b) => taskNumber(a[0]) - taskNumber(b[0]))
  board.plan = goals.map(([, g]) => ({ goal: g.goal, tasks: g.tasks.sort(byNumber) }))
  if (loose.length) board.plan.push({ goal: null, tasks: loose.sort(byNumber) })
  board.queue.sort(byPriority)
  board.running.sort(byNumber)
  board.waiting.sort(byNumber)
  board.review.sort(byNumber)
  board.done.sort(byEnded)
  board.failed.sort(byEnded)
  return board
}

/** Цели проекта для фильтра (новые сверху). */
export const goalsOf = (tasks: Task[]): Task[] => tasks.filter((t) => t.kind === "goal").sort((a, b) => taskNumber(b.id) - taskNumber(a.id))

/** «Запустить план (N)»: задачи цели, которые ещё ждут одобрения (сама цель в «Плане» тоже). */
export function planToRun(tasks: Task[], goal: string): Task[] {
  return tasks.filter((t) => t.status === "backlog" && t.parentGoal === goal)
}

/**
 * Строка состояния карточки: ключ i18n `tasks.state.*` и его параметры. `minutes`: сколько идёт
 * текущая попытка (для «В работе»).
 */
export type CardState =
  | { key: "running"; minutes: number }
  | { key: "waiting"; reason: string }
  | { key: "queued" }
  | { key: "after"; ids: string }
  | { key: "projectBusy"; id: string }
  | { key: "noAgent"; role: string }
  | { key: "review"; outcome: string; summary: string | null }
  | { key: "done"; ended: string | null }
  | { key: "failed"; attempts: number; summary: string | null }
  | { key: "plan" }

export function cardState(task: Task, all: Task[], now: Date, agentOf: (t: Task) => string | null): CardState {
  const a = currentAttempt(task)
  switch (task.status) {
    case "running": {
      const since = Date.parse(a?.started ?? "")
      return { key: "running", minutes: Number.isNaN(since) ? 0 : Math.max(0, Math.floor((now.getTime() - since) / 60_000)) }
    }
    case "waiting":
      return { key: "waiting", reason: task.waiting ?? "" }
    case "ready": {
      const open = openParents(task, new Map(all.map((t) => [t.id, t])))
      if (open.length) return { key: "after", ids: open.join(", ") }
      if (!agentOf(task)) return { key: "noAgent", role: task.role }
      const busy = busyFolder(all, task)
      if (busy) return { key: "projectBusy", id: busy }
      return { key: "queued" }
    }
    case "review":
      return { key: "review", outcome: a?.outcome ?? "no_result", summary: a?.summary ?? null }
    case "done":
      return { key: "done", ended: a?.ended ?? null }
    case "failed":
      return { key: "failed", attempts: task.attempts.length, summary: a?.summary ?? null }
    default:
      return task.parents.length ? { key: "after", ids: task.parents.join(", ") } : { key: "plan" }
  }
}

/** Кнопки панели карточки по статусу (макет: «В проверке» Принять / Вернуть / Отклонить). */
export type TaskAction = "approve" | "unapprove" | "accept" | "fixes" | "return" | "reject" | "retry" | "stop" | "comment"

export function actionsFor(task: Task): TaskAction[] {
  // Цель новой версии: обсуждение и план кнопками шапки цели, итог закрывает блок «Итог».
  if (isFlowGoal(task)) {
    if (task.status === "backlog" || task.status === "done") return ["comment"]
    if (task.status === "review") return ["reject", "comment"]
  }
  switch (task.status) {
    case "backlog":
      return ["approve", "comment"]
    case "ready":
      return ["unapprove", "comment"]
    case "running":
    case "waiting":
      return ["stop", "comment"]
    case "review":
      // Проверка: «На доработку» ставит задачу исполнителю по её замечаниям; при вердикте
      // «нужны доработки» это главное действие.
      if (isReview(task)) return currentAttempt(task)?.outcome === "changes_requested" ? ["fixes", "accept", "return", "reject", "comment"] : ["accept", "fixes", "return", "reject", "comment"]
      return ["accept", "return", "reject", "comment"]
    case "failed":
      return ["retry", "comment"]
    case "done":
      return ["comment"]
  }
}

/** Для действий с текстом: без замечания «Вернуть» не имеет смысла. */
export const needsText = (a: TaskAction): boolean => a === "return" || a === "comment"

/** Сколько строк добавлено и удалено по тексту `git diff` одного файла. */
export function diffStat(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) added++
    else if (line.startsWith("-")) removed++
  }
  return { added, removed }
}

/**
 * Стадия цели (путь в шапке доски): идея → обсуждение → план → работа → итог → закрыта. Выводится
 * из статуса цели и её задач, отдельного поля нет.
 */
export type GoalStage = "idea" | "discuss" | "plan" | "work" | "result" | "closed"
export const GOAL_STAGES: GoalStage[] = ["idea", "discuss", "plan", "work", "result", "closed"]

const closed = (t: Task) => t.status === "done" || t.status === "failed"

export function goalStage(goal: Task, children: Task[]): GoalStage {
  if (closed(goal)) return "closed"
  if (goal.status === "backlog") return children.length ? "plan" : goal.session || goal.attempts.length ? "discuss" : "idea"
  if (children.length && children.every(closed)) return "result"
  if (!children.length) return "plan"
  return children.some((c) => c.status !== "backlog") ? "work" : "plan"
}

/** Задачи цели. */
export const childrenOf = (all: Task[], goal: string): Task[] => all.filter((t) => t.parentGoal === goal)

/** Сколько задач цели закрыто (`done`) из всех. */
export function goalProgress(children: Task[]): { done: number; total: number } {
  return { done: children.filter((c) => c.status === "done").length, total: children.length }
}

/** Список целей слева: в работе, идеи, закрытые (новые сверху в каждой группе). */
export function goalGroups(all: Task[]): { work: Task[]; ideas: Task[]; closed: Task[] } {
  const out = { work: [] as Task[], ideas: [] as Task[], closed: [] as Task[] }
  for (const g of goalsOf(all)) {
    const st = goalStage(g, childrenOf(all, g.id))
    if (st === "idea") out.ideas.push(g)
    else if (st === "closed") out.closed.push(g)
    else out.work.push(g)
  }
  return out
}

/** Задачи без цели (поставленные отдельно, «+ Задача» вне цели). */
export const looseTasks = (all: Task[]): Task[] => all.filter((t) => t.kind !== "goal" && !t.parentGoal)

/** Цель новой версии: одна папка и итог; прежние цели показываются по-старому. */
export { isFlowGoal }

/**
 * Итог цели из ответа планировщика: текст без блока ```commit``` и сообщение коммита из него
 * (нет блока: `feat: <заголовок цели>`).
 */
export function goalResult(reply: string | null, title: string): { text: string; message: string } {
  const r = reply ?? ""
  // Блок с начала строки: упоминание «в блоке ```commit```» внутри текста блоком не считается.
  const m = /(?:^|\n)```commit[ \t]*\n([\s\S]*?)\n```/.exec(r)
  const message = m?.[1].trim() || `feat: ${title}`
  return { text: (m ? r.replace(m[0], "") : r).trim(), message }
}
