/**
 * Состояние плагина: агент (запись ядра из настроек), его процесс, сессии и чаты.
 * Протокол: Agent Client Protocol через `ctx.agents`; события в модель чата переводит
 * драйвер `@nakama/agent-chat/acp-chat.ts`.
 */
import { AgentError, type AgentRequest, type AgentStatus, type PluginContext } from "@nakama/plugin-api"

import {
  applySessionSetup,
  applyUpdate,
  authRequired,
  emptyAcpChat,
  finishReplay,
  finishTurn,
  parseSessions,
  setConfigValue,
  startTurn,
  type AcpChat,
  type AcpSession,
} from "@nakama/agent-chat/acp-chat.ts"
import { addUserInput, localId } from "@nakama/agent-chat/chat-model.ts"
import { errorCode, type AgentFiles } from "@nakama/agent-chat/files.ts"

export const SPACE = "agents"
export const CHAT_PAGE = "chat"
/** Ресурс вкладки новой сессии (папка ещё не выбрана). */
export const NEW_RESOURCE = "new"

/** Срок хода агента (ACP держит ответ `session/prompt` до конца хода). */
const PROMPT_TIMEOUT = 6 * 3600_000
const LOAD_TIMEOUT = 120_000

/** Аргументы строки настроек: через пробел, в кавычках можно с пробелами. */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? "")
  return out
}

/** Сессии по папкам: папки по последнему изменению, внутри новые сверху. */
export function groupByCwd(sessions: readonly AcpSession[]): { cwd: string; sessions: AcpSession[] }[] {
  const groups = new Map<string, AcpSession[]>()
  for (const s of [...sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))) {
    const list = groups.get(s.cwd) ?? []
    list.push(s)
    groups.set(s.cwd, list)
  }
  return [...groups].map(([cwd, list]) => ({ cwd, sessions: list }))
}

/** Короткое имя папки для группы: последний компонент пути. */
export const folderName = (cwd: string) => cwd.replace(/\/+$/, "").split("/").pop() || cwd

/** Вопрос агента о разрешении (`session/request_permission`): варианты агента. */
export interface Permission {
  requestId: string
  title: string
  options: { optionId: string; name: string; kind: string }[]
}

export interface Chat {
  state: AcpChat
  /** Идёт `session/load` (события: повтор истории). */
  loading: boolean
  loaded: boolean
  error: string | null
  /** Сколько `session/prompt` ждут ответа (второе сообщение во время хода агент держит в очереди). */
  inflight: number
  permissions: Permission[]
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {})

export class AgentsStore {
  revision = 0
  status: AgentStatus | null = null
  /** Ошибка запуска агента (не одобрен, нет программы, файл окружения). */
  connectError: string | null = null
  connecting = false
  /** Агент просит войти (решение 13 плана): отправка недоступна, плашка над полем ввода. */
  needsLogin = false
  sessions: AcpSession[] = []
  sessionsLoading = false
  sessionsError: string | null = null
  readonly chats = new Map<string, Chat>()
  readonly files: AgentFiles
  private listeners = new Set<() => void>()
  private agentId: string | null = null
  private wired = new Set<string>()
  private readonly ctx: PluginContext

