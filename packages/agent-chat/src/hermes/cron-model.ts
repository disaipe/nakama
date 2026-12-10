/**
 * Задачи по расписанию Hermes (`cron.manage`): разбор ответа, состояние задачи, запуски.
 * Чистые функции: тесты в `tests/cron.test.ts`.
 */
import type { DateTimeStyle } from "@nakama/plugin-api/date-format"

export interface CronJob {
  id: string
  name: string
  /** Расписание словами Hermes (`schedule_display`): `every day at 9am`, `once at 2026-11-25 17:30`. */
  schedule: string
  /** Начало задания: Hermes отдаёт в списке не больше 100 символов. */
  prompt: string
  skills: string[]
  workdir: string
  model: string
  deliver: string
  /** `1/1`, `3/∞`: сколько раз запускалась и сколько всего. */
  repeat: string
  enabled: boolean
  state: string
  nextRun: string | null
  lastRun: string | null
  lastStatus: string
  lastError: string
  pausedReason: string
}

/** По расписанию, на паузе, ошибка последнего запуска, завершена (однократная или выключена). */
export type CronStatus = "scheduled" | "paused" | "error" | "done"

const str = (v: unknown) => (typeof v === "string" ? v : "")
const strOrNull = (v: unknown) => (typeof v === "string" && v ? v : null)

/** Ответ `cron.manage {action: "list"}` → задачи; `null`: ответ не тот. */
export function parseJobs(result: unknown): CronJob[] | null {
  const jobs = (result as { jobs?: unknown } | null)?.jobs
  if (!Array.isArray(jobs)) return null
  return jobs
    .filter((j): j is Record<string, unknown> => !!j && typeof j === "object" && !!str((j as Record<string, unknown>).job_id))
    .map((j) => {
      const skills = Array.isArray(j.skills) ? j.skills.filter((s): s is string => typeof s === "string") : []
      const skill = str(j.skill)
      return {
        id: str(j.job_id),
        name: str(j.name),
        schedule: str(j.schedule),
        prompt: str(j.prompt_preview),
        skills: skills.length ? skills : skill ? [skill] : [],
        workdir: str(j.workdir),
        model: str(j.model),
        deliver: str(j.deliver),
        repeat: j.repeat === null || j.repeat === undefined ? "" : String(j.repeat),
        enabled: j.enabled !== false,
        state: str(j.state),
        nextRun: strOrNull(j.next_run_at),
        lastRun: strOrNull(j.last_run_at),
        lastStatus: str(j.last_status),
        lastError: str(j.last_error) || str(j.last_delivery_error) || str(j.last_fire_error),
        pausedReason: str(j.paused_reason),
      }
    })
}

const FAILED = new Set(["error", "failed", "delivery_failed"])

export function cronStatus(j: CronJob): CronStatus {
  if (j.state === "paused") return "paused"
  if (j.state === "completed" || j.state === "disabled" || !j.enabled) return "done"
  if (j.state === "error" || FAILED.has(j.lastStatus)) return "error"
  return "scheduled"
}

/** Подпись задачи: имя, иначе начало задания, иначе id. */
export function jobTitle(j: CronJob): string {
  const prompt = j.prompt.replace(/\s+/g, " ").trim()
  return j.name.trim() || (prompt.length > 60 ? `${prompt.slice(0, 59)}…` : prompt) || j.id
}

/** Завершённые и выключенные скрыты, пока их не попросили; порядок Hermes сохраняется. */
export function visibleJobs(jobs: readonly CronJob[], showDone: boolean): CronJob[] {
  return showDone ? [...jobs] : jobs.filter((j) => cronStatus(j) !== "done")
}

/** Для строки в левой панели: сколько задач идёт по расписанию (с ошибкой тоже) и есть ли ошибка. */
export function cronSummary(jobs: readonly CronJob[]): { active: number; error: boolean } {
  const statuses = jobs.map(cronStatus)
  return { active: statuses.filter((s) => s === "scheduled" || s === "error").length, error: statuses.includes("error") }
}

/**
 * Отметка пункта «Расписание» в меню: число активных задач, точка при ошибке последнего запуска;
 * полная фраза в подсказке. Нечего отмечать: `null`.
 */
