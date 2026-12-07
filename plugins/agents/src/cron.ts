/**
 * «Расписание» в «Агентах»: задачи Hermes (`CronJobs` пакета, как у плагина hermes) у каждого
 * подключения Hermes с его выбранным профилем. Страница и строка над «Сессиями» видны, пока есть
 * хоть одно подключение Hermes.
 */
import type { PluginContext } from "@nakama/plugin-api"

import { CronJobs } from "@nakama/agent-chat/hermes/cron.ts"
import type { CronHost, CronTarget } from "@nakama/agent-chat/hermes/cron-page.tsx"
import { profileTitle } from "@nakama/agent-chat/hermes/profiles-model.ts"

import { isHermes } from "./hermes-driver.ts"
import type { AgentsStore } from "./store.ts"

/** Подключения Hermes, ставшие агентами (одобренные). */
export const hermesAgents = (store: AgentsStore) => store.agents.filter((a) => isHermes(a.id))

export function cronHost(ctx: PluginContext, store: AgentsStore): CronHost {
  /** Задачи по агенту; сменился профиль: прежние забываются. */
  const cache = new Map<string, { profile: string | null; target: CronTarget }>()

  const targetOf = (agent: string): CronTarget => {
    const profile = store.hermes.profileOf(agent)
    const known = cache.get(agent)
    if (known && known.profile === profile) return known.target
    known?.target.jobs.dispose()
    const connected = () => store.conn(agent).connected
    const request = store.hermes.request(agent)
    const target: CronTarget = {
      key: `${agent}/${profile ?? ""}`,
      get title() {
        const name = store.info(agent)?.name ?? agent
        return `${name} · ${profileTitle(store.hermes.profilesOf(agent), profile, ctx.i18n.t)}`
      },
      jobs: new CronJobs({
        request: (params) => request("cron.manage", params),
        connected,
        subscribe: store.subscribe,
        t: ctx.i18n.t,
        confirm: (options) => ctx.ui.confirm(options),
        error: (title, description) => ctx.ui.toast(title, { kind: "error", description }),
      }),
      connected,
      subscribe: store.subscribe,
      revision: () => store.revision,
      newDraft: (cwd, text) => store.newIn(cwd ?? "", agent, text),
      open: (sid) => store.openTab(`${agent}/${sid}`),
      sessions: () =>
        store.conn(agent).sessions.map((s) => ({ id: s.sessionId, title: s.title ?? "", source: s.source ?? "", lastActive: Math.floor((s.updatedAt ?? 0) / 1000) })),
    }
    cache.set(agent, { profile, target })
    return target
  }

  return {
    subscribe: store.subscribe,
    revision: () => store.revision,
    targets: () => hermesAgents(store).map((a) => targetOf(a.id)),
    // Новая задача: у агента по умолчанию, если это Hermes, иначе у первого подключения Hermes.
    current: () => {
      const list = hermesAgents(store)
      const a = list.find((x) => x.id === store.active?.id) ?? list[0]
      return a ? targetOf(a.id) : null
    },
  }
}
