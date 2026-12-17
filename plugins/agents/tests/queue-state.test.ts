import assert from "node:assert/strict"
import { test } from "node:test"

import { accept, approve, block, goalSessions, canMove, complete, crash, isLive, journalText, reject, resume, retry, returnTask, reuseSession, startAttempt, stop, TransitionError, turnEnded } from "../src/queue/state.ts"
import type { Task } from "../src/queue/task.ts"

function task(over: Partial<Task> = {}): Task {
  return {
    id: "T1",
    title: "x",
    status: "backlog",
    kind: "task",
    role: "coder",
    agent: null,
    model: null,
    effort: null,
    parents: [],
    parentGoal: null,
    workspace: "worktree",
    priority: 0,
    attempts: [],
    waiting: null,
    resume: null,
    eventsApplied: 0,
    ...over,
  }
}

const START = { agent: "claude-code", model: "haiku", session: "claude-code:s1", worktree: ".worktrees/T1-a1", started: "2026-12-10T19:05:00+03:00" }

test("состояния: полный путь backlog → ready → running → review → done", () => {
  let t = approve(task()).task
  assert.equal(t.status, "ready")
  const s = startAttempt(t, START)
  t = s.task
  assert.equal(t.status, "running")
  assert.equal(t.attempts[0].n, 1)
  assert.equal(t.attempts[0].outcome, null)
  assert.deepEqual(s.journal, [{ kind: "started", attempt: 1, role: "coder", agent: "claude-code", model: "haiku" }])
  assert.ok(isLive(t, 1))
  t = complete(t, "T20", "сделано").task
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "complete")
  assert.equal(t.attempts[0].summary, "сделано")
  assert.equal(t.attempts[0].ended, "T20")
  assert.ok(!isLive(t, 1))
  assert.equal(accept(t).task.status, "done")
})

test("состояния: запрещённые переходы бросают ошибку", () => {
  assert.throws(() => startAttempt(task(), START), TransitionError)
  assert.throws(() => accept(task({ status: "running" })), TransitionError)
  assert.throws(() => returnTask(task({ status: "done" }), ""), TransitionError)
  assert.throws(() => retry(task({ status: "review" })), TransitionError)
  assert.ok(!canMove("done", "ready"))
  assert.ok(canMove("waiting", "running"))
})

test("состояния: ожидание и продолжение, повтор той же причины не пишет журнал", () => {
  let t = startAttempt(task({ status: "ready" }), START).task
  const b = block(t, "разрешение: bun add")
  t = b.task
  assert.equal(t.status, "waiting")
  assert.equal(t.waiting, "разрешение: bun add")
  assert.equal(block(t, "разрешение: bun add").journal.length, 0)
  assert.ok(isLive(t, 1), "ожидающая попытка жива")
  t = resume(t).task
  assert.equal(t.status, "running")
  assert.equal(t.waiting, null)
  assert.equal(resume(t).journal.length, 0)
})

test("состояния: ход без исхода уходит на проверку с последним ответом", () => {
  const t = turnEnded(startAttempt(task({ status: "ready" }), START).task, "T21", "кажется, готово").task
  assert.equal(t.status, "review")
  assert.equal(t.attempts[0].outcome, "no_result")
  assert.equal(t.attempts[0].summary, "кажется, готово")
})

test("состояния: цель с задачами плана после хода: «план готов»; без задач и у задачи: без исхода", () => {
  const goal = startAttempt(task({ status: "ready", kind: "goal", role: "planner" }), START).task
  const planned = turnEnded(goal, "T21", "разбил на 3 задачи", 3)
  assert.equal(planned.task.status, "review")
  assert.equal(planned.task.attempts[0].outcome, "planned")
  assert.equal(journalText(planned.journal[0], "10:14"), "10:14 план готов, попытка 1: задач 3, ждут одобрения")
  assert.equal(turnEnded(goal, "T21", null, 0).task.attempts[0].outcome, "no_result")
  assert.equal(turnEnded(startAttempt(task({ status: "ready" }), START).task, "T21", null, 2).task.attempts[0].outcome, "no_result")
  assert.equal(journalText(approve(task(), ["T3", "T4"]).journal[0], "10:35"), "10:35 одобрена, ждёт T3, T4")
  assert.equal(journalText(approve(task()).journal[0], "10:35"), "10:35 одобрена, в очереди")
})

test("состояния: падение агента даёт новую попытку до 3, затем failed", () => {
  let t = task({ status: "ready" })
  for (let i = 1; i <= 2; i++) {
    t = startAttempt(t, START).task
    const c = crash(t, "now")
    t = c.task
    assert.equal(t.status, "ready")
    assert.deepEqual(c.journal, [{ kind: "crashed", attempt: i, retry: true }])
  }
  t = startAttempt(t, START).task
  assert.equal(t.attempts[2].n, 3)
  const c = crash(t, "now")
  assert.equal(c.task.status, "failed")
  assert.deepEqual(c.journal, [{ kind: "crashed", attempt: 3, retry: false }])
  assert.equal(c.task.attempts.every((a) => a.outcome === "crashed"), true)
})

test("состояния: «вернуть с замечаниями» продолжает в той же сессии, «повторить» в новой", () => {
  let t = complete(startAttempt(task({ status: "ready" }), START).task, "now", "ok").task
  t = returnTask(t, "нет теста").task
  assert.equal(t.status, "ready")
  assert.equal(reuseSession(t), "claude-code:s1")
  t = startAttempt(t, { ...START, started: "later" }).task
  assert.equal(t.attempts[1].n, 2)
  assert.equal(t.resume, null)
  t = reject(complete(t, "now", "").task, "не то").task
  assert.equal(t.status, "failed")
  t = retry(t).task
  assert.equal(t.status, "ready")
  assert.equal(reuseSession(t), null)
})

test("состояния: остановка человеком", () => {
  const t = stop(startAttempt(task({ status: "ready" }), START).task, "now")
  assert.equal(t.task.status, "failed")
  assert.equal(t.task.attempts[0].outcome, "stopped")
})

test("журнал: строки на двух языках без переводов строки", () => {
  assert.equal(journalText({ kind: "started", attempt: 1, role: "coder", agent: "claude-code", model: null }, "19:05"), "19:05 запущена попытка 1 (coder: claude-code)")
  assert.equal(journalText({ kind: "agent_comment", text: "a\nb" }, "19:06", "en"), "19:06 agent: a b")
  assert.equal(journalText({ kind: "returned", comment: "" }, "19:40"), "19:40 возвращена с замечаниями")
})

test("goalSessions: сессии задач плана без повторов; сессия, общая с целью, относится к цели", () => {
  const at = (session: string) => ({ n: 1, agent: null, model: null, session, worktree: null, started: null, ended: null, outcome: "complete" as const, summary: null })
  const goal = task({ id: "T1", kind: "goal", session: "h/g", attempts: [at("h/g")] } as Partial<Task>)
  const all = [goal, task({ id: "T2", parentGoal: "T1", attempts: [at("p/1"), at("p/2")] }), task({ id: "T3", parentGoal: "T1", attempts: [at("p/2"), at("h/g")] }), task({ id: "T4", attempts: [at("p/9")] })]
  assert.deepEqual(goalSessions(goal, all), { tasks: ["p/1", "p/2"], goal: ["h/g"] })
})