export function cronBadge(jobs: readonly CronJob[], t: (key: string, values?: Record<string, unknown>) => string): { text?: string; dot?: "error"; tooltip: string } | null {
  const sum = cronSummary(jobs)
  if (!sum.active && !sum.error) return null
  const tooltip = [sum.active ? t("cron.activeCount", { count: sum.active }) : "", sum.error ? t("cron.status.error") : ""].filter(Boolean).join(" · ")
  return { text: sum.active ? String(sum.active) : undefined, dot: sum.error ? "error" : undefined, tooltip }
}

/**
 * Запуски задачи: сессии с источником `cron`. Поля связи у сессии нет: Hermes называет её
 * «<имя задачи> · <дата>», поэтому сопоставляется по началу названия. Свежие сверху.
 */
export function runsOf<T extends { title: string; source: string; lastActive: number }>(job: CronJob, sessions: readonly T[]): T[] {
  const name = job.name.trim()
  if (!name) return []
  return sessions
    .filter((s) => s.source === "cron" && (s.title === name || s.title.startsWith(`${name} · `)))
    .sort((a, b) => b.lastActive - a.lastActive)
}

/** Повторы задачи из строки Hermes (`_repeat_display`): `forever`, `once`, `3 times`, `2/3`. */
export type Repeat = { kind: "forever" } | { kind: "once" } | { kind: "times"; total: number } | { kind: "progress"; done: number; total: number } | { kind: "other"; text: string }

export function parseRepeat(value: string): Repeat | null {
  const v = value.trim()
  if (!v) return null
  if (v === "forever") return { kind: "forever" }
  if (v === "once") return { kind: "once" }
  let m = /^(\d+) times$/.exec(v)
  if (m) return { kind: "times", total: Number(m[1]) }
  m = /^(\d+)\/(\d+)$/.exec(v)
  if (m) return { kind: "progress", done: Number(m[1]), total: Number(m[2]) }
  return { kind: "other", text: v }
}

/** Готовые расписания формы: в словах, которые понимает Hermes. */
export const SCHEDULE_PRESETS = [
  { key: "hourly", value: "every hour" },
  { key: "daily", value: "every day at 9am" },
  { key: "weekdays", value: "weekdays at 9am" },
  { key: "in30", value: "in 30m" },
  { key: "cron", value: "0 9 * * *" },
] as const

/** Куда отправить результат: `local`: только сохранить (видно сессией запуска). */
export const DELIVER_OPTIONS = ["local", "all"] as const

/** Параметры `cron.manage add`: пустое не передаётся (Hermes берёт своё по умолчанию). */
export function addParams(form: { name: string; schedule: string; prompt: string; repeat: string; deliver: string }): Record<string, unknown> {
  const params: Record<string, unknown> = { action: "add", schedule: form.schedule.trim(), prompt: form.prompt.trim() }
  if (form.name.trim()) params.name = form.name.trim()
  const repeat = form.repeat.trim()
  if (/^\d+$/.test(repeat) && Number(repeat) > 0) params.repeat = Number(repeat)
  if (form.deliver.trim()) params.deliver = form.deliver.trim()
  return params
}

/** Ошибка инструмента приходит ответом: `{success: false, error}`. */
export function toolError(result: unknown): string | null {
  const r = result as { success?: unknown; error?: unknown } | null
  if (!r || typeof r !== "object") return null
  if (typeof r.error === "string" && r.error) return r.error
  return r.success === false ? "failed" : null
}

/**
 * Время запуска коротко: сегодня: только время, иначе день, месяц и время.
 * `words.today` подставляется перед временем сегодняшнего дня. `format`: `ctx.app.formatDate`
 * (формат из настроек приложения).
 */
export function formatWhen(
  iso: string | null,
  format: (value: number, style: DateTimeStyle) => string,
  now = new Date(),
  words: { today: string; tomorrow: string } = { today: "", tomorrow: "" },
): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const time = format(d.getTime(), "time")
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (day(d) === day(now)) return words.today ? `${words.today} ${time}` : time
  if (day(d) === day(tomorrow) && words.tomorrow) return `${words.tomorrow} ${time}`
  return format(d.getTime(), "compact")
}
