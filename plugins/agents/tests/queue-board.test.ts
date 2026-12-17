import assert from "node:assert/strict"
import { test } from "node:test"

import { actionsFor, cardState, columnOf, diffStat, goalGroups, goalResult, goalStage, goalsOf, layoutBoard, looseTasks, planToRun } from "../src/queue/board.ts"
import { busyFolder, pickNext } from "../src/queue/schedule.ts"
import { parseTask, renderNewTask, type NewTaskSpec, type Task, type TaskStatus } from "../src/queue/task.ts"

function task(id: string, status: TaskStatus, over: Partial<NewTaskSpec> = {}, patch: Partial<Task> = {}): Task {
  const spec: NewTaskSpec = { title: `Задача ${id}`, body: "…", role: "coder", acceptance: ["есть"], checks: [], ...over }
  return { ...parseTask(renderNewTask(id, spec, status, []), id), ...patch }
}

const attempt = (n: number, over: Partial<Task["attempts"][number]> = {}) => ({ n, agent: "claude", model: "haiku", session: `claude/s${n}`, worktree: null, started: null, ended: null, outcome: null, summary: null, ...over })

test("колонки: план по целям, очередь по приоритету, готово и не выполнено новыми сверху", () => {
  const all = [
    task("T10", "running", { kind: "goal", role: "planner" }),
    task("T12", "backlog", { parentGoal: "T10" }),
    task("T11", "backlog", { parentGoal: "T10", parents: ["T12"] }),
    task("T20", "backlog", { kind: "goal", role: "planner" }),
    task("T3", "backlog"),
    task("T4", "ready", { priority: 0 }),
    task("T5", "ready", { priority: 2 }),
    task("T6", "waiting"),
    task("T7", "review"),
    task("T8", "done", {}, { attempts: [attempt(1, { ended: "2026-12-10T19:00:00+03:00" })] }),
    task("T9", "done", {}, { attempts: [attempt(1, { ended: "2026-12-10T21:00:00+03:00" })] }),
    task("T1", "failed"),
  ]
  const b = layoutBoard(all)
  assert.deepEqual(
    b.plan.map((g) => [g.goal?.id ?? null, g.tasks.map((t) => t.id)]),
    [
      ["T10", ["T11", "T12"]],
      ["T20", []],
      [null, ["T3"]],
    ],
  )
  assert.deepEqual(b.queue.map((t) => t.id), ["T5", "T4"])
  assert.deepEqual(b.running.map((t) => t.id), ["T10"])
  assert.deepEqual(b.waiting.map((t) => t.id), ["T6"])
  assert.deepEqual(b.review.map((t) => t.id), ["T7"])
  assert.deepEqual(b.done.map((t) => t.id), ["T9", "T8"])
  assert.deepEqual(b.failed.map((t) => t.id), ["T1"])
  // Фильтр по цели: цель и её задачи.
  const g = layoutBoard(all, "T10")
  assert.deepEqual(g.plan.map((x) => x.tasks.map((t) => t.id)), [["T11", "T12"]])
  assert.deepEqual(g.running.map((t) => t.id), ["T10"])
  assert.deepEqual(g.queue, [])
  assert.deepEqual(goalsOf(all).map((t) => t.id), ["T20", "T10"])
  assert.deepEqual(planToRun(all, "T10").map((t) => t.id).sort(), ["T11", "T12"])
  assert.equal(columnOf("failed"), "done")
  assert.equal(columnOf("backlog"), "plan")
})

test("строка карточки: минуты хода, зависимости, нет агента, исход проверки, ожидание", () => {
  const now = new Date("2026-12-10T20:10:00+03:00")
  const agent = () => "claude"
  const running = task("T1", "running", {}, { attempts: [attempt(1, { started: "2026-12-10T20:04:00+03:00" })] })
  assert.deepEqual(cardState(running, [running], now, agent), { key: "running", minutes: 6 })
  const parent = task("T2", "running")
  const child = task("T3", "ready", { parents: ["T2"] })
  assert.deepEqual(cardState(child, [parent, child], now, agent), { key: "after", ids: "T2" })
  const free = task("T4", "ready")
  assert.deepEqual(cardState(free, [free], now, () => null), { key: "noAgent", role: "coder" })
  assert.deepEqual(cardState(free, [free], now, agent), { key: "queued" })
  const review = task("T5", "review", {}, { attempts: [attempt(1, { outcome: "complete", summary: "готово" })] })
  assert.deepEqual(cardState(review, [review], now, agent), { key: "review", outcome: "complete", summary: "готово" })
  const waiting = task("T6", "waiting", {}, { waiting: "разрешение: bun add" })
  assert.deepEqual(cardState(waiting, [waiting], now, agent), { key: "waiting", reason: "разрешение: bun add" })
  const failed = task("T7", "failed", {}, { attempts: [attempt(1), attempt(2), attempt(3, { summary: "тесты падают" })] })
  assert.deepEqual(cardState(failed, [failed], now, agent), { key: "failed", attempts: 3, summary: "тесты падают" })
})

