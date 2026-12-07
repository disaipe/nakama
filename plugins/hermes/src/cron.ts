/**
 * «Расписание» плагина hermes: задачи (`CronJobs` пакета) у каждого состояния (подключение,
 * профиль) и разделы страницы по тому, что показывает секция «Сессии».
 */
import type { PluginContext } from "@nakama/plugin-api"

import { CronJobs } from "@nakama/agent-chat/hermes/cron.ts"
import type { CronHost, CronTarget } from "@nakama/agent-chat/hermes/cron-page.tsx"
import type { Agent } from "./agent.ts"
import type { Profiles } from "./profiles.ts"

const stores = new WeakMap<Agent, CronJobs>()

/** Задачи подключения и профиля этого состояния (создаются при первом обращении). */
export function cronOf(ctx: PluginContext, agent: Agent): CronJobs {
  let s = stores.get(agent)
  if (!s) {
    s = new CronJobs({
      request: (params) => ctx.hermes.request("cron.manage", params, agent.scope),
      connected: () => agent.connected,
      subscribe: agent.subscribe,
      t: ctx.i18n.t,
      confirm: (options) => ctx.ui.confirm(options),
      error: (title, description) => ctx.ui.toast(title, { kind: "error", description }),
    })
    stores.set(agent, s)
  }
  return s
}

const targets = new WeakMap<Agent, CronTarget>()

function targetOf(ctx: PluginContext, profiles: Profiles, agent: Agent): CronTarget {
  let x = targets.get(agent)
  if (!x) {
    x = {
      key: `${agent.connection}/${agent.profile ?? ""}`,
      get title() {
        return `${profiles.connectionTitle(agent.connection)} · ${profiles.titleOf(agent.profile, agent.connection)}`
      },
      jobs: cronOf(ctx, agent),
      connected: () => agent.connected,
      subscribe: agent.subscribe,
      revision: () => agent.revision,
      newDraft: (cwd, text) => agent.newDraft(cwd, text),
      open: (id) => agent.open(id),
      sessions: () => agent.sessions,
    }
    targets.set(agent, x)
  }
  return x
}

/** Разделы «Расписания»: выбранное подключение или все (у каждого выбранный профиль). */
export function cronHost(ctx: PluginContext, profiles: Profiles): CronHost {
  return {
    subscribe: profiles.subscribe,
    revision: () => profiles.revision,
    targets: () => profiles.shown().map((a) => targetOf(ctx, profiles, a)),
    current: () => targetOf(ctx, profiles, profiles.current),
  }
}
