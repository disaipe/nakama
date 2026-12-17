/**
 * Выбор следующих задач: `ready` с закрытыми зависимостями, по приоритету, в пределах лимитов
 * мест (всего и на агента). Место держит задача в `running` и `waiting` (сессия агента занята).
 */
import { isFlowGoal, taskNumber, type Task } from "./task.ts"

export interface Limits {
  /** Мест в очереди всего. */
  total: number
  /** Мест на одного агента. */
  perAgent: number
  paused?: boolean
}

/** Зависимости, которые ещё не `done` (нет такой задачи: тоже не закрыта). */
export function openParents(task: Task, byId: Map<string, Task>): string[] {
  return task.parents.filter((p) => byId.get(p)?.status !== "done")
}

/**
 * Общая папка задачи: задачи с одной папкой идут по одной. Задача цели (`commits` задан): папка
 * цели; задача с `workspace: project`: папка проекта; свой worktree на попытку: `null` (ни с кем
 * не делит). Планировщик (сама цель) папку не занимает: он работает, когда задачи цели стоят.
 */
export function folderOf(t: Task, byId: Map<string, Task>): string | null {
  if (t.kind === "goal") return null
  const g = t.parentGoal ? byId.get(t.parentGoal) : undefined
  if (g && isFlowGoal(g)) return g.workspace === "project" ? "project" : g.dir ? `dir:${g.dir}` : `goal:${g.id}`
  return t.workspace === "project" ? "project" : null
}

/**
 * Занимает ли задача свою папку: идёт или ждёт ответа. Задача цели новой версии держит папку цели
 * и на проверке: её изменения ещё не приняты (и не закоммичены), следующая задача иначе получила
 * бы их в свой diff и свой коммит.
 */
function occupies(t: Task, byId: Map<string, Task>): boolean {
  if (t.status === "running" || t.status === "waiting") return true
  if (t.status !== "review" || !t.parentGoal) return false
  const g = byId.get(t.parentGoal)
  return !!g && isFlowGoal(g)
}

/** Задача, которая сейчас занимает папку задачи `t`, или `null`. */
export function busyFolder(tasks: Task[], t: Task): string | null {
  const byId = new Map(tasks.map((x) => [x.id, x]))
  const f = folderOf(t, byId)
  if (!f) return null
  return tasks.find((x) => x.id !== t.id && occupies(x, byId) && folderOf(x, byId) === f)?.id ?? null
}

/**
 * Задачи для запуска сейчас, в порядке запуска. `agentOf`: агент задачи по роли (`null`: роль
 * или агент не заданы; такие задачи здесь не выбираются, диспетчер переводит их в `waiting`).
 */
export function pickNext(tasks: Task[], limits: Limits, agentOf: (t: Task) => string | null): Task[] {
  if (limits.paused) return []
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const busy = new Map<string, number>()
  let used = 0
  const folders = new Set<string>()
  for (const t of tasks) {
    if (occupies(t, byId)) {
      const f = folderOf(t, byId)
      if (f) folders.add(f)
    }
    if (t.status !== "running" && t.status !== "waiting") continue
    used++
    const a = t.attempts[t.attempts.length - 1]?.agent ?? agentOf(t)
    if (a) busy.set(a, (busy.get(a) ?? 0) + 1)
  }
  const ready = tasks
    .filter((t) => t.status === "ready" && !openParents(t, byId).length)
    .sort((a, b) => b.priority - a.priority || taskNumber(a.id) - taskNumber(b.id) || a.id.localeCompare(b.id))
  const out: Task[] = []
  for (const t of ready) {
    if (used >= limits.total) break
    const agent = agentOf(t)
    if (!agent || (busy.get(agent) ?? 0) >= limits.perAgent) continue
    const f = folderOf(t, byId)
    if (f && folders.has(f)) continue
    if (f) folders.add(f)
    out.push(t)
    used++
    busy.set(agent, (busy.get(agent) ?? 0) + 1)
  }
  return out
}

/** «Запустить план»: задачи цели в `backlog`. */
export function planOf(tasks: Task[], goal: string): Task[] {
  return tasks.filter((t) => t.parentGoal === goal && t.status === "backlog")
}

/** Связь `parent → child` замкнёт цикл (child уже предок parent, или это одна задача). */
export function wouldCycle(tasks: Task[], parent: string, child: string): boolean {
  if (parent === child) return true
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set<string>()
  const stack = [parent]
  while (stack.length) {
    const id = stack.pop()!
    if (id === child) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const p of byId.get(id)?.parents ?? []) stack.push(p)
  }
  return false
}

/**
 * Число у пункта «Задачи»: сколько ждут человека (ответ и проверка). Цель в `review` ждёт
 * человека, только когда есть что решать: план не составлен, в нём есть задачи для запуска
 * (`backlog`) или все задачи закрыты (приёмка). Пока одобренный план идёт, цель не ждёт.
 */
export function needsYou(tasks: Task[]): number {
  const closed = (t: Task) => t.status === "done" || t.status === "failed"
  const goalWaits = (g: Task) => {
    const kids = tasks.filter((t) => t.parentGoal === g.id)
    return !kids.length || kids.some((t) => t.status === "backlog") || kids.every(closed)
  }
  return tasks.filter((t) => t.status === "waiting" || (t.status === "review" && (t.kind !== "goal" || goalWaits(t)))).length
}
