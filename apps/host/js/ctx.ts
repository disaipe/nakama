/**
 * `ctx` логики плагина agents в `nakama-host` (без окна): методы ядра через мост (`bridge.ts`),
 * имена и аргументы те же, что у окна (apps/desktop/src/plugins/{agents,hermes,companion}-host.ts).
 *
 * Отличия от окна:
 * - Одобрений и диалогов нет: агентов, Hermes и связь с телефоном одобряет и включает командная
 *   строка (`nakama-host agents approve`, `hermes approve`, `phone enable`). Не одобренный
 *   агент не запускается (`declined`), подтверждения логики отвечают «нет».
 * - Интерфейсные части (`ui`, `tabs`, `pages`, `spaces`, `sidebar`, `commands`) заглушки:
 *   вкладок и страниц нет, уведомления уходят в журнал.
 * - Настройки и состояние вида держит ядро (`settings/plugins/agents.json`, `state/agents.json`):
 *   ключи меняются по одному, правки командной строки приходят событием `settings`.
 */
import {
  AgentError,
  HermesError,
  SyncError,
  type AgentErrorCode,
  type AgentEvent,
  type AgentInfo,
  type AgentRequest,
  type AgentStatus,
  type CompanionLiveEvent,
  type CompanionStatus,
  type HermesErrorCode,
  type HermesEvent,
  type HermesRequest,
  type HermesStatus,
  type PluginContext,
  type SyncErrorCode,
  type SyncStatus,
  type Translations,
} from "@nakama/plugin-api"

import type { Bridge, Message } from "./bridge.ts"

export const PLUGIN = "agents"

type Json = Record<string, unknown>

const AGENT_CODES: readonly AgentErrorCode[] = ["not_found", "not_approved", "declined", "denied", "invalid", "agent", "timeout", "disconnected", "busy", "unsupported", "io"]
const HERMES_CODES: readonly HermesErrorCode[] = ["not_found", "not_approved", "declined", "sign_in", "denied", "invalid", "gateway", "timeout", "disconnected", "io"]
const SYNC_CODES: readonly SyncErrorCode[] = ["offline", "unauthorized", "not_found", "invalid", "wrong_password", "denied", "refused", "server", "io", "unsupported"]

type Raw = { code?: string; message?: string; agent?: AgentError["agent"]; gateway?: HermesError["gateway"] } | null

const errorOf = (e: unknown) => (e instanceof Error ? e : new Error(typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e)))

function agentError(e: unknown): Error {
  const raw = e as Raw
  if (raw && typeof raw === "object" && AGENT_CODES.includes(raw.code as AgentErrorCode)) return new AgentError(raw.code as AgentErrorCode, raw.message ?? String(raw.code), raw.agent ?? null)
  return errorOf(e)
}

function hermesError(e: unknown): Error {
  const raw = e as Raw
  if (raw && typeof raw === "object" && HERMES_CODES.includes(raw.code as HermesErrorCode)) return new HermesError(raw.code as HermesErrorCode, raw.message ?? String(raw.code), raw.gateway ?? null)
  return errorOf(e)
}

function syncError(e: unknown): Error {
  const raw = e as Raw
  if (raw && typeof raw === "object" && SYNC_CODES.includes(raw.code as SyncErrorCode)) return new SyncError(raw.code as SyncErrorCode, raw.message ?? String(raw.code))
  return errorOf(e)
}

/** Журнал в stderr (journald у службы). */
export const log = {
  info: (...args: unknown[]) => console.error("[agents]", ...args),
  warn: (...args: unknown[]) => console.error("[agents] warn:", ...args),
  error: (...args: unknown[]) => console.error("[agents] error:", ...args),
}

/** Документ ключей (настройки или состояние вида): значения из ядра, запись по ключу. */
export class KeyDoc {
  private data: Json
  private listeners = new Set<() => void>()
  private write: (key: string, value: unknown) => void
  constructor(initial: Json, write: (key: string, value: unknown) => void) {
    this.data = { ...initial }
    this.write = write
  }
  get<T>(key: string, fallback: T): T {
    return key in this.data && this.data[key] !== null ? (this.data[key] as T) : fallback
  }
  set<T>(key: string, value: T) {
    if (JSON.stringify(this.data[key]) === JSON.stringify(value)) return
    if (value === undefined) delete this.data[key]
    else this.data[key] = value
    this.write(key, value)
    this.emit()
  }
  /** Ключи, изменённые не логикой (командная строка): `null`: ключ удалён. */
  apply(patch: Json) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete this.data[k]
      else this.data[k] = v
    }
    this.emit()
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }
  private emit() {
    this.listeners.forEach((fn) => fn())
  }
}

