/**
 * Порт сессий диспетчера очереди поверх `AgentsStore`: те же сессии, что в дереве «Агентов»
 * (их видно и можно открыть), тот же путь создания, настроек и хода, что у окна чата.
 */
import type { AgentsStore } from "../store.ts"
import type { QueueAgents, SessionView } from "./dispatcher.ts"

/** Конец хода: `running` сначала должен появиться (Hermes: сообщение уходит сразу), затем пропасть. */
function settle(store: AgentsStore, key: string, startMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    let seen = store.openChat(key)?.state.running ?? false
    let stop = () => {}
    const check = () => {
      const chat = store.openChat(key)
      const c = store.connOf(key)
      const running = !!chat?.state.running
      if (running) seen = true
      if ((seen && !running) || !c?.connected) {
        stop()
        clearTimeout(timer)
        resolve()
      }
    }
    // Ход так и не начался (ACP: `send` уже дождался его конца): считать его законченным.
    const timer = setTimeout(() => {
      if (!seen) {
        stop()
        resolve()
      }
    }, startMs)
    stop = store.subscribe(check)
    check()
  })
}

/**
 * Агент ещё поднимается: идёт запуск (`connecting`) или связь в состоянии `starting`. У Hermes
 * `start` отвечает сразу, а подключение к gateway (и переподключение после разрыва) идёт в фоне
 * со статусом `starting`: это не падение агента.
 */
const starting = (c: { connecting: boolean; status: { state: string } | null }) => c.connecting || c.status?.state === "starting"

/** Дождаться конца запуска агента (не дольше `ms`); ответ: подключён ли он. */
export function waitConnected(store: AgentsStore, agent: string, ms = 60_000): Promise<boolean> {
  return new Promise((resolve) => {
    let stop = () => {}
    const done = (ok: boolean) => {
      stop()
      clearTimeout(timer)
      resolve(ok)
    }
    const check = () => {
      const c = store.conn(agent)
      if (c.connected) done(true)
      else if (!starting(c)) done(false)
    }
    const timer = setTimeout(() => done(store.conn(agent).connected), ms)
    stop = store.subscribe(check)
    check()
  })
}

export function storeAgents(store: AgentsStore): QueueAgents {
  return {
    async create(agent, cwd, o) {
      const c = store.conn(agent)
      if (!c.connected && !starting(c)) await store.connect(agent)
      if (!(await waitConnected(store, agent))) return null
      return store.newSession(agent, cwd, o.title, o.config, { tasks: o.tasks })
    },
    formConfig: (agent) => store.formConfig(agent),
    configOptions: (key) => store.openChat(key)?.state.configOptions ?? [],
    setConfig: (key, configId, value) => store.setConfig(key, configId, value),
    async turn(key, text) {
      const ok = await store.send(key, text)
      if (ok) await settle(store, key)
      return ok
    },
    view(key): SessionView | null {
      const c = store.connOf(key)
      if (!c) return null
      const idle = { connected: true, running: false, permissions: [], forms: [], needsLogin: false, lastReply: null }
      // Агент запускается, переподключается (Hermes после разрыва связи или перезапуска окна)
      // или ещё не запускался: рано судить о сессии.
      if (!c.connected && (starting(c) || !c.status)) return { ...idle, pending: true }
      const chat = store.openChat(key)
      if (c.connected && (!chat || (!chat.loaded && !chat.error))) {
        // Лента сессии ещё не прочитана (окно перезапущено): прочитать и подождать.
        void store.open(key)
        return { ...idle, pending: true }
      }
      if (!chat) return null
      const reply = [...chat.state.items].reverse().find((i) => i.kind === "assistant")
      return {
        connected: c.connected,
        running: chat.state.running,
        permissions: chat.permissions,
        forms: chat.forms.map((f) => ({ requestId: f.requestId, title: f.message })),
        needsLogin: c.needsLogin,
        lastReply: reply && reply.kind === "assistant" ? reply.text || null : null,
      }
    },
    answerPermission: (key, requestId, optionId) => store.answerPermission(key, requestId, optionId),
    cancel: (key) => store.cancel(key),
    cwdOf: (key) => store.cwdOf(key),
  }
}
