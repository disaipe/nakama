/**
 * Состояние плагина: агент (запись ядра из настроек), его процесс, сессии и чаты.
 * Протокол: Agent Client Protocol через `ctx.agents`; события в модель чата переводит
 * драйвер `@nakama/agent-chat/acp-chat.ts`.
 */
import {
  AgentError,
  type AgentCatalogEntry,
  type AgentInfo,
  type AgentRecord,
  type AgentRequest,
  type AgentStatus,
  type PluginContext,
} from "@nakama/plugin-api"

import {
  applySessionSetup,
  applyUpdate,
  authRequired,
  emptyAcpChat,
  finishReplay,
  finishTurn,
  formContent,
  parseForm,
  parseSessions,
  setConfigValue,
  startTurn,
  terminalLogin,
  type AcpChat,
  type AcpForm,
  type AcpSession,
} from "@nakama/agent-chat/acp-chat.ts"
import { joinDir, pathCompletions, pathQuery, promptBlocks, promptCaps, slashCompletions, imageMime, type PromptPart } from "@nakama/agent-chat/acp-input.ts"
import { addUserInput, localId, type Attachment, type CompletionItem, type CompletionToken, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
import { errorCode, type AgentFiles } from "@nakama/agent-chat/files.ts"
import { countWork, isUnread, nextMarks, sessionStatus, type ReadMarks, type SessionStatus } from "@nakama/agent-chat/session-status.ts"
import { patchMeta, TreeSettings, type SessionMetaMap, type TreeSession } from "@nakama/agent-chat/session-tree.ts"

export const SPACE = "agents"
export const CHAT_PAGE = "chat"
/** Страница «Агенты»: каталог, установка, свои команды. */
export const AGENTS_PAGE = "agents"
/** Ресурс вкладки новой сессии (папка ещё не выбрана). */
export const NEW_RESOURCE = "new"

/** Срок хода агента (ACP держит ответ `session/prompt` до конца хода). */
const PROMPT_TIMEOUT = 6 * 3600_000
const LOAD_TIMEOUT = 120_000

/** Аргументы строки формы: через пробел, в кавычках можно с пробелами. */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? "")
  return out
}

/**
 * Строки дерева слева: своё имя и закрепление из настроек плагина (в ACP их нет) поверх списка
 * агента; время для «нового ответа»: последнее изменение сессии.
 */
export function treeRows(sessions: readonly AcpSession[], meta: SessionMetaMap): TreeSession[] {
  return sessions.map((s) => {
    const m = meta[s.sessionId]
    return { id: s.sessionId, title: m?.title || s.title || "", cwd: s.cwd, pinned: !!m?.pinned, lastActive: s.updatedAt ?? 0 }
  })
}

/**
 * Агент чата: выбранный кнопкой «Использовать в чате», иначе поставленный из каталога,
 * иначе первая своя команда.
 */
export function pickActive(agents: readonly AgentInfo[], chosen: string | null): AgentInfo | null {
  return agents.find((a) => a.id === chosen) ?? agents.find((a) => a.source) ?? agents[0] ?? null
}

/** Вопрос агента о разрешении (`session/request_permission`): варианты агента. */
export interface Permission {
  requestId: string
  title: string
  options: { optionId: string; name: string; kind: string }[]
}

/** Форма агента (`elicitation/create`): поля по схеме, ответ: `answerForm`. */
export interface Form extends AcpForm {
  requestId: string
}

/** Команда терминала плагина «Терминал»: текст в строку ввода, `run`: и Enter. */
const TERMINAL_INSERT = "terminal.insert"

export interface Chat {
  state: AcpChat
  /** Идёт `session/load` (события: повтор истории). */
  loading: boolean
  loaded: boolean
  error: string | null
  permissions: Permission[]
  forms: Form[]
  /**
   * Сообщения во время хода: ждут в плагине и уходят агенту по одному после конца хода (так их
   * пузырь встаёт в ленту в начале своего хода: события следующего хода могут прийти раньше
   * ответа на `session/prompt`, и очередь агента перемешала бы ответы).
   */
  queue: QueuedPrompt[]
}

