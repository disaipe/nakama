/**
 * Задачи по расписанию одного подключения и профиля Hermes: список из `cron.manage` и действия над
 * ним. Список читается при подключении (число на строке «Расписание») и при открытии страницы;
 * событий об изменениях Hermes не шлёт, опроса нет. Общие у плагина hermes и «Агентов».
 */
import type { ConfirmOptions } from "@nakama/plugin-api"

import { describeHermesError } from "./client.ts"
import { addParams, parseJobs, toolError, type CronJob } from "./cron-model.ts"

/** Страница «Расписание». */
export const CRON_PAGE = "cron"

export interface CronForm {
  name: string
  schedule: string
  prompt: string
  repeat: string
  deliver: string
}

/** Что задачам нужно от подключения: запрос `cron.manage`, состояние соединения, окна. */
export interface CronSource {
  request: (params: object) => Promise<unknown>
  connected: () => boolean
  /** Подписка на изменения соединения (подключились заново: перечитать список). */
  subscribe: (fn: () => void) => () => void
  t: (key: string, options?: Record<string, unknown>) => string
  confirm: (options: ConfirmOptions) => Promise<boolean>
  error: (title: string, description: string) => void
}

export class CronJobs {
  jobs: CronJob[] = []
  loaded = false
  loading = false
  error: string | null = null
  revision = 0
  private readonly src: CronSource
  private listeners = new Set<() => void>()
  private seq = 0
  private wasConnected = false
  private readonly off: () => void

  constructor(src: CronSource) {
    this.src = src
    // Подключились (в том числе заново): прочитать список один раз.
    this.wasConnected = src.connected()
    if (this.wasConnected) queueMicrotask(() => void this.refresh())
    this.off = src.subscribe(() => {
      const now = src.connected()
      if (now && !this.wasConnected) void this.refresh()
      this.wasConnected = now
    })
  }

  /** Подключение больше не нужно (сменили профиль, удалили подключение). */
  dispose() {
    this.off()
    this.listeners.clear()
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  async refresh() {
    if (!this.src.connected()) return
    const n = ++this.seq
    this.loading = true
    this.changed()
    try {
      const r = await this.src.request({ action: "list", include_disabled: true })
      if (n !== this.seq) return
      const jobs = parseJobs(r)
      this.error = jobs ? null : (toolError(r) ?? "bad answer")
      if (jobs) this.jobs = jobs
      this.loaded = true
    } catch (e) {
      if (n !== this.seq) return
      this.error = describeHermesError(e)
    }
    this.loading = false
    this.changed()
  }

  /** Создать задачу; ответ: текст ошибки Hermes или `null`. */
  async add(form: CronForm): Promise<string | null> {
    try {
      const err = toolError(await this.src.request(addParams(form)))
      if (err) return err
    } catch (e) {
      return describeHermesError(e)
    }
    await this.refresh()
    return null
  }

  /** Пауза, возобновление, удаление; ошибка уведомлением. */
  async act(action: "pause" | "resume" | "remove", job: CronJob) {
    const t = this.src.t
    if (action === "remove") {
      const ok = await this.src.confirm({
        title: t("cron.removeTitle", { name: job.name || job.id }),
        description: t("cron.removeDescription"),
        confirmLabel: t("cron.remove"),
        danger: true,
      })
      if (!ok) return
    }
    let err: string | null
    try {
      err = toolError(await this.src.request({ action, name: job.id }))
    } catch (e) {
      err = describeHermesError(e)
    }
    if (err) this.src.error(t(`cron.errors.${action}`), err)
    await this.refresh()
  }
}
