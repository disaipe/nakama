/**
 * Задачи по расписанию одного подключения и профиля: список из `cron.manage` и действия над ним.
 * Список читается при подключении (число на строке «Расписание») и при открытии страницы;
 * событий об изменениях Hermes не шлёт, опроса нет.
 */
import type { PluginContext } from "@nakama/plugin-api"

import { describeError, type Agent } from "./agent.ts"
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

export class CronJobs {
  jobs: CronJob[] = []
  loaded = false
  loading = false
  error: string | null = null
  revision = 0
  private readonly ctx: PluginContext
  private readonly agent: Agent
  private listeners = new Set<() => void>()
  private seq = 0
  private wasConnected = false

  constructor(ctx: PluginContext, agent: Agent) {
    this.ctx = ctx
    this.agent = agent
    // Подключились (в том числе заново): прочитать список один раз.
    this.wasConnected = agent.connected
    if (this.wasConnected) queueMicrotask(() => void this.refresh())
    agent.subscribe(() => {
      const now = agent.connected
      if (now && !this.wasConnected) void this.refresh()
      this.wasConnected = now
    })
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  private request(params: object) {
    return this.ctx.hermes.request("cron.manage", params, this.agent.scope)
  }

  async refresh() {
    if (!this.agent.connected) return
    const n = ++this.seq
    this.loading = true
    this.changed()
    try {
      const r = await this.request({ action: "list", include_disabled: true })
      if (n !== this.seq) return
      const jobs = parseJobs(r)
      this.error = jobs ? null : (toolError(r) ?? "bad answer")
      if (jobs) this.jobs = jobs
      this.loaded = true
    } catch (e) {
      if (n !== this.seq) return
      this.error = describeError(e)
    }
    this.loading = false
    this.changed()
  }

  /** Создать задачу; ответ: текст ошибки Hermes или `null`. */
  async add(form: CronForm): Promise<string | null> {
    try {
      const err = toolError(await this.request(addParams(form)))
      if (err) return err
    } catch (e) {
      return describeError(e)
    }
    await this.refresh()
    return null
  }

  /** Пауза, возобновление, удаление; ошибка уведомлением. */
  async act(action: "pause" | "resume" | "remove", job: CronJob) {
    const t = this.ctx.i18n.t
    if (action === "remove") {
      const ok = await this.ctx.ui.confirm({
        title: t("cron.removeTitle", { name: job.name || job.id }),
        description: t("cron.removeDescription"),
        confirmLabel: t("cron.remove"),
        danger: true,
      })
      if (!ok) return
    }
    let err: string | null
    try {
      err = toolError(await this.request({ action, name: job.id }))
    } catch (e) {
      err = describeError(e)
    }
    if (err) this.ctx.ui.toast(t(`cron.errors.${action}`), { kind: "error", description: err })
    await this.refresh()
  }
}

const stores = new WeakMap<Agent, CronJobs>()

/** Задачи подключения и профиля этого состояния (создаются при первом обращении). */
export function cronOf(ctx: PluginContext, agent: Agent): CronJobs {
  let s = stores.get(agent)
  if (!s) {
    s = new CronJobs(ctx, agent)
    stores.set(agent, s)
  }
  return s
}