/** Переводы плагина: язык из `LANG`, интерполяция `{{name}}` и множественные формы, как в окне. */
export function createI18n(language: string): PluginContext["i18n"] {
  const resources: Translations[] = []
  const lookup = (lang: string, key: string) => {
    for (let i = resources.length - 1; i >= 0; i--) {
      const v = resources[i][lang]?.[key]
      if (v !== undefined) return v
    }
    return undefined
  }
  const t = (key: string, values?: Record<string, unknown>) => {
    let raw: string | undefined
    if (values && typeof values.count === "number") {
      const form = new Intl.PluralRules(language).select(values.count)
      raw = lookup(language, `${key}_${form}`) ?? lookup(language, `${key}_other`) ?? lookup("en", `${key}_other`)
    }
    raw ??= lookup(language, key) ?? lookup("en", key) ?? key
    return values ? raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (name in values ? String(values[name]) : m)) : raw
  }
  return {
    language,
    t,
    addTranslations(r: Translations) {
      resources.push(r)
      return () => void resources.splice(resources.indexOf(r), 1)
    },
    subscribe: () => () => {},
  } as unknown as PluginContext["i18n"]
}

type Listeners<T> = Map<string, Set<(v: T) => void>>

function listenTo<T>(map: Listeners<T>, key: string, fn: (v: T) => void) {
  let set = map.get(key)
  if (!set) map.set(key, (set = new Set()))
  set.add(fn)
  return () => void set.delete(fn)
}

/** Обработчик логики: исключение не роняет процесс, а уходит в журнал. */
const guard =
  <A extends unknown[]>(fn: (...args: A) => unknown) =>
  (...args: A) => {
    try {
      const r = fn(...args)
      if (r instanceof Promise) r.catch((e: unknown) => log.error(e))
    } catch (e) {
      log.error(e)
    }
  }

function createAgents(bridge: Bridge): PluginContext["agents"] {
  const call = async <T>(cmd: string, args: Json = {}) => {
    try {
      return await bridge.call<T>(cmd, { plugin: PLUGIN, ...args })
    } catch (e) {
      throw agentError(e)
    }
  }
  const statuses = new Map<string, AgentStatus>()
  const statusListeners: Listeners<AgentStatus> = new Map()
  const eventListeners: Listeners<AgentEvent> = new Map()
  const requestListeners: Listeners<AgentRequest> = new Map()
  const waiting = new Map<string, () => void>()
  const marked = new Set<string>()
  const replyMark = (ticket: string) => (marked.delete(ticket) ? Promise.resolve() : new Promise<void>((resolve) => waiting.set(ticket, resolve)))
  type Raw = Omit<AgentInfo, "source"> & { fingerprint?: string | null; source?: string | null }
  const strip = ({ fingerprint: _f, source, ...info }: Raw): AgentInfo => ({ ...info, source: source ?? null })
  /** Канал процесса агента: один на агента (повторное подключение заменяет его). */
  const channels = new Map<string, () => void>()
  const receive = (agent: string) => (data: unknown) => {
    const m = data as { kind: string; status?: AgentStatus; method?: string; params?: Json | null; id?: string; ticket?: string }
    if (m.kind === "reply" && m.ticket) {
      const resolve = waiting.get(m.ticket)
      waiting.delete(m.ticket)
      if (resolve) resolve()
      else marked.add(m.ticket)
    } else if (m.kind === "status" && m.status) {
      statuses.set(agent, m.status)
      statusListeners.get(agent)?.forEach((fn) => fn(m.status!))
    } else if (m.kind === "event") {
      const event: AgentEvent = { method: m.method ?? "", params: m.params ?? {} }
      eventListeners.get(agent)?.forEach((fn) => fn(event))
    } else if (m.kind === "request") {
      const request: AgentRequest = { id: m.id ?? "", method: m.method ?? "", params: m.params ?? {} }
      requestListeners.get(agent)?.forEach((fn) => fn(request))
    }
  }
  const connect = async (agent: string) => {
    channels.get(agent)?.()
    const ch = bridge.channel(receive(agent))
    channels.set(agent, ch.close)
    try {
      return await call<AgentStatus>("agents_connect", { agent, events: ch.id })
    } catch (e) {
      ch.close()
      if (e instanceof AgentError && e.code === "not_approved") {
        log.warn(`agent ${agent} is not approved: nakama-host agents approve ${agent}`)
        throw new AgentError("declined", "the agent is not approved on this host (nakama-host agents approve)")
      }
      throw e
    }
  }
  const denied = () => Promise.reject(new AgentError("denied", "not available without the app window"))
  return {
    list: async () => (await call<Raw[]>("agents_list")).map(strip),
    save: async (agent) => strip(await call<Raw>("agents_save", { agent: { id: "", args: [], envFile: "", ...agent } })),
    remove: (agent) => call("agents_remove", { agent }),
    checkEnv: (agent) => call<number>("agents_check_env", { agent }),
    connect,
    status: async (agent) => statuses.get(agent) ?? (await call<AgentStatus | null>("agents_status", { agent })),
    onStatus: (agent, fn) => listenTo(statusListeners, agent, guard(fn)),
    request: async <T>(agent: string, method: string, params?: object, options?: { timeoutMs?: number }) => {
      const ticket = crypto.randomUUID()
      const result = await call<T>("agents_request", { agent, method, params: params ?? null, timeoutMs: options?.timeoutMs ?? null, ticket })
      await replyMark(ticket)
      return result
    },
    onEvent: (agent, fn) => listenTo(eventListeners, agent, guard(fn)),
    onRequest: (agent, fn) => listenTo(requestListeners, agent, guard(fn)),
    respond: (agent, id, answer) => call("agents_respond", { agent, id, body: answer }),
    disconnect: async (agent) => {
      await call("agents_disconnect", { agent })
      statuses.delete(agent)
    },
    pickFolder: denied,
    pickFiles: denied,
    clipboardFiles: denied,
    clipboardImage: denied,
    listDir: (path) => call("agents_list_dir", { path }),
    readImage: (path) => call<string>("agents_read_image", { path }),
    readText: (path) => call("agents_read_text", { path }),
    saveFile: (path, base64) => call<string>("agents_save_file", { path, data: base64 }),
    openFile: denied,
    openFolder: denied,
    catalog: (options) => call("agents_catalog", { refresh: options?.refresh ?? false }),
    skills: () => call("agents_skills"),
    // Установка и удаление агентов каталога: командной строкой (`nakama-host agents install`).
    install: () => Promise.reject(new AgentError("declined", "install agents with nakama-host agents install")),
    uninstall: () => Promise.reject(new AgentError("declined", "remove agents with nakama-host agents remove")),
  } as PluginContext["agents"]
}

