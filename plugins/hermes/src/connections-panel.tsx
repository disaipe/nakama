/**
 * «Настройки → Агент → Подключение к Hermes»: общая панель подключений пакета с выбором
 * подключения, которое показывает секция «Сессии».
 */
import type { PluginContext } from "@nakama/plugin-api"

import { ConnectionsPanel, type ConnectionsHost, type ConnectionState } from "@nakama/agent-chat/hermes/connections-panel.tsx"
import { LOCAL } from "./agent.ts"
import type { Profiles } from "./profiles.ts"

const noop = () => () => {}

export function createConnectionsPanel(ctx: PluginContext, profiles: Profiles) {
  const host: ConnectionsHost = {
    subscribe: profiles.subscribe,
    revision: () => profiles.revision,
    connections: () => profiles.connections,
    error: () => profiles.connectionsError,
    reload: () => profiles.loadConnections(),
    connect: (id) => profiles.reconnect(id).then(() => profiles.setConnection(id)),
    state: (id): ConnectionState => {
      const a = profiles.peek(id)
      const s = a?.status
      if (!a) return { state: "idle" }
      if (a.connectError) return { state: "failed", reason: a.connectError.message, version: s?.version }
      return { state: s?.state ?? "connecting", outdated: s?.outdated, reason: s?.reason, version: s?.version }
    },
    subscribeState: (id, fn) => {
      const a = profiles.peek(id)
      return a ? a.subscribe(fn) : noop()
    },
    // Новое подключение сразу проверить (диалоги одобрения и входа от ядра).
    saved: (id, created) => (created ? profiles.setConnection(id) : void profiles.reconnect(id)),
    removed: (id) => {
      if (profiles.activeConnection === id) profiles.setConnection(LOCAL)
    },
    get hint() {
      return ctx.i18n.t("conn.titleHint")
    },
    selection: {
      active: () => profiles.activeConnection,
      all: () => profiles.allConnections,
      select: (id) => profiles.setConnection(id),
      get tip() {
        return ctx.i18n.t("conn.use")
      },
    },
  }
  return function HermesConnections() {
    return <ConnectionsPanel ctx={ctx} host={host} />
  }
}