/** Сообщение, отправленное во время хода: ждёт в плагине и уходит агенту следующим ходом. */
export interface QueuedPrompt {
  item: UserItem
  prompt: object[]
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
  /** Записи агентов плагина в ядре и агенты каталога. */
  agents: AgentInfo[] = []
  agentsLoaded = false
  catalog: AgentCatalogEntry[] = []
  catalogLoading = false
  catalogError: string | null = null
  /** Идёт установка, обновление или удаление агента каталога (его id). */
  installing: string | null = null
  sessions: AcpSession[] = []
  sessionsLoading = false
  sessionsError: string | null = null
  readonly chats = new Map<string, Chat>()
  readonly files: AgentFiles
  /** Поле ввода общего чата: команды агента, `@путь` по папке сессии, файлы и буфер обмена ядра. */
  readonly composerHost: ComposerHost
  /** Вложения поля ввода по сессиям (переживают переключение вкладок). */
  private attachments = new Map<string, Attachment[]>()
  /** Дерево сессий слева: сворачивание, «Показать ещё», режим показа (настройки плагина). */
  readonly view: TreeSettings
  /** Поиск по сессиям (имя и папка). */
  query = ""
  /** Строка дерева в режиме переименования. */
  renaming: string | null = null
  /** Форма новой сессии создаётся заново (папка из «+» у группы). */
  newFormKey = 0
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private badgeKey = ""
  private stop: (() => void)[] = []
  private listeners = new Set<() => void>()
  private wired = new Set<string>()
  private readonly ctx: PluginContext

  constructor(ctx: PluginContext) {
    this.ctx = ctx
    this.view = new TreeSettings(ctx.settings, () => this.changed())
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
    this.composerHost = {
      complete: (sessionId, token) => this.complete(sessionId, token),
      pickFiles: (title) => ctx.agents.pickFiles({ title }),
      clipboardImage: () => ctx.agents.clipboardImage(),
      clipboardFiles: () => ctx.agents.clipboardFiles(),
    }
  }

  /** Вложения поля ввода сессии. */
  attachmentsOf(sid: string): Attachment[] {
    return this.attachments.get(sid) ?? []
  }

  setAttachments(sid: string, list: Attachment[]) {
    if (list.length) this.attachments.set(sid, list)
    else this.attachments.delete(sid)
    this.changed()
  }

  /** Папка сессии (из списка агента). */
  cwdOf(sid: string): string | null {
    return this.sessions.find((s) => s.sessionId === sid)?.cwd ?? null
  }