  constructor(ctx: PluginContext) {
    this.ctx = ctx
    this.agentId = ctx.settings.get<string | null>("agentId", null)
    // Картинки сообщений: `data:`-адреса (вставленные); файлов агента ядро пока не читает.
    this.files = {
      key: "agents",
      remote: false,
      readImage: async (path) => {
        if (path.startsWith("data:")) return path
        throw new AgentError("unsupported", "reading agent files is not available yet")
      },
      readPreview: async () => {
        throw new AgentError("unsupported", "previews are not available yet")
      },
      readText: async () => {
        throw new AgentError("unsupported", "reading agent files is not available yet")
      },
      openExternal: async () => {
        throw new AgentError("unsupported", "opening agent files is not available yet")
      },
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private changed() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  get connected() {
    return this.status?.state === "connected"
  }

  /** Название агента из настроек. */
  get name() {
    return this.ctx.settings.get("agentName", "pi") || "pi"
  }

  /** Запись агента в ядре по настройкам: создать или обновить (изменение запуска: новое одобрение). */
  private async ensureAgent(): Promise<string> {
    const s = this.ctx.settings
    const record = {
      name: this.name,
      command: s.get("command", "node").trim(),
      args: splitArgs(s.get("args", "")),
      envFile: s.get("envFile", "").trim(),
    }
    if (!record.command) throw new AgentError("invalid", this.ctx.i18n.t("errors.noCommand"))
    const list = await this.ctx.agents.list()
    const existing = list.find((a) => a.id === this.agentId)
    const same =
      existing &&
      existing.name === record.name &&
      existing.command === record.command &&
      existing.envFile === record.envFile &&
      existing.args.join("\0") === record.args.join("\0")
    if (same) return existing.id
    const saved = await this.ctx.agents.save({ ...record, id: existing?.id })
    this.agentId = saved.id
    s.set("agentId", saved.id)
    return saved.id
  }

  /** Подключиться к агенту (запуск процесса; не одобрен: диалог ядра), затем список сессий. */
  async connect(): Promise<void> {
    if (this.connecting) return
    this.connecting = true
    this.connectError = null
    this.changed()
    try {
      const id = await this.ensureAgent()
      this.wire(id)
      this.status = await this.ctx.agents.connect(id)
      this.needsLogin = false
      this.changed()
      await this.refreshSessions()
    } catch (e) {
      this.connectError = e instanceof Error ? e.message : String(e)
      this.ctx.log.warn("connect failed:", errorCode(e) ?? "", this.connectError)
    } finally {
      this.connecting = false
      this.changed()
    }
  }

  /** Настройки агента изменились: процесс со старыми закрывается ядром, подключаемся заново. */
  async reconnect(): Promise<void> {
    if (this.agentId) await this.ctx.agents.disconnect(this.agentId).catch(() => {})
    this.status = null
    this.chats.clear()
    await this.connect()
  }

  private wire(id: string) {
    if (this.wired.has(id)) return
    this.wired.add(id)
    this.ctx.agents.onStatus(id, (s) => {
      this.status = s
      this.changed()
    })
    this.ctx.agents.onEvent(id, (e) => {
      if (e.method !== "session/update") return
      const sid = typeof e.params.sessionId === "string" ? e.params.sessionId : null
      if (!sid) return
      const chat = this.chats.get(sid)
      const update = obj(e.params.update)
      if (update.sessionUpdate === "session_info_update" && typeof update.title === "string") {
        this.sessions = this.sessions.map((x) => (x.sessionId === sid ? { ...x, title: update.title as string } : x))
        this.ctx.tabs.update(CHAT_PAGE, sid, { title: update.title })
      }
      if (chat) chat.state = applyUpdate(chat.state, update, chat.loading)
      this.changed()
    })
    this.ctx.agents.onRequest(id, (r) => this.onRequest(id, r))
  }

  private onRequest(agent: string, r: AgentRequest) {
    if (r.method === "session/request_permission") {
      const sid = typeof r.params.sessionId === "string" ? r.params.sessionId : ""
      const chat = this.chats.get(sid)
      const options = (Array.isArray(r.params.options) ? r.params.options : []).map(obj).map((o) => ({
        optionId: String(o.optionId ?? ""),
        name: String(o.name ?? o.optionId ?? ""),
        kind: String(o.kind ?? ""),
      }))
      if (!chat || options.length === 0) {
        void this.ctx.agents.respond(agent, r.id, { result: { outcome: { outcome: "cancelled" } } }).catch(() => {})
        return
      }
      const call = obj(r.params.toolCall)
      chat.permissions = [...chat.permissions, { requestId: r.id, title: String(call.title ?? ""), options }]
      this.changed()
      return
    }
    // Формы агента (`elicitation/create`) пока не показываются: отказ, чтобы агент не ждал.
    void this.ctx.agents.respond(agent, r.id, { result: { action: "cancel" } }).catch(() => {})
  }

  /** Ответ на вопрос о разрешении: вариант агента или отмена (`null`). */
  async answerPermission(sid: string, requestId: string, optionId: string | null) {
    const chat = this.chats.get(sid)
    if (!chat || !this.agentId) return
    chat.permissions = chat.permissions.filter((p) => p.requestId !== requestId)
    this.changed()
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
    await this.ctx.agents.respond(this.agentId, requestId, { result: { outcome } }).catch((e) => this.toastError(e))
  }

  private request<T>(method: Parameters<PluginContext["agents"]["request"]>[1], params: object, timeoutMs?: number): Promise<T> {
    if (!this.agentId || !this.connected) return Promise.reject(new AgentError("disconnected", this.ctx.i18n.t("errors.notConnected")))
    return this.ctx.agents.request<T>(this.agentId, method, params, timeoutMs ? { timeoutMs } : undefined)
  }

  private toastError(e: unknown) {
    this.ctx.ui.toast(e instanceof Error ? e.message : String(e), { kind: "error" })
  }

  /** Агент просит войти: признак ставится, отправка блокируется. */
  private checkAuth(e: unknown): boolean {
    if (e instanceof AgentError && authRequired(e.agent)) {
      this.needsLogin = true
      this.changed()
      return true
    }
    return false
  }

  /** Идущее чтение списка сессий: открытие сессии ждёт его, а не запускает второе. */
  private sessionsReady: Promise<void> | null = null

  /** Все сессии агента (страницами по `nextCursor`). */
  refreshSessions(): Promise<void> {
    this.sessionsReady ??= this.loadSessions().finally(() => {
      this.sessionsReady = null
    })
    return this.sessionsReady
  }

  private async loadSessions(): Promise<void> {
    if (!this.connected) return
    this.sessionsLoading = true
    this.changed()
    try {
      const all: AcpSession[] = []
      let cursor: string | null = null
      for (let page = 0; page < 50; page++) {
        const r: unknown = await this.request("session/list", cursor ? { cursor } : {})
        const { sessions, nextCursor } = parseSessions(r)
        all.push(...sessions)
        if (!nextCursor) break
        cursor = nextCursor
      }
      this.sessions = all
      this.sessionsError = null
    } catch (e) {
      this.sessionsError = e instanceof Error ? e.message : String(e)
    } finally {
      this.sessionsLoading = false
      this.changed()
    }
  }

  chat(sid: string): Chat {
    let chat = this.chats.get(sid)
    if (!chat) {
      chat = { state: emptyAcpChat(), loading: false, loaded: false, error: null, inflight: 0, permissions: [] }
      this.chats.set(sid, chat)
    }
    return chat
  }

  /** Открыть сессию: история повтором `session/load` (один раз за жизнь процесса агента). */
  async open(sid: string): Promise<void> {
    const chat = this.chat(sid)
    if (chat.loaded || chat.loading || !this.connected) return
    chat.loading = true
    // Папку сессии знает список агента: после перезагрузки окна он может ещё грузиться.
    if (!this.sessions.some((s) => s.sessionId === sid)) await (this.sessionsReady ?? this.refreshSessions())
    const session = this.sessions.find((s) => s.sessionId === sid)
    chat.error = null
    chat.state = { ...emptyAcpChat(), title: session?.title ?? null }
    this.changed()
    try {
      if (!session) throw new AgentError("not_found", this.ctx.i18n.t("chat.gone"))
      const r = await this.request("session/load", { sessionId: sid, cwd: session.cwd, mcpServers: [] }, LOAD_TIMEOUT)
      chat.state = finishReplay(applySessionSetup(chat.state, r))
      chat.loaded = true
    } catch (e) {
      chat.error = e instanceof Error ? e.message : String(e)
      this.checkAuth(e)
    } finally {
      chat.loading = false
      this.changed()
    }
  }

  /** Новая сессия в папке: открывается вкладкой. */
  async newSession(cwd: string): Promise<string | null> {
    try {
      const r = await this.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] }, LOAD_TIMEOUT)
      const sid = r.sessionId
      const chat = this.chat(sid)
      chat.state = applySessionSetup(emptyAcpChat(), r)
      chat.loaded = true
      this.sessions = [{ sessionId: sid, cwd, title: null, updatedAt: Date.now() }, ...this.sessions]
      this.needsLogin = false
      this.changed()
      return sid
    } catch (e) {
      if (!this.checkAuth(e)) this.toastError(e)
      return null
    }
  }

  /** Сообщение: текст и картинки (`data:`-адреса). Во время хода агент держит его в очереди. */
  async send(sid: string, text: string, images: string[] = []): Promise<void> {
    const chat = this.chat(sid)
    const prompt: object[] = []
    if (text) prompt.push({ type: "text", text })
    for (const url of images) {
      const m = /^data:([^;,]+);base64,(.*)$/.exec(url)
      if (m) prompt.push({ type: "image", mimeType: m[1], data: m[2] })
    }
    if (prompt.length === 0) return
    chat.state = startTurn(addUserInput(chat.state, text, localId("in"), undefined, images))
    chat.inflight++
    this.setBusy(sid, true)
    this.changed()
    try {
      const r = await this.request<{ stopReason?: string }>("session/prompt", { sessionId: sid, prompt }, PROMPT_TIMEOUT)
      chat.state = finishTurn(chat.state, r?.stopReason ?? null)
    } catch (e) {
      // Нужен вход: плашка над чатом; в ленте: ответ агента (причина от провайдера).
      this.checkAuth(e)
      chat.state = finishTurn(chat.state, null, e instanceof Error ? e.message : String(e))
    } finally {
      chat.inflight = Math.max(0, chat.inflight - 1)
      // Ещё ждёт ответ сообщение из очереди: ход продолжается.
      if (chat.inflight > 0) chat.state = { ...chat.state, running: true }
      this.setBusy(sid, chat.inflight > 0)
      this.sessions = this.sessions.map((x) => (x.sessionId === sid ? { ...x, updatedAt: Date.now() } : x))
      this.changed()
    }
  }

  private setBusy(sid: string, busy: boolean) {
    this.ctx.tabs.setBusy(CHAT_PAGE, sid, busy)
  }

  async cancel(sid: string): Promise<void> {
    await this.request("session/cancel", { sessionId: sid }).catch((e) => this.toastError(e))
  }

  /** Модель, уровень рассуждений и другие настройки сессии агента. */
  async setConfig(sid: string, configId: string, value: string): Promise<void> {
    const chat = this.chat(sid)
    const before = chat.state
    chat.state = setConfigValue(chat.state, configId, value)
    this.changed()
    try {
      const r = await this.request("session/set_config_option", { sessionId: sid, configId, value })
      chat.state = applySessionSetup(chat.state, r)
    } catch (e) {
      chat.state = { ...chat.state, configOptions: before.configOptions, model: before.model, reasoning: before.reasoning }
      this.toastError(e)
    }
    this.changed()
  }

  /** Удалить сессию у агента (после подтверждения). */
  async remove(sid: string): Promise<void> {
    const t = this.ctx.i18n.t
    const title = this.sessions.find((s) => s.sessionId === sid)?.title || t("untitled")
    const ok = await this.ctx.ui.confirm({ title: t("delete.title"), description: t("delete.description", { title }), confirmLabel: t("delete.confirm"), danger: true })
    if (!ok) return
    try {
      await this.request("session/delete", { sessionId: sid })
      this.sessions = this.sessions.filter((s) => s.sessionId !== sid)
      this.chats.delete(sid)
      this.ctx.tabs.close(CHAT_PAGE, sid)
      this.changed()
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Открыть сессию вкладкой. */
  openTab(sid: string) {
    const title = this.sessions.find((s) => s.sessionId === sid)?.title || this.ctx.i18n.t("untitled")
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: sid, title })
  }

  dispose() {
    this.listeners.clear()
  }
}
