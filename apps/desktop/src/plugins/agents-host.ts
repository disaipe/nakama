/**
 * `ctx.agents`: агенты по Agent Client Protocol через процесс в ядре (`src-tauri/src/acp/`).
 * Одобрение запуска спрашивает ядро (что именно запустится); отпечаток плагину не отдаётся.
 */
import { Channel, invoke } from "@tauri-apps/api/core"
import {
  AgentError,
  type AgentCatalogEntry,
  type AgentErrorCode,
  type AgentEvent,
  type AgentInfo,
  type AgentInstallProgress,
  type AgentRequest,
  type AgentStatus,
  type ConfirmDetail,
  type ConfirmOptions,
  type Dispose,
  type PluginAgents,
  type SkillsReport,
} from "@nakama/plugin-api"

import i18n, { type DetailKey } from "@/i18n"

const CODES: readonly AgentErrorCode[] = ["not_found", "not_approved", "declined", "denied", "invalid", "agent", "timeout", "disconnected", "busy", "unsupported", "io"]

/** Ошибка Rust-команды `agents_*` (`{ code, message, agent? }`) → AgentError. */
function toAgentError(e: unknown): Error {
  const raw = e as { code?: string; message?: string; agent?: AgentError["agent"] } | null
  if (raw && typeof raw === "object" && CODES.includes(raw.code as AgentErrorCode)) {
    return new AgentError(raw.code as AgentErrorCode, raw.message ?? String(raw.code), raw.agent ?? null)
  }
  return e instanceof Error ? e : new Error(String(e))
}

async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e) {
    throw toAgentError(e)
  }
}

/** Сообщение процесса агента (`agents_connect`, `events`). */
type Message =
  | { kind: "status"; status: AgentStatus }
  | { kind: "event"; method: string; params: Record<string, unknown> | null }
  | { kind: "request"; id: string; method: string; params: Record<string, unknown> | null }
  /** Агент ответил на запрос с этой меткой; все уведомления до ответа уже пришли этим каналом. */
  | { kind: "reply"; ticket: string }

/** Запись с отпечатком: отпечаток нужен только ядру для одобрения. `source` Rust не пишет, если его нет. */
type RawInfo = Omit<AgentInfo, "source"> & { fingerprint: string | null; source?: string | null }

const strip = ({ fingerprint: _f, source, ...info }: RawInfo): AgentInfo => ({ ...info, source: source ?? null })

const kilobytes = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`

export const detail = (key: DetailKey, value: string, mono = false): ConfirmDetail => ({ label: i18n.t(`dialog.detail.${key}`), value, mono })

/** Как показать запуск в диалоге одобрения: аргументы с пробелами в кавычках. */
export function commandLine(program: string, args: readonly string[]): string {
  const quote = (a: string) => (a === "" || /[\s"'\\$`]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)
  return [program, ...args].map(quote).join(" ")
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

