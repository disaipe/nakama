/**
 * `ctx.hermes`: чат с Hermes (этот компьютер, SSH, адрес) через соединение ядра (`src-tauri/src/hermes/`).
 * Одобрение программы и подключений, пароль входа и пароли sudo/секреты спрашивает ядро: плагин их не видит.
 */
import { Channel, invoke } from "@tauri-apps/api/core"
import {
  HermesError,
  type ConfirmOptions,
  type Dispose,
  type HermesConnection,
  type HermesConnectionOptions,
  type HermesErrorCode,
  type HermesEvent,
  type HermesSshHost,
  type HermesProgram,
  type HermesRequest,
  type HermesStatus,
  type PluginHermes,
} from "@nakama/plugin-api"

import i18n from "@/i18n"
import { detail } from "./agents-host"
import { Store } from "@/lib/store"

const CODES: readonly HermesErrorCode[] = ["not_found", "not_approved", "declined", "sign_in", "denied", "invalid", "gateway", "timeout", "disconnected", "io"]

/** Ошибка Rust-команды `hermes_*` (`{ code, message, gateway? }`) → HermesError. */
function toHermesError(e: unknown): Error {
  const raw = e as { code?: string; message?: string; gateway?: HermesError["gateway"] } | null
  if (raw && typeof raw === "object" && CODES.includes(raw.code as HermesErrorCode)) {
    return new HermesError(raw.code as HermesErrorCode, raw.message ?? String(raw.code), raw.gateway ?? null)
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toHermesError(e)
  }
}

/** Сообщение соединения ядра (`hermes_connect`, `events`). */
type Message =
  | { kind: "status"; status: HermesStatus }
  | { kind: "event"; event: HermesEvent }
  | { kind: "request"; id: string | number; method: string; params: Record<string, unknown> }

/** Пароль sudo, секрет для агента или пароль входа: спрашивает диалог ядра, ответ уходит прямо в Rust. */
export interface HermesSecretRequest {
  pluginId: string
  pluginName: string
  connection: string | null
  profile: string | null
  id: string | number
  /** `signIn`: пароль подключения «адрес» (`prompt`: адрес, `envVar`: пользователь). */
  kind: "sudo" | "secret" | "signIn"
  /** Команда (sudo) или вопрос навыка (secret). */
  prompt: string
  /** Переменная окружения секрета. */
  envVar: string | null
}
export const hermesSecretDialog = new Store<HermesSecretRequest | null>(null)

/** Ответы диалога входа (`kind: "signIn"`): по id запроса. */
const signInAnswers = new Map<string | number, (value: string | null) => void>()

function respondSecret(req: HermesSecretRequest, value: string | null) {
  if (req.kind === "signIn") {
    signInAnswers.get(req.id)?.(value)
    signInAnswers.delete(req.id)
    return
  }
  // Отмена считается ошибкой: агент сразу получает «нет ответа», а не ждёт до своего срока.
  const body = value == null ? { error: { code: -32000, message: "cancelled by the user" } } : { result: { value } }
  void invoke("hermes_respond", { plugin: req.pluginId, connection: req.connection, profile: req.profile, id: req.id, body }).catch(() => {})
}

/** Ответ диалога (`null`: отмена). */
export function answerHermesSecret(value: string | null) {
  const req = hermesSecretDialog.get()
  if (!req) return
  hermesSecretDialog.set(null)
  respondSecret(req, value)
}

function showSecret(req: HermesSecretRequest) {
  const prev = hermesSecretDialog.get()
  if (prev) respondSecret(prev, null)
  hermesSecretDialog.set(req)
}

/** Выключили плагин: его вопрос больше некому показывать. */
export function closeHermesDialogs(pluginId: string) {
  const req = hermesSecretDialog.get()
  if (req?.pluginId === pluginId) answerHermesSecret(null)
}

interface Deps {
  id: string
  name: string
  /** Регистрация очистки при выключении плагина (`track` из host.ts). */
  track: (d: Dispose) => Dispose
  /** Обёртка обработчика: исключение плагина не уходит в приложение. */
  guard: <A extends unknown[]>(fn: (...args: A) => unknown) => (...args: A) => void
  confirm: (pluginId: string, options: ConfirmOptions) => Promise<boolean>
}

/** Подключение с отпечатком (отпечаток нужен только ядру для одобрения). */
type ConnectionInfo = HermesConnection & { fingerprint: string }

const stripConnection = ({ fingerprint: _f, ...c }: ConnectionInfo): HermesConnection => c

let signInSeq = 0