  /** Варианты дополнения: `/команда` агента сессии, `@путь` внутри папки сессии (записи читает ядро). */
  async complete(sid: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const none = { items: [], replaceFrom: null }
    if (!sid) return none
    if (token.kind === "slash") return slashCompletions(this.chat(sid).state.commands, token)
    const q = pathQuery(token)
    const cwd = this.cwdOf(sid)
    if (!q || !cwd) return none
    try {
      const entries = await this.ctx.agents.listDir(joinDir(cwd, q.dir))
      const t = this.ctx.i18n.t
      return { items: pathCompletions(entries, q, { file: t("composer.file"), folder: t("composer.folder") }), replaceFrom: null }
    } catch {
      return none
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
    this.scheduleSync()
  }

  /**
   * Подписки для «нового ответа» и отметки пространства: смена вкладок и страниц, фокус окна
   * (флаг фокуса ядра обновляется позже события DOM, поэтому с задержкой).
   */
  init() {
    const onFocus = () => setTimeout(() => this.scheduleSync(), 150)
    window.addEventListener("focus", onFocus)
    this.stop.push(
      this.ctx.tabs.subscribe(() => this.scheduleSync()),
      this.ctx.pages.subscribe(() => this.scheduleSync()),
      () => window.removeEventListener("focus", onFocus),
    )
  }

  /** Отметки прочтения и отметка пространства: после пачки изменений, не на каждое событие хода. */
  private scheduleSync() {
    if (this.syncTimer) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      this.syncMarks()
      this.syncBadge()
    }, 100)
  }

  /** Строки дерева слева (своё имя и закрепление поверх списка агента). */
  treeSessions(): TreeSession[] {
    return treeRows(this.sessions, this.meta)
  }

  private get meta(): SessionMetaMap {
    return this.ctx.settings.get<SessionMetaMap>("sessionMeta", {})
  }

  /** Имя сессии для вкладки и списка: своё, иначе от агента, иначе «Новая сессия». */
  titleOf(sid: string): string {
    return this.meta[sid]?.title || this.sessions.find((s) => s.sessionId === sid)?.title || this.ctx.i18n.t("untitled")
  }

  private get marks(): ReadMarks {
    return this.ctx.settings.get<ReadMarks>("readMarks", {})
  }

  private lastActive(sid: string): number {
    return this.sessions.find((s) => s.sessionId === sid)?.updatedAt ?? 0
  }

  /** Состояние строки: ждёт ответа (разрешение или форма агента), ход идёт, новый ответ. */
  statusOf(sid: string): SessionStatus {
    const chat = this.chats.get(sid)
    return sessionStatus({
      waiting: !!(chat?.permissions.length || chat?.forms.length),
      running: !!chat?.state.running,
      unread: isUnread(this.marks, sid, this.lastActive(sid)),
    })
  }

  /** Сессия открыта во вкладке: в свёрнутой группе видна всегда. */
  isOpen(sid: string): boolean {
    return this.ctx.tabs.list(CHAT_PAGE).includes(sid)
  }

  /** Сессию видно: её вкладка на экране (в любой группе) и окно в фокусе. */
  private seen(sid: string): boolean {
    return this.ctx.app.isFocused() && this.ctx.pages.current() === CHAT_PAGE && this.ctx.tabs.shown(CHAT_PAGE).includes(sid)
  }

  /** Прочитать видимое и запомнить новые сессии прочитанными. */
  private syncMarks() {
    const next = nextMarks(
      this.marks,
      this.sessions.map((s) => ({ id: s.sessionId, lastActive: s.updatedAt ?? 0 })),
      (id) => this.seen(id),
    )
    if (!next) return
    this.ctx.settings.set("readMarks", next)
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  /** «Отметить прочитанной» / «непрочитанной» из меню строки. */
  setUnread(sid: string, unread: boolean) {
    const at = this.lastActive(sid)
    this.ctx.settings.set("readMarks", { ...this.marks, [sid]: unread ? at - 1 : at })
    this.changed()
  }

  /** Отметка пространства «Агенты»: сессии в работе и ждущие ответа (видна из любого пространства). */
  private syncBadge() {
    const c = countWork([...this.chats.keys()].map((id) => this.statusOf(id)))
    const t = this.ctx.i18n.t
    const tooltip = [c.working ? t("badge.working", { count: c.working }) : "", c.waiting ? t("badge.waiting", { count: c.waiting }) : ""].filter(Boolean).join(", ")
    const badge = { count: c.working + c.waiting, attention: c.waiting > 0, busy: c.working > 0, tooltip }
    const key = JSON.stringify(badge)
    if (key === this.badgeKey) return
    this.badgeKey = key
    this.ctx.spaces.setBadge(SPACE, badge)
  }

  setQuery(q: string) {
    this.query = q
    this.changed()
  }

  setPinned(sid: string, pinned: boolean) {
    this.ctx.settings.set("sessionMeta", patchMeta(this.meta, sid, { pinned }))
    this.changed()
  }

  startRename(sid: string) {
    this.renaming = sid
    this.changed()
  }

  /** Своё имя сессии (пустое: снова имя от агента); `null`: отмена. */
  rename(sid: string, title: string | null) {
    this.renaming = null
    if (title != null) {
      this.ctx.settings.set("sessionMeta", patchMeta(this.meta, sid, { title: title.trim() }))
      this.ctx.tabs.update(CHAT_PAGE, sid, { title: this.titleOf(sid) })
    }
    this.changed()
  }

  /** «+» у группы: форма новой сессии с этой папкой. */
  newIn(cwd: string) {
    this.ctx.settings.set("lastCwd", cwd)
    this.newFormKey++
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: NEW_RESOURCE, title: this.ctx.i18n.t("untitled") })
    this.changed()
  }

  get connected() {
    return this.status?.state === "connected"
  }

  /** Агент чата (`pickActive`). */
  get active(): AgentInfo | null {
    return pickActive(this.agents, this.ctx.settings.get<string | null>("agentId", null))
  }

  private get agentId(): string | null {
    return this.active?.id ?? null
  }

  get name() {
    return this.active?.name ?? ""
  }

  /** Записи агентов из ядра. */
  async loadAgents(): Promise<void> {
    try {
      this.agents = await this.ctx.agents.list()
    } catch (e) {
      this.toastError(e)
    }
    this.agentsLoaded = true
    this.changed()
  }

  /** Каталог ядра (сеть: не чаще раза в 6 часов; `refresh`: сразу). */
  async loadCatalog(refresh = false): Promise<void> {
    if (this.catalogLoading) return
    this.catalogLoading = true
    this.changed()
    try {
      this.catalog = await this.ctx.agents.catalog({ refresh })
      this.catalogError = null
    } catch (e) {
      this.catalogError = e instanceof Error ? e.message : String(e)
    } finally {
      this.catalogLoading = false
      this.changed()
    }
  }

  /** Подключиться к агенту чата (запуск процесса; не одобрен: диалог ядра), затем список сессий. */
  async connect(): Promise<void> {
    if (this.connecting) return
    if (!this.agentsLoaded) await this.loadAgents()
    const id = this.agentId
    if (!id) return
    this.connecting = true
    this.connectError = null
    this.changed()
    try {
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

  /** Перезапуск агента чата: процесс закрывается, запуск заново. */
  async reconnect(): Promise<void> {
    const id = this.agentId
    if (id) await this.ctx.agents.disconnect(id).catch(() => {})
    this.forget()
    await this.connect()
  }

  /** Сменился агент чата: прежние сессии и чаты не его. */
  private forget() {
    this.status = null
    this.connectError = null
    this.needsLogin = false
    this.sessions = []
    this.sessionsError = null
    this.chats.clear()
    this.changed()
  }

  /** «Использовать в чате»: агент чата меняется, прежний процесс закрывается. */
  async use(agentId: string): Promise<void> {
    const before = this.agentId
    this.ctx.settings.set("agentId", agentId)
    if (before === agentId) return
    if (before) await this.ctx.agents.disconnect(before).catch(() => {})
    this.forget()
    await this.connect()
  }

  /** Установить или обновить агента каталога (диалог ядра); новый агент становится агентом чата. */
  async install(catalogId: string, envFile?: string): Promise<void> {
    if (this.installing) return
    const wasActive = this.active?.source === catalogId
    this.installing = catalogId
    this.changed()
    try {
      const info = await this.ctx.agents.install(catalogId, envFile === undefined ? undefined : { envFile })
      await this.loadAgents()
      await this.loadCatalog()
      if (wasActive || !this.active || this.active.id === info.id) {
        this.ctx.settings.set("agentId", info.id)
        this.forget()
        await this.connect()
      } else if (!this.active.source) {
        await this.use(info.id)
      }
    } catch (e) {
      if (!(e instanceof AgentError && e.code === "declined")) this.toastError(e)
    } finally {
      this.installing = null
      this.changed()
    }
  }

  /** Удалить агента каталога (диалог ядра). */
  async uninstall(catalogId: string): Promise<void> {
    if (this.installing) return
    const wasActive = this.active?.source === catalogId
    this.installing = catalogId
    this.changed()
    try {
      await this.ctx.agents.uninstall(catalogId)
      await this.loadAgents()
      await this.loadCatalog()
      if (wasActive) {
        this.forget()
        await this.connect()
      }
    } catch (e) {
      if (!(e instanceof AgentError && e.code === "declined")) this.toastError(e)
    } finally {
      this.installing = null
      this.changed()
    }
  }

  /** Своя команда: создать или изменить запись (изменение запуска: новое одобрение). */
  async saveAgent(record: AgentRecord): Promise<AgentInfo | null> {
    try {
      const wasActive = !!record.id && record.id === this.agentId
      const info = await this.ctx.agents.save(record)
      await this.loadAgents()
      if (wasActive) await this.reconnect()
      else if (!this.status && this.agents.length === 1) await this.connect()
      return info
    } catch (e) {
      this.toastError(e)
      return null
    }
  }

  /** Файл окружения агента (смена запуска: новое одобрение при следующем запуске). */
  async setEnvFile(agentId: string, envFile: string): Promise<void> {
    const a = this.agents.find((x) => x.id === agentId)
    if (!a || a.envFile === envFile) return
    await this.saveAgent({ id: a.id, name: a.name, command: a.command, args: a.args, envFile })
  }

  /** Удалить свою команду (после подтверждения). */
  async removeAgent(agentId: string): Promise<void> {
    const t = this.ctx.i18n.t
    const a = this.agents.find((x) => x.id === agentId)
    if (!a) return
    const ok = await this.ctx.ui.confirm({ title: t("custom.removeTitle", { name: a.name }), description: t("custom.removeDescription"), confirmLabel: t("custom.remove"), danger: true })
    if (!ok) return
    const wasActive = agentId === this.agentId
    try {
      await this.ctx.agents.remove(agentId)
      await this.loadAgents()
      if (wasActive) {
        this.forget()
        await this.connect()
      }
    } catch (e) {
      this.toastError(e)
    }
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
        this.ctx.tabs.update(CHAT_PAGE, sid, { title: this.titleOf(sid) })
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
    if (r.method === "elicitation/create") {
      const chat = this.chats.get(typeof r.params.sessionId === "string" ? r.params.sessionId : "")
      const form = parseForm(r.params)
      if (chat && form) {
        chat.forms = [...chat.forms, { ...form, requestId: r.id }]
        this.changed()
        return
      }
    }
    // Показать нельзя (не форма, сложная схема, нет чата сессии): отказ, чтобы агент не ждал.
    void this.ctx.agents.respond(agent, r.id, { result: { action: "cancel" } }).catch(() => {})
  }

  /** Ответ на форму агента: значения полей (`accept`), «Отклонить» (`decline`) или отмена. */
  async answerForm(sid: string, requestId: string, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean> {
    const chat = this.chats.get(sid)
    const form = chat?.forms.find((f) => f.requestId === requestId)
    if (!chat || !form || !this.agentId) return false
    let result: object
    if (typeof answer === "string") {
      result = { action: answer }
    } else {
      const r = formContent(form, answer)
      if ("error" in r) {
        const field = form.fields.find((f) => f.name === r.error)
        this.ctx.ui.toast(this.ctx.i18n.t("form.invalid", { field: field?.title ?? r.error }), { kind: "error" })
        return false
      }
      result = { action: "accept", content: r.content }
    }
    chat.forms = chat.forms.filter((f) => f.requestId !== requestId)
    this.changed()
    await this.ctx.agents.respond(this.agentId, requestId, { result }).catch((e) => this.toastError(e))
    return true
  }

  /** Команда входа агента в терминале (способ `terminal` из `initialize`); `null`: нет способа или терминала. */
  get loginCommand(): string | null {
    const a = this.active
    if (!a?.program || !this.ctx.commands.has(TERMINAL_INSERT)) return null
    return terminalLogin(this.status?.authMethods, a.program, a.args)
  }

  /** Вход: команда агента во встроенном терминале; после входа: «Перезапустить агента». */
  async login(): Promise<void> {
    const command = this.loginCommand
    if (!command) return
    try {
      await this.ctx.commands.execute(TERMINAL_INSERT, command, { run: true })
      this.ctx.ui.toast(this.ctx.i18n.t("login.started"), { kind: "info" })
    } catch (e) {
      this.toastError(e)
    }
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
      chat = { state: emptyAcpChat(), loading: false, loaded: false, error: null, permissions: [], forms: [], queue: [] }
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

  /** Открыть заново после ошибки загрузки («Повторить» в ленте). */
  reopen(sid: string): Promise<void> {
    const chat = this.chat(sid)
    chat.loaded = false
    chat.error = null
    return this.open(sid)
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

  /**
   * Сообщение: текст и вложения. Картинки уходят блоками `image` (выбранные файлом читает ядро),
   * если агент их принимает, иначе файлы ссылками `resource_link`. Во время хода агент держит
   * сообщение в очереди: до начала его хода у пузыря отметка «в очереди».
   */
  async send(sid: string, text: string, attachments: Attachment[] = []): Promise<void> {
    const chat = this.chat(sid)
    const caps = promptCaps(this.status?.capabilities)
    const parts: PromptPart[] = []
    const images: string[] = []
    const files: string[] = []
    for (const a of attachments) {
      if (a.kind === "image" && (caps.image || !a.path)) {
        if (!caps.image) {
          this.ctx.ui.toast(this.ctx.i18n.t("attach.noImages"), { kind: "error" })
          return
        }
        try {
          const dataUrl = a.base64 ? `data:${imageMime(a.name)};base64,${a.base64}` : await this.ctx.agents.readImage(a.path ?? "")
          parts.push({ kind: "image", dataUrl })
          images.push(dataUrl)
        } catch (e) {
          this.ctx.ui.toast(this.ctx.i18n.t("attach.imageFailed", { name: a.name, reason: e instanceof Error ? e.message : String(e) }), { kind: "error" })
          return
        }
      } else if (a.path) {
        parts.push({ kind: "file", path: a.path, name: a.name })
        files.push(a.name)
      }
    }
    const prompt = promptBlocks(text, parts, caps)
    if (prompt.length === 0) return
    const item = { ...(addUserInput(chat.state, text, localId("in"), files, images).items.at(-1) as UserItem) }
    if (chat.state.running || chat.queue.length) {
      chat.queue = [...chat.queue, { item: { ...item, queued: true }, prompt }]
      this.changed()
      return
    }
    await this.run(sid, item, prompt)
  }

  /** Убрать сообщение из очереди (ещё не ушло агенту). */
  unqueue(sid: string, itemId: string) {
    const chat = this.chat(sid)
    chat.queue = chat.queue.filter((q) => q.item.id !== itemId)
    this.changed()
  }

  /** Ход: сообщение в ленту, `session/prompt` до конца хода, затем следующее из очереди. */
  private async run(sid: string, item: UserItem, prompt: object[]): Promise<void> {
    const chat = this.chat(sid)
    chat.state = startTurn({ ...chat.state, items: [...chat.state.items, item] })
    this.setBusy(sid, true)
    this.changed()
    try {
      const r = await this.request<{ stopReason?: string }>("session/prompt", { sessionId: sid, prompt }, PROMPT_TIMEOUT)
      chat.state = finishTurn(chat.state, r?.stopReason ?? null)
    } catch (e) {
      // Нужен вход: плашка над чатом; в ленте: ответ агента (причина от провайдера).
      this.checkAuth(e)
      chat.state = finishTurn(chat.state, null, e instanceof Error ? e.message : String(e))
    }
    this.sessions = this.sessions.map((x) => (x.sessionId === sid ? { ...x, updatedAt: Date.now() } : x))
    const [next, ...rest] = chat.queue
    chat.queue = rest
    if (next && this.connected && !this.needsLogin) {
      const ready = { ...next.item }
      delete ready.queued
      return this.run(sid, ready, next.prompt)
    }
    if (next) chat.queue = [next, ...rest]
    this.setBusy(sid, false)
    this.changed()
    // Время изменения от самого агента: «новый ответ» сравнивает отметки с ним, и после перезапуска
    // окна (список заново от агента) отметка не разойдётся со своим временем.
    void this.refreshSessions()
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
    const title = this.titleOf(sid)
    const ok = await this.ctx.ui.confirm({ title: t("delete.title"), description: t("delete.description", { title }), confirmLabel: t("delete.confirm"), danger: true })
    if (!ok) return
    try {
      await this.request("session/delete", { sessionId: sid })
      this.sessions = this.sessions.filter((s) => s.sessionId !== sid)
      if (this.meta[sid]) this.ctx.settings.set("sessionMeta", patchMeta(this.meta, sid, { pinned: false, title: "" }))
      this.chats.delete(sid)
      this.ctx.tabs.close(CHAT_PAGE, sid)
      this.changed()
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Открыть сессию вкладкой; `"new"`: всегда новая вкладка (меню, средняя кнопка). */
  openTab(sid: string, how?: "new") {
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: sid, title: this.titleOf(sid), tooltip: this.cwdOf(sid) || undefined }, how)
  }

  dispose() {
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.stop.splice(0).forEach((fn) => fn())
    this.ctx.spaces.setBadge(SPACE, null)
    this.listeners.clear()
  }
}