function createHermes(bridge: Bridge): PluginContext["hermes"] {
  const call = async <T>(cmd: string, args: Json = {}) => {
    try {
      return await bridge.call<T>(cmd, { plugin: PLUGIN, ...args })
    } catch (e) {
      throw hermesError(e)
    }
  }
  type Options = { connection?: string | null; profile?: string | null } | undefined
  const conn = (o: Options) => o?.connection ?? "local"
  const key = (o: Options) => `${conn(o)}\0${o?.profile ?? ""}`
  const statuses = new Map<string, HermesStatus>()
  const statusListeners: Listeners<HermesStatus> = new Map()
  const eventListeners: Listeners<HermesEvent> = new Map()
  const requestListeners: Listeners<HermesRequest> = new Map()
  const channels = new Map<string, () => void>()
  const args = (o: Options) => ({ connection: conn(o), profile: o?.profile ?? null })
  const strip = <T extends { fingerprint?: unknown }>({ fingerprint: _f, ...rest }: T) => rest
  const denied = () => Promise.reject(new HermesError("denied", "not available without the app window"))
  return {
    program: async () => strip(await call<Json>("hermes_program")),
    setProgram: async (program: string) => strip(await call<Json>("hermes_set_program", { program })),
    connections: async () => (await call<Json[]>("hermes_connections")).map(strip),
    sshHosts: () => call("hermes_ssh_hosts"),
    connect: async (o: Options) => {
      const k = key(o)
      channels.get(k)?.()
      const ch = bridge.channel((data) => {
        const m = data as { kind: string; status?: HermesStatus; event?: HermesEvent; id?: string | number; method?: string; params?: Json }
        if (m.kind === "status" && m.status) {
          statuses.set(k, m.status)
          statusListeners.get(k)?.forEach((fn) => fn(m.status!))
        } else if (m.kind === "event" && m.event) eventListeners.get(k)?.forEach((fn) => fn(m.event!))
        else if (m.kind === "request") requestListeners.get(k)?.forEach((fn) => fn({ id: m.id ?? "", method: m.method ?? "", params: m.params ?? {} } as HermesRequest))
      })
      channels.set(k, ch.close)
      try {
        return await call<HermesStatus>("hermes_connect", { ...args(o), events: ch.id })
      } catch (e) {
        ch.close()
        if (e instanceof HermesError && e.code === "not_approved") throw new HermesError("declined", "Hermes is not approved on this host (nakama-host hermes approve)")
        throw e
      }
    },
    status: async (o: Options) => statuses.get(key(o)) ?? (await call<HermesStatus | null>("hermes_status", args(o))),
    onStatus: (fn: (s: HermesStatus) => void, o?: Options) => listenTo(statusListeners, key(o), guard(fn)),
    onEvent: (fn: (e: HermesEvent) => void, o?: Options) => listenTo(eventListeners, key(o), guard(fn)),
    onRequest: (fn: (r: HermesRequest) => void, o?: Options) => listenTo(requestListeners, key(o), guard(fn)),
    request: (method: string, params?: object, options?: Options & { timeoutMs?: number }) =>
      call("hermes_request", { ...args(options), method, params: params ?? null, timeoutMs: options?.timeoutMs ?? null }),
    respond: (id: string | number, body: unknown, o?: Options) => call("hermes_respond", { ...args(o), id, body }),
    disconnect: async (o?: Options) => {
      await call("hermes_disconnect", args(o))
      statuses.delete(key(o))
    },
    readImage: (path: string, o?: Options) => call("hermes_read_image", { ...args(o), path }),
    readPreview: (path: string, o?: Options) => call("hermes_read_preview", { ...args(o), path }),
    resolvePath: (path: string, o?: Options & { session?: string | null }) => call("hermes_resolve_path", { ...args(o), session: o?.session ?? null, path }),
    readText: (path: string, o?: Options & { session?: string | null }) => call("hermes_read_text", { ...args(o), session: o?.session ?? null, path }),
    listDirs: (path: string, o: Options) => call("hermes_list_dirs", { ...args(o), path }),
    defaultCwd: (o: Options) => call("hermes_default_cwd", args(o)),
    saveConnection: () => Promise.reject(new HermesError("denied", "not available on nakama-host")),
    removeConnection: () => Promise.reject(new HermesError("denied", "not available on nakama-host")),
    signIn: async () => false,
    signOut: (id: string) => call("hermes_sign_out", { connection: id }),
    pickFiles: denied,
    pickFolder: denied,
    clipboardFiles: denied,
    clipboardImage: denied,
    openFile: denied,
    openFolder: denied,
  } as unknown as PluginContext["hermes"]
}