test("кнопки по статусу и счётчики diff", () => {
  assert.deepEqual(actionsFor(task("T1", "review")), ["accept", "return", "reject", "comment"])
  assert.deepEqual(actionsFor(task("T1", "backlog")), ["approve", "comment"])
  assert.deepEqual(actionsFor(task("T1", "running")), ["stop", "comment"])
  assert.deepEqual(actionsFor(task("T1", "failed")), ["retry", "comment"])
  // Проверка: «На доработку»; при вердикте «нужны доработки» первым.
  const attempt = (outcome: "complete" | "changes_requested") => ({ attempts: [{ n: 1, agent: null, model: null, session: "a/s1", worktree: null, started: null, ended: null, outcome, summary: "x" }] })
  assert.deepEqual(actionsFor(task("T1", "review", { role: "reviewer" }, attempt("changes_requested"))), ["fixes", "accept", "return", "reject", "comment"])
  assert.deepEqual(actionsFor(task("T1", "review", { role: "reviewer" }, attempt("complete"))), ["accept", "fixes", "return", "reject", "comment"])
  const diff = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,2 +1,3 @@", " a", "-b", "+c", "+d", ""].join("\n")
  assert.deepEqual(diffStat(diff), { added: 2, removed: 1 })
})

test("одобренная задача с открытой зависимостью в «Плане» под целью; занятая папка проекта", () => {
  const now = new Date("2026-12-10T20:10:00+03:00")
  const agent = () => "pi"
  const goal = task("T2", "review", { kind: "goal", role: "planner" })
  const t4 = task("T4", "running", { parentGoal: "T2", workspace: "project" })
  const t5 = task("T5", "ready", { parentGoal: "T2", parents: ["T4"], workspace: "project" })
  const t6 = task("T6", "ready", { parentGoal: "T2", workspace: "project" })
  const t7 = task("T7", "ready", { parentGoal: "T2" })
  const all = [goal, t4, t5, t6, t7]
  const b = layoutBoard(all)
  assert.deepEqual(b.plan.map((g) => [g.goal?.id ?? null, g.tasks.map((t) => t.id)]), [["T2", ["T5"]]])
  assert.deepEqual(b.queue.map((t) => t.id), ["T6", "T7"])
  assert.deepEqual(cardState(t5, all, now, agent), { key: "after", ids: "T4" })
  assert.deepEqual(cardState(t6, all, now, agent), { key: "projectBusy", id: "T4" })
  assert.deepEqual(cardState(t7, all, now, agent), { key: "queued" })
  const planned = task("T8", "review", { kind: "goal", role: "planner" }, { attempts: [attempt(1, { outcome: "planned" })] })
  assert.deepEqual(cardState(planned, [planned], now, agent), { key: "review", outcome: "planned", summary: null })
})

test("стадии цели новой версии: идея, обсуждение, план, работа, итог, закрыта", () => {
  const goal = (status: TaskStatus, patch: Partial<Task> = {}) => task("T1", status, { kind: "goal", role: "planner", commits: "end" }, patch)
  const kid = (id: string, status: TaskStatus) => task(id, status, { parentGoal: "T1" })
  assert.equal(goalStage(goal("backlog"), []), "idea")
  assert.equal(goalStage(goal("backlog", { session: "claude/s1" }), []), "discuss")
  assert.equal(goalStage(goal("running"), []), "plan")
  assert.equal(goalStage(goal("review"), [kid("T2", "backlog"), kid("T3", "backlog")]), "plan")
  assert.equal(goalStage(goal("review"), [kid("T2", "done"), kid("T3", "ready")]), "work")
  assert.equal(goalStage(goal("running"), [kid("T2", "done"), kid("T3", "failed")]), "result")
  assert.equal(goalStage(goal("done"), [kid("T2", "done")]), "closed")
  const all = [goal("review"), kid("T2", "ready"), task("T5", "backlog", { kind: "goal", role: "planner", commits: "end" }), task("T6", "done", { kind: "goal", role: "planner", commits: "task" }), task("T7", "backlog")]
  const g = goalGroups(all)
  assert.deepEqual([g.work.map((x) => x.id), g.ideas.map((x) => x.id), g.closed.map((x) => x.id)], [["T1"], ["T5"], ["T6"]])
  assert.deepEqual(looseTasks(all).map((x) => x.id), ["T7"])
})

test("итог цели: текст без блока commit и сообщение из него (нет блока: по заголовку)", () => {
  assert.deepEqual(goalResult("Сделано.\n\n```commit\nfeat(chat): таблицы\n\nтело\n```\n", "Таблицы"), { text: "Сделано.", message: "feat(chat): таблицы\n\nтело" })
  assert.deepEqual(goalResult("Сделано.", "Таблицы"), { text: "Сделано.", message: "feat: Таблицы" })
  assert.deepEqual(goalResult("Дай сообщение в блоке ```commit```.\nИ ещё ```", "Таблицы").message, "feat: Таблицы")
  assert.deepEqual(goalResult(null, "Таблицы"), { text: "", message: "feat: Таблицы" })
})

test("папка цели: задачи цели по одной, у разных целей параллельно, карточка называет занявшую", () => {
  const g1 = task("T1", "review", { kind: "goal", role: "planner", commits: "end" }, { dir: "/w/goal-T1" })
  const g2 = task("T9", "review", { kind: "goal", role: "planner", commits: "end" })
  const all = [g1, g2, task("T2", "running", { parentGoal: "T1" }), task("T3", "ready", { parentGoal: "T1" }), task("T10", "ready", { parentGoal: "T9" }), task("T11", "ready", { parentGoal: "T9" })]
  assert.deepEqual(
    pickNext(all, { total: 5, perAgent: 5 }, () => "claude").map((t) => t.id),
    ["T10"],
  )
  assert.equal(busyFolder(all, all[3]), "T2")
  assert.deepEqual(cardState(all[3], all, new Date(), () => "claude"), { key: "projectBusy", id: "T2" })
})