export function createHermes({ id, name, track, guard, confirm }: Deps): PluginHermes {
  const conn = (o?: HermesConnectionOptions) => o?.connection ?? "local"
  const key = (o?: HermesConnectionOptions) => `${conn(o)}\0${o?.profile ?? ""}`
  const statuses = new Map<string, HermesStatus>()
  const statusListeners = new Map<string, Set<(s: HermesStatus) => void>>()
  const eventListeners = new Map<string, Set<(e: HermesEvent) => void>>()
  const requestListeners = new Map<string, Set<(r: HermesRequest) => void>>()
  let connected = false

  const listen = <T>(map: Map<string, Set<(v: T) => void>>, options: HermesConnectionOptions | undefined, listener: (v: T) => void): Dispose => {
    const fn = guard(listener)
    const k = key(options)
    let set = map.get(k)
    if (!set) map.set(k, (set = new Set()))
    set.add(fn)
    return track(() => {
      set.delete(fn)
    })
  }

  const receive = (connection: string, profile: string | null) => (m: Message) => {
    const k = key({ connection, profile })
    if (m.kind === "status") {
      statuses.set(k, m.status)
      statusListeners.get(k)?.forEach((fn) => fn(m.status))
    } else if (m.kind === "event") {
      if (m.event.type === "request.cancel") {
        const req = hermesSecretDialog.get()
        if (req?.pluginId === id && key(req) === k && String(req.id) === String(m.event.payload.id)) hermesSecretDialog.set(null)
      }
      eventListeners.get(k)?.forEach((fn) => fn(m.event))
    } else if (m.method === "sudo" || m.method === "secret") {
      const p = m.params
      showSecret({
        pluginId: id,
        pluginName: name,
        connection,
        profile,
        id: m.id,
        kind: m.method,
        prompt: String((m.method === "sudo" ? p.command : p.prompt) ?? ""),
        envVar: typeof p.env_var === "string" ? p.env_var : null,
      })
    } else if (m.method === "approval" || m.method === "clarify") {
      const req: HermesRequest = { id: m.id, method: m.method, params: m.params }
      requestListeners.get(k)?.forEach((fn) => fn(req))
    }
  }

  const connectionInfo = async (connection: string) => {
    const list = await call<ConnectionInfo[]>("hermes_connections", {})
    const c = list.find((x) => x.id === connection)
    if (!c) throw new HermesError("not_found", "no such Hermes connection")
    return c
  }

  /** Программа или подключение не одобрены: показать, что именно запустится, и спросить. Согласие запоминает Rust (отпечаток). */
  const approve = async (connection: string): Promise<boolean> => {
    if (connection !== "local") {
      const c = await connectionInfo(connection)
      const program = c.kind === "ssh" ? c.program || "hermes" : ""
      const ok = await confirm(id, {
        title: i18n.t("hermes.approveRemoteTitle"),
        description: i18n.t(c.kind === "ssh" ? "hermes.approveSshIntro" : "hermes.approveUrlIntro", { plugin: name }),
        details:
          c.kind === "ssh"
            ? [detail("connection", c.name), detail("host", c.host, true), detail("command", `${program} gateway attach`, true)]
            : c.kind === "url"
              ? [detail("connection", c.name), detail("address", c.url, true), detail("user", c.username)]
              : [detail("connection", c.name)],
        note: i18n.t(c.kind === "ssh" ? "hermes.approveSshNote" : "hermes.approveUrlNote", { program }),
        confirmLabel: i18n.t("hermes.approveRun"),
      })
      if (ok) await call("hermes_approve_connection", { id: connection, fingerprint: c.fingerprint })
      return ok
    }
    const info = await call<HermesProgram & { fingerprint: string | null }>("hermes_program", {})
    if (!info.path || !info.fingerprint) throw new HermesError("not_found", "Hermes is not installed (no hermes program)")
    const ok = await confirm(id, {
      title: i18n.t("hermes.approveTitle"),
      description: i18n.t("hermes.approveIntro", { plugin: name }),
      details: [detail("command", `${info.path} gateway attach`, true)],
      note: i18n.t("hermes.approveNote"),
      confirmLabel: i18n.t("hermes.approveRun"),
    })
    if (ok) await call("hermes_approve", { fingerprint: info.fingerprint })
    return ok
  }

  /** Пароль подключения «адрес»: в диалоге ядра; ошибка входа: снова диалог с причиной. `false`: отмена. */
  const signIn = async (connection: string): Promise<boolean> => {
    const c = await connectionInfo(connection)
    if (c.kind !== "url") throw new HermesError("invalid", "this connection has no sign-in")
    let reason = ""
    for (;;) {
      const reqId = `signin-${++signInSeq}`
      const password = await new Promise<string | null>((resolve) => {
        signInAnswers.set(reqId, resolve)
        showSecret({
          pluginId: id,
          pluginName: name,
          connection,
          profile: null,
          id: reqId,
          kind: "signIn",
          prompt: reason ? `${c.url}\n\n${reason}` : c.url,
          envVar: `${c.name} · ${c.username}`,
        })
      })
      if (password == null) return false
      try {
        await call("hermes_sign_in", { connection, password })
        return true
      } catch (e) {
        if (!(e instanceof HermesError) || e.code !== "sign_in") throw e
        reason = e.message
      }
    }
  }

  const connectOnce = (connection: string, profile: string | null) => {
    const events = new Channel<Message>()
    events.onmessage = receive(connection, profile)
    return call<HermesStatus>("hermes_connect", { plugin: id, connection, profile, events })
  }

  const args = (o?: HermesConnectionOptions) => ({ plugin: id, connection: conn(o), profile: o?.profile ?? null })

  return {
    connect: async (options) => {
      const connection = conn(options)
      const profile = options?.profile ?? null
      if (!connected) {
        connected = true
        // Выключили плагин: его соединения закрываются (сессии живут в Hermes).
        track(() => {
          void invoke("hermes_disconnect", { plugin: id, connection: null, profile: null, all: true }).catch(() => {})
          closeHermesDialogs(id)
        })
      }
      // Одобрение, затем вход: каждый шаг один раз, отказ означает ошибку.
      for (let step = 0; ; step++) {
        try {
          return await connectOnce(connection, profile)
        } catch (e) {
          if (!(e instanceof HermesError) || step > 2) throw e
          if (e.code === "not_approved") {
            if (!(await approve(connection))) throw new HermesError("declined", "the user declined to connect to Hermes")
          } else if (e.code === "sign_in") {
            if (!(await signIn(connection))) throw new HermesError("sign_in", "the user did not sign in to Hermes")
          } else throw e
        }
      }
    },
    status: async (options) => statuses.get(key(options)) ?? (await call<HermesStatus | null>("hermes_status", args(options))),
    onStatus: (listener, options) => listen(statusListeners, options, listener),
    request: <T>(method: string, params?: object, options?: HermesConnectionOptions & { timeoutMs?: number }) =>
      call<T>("hermes_request", { ...args(options), method, params: params ?? null, timeoutMs: options?.timeoutMs ?? null }),
    onEvent: (listener, options) => listen(eventListeners, options, listener),
    onRequest: (listener, options) => listen(requestListeners, options, listener),
    respond: (requestId, result, options) => call("hermes_respond", { ...args(options), id: requestId, body: { result } }),
    disconnect: (options) => call("hermes_disconnect", { ...args(options), all: false }),
    connections: async () => (await call<ConnectionInfo[]>("hermes_connections", {})).map(stripConnection),
    saveConnection: async (c) => stripConnection(await call<ConnectionInfo>("hermes_save_connection", { connection: { ...c, id: c.id ?? "" } })),
    removeConnection: (connectionId) => call("hermes_remove_connection", { id: connectionId }),
    signIn: (connectionId) => signIn(connectionId),
    signOut: (connectionId) => call("hermes_sign_out", { connection: connectionId }),
    sshHosts: () => call<HermesSshHost[]>("hermes_ssh_hosts", {}),
    listDirs: (path, options) => call("hermes_list_dirs", { connection: conn(options), profile: options?.profile ?? null, path }),
    defaultCwd: (options) => call<string | null>("hermes_default_cwd", { connection: conn(options), profile: options?.profile ?? null }),
    program: async () => {
      const { fingerprint: _f, ...info } = await call<HermesProgram & { fingerprint?: string | null }>("hermes_program", {})
      return info
    },
    setProgram: async (program) => {
      const { fingerprint: _f, ...info } = await call<HermesProgram & { fingerprint?: string | null }>("hermes_set_program", { program })
      return info
    },
    pickFiles: (options) => call<string[]>("hermes_pick_files", { plugin: id, title: options?.title ?? null }),
    clipboardFiles: () => call<string[]>("hermes_clipboard_files", { plugin: id }),
    clipboardImage: () => call<string | null>("hermes_clipboard_image", {}),
    pickFolder: (options) => call<string | null>("hermes_pick_folder", { title: options?.title ?? null }),
    readImage: (path, options) => call<string>("hermes_read_image", { ...args(options), path }),
    readPreview: (path, options) => call<string>("hermes_read_preview", { connection: conn(options), profile: options?.profile ?? null, path }),
    resolvePath: (path, options) => call<string>("hermes_resolve_path", { ...args(options), session: options?.session ?? null, path }),
    readText: (path, options) => call<{ path: string; text: string }>("hermes_read_text", { ...args(options), session: options?.session ?? null, path }),
    openFolder: (path) => call<void>("hermes_open_folder", { path }),
    openFile: (path) => call<void>("hermes_open_file", { path }),
  }
}