function createCompanion(bridge: Bridge): PluginContext["companion"] {
  const call = async <T>(cmd: string, args: Json = {}) => {
    try {
      return await bridge.call<T>(cmd, { plugin: PLUGIN, ...args })
    } catch (e) {
      throw syncError(e)
    }
  }
  type RawStatus = SyncStatus & { plugin?: string; binding?: string }
  const toStatus = ({ plugin: _p, binding: _b, ...s }: RawStatus) => s as CompanionStatus
  const liveListeners = new Set<(e: CompanionLiveEvent) => void>()
  bridge.on("live", (msg: Message) => {
    const raw = msg.data as { kind: string; others?: string[]; device?: string; time?: number; text?: string; error?: Raw }
    let ev: CompanionLiveEvent | null
    if (raw.kind === "message") {
      try {
        ev = { kind: "message", device: raw.device ?? "", time: raw.time ?? 0, value: JSON.parse(raw.text ?? "null") as unknown }
      } catch {
        ev = null
      }
    } else if (raw.kind === "closed") ev = { kind: "closed", error: raw.error ? new SyncError((raw.error.code ?? "io") as SyncErrorCode, raw.error.message ?? "") : null }
    else ev = raw as CompanionLiveEvent
    if (ev) for (const fn of liveListeners) fn(ev)
  })
  return {
    status: async () => {
      const s = await call<RawStatus | null>("companion_status")
      return s ? toStatus(s) : null
    },
    enable: () => Promise.reject(new SyncError("denied", "enable the phone link with nakama-host phone enable")),
    disable: () => call("companion_disable"),
    read: async <T>(path: string) => {
      const text = await call<string | null>("companion_read", { path })
      return text == null ? null : (JSON.parse(text) as T)
    },
    write: (path: string, value: unknown) => call<boolean>("companion_write", { path, text: JSON.stringify(value) }),
    remove: (path: string) => call<boolean>("companion_remove", { path }),
    list: (dir = "") => call<string[]>("companion_list", { dir }),
    syncNow: () => call("companion_sync"),
    onStatus: (fn: (s: CompanionStatus) => void) =>
      bridge.on("sync", (msg) => {
        const s = msg.data as RawStatus
        if (s?.plugin === `companion:${PLUGIN}`) guard(fn)(toStatus(s))
      }),
    live: {
      supported: () => call<boolean>("companion_live_supported"),
      send: (value: unknown) => call<number>("companion_live_send", { text: JSON.stringify(value) }),
      listen: (fn: (e: CompanionLiveEvent) => void) => {
        const g = guard(fn)
        liveListeners.add(g)
        if (liveListeners.size === 1) void call("companion_live_listen", { on: true }).catch((e: unknown) => log.warn("live listen:", e))
        return () => {
          if (!liveListeners.delete(g) || liveListeners.size) return
          void call("companion_live_listen", { on: false }).catch(() => {})
        }
      },
    },
  } as unknown as PluginContext["companion"]
}

