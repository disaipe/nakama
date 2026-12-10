import assert from "node:assert/strict"
import { test } from "node:test"

import { formatDateTime, type DateTimeStyle } from "@nakama/plugin-api/date-format"

import { addParams, cronBadge, cronStatus, cronSummary, formatWhen, jobTitle, parseJobs, parseRepeat, runsOf, toolError, visibleJobs, type CronJob } from "../src/hermes/cron-model.ts"

// Ответ `cron.manage {action: "list", include_disabled: true}` в форме живого Hermes (обезличен).
const LIST = {
  success: true,
  count: 3,
  gateway_running: true,
  jobs: [
    {
      job_id: "ff7889728391",
      name: "my-project TODO",
      skill: "my-skill",
      skills: ["my-skill"],
      prompt_preview: "Открой файл с задачами /home/u/notes/TODO.md...",
      model: null,
      schedule: "once at 2026-11-25 17:30",
      repeat: "1/1",
      deliver: "origin",
      next_run_at: null,
      last_run_at: "2026-11-25T17:56:47.791644+03:00",
      last_status: "ok",
      last_error: null,
      enabled: false,
      state: "completed",
      workdir: "/home/u/my-project",
    },
    { job_id: "a1", name: "Сводка", prompt_preview: "x", schedule: "every day at 9am", enabled: true, state: "scheduled", last_status: "delivery_failed", last_delivery_error: "telegram: chat not found" },
    { job_id: "b2", name: "", prompt_preview: "Проверить бэкап", schedule: "0 3 * * *", enabled: true, state: "paused", paused_reason: "вручную" },
    { name: "без id" },
  ],
}

const jobs = parseJobs(LIST)!

test("расписание: разбор ответа cron.manage list", () => {
  assert.equal(jobs.length, 3, "запись без job_id отброшена")
  const [todo, digest, backup] = jobs
  assert.deepEqual(todo.skills, ["my-skill"])
  assert.equal(todo.workdir, "/home/u/my-project")
  assert.equal(todo.repeat, "1/1")
  assert.equal(todo.nextRun, null)
  assert.equal(digest.lastError, "telegram: chat not found", "ошибка доставки тоже ошибка")
  assert.equal(backup.pausedReason, "вручную")
  assert.equal(parseJobs({ success: false, error: "boom" }), null)
  assert.equal(parseJobs(null), null)
})

test("расписание: состояние задачи", () => {
  assert.deepEqual(jobs.map(cronStatus), ["done", "error", "paused"])
  const base = jobs[1]
  assert.equal(cronStatus({ ...base, lastStatus: "ok" }), "scheduled")
  assert.equal(cronStatus({ ...base, lastStatus: "ok", enabled: false, state: "" }), "done")
  assert.equal(cronStatus({ ...base, lastStatus: "ok", state: "error" }), "error")
})

test("расписание: подпись, скрытие завершённых, сводка для строки", () => {
  assert.equal(jobTitle(jobs[2]), "Проверить бэкап", "без имени: начало задания")
  assert.equal(jobTitle({ ...jobs[2], prompt: "" }), "b2")
  assert.deepEqual(visibleJobs(jobs, false).map((j) => j.id), ["a1", "b2"])
  assert.equal(visibleJobs(jobs, true).length, 3)
  assert.deepEqual(cronSummary(jobs), { active: 1, error: true })
  assert.deepEqual(cronSummary([]), { active: 0, error: false })
})

test("отметка «Расписания» в меню: число активных, точка ошибки, фраза в подсказке; без задач: нет", () => {
  const t = (key: string, v?: Record<string, unknown>) => (v ? `${key}:${String(v.count)}` : key)
  assert.deepEqual(cronBadge(jobs, t), { text: "1", dot: "error", tooltip: "cron.activeCount:1 · cron.status.error" })
  assert.equal(cronBadge([], t), null)
})

test("расписание: запуски это сессии cron по началу названия, свежие сверху", () => {
  const job: CronJob = jobs[0]
  const sessions = [
    { id: "s1", title: "my-project TODO · Nov 25 17:56", source: "cron", lastActive: 1 },
    { id: "s2", title: "my-project TODO · Nov 26 09:00", source: "cron", lastActive: 2 },
    { id: "s3", title: "my-project TODO · Nov 27", source: "gui", lastActive: 3 },
    { id: "s4", title: "my-project TODO 2 · Nov 27", source: "cron", lastActive: 4 },
  ]
  assert.deepEqual(runsOf(job, sessions).map((s) => s.id), ["s2", "s1"])
  assert.deepEqual(runsOf({ ...job, name: "" }, sessions), [])
})

test("расписание: параметры создания и ошибка инструмента", () => {
  assert.deepEqual(addParams({ name: " ", schedule: " every hour ", prompt: " p ", repeat: "", deliver: "local" }), {
    action: "add",
    schedule: "every hour",
    prompt: "p",
    deliver: "local",
  })
  assert.deepEqual(addParams({ name: "N", schedule: "in 30m", prompt: "p", repeat: "3", deliver: "" }), {
    action: "add",
    schedule: "in 30m",
    prompt: "p",
    name: "N",
    repeat: 3,
  })
  assert.equal(addParams({ name: "", schedule: "x", prompt: "p", repeat: "0", deliver: "" }).repeat, undefined)
  assert.equal(toolError({ success: false, error: "Invalid schedule" }), "Invalid schedule")
  assert.equal(toolError({ success: true, job_id: "x" }), null)
  assert.equal(toolError({ success: false }), "failed")
})

test("расписание: время запуска коротко", () => {
  const now = new Date(2026, 10, 30, 12, 0)
  const words = { today: "сегодня", tomorrow: "завтра" }
  const ru = (ms: number, style: DateTimeStyle) => formatDateTime(ms, style, "ru", undefined, now.getTime())
  assert.match(formatWhen(new Date(2026, 10, 30, 9, 5).toISOString(), ru, now, words), /^сегодня 09:05$/)
  assert.match(formatWhen(new Date(2026, 11, 1, 3, 0).toISOString(), ru, now, words), /^завтра 03:00$/)
  assert.match(formatWhen(new Date(2026, 10, 25, 17, 56).toISOString(), ru, now, words), /^25 нояб\.?,? 17:56$/)
  const en12 = (ms: number, style: DateTimeStyle) => formatDateTime(ms, style, "en", { time: "12h", date: "locale" }, now.getTime())
  assert.match(formatWhen(new Date(2026, 10, 30, 21, 5).toISOString(), en12, now, words), /^сегодня 9:05\sPM$/)
  assert.equal(formatWhen(null, ru, now, words), "")
})

test("расписание: повторы из строки Hermes", () => {
  assert.deepEqual(parseRepeat("forever"), { kind: "forever" })
  assert.deepEqual(parseRepeat("once"), { kind: "once" })
  assert.deepEqual(parseRepeat("3 times"), { kind: "times", total: 3 })
  assert.deepEqual(parseRepeat("1/1"), { kind: "progress", done: 1, total: 1 })
  assert.deepEqual(parseRepeat("что-то"), { kind: "other", text: "что-то" })
  assert.equal(parseRepeat(""), null)
})