export function createAgents({ id, name, track, guard, confirm }: Deps): PluginAgents {
  const statuses = new Map<string, AgentStatus>()
  const statusListeners = new Map<string, Set<(s: AgentStatus) => void>>()
  const eventListeners = new Map<string, Set<(e: AgentEvent) => void>>()
  const requestListeners = new Map<string, Set<(r: AgentRequest) => void>>()
  let connected = false
  // Метки ответа (`reply`): результат `invoke` и канал событий доставляются разными путями, и ответ
  // может обогнать хвост уведомлений (повтор истории `session/load`). `request` отдаёт ответ плагину
  // только после метки. Метка может прийти и раньше результата `invoke`: тогда она ждёт в `marked`.
  const waiting = new Map<string, () => void>()
  const marked = new Set<string>()
  const replyMark = (ticket: string): Promise<void> => {
    if (marked.delete(ticket)) return Promise.resolve()
    return new Promise((resolve) => waiting.set(ticket, resolve))
  }

  const listen = <T>(map: Map<string, Set<(v: T) => void>>, agent: string, listener: (v: T) => void): Dispose => {
    const fn = guard(listener)
    let set = map.get(agent)
    if (!set) map.set(agent, (set = new Set()))
    set.add(fn)
    return track(() => {
      set.delete(fn)
    })
  }

  const receive = (agent: string) => (m: Message) => {
    if (m.kind === "reply") {
      const resolve = waiting.get(m.ticket)
      waiting.delete(m.ticket)
      if (resolve) resolve()
      else marked.add(m.ticket)
    } else if (m.kind === "status") {
      statuses.set(agent, m.status)
      statusListeners.get(agent)?.forEach((fn) => fn(m.status))
    } else if (m.kind === "event") {
      const event: AgentEvent = { method: m.method, params: m.params ?? {} }
      eventListeners.get(agent)?.forEach((fn) => fn(event))
    } else {
      const request: AgentRequest = { id: m.id, method: m.method, params: m.params ?? {} }
      requestListeners.get(agent)?.forEach((fn) => fn(request))
    }
  }

  /** Запуск не одобрен: показать, что именно запустится, и спросить. Согласие запоминает Rust (отпечаток). */
  const approve = async (agent: string): Promise<boolean> => {
    const list = await call<RawInfo[]>("agents_list", { plugin: id })
    const info = list.find((a) => a.id === agent)
    if (!info) throw new AgentError("not_found", "no such agent")
    if (!info.program || !info.fingerprint) throw new AgentError("not_found", `program not found: ${info.command}`)
    const ok = await confirm(id, {
      title: i18n.t("agents.approveTitle", { name: info.name }),
      description: i18n.t("agents.approveIntro", { plugin: name, name: info.name }),
      details: [
        detail("run", commandLine(info.program, info.args), true),
        ...(info.envFile ? [detail("envFile", info.envFile, true)] : []),
      ],
      note: i18n.t(info.envFile ? "agents.approveNoteEnv" : "agents.approveNote"),
      confirmLabel: i18n.t("agents.approveRun"),
    })
    if (ok) await call("agents_approve", { plugin: id, agent, fingerprint: info.fingerprint })
    return ok
  }

  const catalog = (refresh = false) => call<AgentCatalogEntry[]>("agents_catalog", { plugin: id, refresh })

  /** Агент каталога с последним релизом и всем нужным; иначе понятная ошибка. */
  const installable = async (catalogId: string) => {
    const entry = (await catalog()).find((e) => e.id === catalogId)
    if (!entry) throw new AgentError("not_found", `no agent ${catalogId} in the catalog`)
    if (!entry.latest) throw new AgentError("not_found", entry.error ?? "no release of the agent")
    const missing = entry.requirements.filter((r) => !r.ok).map((r) => (r.need ? `${r.name} ${r.need}` : r.name))
    if (!entry.program || !entry.run.length || missing.length) throw new AgentError("not_found", i18n.t("agents.missing", { names: missing.join(", ") }))
    return { entry, latest: entry.latest, run: commandLine(entry.run[0]!, entry.run.slice(1)) }
  }

  const connectOnce = (agent: string) => {
    const events = new Channel<Message>()
    events.onmessage = receive(agent)
    return call<AgentStatus>("agents_connect", { plugin: id, agent, events })
  }

  return {
    list: async () => (await call<RawInfo[]>("agents_list", { plugin: id })).map(strip),
    save: async (agent) =>
      strip(await call<RawInfo>("agents_save", { plugin: id, agent: { id: "", args: [], envFile: "", ...agent } })),
    remove: (agentId) => call("agents_remove", { plugin: id, agent: agentId }),
    checkEnv: (agentId) => call<number>("agents_check_env", { plugin: id, agent: agentId }),
    connect: async (agentId) => {
      if (!connected) {
        connected = true
        // Выключили плагин: процессы его агентов закрываются (сессии остаются у агентов).
        track(() => {
          void invoke("agents_disconnect", { plugin: id, agent: null }).catch(() => {})
        })
      }
      try {
        return await connectOnce(agentId)
      } catch (e) {
        if (!(e instanceof AgentError) || e.code !== "not_approved") throw e
      }
      if (!(await approve(agentId))) throw new AgentError("declined", "the user declined to start the agent")
      return connectOnce(agentId)
    },
    status: async (agentId) => statuses.get(agentId) ?? (await call<AgentStatus | null>("agents_status", { plugin: id, agent: agentId })),
    onStatus: (agentId, listener) => listen(statusListeners, agentId, listener),
    request: async <T>(agentId: string, method: string, params?: object, options?: { timeoutMs?: number }) => {
      const ticket = crypto.randomUUID()
      const result = await call<T>("agents_request", { plugin: id, agent: agentId, method, params: params ?? null, timeoutMs: options?.timeoutMs ?? null, ticket })
      // Ответ есть: метка уже отправлена в канал до него, ждём лишь доставки событий перед ней.
      await replyMark(ticket)
      return result
    },
    onEvent: (agentId, listener) => listen(eventListeners, agentId, listener),
    onRequest: (agentId, listener) => listen(requestListeners, agentId, listener),
    respond: (agentId, requestId, answer) => call("agents_respond", { plugin: id, agent: agentId, id: requestId, body: answer }),
    disconnect: async (agentId) => {
      await call("agents_disconnect", { plugin: id, agent: agentId })
      // Статус «закрыт» придёт событием; до него `status()` не должен отвечать старым «подключён».
      statuses.delete(agentId)
    },
    pickFolder: (options) => call<string | null>("agents_pick_folder", { title: options?.title ?? null }),
    pickFiles: (options) => call<string[]>("agents_pick_files", { plugin: id, title: options?.title ?? null }),
    clipboardFiles: () => call<string[]>("agents_clipboard_files", { plugin: id }),
    clipboardImage: () => call<string | null>("agents_clipboard_image", {}),
    listDir: (path) => call<{ name: string; dir: boolean }[]>("agents_list_dir", { plugin: id, path }),
    readImage: (path) => call<string>("agents_read_image", { plugin: id, path }),
    readText: (path) => call<{ path: string; text: string }>("agents_read_text", { plugin: id, path }),
    saveFile: (path, base64) => call<string>("agents_save_file", { plugin: id, path, data: base64 }),
    openFile: (path) => call<void>("agents_open_file", { plugin: id, path }),
    openFolder: (path) => call<void>("agents_open_folder", { plugin: id, path }),
    catalog: (options) => catalog(options?.refresh ?? false),
    skills: () => call<SkillsReport>("agents_skills", {}),
    install: async (catalogId, options) => {
      const { entry, latest, run } = await installable(catalogId)
      const current = entry.agentId ? (await call<RawInfo[]>("agents_list", { plugin: id })).find((a) => a.id === entry.agentId) : undefined
      const envFile = options?.envFile ?? current?.envFile ?? ""
      const update = !!entry.installed
      const ok = await confirm(id, {
        title: i18n.t(update ? "agents.updateTitle" : "agents.installTitle", { name: entry.name, version: latest.version }),
        description: i18n.t(update ? "agents.updateIntro" : "agents.installIntro", { plugin: name }),
        details:
          entry.kind === "npm"
            ? [
                detail("source", `npmjs.com/package/${entry.repository}`),
                detail("version", latest.version),
                detail("archive", latest.size ? `${latest.archiveName}, ${kilobytes(latest.size)}` : latest.archiveName, true),
                detail("sha512", latest.integrity ?? "", true),
                detail("folder", entry.dir, true),
                detail("run", run, true),
                detail("envFile", envFile || i18n.t("agents.noEnvFile"), !!envFile),
              ]
            : [
                detail("source", `github.com/${entry.repository}`),
                detail("release", latest.tag, true),
                detail("version", latest.upstreamCommit ? `${latest.version} (upstream ${latest.upstreamCommit.slice(0, 7)})` : latest.version),
                detail("archive", `${latest.archiveName}, ${kilobytes(latest.size)}`, true),
                detail("sha256", latest.sha256, true),
                detail("folder", entry.dir, true),
                detail("run", run, true),
                detail("envFile", envFile || i18n.t("agents.noEnvFile"), !!envFile),
              ],
        note: i18n.t(entry.kind === "npm" ? "agents.installNoteNpm" : "agents.installNote"),
        confirmLabel: i18n.t(update ? "agents.update" : "agents.install"),
      })
      if (!ok) throw new AgentError("declined", "the user declined the installation")
      const events = new Channel<AgentInstallProgress>()
      const onProgress = options?.onProgress
      if (onProgress) events.onmessage = guard(onProgress)
      return strip(
        await call<RawInfo>("agents_install", { plugin: id, id: catalogId, tag: latest.tag, envFile: options?.envFile ?? null, events }),
      )
    },
    uninstall: async (catalogId) => {
      const entry = (await catalog()).find((e) => e.id === catalogId)
      if (!entry) throw new AgentError("not_found", `no agent ${catalogId} in the catalog`)
      const ok = await confirm(id, {
        title: i18n.t("agents.uninstallTitle", { name: entry.name }),
        description: i18n.t("agents.uninstallIntro"),
        details: [detail("folder", entry.dir, true)],
        note: i18n.t("agents.uninstallNote"),
        confirmLabel: i18n.t("agents.uninstall"),
        danger: true,
      })
      if (!ok) throw new AgentError("declined", "the user declined to remove the agent")
      if (entry.agentId) statuses.delete(entry.agentId)
      await call("agents_uninstall", { plugin: id, id: catalogId })
    },
  }
}

/** Агенты с идущим ходом: закрытие nakama их прервёт. */
export const busyAgents = () => invoke<{ plugin: string; agent: string; name: string }[]>("agents_busy").catch(() => [])