export interface HostContext {
  ctx: PluginContext
  settings: KeyDoc
  state: KeyDoc
  /** Выключение логики: обработчики `onDispose`. */
  dispose(): void
}

/** `ctx` хоста. `settings`/`state`: значения из ядра на старте. */
export function createHostContext(bridge: Bridge, init: { settings: Json; state: Json; language: string }): HostContext {
  const settings = new KeyDoc(init.settings, (key, value) => void bridge.call("settings_set", value === undefined ? { key } : { key, value }).catch((e: unknown) => log.warn("settings:", e)))
  const state = new KeyDoc(init.state, (key, value) => void bridge.call("state_set", value === undefined ? { key } : { key, value }).catch((e: unknown) => log.warn("state:", e)))
  const disposers: (() => void)[] = []
  const none = () => () => {}
  const ctx = {
    id: PLUGIN,
    log,
    i18n: createI18n(init.language),
    settings: {
      get: <T>(k: string, fallback: T) => settings.get(k, fallback),
      set: <T>(k: string, v: T) => settings.set(k, v),
      subscribe: settings.subscribe,
      define: none,
      registerPanel: none,
      open: () => {},
    },
    state: {
      get: <T>(k: string, fallback: T) => state.get(k, fallback),
      set: <T>(k: string, v: T) => state.set(k, v),
      subscribe: state.subscribe,
      // Окно переносило ключи из настроек; у хоста настройки и состояние с самого начала раздельны.
      moveFromSettings: (keys: readonly string[]) => {
        for (const k of keys) {
          const v = settings.get<unknown>(k, undefined)
          if (v === undefined) continue
          if (state.get<unknown>(k, undefined) === undefined) state.set(k, v)
          settings.set(k, undefined)
        }
      },
    },
    agents: createAgents(bridge),
    hermes: createHermes(bridge),
    companion: createCompanion(bridge),
    sync: {
      deviceName: () => bridge.call<string>("sync_device_name"),
      accounts: async () => {
        try {
          return await bridge.call("sync_accounts")
        } catch (e) {
          throw syncError(e)
        }
      },
    },
    ui: {
      toast: (message: string, options?: { description?: string }) => log.info("toast:", message, options?.description ?? ""),
      confirm: async () => false,
      desktopNotify: async () => false,
      contextMenu: () => {},
      openUrl: async () => {},
    },
    tabs: {
      open: () => {},
      close: () => {},
      update: () => {},
      retarget: () => {},
      list: () => [],
      shown: () => [],
      subscribe: none,
      setBusy: () => {},
      active: () => null,
      folder: () => null,
    },
    pages: { current: () => null, subscribe: none, register: none, openFile: () => {} },
    spaces: { isOpen: () => false, subscribe: none, register: none, setBadge: () => {} },
    sidebar: { addItem: none, addSection: none, refresh: () => {} },
    commands: { has: () => false, execute: () => Promise.reject(new Error("no commands in nakama-host")), register: none },
    app: { isFocused: () => false, fontSize: () => 16, onFontSizeChange: none, onBeforeClose: none },
    onDispose: (fn: () => void) => void disposers.push(fn),
  }
  bridge.on("settings", (msg) => settings.apply((msg.data ?? {}) as Json))
  return {
    ctx: ctx as unknown as PluginContext,
    settings,
    state,
    dispose: () => {
      for (const fn of disposers.splice(0)) {
        try {
          fn()
        } catch (e) {
          log.warn("dispose:", e)
        }
      }
    },
  }
}
