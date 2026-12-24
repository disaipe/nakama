/**
 * Драйвер Hermes: подключения Hermes из ядра (`ctx.hermes`) агентами плагина. Протокол gateway,
 * события переводит `@nakama/agent-chat/hermes/model.ts` (тот же код, что у плагина hermes) в общую
 * модель чата; запросы: `@nakama/agent-chat/hermes/client.ts`. Очередь сообщений держит сам Hermes.
 */
import { AgentError, HermesError, type AgentInfo, type AgentStatus, type ConfirmAnchor, type HermesConnection, type HermesEvent, type HermesProgram, type HermesRequest as GatewayRequest, type HermesStatus, type PluginContext } from "@nakama/plugin-api"

import { emptyAcpChat, type AcpChat, type AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"
import { addUserInput, prependHistory, type Attachment, type CompletionItem, type CompletionToken, type Question, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import {
  describeHermesError,
  imageMime,
  interruptSession,
  listSessions,
  loadChat,
  loadHistory,
  modelOptions,
  mutateSession,
  submitPrompt,
  toCompletions,
  type HermesRequest,
  type ModelProvider,
} from "@nakama/agent-chat/hermes/client.ts"
import { addRequest, applyEvent, applySnapshot, emptyChat, lostTurns, settleInput, type ChatState, type Question as HermesQuestion } from "@nakama/agent-chat/hermes/model.ts"
import { HermesCommands } from "@nakama/agent-chat/hermes/commands.ts"
import { HermesProjects } from "@nakama/agent-chat/hermes/project-ops.ts"
import { FolderAsk } from "@nakama/agent-chat/hermes/folder-ask.ts"
import { HermesLiveInfo } from "@nakama/agent-chat/hermes/live-info.ts"
import { busyMode, type BusyMode } from "@nakama/agent-chat/hermes/slash.ts"
import { HERMES_SOURCE, sourceKey } from "@nakama/agent-chat/hermes/sources.ts"
import { toProfiles, type ProfileInfo } from "@nakama/agent-chat/hermes/profiles-model.ts"

import type { AgentConn, AgentDriver, AgentSession, Chat, DriverHost, Form, PreparedPrompt } from "./driver.ts"

/** id агента подключения Hermes: `hermes-<подключение>` (`hermes-local`: этот компьютер). */
export const HERMES_PREFIX = "hermes-"
export const isHermes = (agent: string | null | undefined) => !!agent?.startsWith(HERMES_PREFIX)
export const connectionOf = (agent: string) => agent.slice(HERMES_PREFIX.length)
export const hermesAgent = (connection: string) => `${HERMES_PREFIX}${connection}`
/** Выбранный профиль у подключений в настройках плагина: `{ подключение: имя }` (`""`: по умолчанию). */
const PROFILES_KEY = "hermesProfiles"
/** Имя агента удалённого подключения: «Hermes · <подключение>». */
const REMOTE_NAME = "Hermes · "

/** Метка на значке агента удалённого подключения Hermes: первая буква имени подключения. */
export function hermesIconTag(agent: Pick<AgentInfo, "id" | "name"> | null | undefined): string | undefined {
  if (!agent || !isHermes(agent.id) || agent.id === hermesAgent("local")) return undefined
  const name = agent.name.startsWith(REMOTE_NAME) ? agent.name.slice(REMOTE_NAME.length) : agent.name
  return [...name.trim()][0]?.toUpperCase()
}

/** Чат Hermes: общая модель и поля драйвера Hermes (последнее событие, допуски). */
type HermesChat = AcpChat & ChatState

/** Уровни рассуждений Hermes (`VALID_REASONING_EFFORTS`). */
const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const

/** Отказы `session.steer`/`session.redirect` до того, как агент увидел текст: сообщение уходит следующим ходом. */
const UNDELIVERED = new Set(["execution_not_ready", "stale_generation", "unsupported_control"])

/** Склейка обновлений списка: события сессий приходят пачками. */
const LIST_DEBOUNCE_MS = 400
/** Опрос `subagent.roster`: событий о фоновой работе gateway не шлёт (как у плагина hermes). */
const ROSTER_POLL_MS = 5000

const STATE: Record<HermesStatus["state"], AgentStatus["state"]> = {
  connecting: "starting",
  reconnecting: "starting",
  connected: "connected",
  failed: "failed",
  closed: "closed",
}

/** Состояние подключения Hermes в виде состояния агента плагина. */
function toStatus(agent: string, s: HermesStatus): AgentStatus {
  return {
    agent,
    state: STATE[s.state],
    reason: s.reason,
    protocolVersion: null,
    agentInfo: { name: "hermes-agent", version: s.version ?? undefined },
    capabilities: null,
    authMethods: null,
    envCount: null,
    busy: false,
  }
}

/** Время Hermes (секунды Unix) в миллисекундах, как у списков ACP. */
const ms = (t: number) => (t > 0 && t < 1e12 ? t * 1000 : t)

export class HermesDriver implements AgentDriver {
  readonly ownQueue = true
  private readonly ctx: PluginContext
  private readonly host: DriverHost
  /** Слэш-команды и действия с сообщениями по агентам (общий код с плагином hermes). */
  private readonly commandsBy = new Map<string, HermesCommands>()
  private readonly filesBy = new Map<string, AgentFiles>()
  private readonly projectsBy = new Map<string, HermesProjects>()
  private readonly liveBy = new Map<string, HermesLiveInfo>()
  private readonly rosterTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly providers = new Map<string, ModelProvider[]>()
  /** События, пришедшие во время загрузки истории: применяются после снимка. */
  private readonly buffers = new Map<string, HermesEvent[]>()
  private readonly listTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Режим Hermes для сообщения во время хода (`config.get busy`), по сессиям. */
  private readonly busyModes = new Map<string, BusyMode>()
  /** Подписки на соединение агента (снимаются при смене профиля). */
  private readonly wires = new Map<string, (() => void)[]>()
  /** Профили подключения (`profiles.list`) и ошибка их чтения, по агентам. */
  private readonly profileLists = new Map<string, ProfileInfo[]>()
  private readonly profileErrors = new Map<string, string>()
  /** Программа Hermes этого компьютера и подключения из ядра (карточка Hermes). */
  program: HermesProgram | null = null
  connections: HermesConnection[] = []
  connectionsError: string | null = null

  constructor(ctx: PluginContext, host: DriverHost) {
    this.ctx = ctx
    this.host = host
  }

  /** Перечитать программу и подключения из ядра. */
  async loadConnections(): Promise<void> {
    if (!this.ctx.hermes) return
    const [program, list] = await Promise.all([
      this.ctx.hermes.program().catch(() => null),
      this.ctx.hermes.connections().then(
        (l) => {
          this.connectionsError = null
          return l
        },
        (e: unknown) => {
          this.connectionsError = describeHermesError(e)
          return null
        },
      ),
    ])
    this.program = program
    if (list) this.connections = list
  }

  /** Окно выбора папки на хосте удалённого подключения (рисует страница чата). */
  readonly folders = new FolderAsk("chat") // страница чата плагина (`CHAT_PAGE` в store.ts)

  /**
   * Выбрать папку для агента: у этого компьютера системный диалог, у удалённого подключения окно
   * с папками хоста (системный диалог показал бы этот компьютер).
   */
  pickFolder(agent: string, title: string): Promise<string | null> {
    const scope = this.scope(agent)
    if (scope.connection === "local") return this.ctx.hermes.pickFolder({ title })
    const c = this.connections.find((x) => x.id === scope.connection)
    return this.folders.ask(this.ctx, scope, title, c?.name ?? scope.connection)
  }

  /** Подключение можно запускать без диалога: одобрено (у этого компьютера: программа), у «адреса» есть пароль. */
  usable(c: HermesConnection): boolean {
    if (c.kind === "local") return !!this.program?.approved && !!this.program.path
    return c.approved && c.signedIn
  }

  /**
   * Подключения Hermes агентами: каждое подключение отдельный агент (`hermes-<подключение>`).
   * Не одобренное в nakama не появляется: иначе запуск плагина сам открыл бы диалог одобрения
   * (одобряют в карточке Hermes на странице «Агенты»).
   */
  async agents(): Promise<AgentInfo[]> {
    if (!this.ctx.hermes) return []
    await this.loadConnections()
    return this.connections
      .filter((c) => this.usable(c))
      .map((c) => ({
        id: hermesAgent(c.id),
        name: c.kind === "local" ? "Hermes" : `${REMOTE_NAME}${c.name}`,
        command: "hermes",
        args: [],
        envFile: "",
        program: "hermes",
        approved: true,
        source: "hermes",
      }))
  }

  /** Выбранный профиль подключения агента (`null`: по умолчанию). */
  profileOf(agent: string): string | null {
    return this.ctx.settings.get<Record<string, string>>(PROFILES_KEY, {})[connectionOf(agent)] || null
  }

  profilesOf(agent: string): ProfileInfo[] {
    return this.profileLists.get(agent) ?? []
  }

  profilesError(agent: string): string | null {
    return this.profileErrors.get(agent) ?? null
  }

  /** Профили подключения (`profiles.list` любого профиля отдаёт все профили Hermes). */
  async loadProfiles(agent: string): Promise<void> {
    try {
      const list = toProfiles(await this.request(agent)("profiles.list", {}))
      this.profileLists.set(agent, list)
      this.profileErrors.delete(agent)
    } catch (e) {
      this.profileErrors.set(agent, describeHermesError(e))
    }
    this.host.changed()
  }

  /**
   * Сменить профиль подключения: соединение прежнего профиля закрывается, подписки, команды,
   * проекты и опросы агента заводятся заново на новый профиль (хранилище подключает агента снова).
   */
  async setProfile(agent: string, profile: string | null): Promise<void> {
    await this.stop(agent)
    for (const off of this.wires.get(agent) ?? []) off()
    this.wires.delete(agent)
    for (const map of [this.commandsBy, this.filesBy, this.projectsBy, this.liveBy, this.providers] as Map<string, unknown>[]) map.delete(agent)
    for (const k of [...this.busyModes.keys()]) if (k.startsWith(`${agent}/`)) this.busyModes.delete(k)
    this.ctx.settings.set(PROFILES_KEY, { ...this.ctx.settings.get<Record<string, string>>(PROFILES_KEY, {}), [connectionOf(agent)]: profile ?? "" })
  }

  private scope(agent: string) {
    return { connection: connectionOf(agent), profile: this.profileOf(agent) }
  }

  /** Запрос gateway от имени агента (его подключение и профиль). */
  request(agent: string): HermesRequest {
    const scope = this.scope(agent)
    return (method, params, options) => this.ctx.hermes.request(method, params, { ...scope, ...options })
  }

  files(agent: string): AgentFiles {
    let f = this.filesBy.get(agent)
    if (!f) {
      const scope = this.scope(agent)
      f = {
        key: `hermes\0${scope.connection}`,
        remote: scope.connection !== "local",
        readImage: (path) => (path.startsWith("data:") ? Promise.resolve(path) : this.ctx.hermes.readImage(path, scope)),
        readPreview: (path) => this.ctx.hermes.readPreview(path, scope),
        // Плагин передаёт ключ сессии `<агент>/<id>`, Hermes ждёт свой id.
        readText: (path, session) => this.ctx.hermes.readText(path, { ...scope, session: session.slice(session.indexOf("/") + 1) }),
        openExternal: (path) => this.ctx.hermes.openFile(path),
      }
      this.filesBy.set(agent, f)
    }
    return f
  }

  /** Правка проектов Hermes агента (общий код с плагином hermes; данные хранит Hermes). */
  projects(agent: string): HermesProjects {
    let p = this.projectsBy.get(agent)
    if (!p) {
      const local = this.scope(agent).connection === "local"
      p = new HermesProjects({
        request: this.request(agent),
        t: (key, options) => this.ctx.i18n.t(key, options),
        pickFolder: (title) => this.pickFolder(agent, title),
        confirm: (options) => this.ctx.ui.confirm(options),
        error: (title, description) => this.ctx.ui.toast(title, { kind: "error", description }),
        refresh: () => this.host.refreshSessions(agent, true),
        // Папка на другой машине: файловым менеджером этого компьютера не открыть.
        openFolder: local ? (path) => this.ctx.hermes.openFolder(path) : undefined,
      })
      this.projectsBy.set(agent, p)
    }
    return p
  }

  /** Фоновая работа, субагенты и процессы, `session.stats` сессий агента (общий код с плагином hermes). */
  live(agent: string): HermesLiveInfo {
    let l = this.liveBy.get(agent)
    if (!l) {
      l = new HermesLiveInfo({ request: this.request(agent), changed: () => this.host.changed(), live: () => this.host.conn(agent).connected })
      this.liveBy.set(agent, l)
    }
    return l
  }

  /** Перенести сессию в проект: её папка становится основной папкой проекта. */
  async moveToProject(c: AgentConn, sid: string, cwd: string): Promise<void> {
    const request = this.request(c.id)
    await this.projects(c.id).moveSession(sid, cwd, (id, operation, payload) => mutateSession(request, id, operation, payload), () => {
      c.sessions = c.sessions.map((x) => (x.sessionId === sid ? { ...x, cwd } : x))
      this.host.changed()
    })
  }

  private readonly pickers: Pick<ComposerHost, "pickFiles" | "clipboardImage" | "clipboardFiles"> = {
    pickFiles: (title) => this.ctx.hermes.pickFiles({ title }),
    clipboardImage: () => this.ctx.hermes.clipboardImage(),
    clipboardFiles: () => this.ctx.hermes.clipboardFiles(),
  }

  picker() {
    return this.pickers
  }

  openFile(_agent: string, path: string) {
    return this.ctx.hermes.openFile(path)
  }

  async start(c: AgentConn): Promise<void> {
    this.wire(c)
    c.status = toStatus(c.id, await this.ctx.hermes.connect(this.scope(c.id)))
    void this.loadModels(c.id)
    void this.commands(c.id).refreshCatalog()
  }

  /** Команды агента: окно и чат дают ключи `<агент>/<id>`. */
  commands(agent: string): HermesCommands {
    let cmds = this.commandsBy.get(agent)
    if (cmds) return cmds
    const key = (id: string) => `${agent}/${id}`
    const host = this.host
    cmds = new HermesCommands({
      request: this.request(agent),
      t: (k, options) => this.ctx.i18n.t(k, options),
      state: (id) => host.chat(key(id)).state as HermesChat,
      setState: (id, state) => {
        host.chat(key(id)).state = state as HermesChat
        host.changed()
      },
      isOpen: (id) => !!host.openChat(key(id)),
      reload: (id) => host.reopen(key(id), true),
      sendPrompt: async (id, shown, body) => {
        const chat = host.chat(key(id))
        const item: UserItem = { kind: "user", id: crypto.randomUUID(), text: shown, time: Date.now() / 1000 }
        await this.turn(host.conn(agent), id, chat, item, { prompt: [], images: [], files: [], text: body, attachments: [] }, "queue")
      },
      interrupt: (id) => interruptSession(this.request(agent), id).catch((e) => host.toastError(e)),
      titleOf: (id) => host.titleOf(key(id)),
      cwdOf: (id) => host.cwdOf(key(id)) ?? undefined,
      confirm: (options) => this.ctx.ui.confirm(options),
      prefill: (id, text) => host.requestUi(key(id), "prefill", text),
      pickModel: (id) => host.requestUi(key(id), "model"),
      setModel: (id, model, provider) => {
        const slug = provider || this.providers.get(agent)?.find((p) => p.models.includes(model))?.slug || ""
        return host.setConfig(key(id), "model", slug ? `${slug}/${model}` : model)
      },
      search: (query) => {
        host.setQuery(query)
        setTimeout(() => document.querySelector<HTMLInputElement>("[data-testid=agents-search]")?.focus(), 0)
      },
      newSession: async (cwd, title) => {
        if (!title) return host.newIn(cwd ?? "", agent)
        const k = await host.newSession(agent, cwd ?? "", title)
        if (k) host.openTab(k)
      },
      openBranch: (parent, child) => {
        const c = host.conn(agent)
        const from = c.sessions.find((x) => x.sessionId === parent)
        c.sessions = [{ sessionId: child, cwd: from?.cwd ?? "", title: null, updatedAt: Date.now(), parent }, ...c.sessions]
        host.openTab(key(child))
        void host.refreshSessions(agent)
      },
    })
    this.commandsBy.set(agent, cmds)
    return cmds
  }

  /** Плагин выключают: опросы остановить. */
  dispose() {
    for (const timer of this.rosterTimers.values()) clearInterval(timer)
    this.rosterTimers.clear()
  }

  async stop(agent: string): Promise<void> {
    const timer = this.rosterTimers.get(agent)
    if (timer) clearInterval(timer)
    this.rosterTimers.delete(agent)
    await this.ctx.hermes.disconnect(this.scope(agent)).catch(() => {})
  }

  /** Модели провайдеров с ключами (окно модели); после загрузки: настройки открытых чатов. */
  private async loadModels(agent: string) {
    try {
      const r = await modelOptions(this.request(agent), null)
      this.providers.set(agent, r.providers)
      this.profileModels.set(agent, { model: r.model, provider: r.provider })
      this.host.changed()
    } catch {
      // Нет моделей: в окне только текущая модель сессии.
    }
  }

  async listSessions(c: AgentConn): Promise<AgentSession[]> {
    // Открытые сессии видны, даже пока пустые или ещё не попали в список gateway.
    const open = c.sessions.filter((x) => this.host.openChat(`${c.id}/${x.sessionId}`))
    const l = await listSessions(this.request(c.id), new Set(open.map((x) => x.sessionId)))
    c.projects = l.projects
      .filter((p) => !p.archived)
      .map((p) => ({
        key: p.id,
        name: p.name,
        color: p.color,
        icon: p.icon,
        path: p.primaryPath ?? p.folders[0]?.path ?? "",
        folders: p.folders.map((f) => f.path),
        lanes: l.lanes.get(p.id) ?? [],
        hermes: p,
      }))
    const listed = new Set(l.sessions.map((r) => r.id))
    const rows = l.sessions.map((r) => {
      const source = sourceKey(r.source)
      const s: AgentSession = { sessionId: r.id, cwd: r.cwd, title: r.title || r.preview || null, updatedAt: ms(r.lastActive) }
      if (source !== HERMES_SOURCE) s.source = source
      const parent = l.branchParent.get(r.id)
      if (parent) s.parent = parent
      if (r.pinned) s.pinned = true
      if (r.running) s.running = true
      return s
    })
    return [...open.filter((x) => !listed.has(x.sessionId)), ...rows]
  }

  async load(c: AgentConn, sid: string, _session: AgentSession, chat: Chat): Promise<void> {
    const key = `${c.id}/${sid}`
    this.buffers.set(key, [])
    try {
      const r = await loadChat(this.request(c.id), sid)
      let state = { ...emptyAcpChat(), ...r.state } as HermesChat
      chat.olderCursor = r.older
      for (const e of this.buffers.get(key) ?? []) state = applyEvent(state, e) as HermesChat
      chat.state = this.withConfig(c.id, state)
      void this.readBusyMode(c.id, sid)
    } finally {
      this.buffers.delete(key)
    }
  }

  /** Модель профиля (без выбора в форме новая сессия берёт её). */
  private readonly profileModels = new Map<string, { model: string; provider: string }>()

  /** Форма новой сессии: модель и рассуждения те же, что в чате, по умолчанию: модель профиля. */
  formConfig(agent: string): AcpConfigOption[] | null {
    const p = this.profileModels.get(agent)
    if (!p?.model) return null
    return this.withConfig(agent, { ...emptyAcpChat(), ...emptyChat(), model: p.model, provider: p.provider || null, reasoning: null } as HermesChat).configOptions
  }

  async create(c: AgentConn, cwd: string, title?: string, config?: Record<string, string>): Promise<{ sessionId: string; state: AcpChat }> {
    const params: Record<string, unknown> = {}
    // Модель и рассуждения, выбранные в форме; не выбраны: как в профиле.
    const route = config?.model
    if (route) {
      const slash = route.indexOf("/")
      if (slash > 0) params.provider = route.slice(0, slash)
      params.model = slash > 0 ? route.slice(slash + 1) : route
    }
    if (config?.reasoning) params.reasoning = config.reasoning
    if (cwd.trim()) params.cwd = cwd.trim()
    if (title?.trim()) params.title = title.trim()
    const r = await this.request(c.id)<Record<string, unknown>>("session.create", params, { timeoutMs: 60_000 })
    const sessionId = typeof r.session_id === "string" ? r.session_id : ""
    if (!sessionId) throw new Error("no session id")
    return { sessionId, state: this.withConfig(c.id, { ...emptyAcpChat(), ...applySnapshot(emptyChat(), r) } as HermesChat) }
  }

  /** Файл с телефона: байтами, gateway Hermes кладёт его в папку сессии сам (`file.attach` с `data_url`). */
  async attachFile(_agent: string, _cwd: string, name: string, base64: string): Promise<Attachment> {
    return { id: crypto.randomUUID(), kind: "file", name, base64 }
  }

  /** Вложения уходят во время хода; в пузыре: картинки байтами или путём, файлы именами. */
  async prepare(_c: AgentConn, text: string, attachments: Attachment[]): Promise<PreparedPrompt | null> {
    if (!text.trim() && !attachments.length) return null
    const images = attachments.filter((a) => a.kind === "image").map((a) => (a.base64 ? `data:${imageMime(a.name)};base64,${a.base64}` : (a.path ?? ""))).filter(Boolean)
    const files = attachments.filter((a) => a.kind !== "image").map((a) => a.name)
    return { prompt: [], images, files, text, attachments }
  }

  /**
   * Пузырь в ленту и `prompt.submit`: ход и очередь Hermes видны по событиям. Во время хода без
   * вложений (и не кнопкой «В очередь»): по настройке `busy` Hermes поправка идущему ходу.
   */
  async turn(c: AgentConn, sid: string, chat: Chat, item: UserItem, prepared: PreparedPrompt, how?: "queue"): Promise<void> {
    const text = prepared.text.trim()
    if (text.startsWith("/") && !prepared.attachments.length && item.text.trim() === text) {
      const cmds = this.commands(c.id)
      const plan = cmds.plan(text)
      if (plan) return cmds.run(sid, text, plan)
    }
    if (how !== "queue" && !prepared.attachments.length && chat.state.running) {
      const mode = await this.readBusyMode(c.id, sid)
      if (mode !== "queue" && (await this.correct(c, sid, chat, mode, prepared.text))) return
    }
    const inputId = item.inputId ?? crypto.randomUUID()
    chat.state = { ...chat.state, items: [...chat.state.items, { ...item, inputId }] }
    this.host.changed()
    try {
      const r = await submitPrompt(this.request(c.id), sid, inputId, prepared.text, prepared.attachments, this.ctx.i18n.t("composer.imagePrompt"))
      chat.state = settleInput(chat.state as HermesChat, inputId, r) as HermesChat
    } catch (e) {
      chat.state = settleInput(chat.state as HermesChat, inputId, { error: describeHermesError(e) }) as HermesChat
    }
    this.host.changed()
  }

  busyMode(agent: string, sid: string): BusyMode {
    return this.busyModes.get(`${agent}/${sid}`) ?? "queue"
  }

  /** Прочитать `busy` у Hermes (настройку могли поменять); не вышло: последнее известное. */
  private async readBusyMode(agent: string, sid: string): Promise<BusyMode> {
    const key = `${agent}/${sid}`
    try {
      const r = await this.request(agent)<{ value?: unknown }>("config.get", { session_id: sid, key: "busy" }, { timeoutMs: 10_000 })
      const mode = busyMode(r.value)
      if (this.busyModes.get(key) !== mode) {
        this.busyModes.set(key, mode)
        this.host.changed()
      }
      return mode
    } catch {
      // Старый Hermes или gateway без ключа: очередь.
      return this.busyMode(agent, sid)
    }
  }

  /**
   * Сообщение идущему ходу: пузырь сразу, Hermes передаст его агенту на ближайшей границе
   * (`redirect`) или после текущего инструмента (`steer`). `false`: ход уже кончился или Hermes его
   * не увидел: пузырь убран, сообщение уйдёт обычным ходом.
   */
  private async correct(c: AgentConn, sid: string, chat: Chat, mode: Exclude<BusyMode, "queue">, text: string): Promise<boolean> {
    const inputId = crypto.randomUUID()
    chat.state = addUserInput(chat.state, text, inputId) as HermesChat
    this.host.changed()
    try {
      const request = this.request(c.id)
      const snap = await request<Record<string, unknown>>("session.resume", { session_id: sid, omit_messages: true })
      const r = await request<{ status?: string; delivered?: boolean }>(mode === "steer" ? "session.steer" : "session.redirect", {
        session_id: sid,
        text,
        execution_generation: snap.execution_generation ?? 0,
      })
      if (r.status === "redirected" || r.status === "queued") return true
      if (r.status === "rejected" && r.delivered !== false) {
        chat.state = settleInput(chat.state as HermesChat, inputId, { error: this.ctx.i18n.t("composer.correctionRejected") }) as HermesChat
        this.host.changed()
        return true
      }
    } catch (e) {
      if (!(e instanceof HermesError && UNDELIVERED.has(e.reason ?? ""))) {
        chat.state = settleInput(chat.state as HermesChat, inputId, { error: describeHermesError(e) }) as HermesChat
        this.host.changed()
        return true
      }
    }
    chat.state = { ...chat.state, items: chat.state.items.filter((it) => !(it.kind === "user" && it.inputId === inputId)) }
    return false
  }

  sessionOps() {
    return { rename: true, pin: true, archive: true }
  }

  async renameSession(c: AgentConn, sid: string, title: string): Promise<void> {
    await mutateSession(this.request(c.id), sid, "rename", { title })
  }

  async pinSession(c: AgentConn, sid: string, pinned: boolean): Promise<void> {
    await mutateSession(this.request(c.id), sid, "sidebar", { pinned })
  }

  async archiveSession(c: AgentConn, sid: string): Promise<void> {
    await mutateSession(this.request(c.id), sid, "archive", { archived: true })
  }

  /** Пропущенные события сессии (`session.events.since`); разрыв в истории: загрузить заново. */
  private async catchUp(c: AgentConn, sid: string) {
    const key = `${c.id}/${sid}`
    const chat = this.host.openChat(key)
    if (!chat?.loaded) return
    const state = chat.state as HermesChat
    try {
      const r = await this.request(c.id)<{ events: unknown[]; snapshot_required?: boolean; truncated?: boolean }>("session.events.since", {
        session_id: sid,
        last_sequence: state.lastSeq,
        replay_epoch: state.replayEpoch,
      })
      if (r.snapshot_required || r.truncated) return void this.host.reopen(key, true)
      for (const raw of r.events) {
        const e = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
        // Кадр события как в потоке (`{type, payload, seq…}`), иногда обёрнутый в `params`.
        const frame = (e.params && typeof e.params === "object" ? e.params : e) as unknown as HermesEvent
        if (frame.type) chat.state = this.withConfig(c.id, applyEvent(chat.state as HermesChat, frame) as HermesChat)
      }
      this.host.changed()
    } catch {
      void this.host.reopen(key, true)
    }
  }

  async loadOlder(c: AgentConn, sid: string, chat: Chat): Promise<void> {
    if (!chat.olderCursor) return
    const page = await loadHistory(this.request(c.id), sid, chat.olderCursor)
    chat.state = prependHistory(chat.state, page.items) as HermesChat
    chat.olderCursor = page.older
  }

  canRewind(): boolean {
    return true
  }

  rewindTo(c: AgentConn, sid: string, itemId: string, mode: "rerun" | "edit", anchor?: ConfirmAnchor): Promise<void> {
    return this.commands(c.id).rewindTo(sid, itemId, mode, anchor)
  }

  async branchFrom(c: AgentConn, sid: string, itemId: string): Promise<boolean> {
    await this.commands(c.id).branchFrom(sid, itemId)
    return true
  }

  async cancelQueued(c: AgentConn, sid: string, item: UserItem): Promise<void> {
    if (!item.admissionId) return
    await this.request(c.id)("prompt.cancel", { session_id: sid, admission_id: item.admissionId })
  }

  /**
   * Отбросить ходы, потерянные при перезапуске Hermes (`prompt.resolve_unknown`, как «Отбросить» в
   * Hermes desktop): ввод не повторяется, очередь за ними идёт дальше. Ход, задачу которого Hermes
   * ещё проверяет (`hold`), не трогается. Потерянные ходы одного пакета Hermes снимает первым же
   * вызовом: отказ на следующих не ошибка.
   */
  async discardLost(c: AgentConn, sid: string, chat: Chat): Promise<void> {
    const lost = lostTurns(chat.state).filter((p) => !p.hold)
    if (!lost.length) return
    const request = this.request(c.id)
    for (const [i, p] of lost.entries()) {
      try {
        await request("prompt.resolve_unknown", { session_id: sid, admission_id: p.admissionId, execution_generation: p.generation ?? 0 })
      } catch (e) {
        if (i === 0) throw e
      }
    }
    const gone = new Set(lost.map((p) => p.admissionId))
    const notice = { kind: "notice" as const, id: `lost-${lost[0].admissionId}`, text: this.ctx.i18n.t("lost.discarded"), tone: "info" as const }
    chat.state = { ...chat.state, pending: chat.state.pending.filter((p) => !gone.has(p.admissionId)), items: [...chat.state.items, notice] }
  }

  /** Ещё раз проверить задачу потерянного хода (`prompt.recheck_detached_hold`); снять паузу может только Hermes (событием очереди). */
  async recheckLost(c: AgentConn, sid: string, chat: Chat): Promise<"alive" | "dead" | "unverified"> {
    const held = lostTurns(chat.state).find((p) => p.hold)
    if (!held) return "dead"
    const r = await this.request(c.id)<{ status?: string }>("prompt.recheck_detached_hold", {
      session_id: sid,
      admission_id: held.admissionId,
      execution_generation: held.generation ?? 0,
    })
    return r.status === "alive" || r.status === "dead" ? r.status : "unverified"
  }

  async cancel(c: AgentConn, sid: string): Promise<void> {
    await interruptSession(this.request(c.id), sid)
  }

  /** Модель (`провайдер/модель`; дорогую gateway просит подтвердить) или уровень рассуждений. */
  async setConfig(c: AgentConn, sid: string, configId: string, value: string): Promise<(chat: AcpChat) => AcpChat> {
    const request = this.request(c.id)
    if (configId === "reasoning") {
      const r = await mutateSession(request, sid, "reasoning", { effort: value || null })
      const reasoning = typeof r.effort === "string" ? r.effort : null
      return (s) => this.withConfig(c.id, { ...s, reasoning } as HermesChat)
    }
    const slash = value.indexOf("/")
    const route = slash > 0 ? { provider: value.slice(0, slash), model: value.slice(slash + 1) } : { model: value }
    let r = await mutateSession(request, sid, "model", route)
    if (r.status === "confirmation_required" && typeof r.confirm === "string") {
      const t = this.ctx.i18n.t
      const ok = await this.ctx.ui.confirm({
        title: t("hermes.modelConfirmTitle", { model: route.model }),
        description: (typeof r.confirm_message === "string" && r.confirm_message) || t("hermes.modelConfirm"),
        confirmLabel: t("hermes.modelConfirmOk"),
      })
      if (!ok) return (s) => s
      r = await mutateSession(request, sid, "model", { ...route, confirm: r.confirm })
    }
    const model = (typeof r.model === "string" && r.model) || route.model
    const provider = (typeof r.provider === "string" && r.provider) || ("provider" in route ? route.provider : null)
    return (s) => this.withConfig(c.id, { ...s, model, provider } as HermesChat)
  }

  async deleteSession(c: AgentConn, sid: string): Promise<void> {
    await mutateSession(this.request(c.id), sid, "delete", {})
  }

  canFork(): boolean {
    return false
  }

  async fork(): Promise<string> {
    throw new Error("unsupported")
  }

  /** `/команда` Hermes и пути сессии (`complete.slash`, `complete.path`). */
  async complete(c: AgentConn, sid: string, _chat: AcpChat, _cwd: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const request = this.request(c.id)
    try {
      if (token.kind === "slash") {
        const r = await request<{ items?: unknown[]; replace_from?: number | null }>("complete.slash", { text: token.query, session_id: sid }, { timeoutMs: 10_000 })
        return { items: this.commands(c.id).completions(toCompletions(r.items)), replaceFrom: r.replace_from ?? null }
      }
      const r = await request<{ items?: unknown[] }>("complete.path", { session_id: sid, word: token.query }, { timeoutMs: 10_000 })
      return { items: toCompletions(r.items), replaceFrom: null }
    } catch {
      return { items: [], replaceFrom: null }
    }
  }


  /**
   * Ответ на вопрос Hermes: каноническим методом (`approval.respond`, `clarify.respond`), если у
   * вопроса есть `prompt_id`, иначе ответом на запрос gateway (clarify: весь пакет, отказ `{}`).
   */
  async answerQuestion(c: AgentConn, sid: string, question: Question, answer: { choice: string } | { answers: Record<string, string | null> | null }): Promise<void> {
    const q = question as HermesQuestion
    const request = this.request(c.id)
    const scope = this.scope(c.id)
    try {
      if ("choice" in answer) {
        if (q.promptId && q.generation != null) await request("approval.respond", { session_id: sid, prompt_id: q.promptId, execution_generation: q.generation, choice: answer.choice })
        else if (q.rpcId != null) await this.ctx.hermes.respond(q.rpcId, { choice: answer.choice }, scope)
      } else if (q.promptId && q.generation != null) {
        const first = answer.answers ? Object.values(answer.answers)[0] : null
        await request("clarify.respond", { session_id: sid, prompt_id: q.promptId, execution_generation: q.generation, answer: first ?? "" })
      } else if (q.rpcId != null) await this.ctx.hermes.respond(q.rpcId, answer.answers ? { answers: answer.answers } : {}, scope)
    } catch (e) {
      const gone = e instanceof HermesError && (e.code === "not_found" || e.reason === "stale_generation" || e.reason === "not_found")
      if (gone) throw new AgentError("not_found", this.ctx.i18n.t("question.gone"))
      throw new Error(describeHermesError(e), { cause: e })
    }
  }

  async answerPermission(): Promise<void> {}

  async answerForm(_c: AgentConn, _form: Form): Promise<boolean> {
    return false
  }

  loginMethods(): { id: string; name: string; command: string }[] {
    return []
  }

  async login(): Promise<void> {}

  checkAuth(): boolean {
    return false
  }

  /** Настройки сессии для общего чата: модель (`провайдер/модель`) и уровень рассуждений. */
  private withConfig(agent: string, s: HermesChat): HermesChat {
    const providers = this.providers.get(agent) ?? []
    const current = s.model ? (s.provider ? `${s.provider}/${s.model}` : (providers.find((p) => p.models.includes(s.model!))?.slug ?? "") + `/${s.model}`) : ""
    const options = providers.flatMap((p) => p.models.map((m) => ({ value: `${p.slug}/${m}`, name: m, description: null })))
    if (current && !options.some((o) => o.value === current)) options.unshift({ value: current, name: s.model ?? current, description: null })
    const model: AcpConfigOption = { id: "model", name: "Model", category: "model", currentValue: current, options }
    const reasoning: AcpConfigOption = {
      id: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      currentValue: s.reasoning ?? "",
      options: REASONING_EFFORTS.map((v) => ({ value: v, name: v, description: null })),
    }
    return { ...s, configOptions: current ? [model, reasoning] : [] }
  }

  private wire(c: AgentConn) {
    if (this.wires.has(c.id)) return
    const scope = this.scope(c.id)
    const offStatus = this.ctx.hermes.onStatus((s) => {
      const was = c.status?.state
      c.status = toStatus(c.id, s)
      c.reconnecting = s.state === "reconnecting" ? { reason: s.reason } : null
      c.outdated = s.state === "connected" && s.outdated ? { version: s.version } : null
      if (c.status.state === "connected" && was !== "connected") {
        void this.host.refreshSessions(c.id)
        const live = this.live(c.id)
        live.reset()
        void live.refreshRoster()
        if (!this.rosterTimers.has(c.id)) this.rosterTimers.set(c.id, setInterval(() => void live.refreshRoster(), ROSTER_POLL_MS))
        void this.loadProfiles(c.id)
      }
      // Переподключение: события, пропущенные без соединения, у открытых чатов.
      if (c.status.state === "connected" && was === "starting") for (const sid of s.resumed ?? []) void this.catchUp(c, sid)
      this.host.changed()
    }, scope)
    this.wires.set(c.id, [offStatus, this.ctx.hermes.onEvent((e) => this.onEvent(c, e), scope), this.ctx.hermes.onRequest((r) => this.onRequest(c, r), scope)])
  }

  private scheduleList(agent: string) {
    if (this.listTimers.has(agent)) return
    this.listTimers.set(
      agent,
      setTimeout(() => {
        this.listTimers.delete(agent)
        void this.host.refreshSessions(agent)
      }, LIST_DEBOUNCE_MS),
    )
  }

  /** Вопрос старой формы (запрос gateway): в чат сессии, если он открыт (иначе Hermes спросит снова при открытии). */
  private onRequest(c: AgentConn, r: GatewayRequest) {
    const sid = typeof r.params.session_id === "string" ? r.params.session_id : ""
    const chat = sid ? this.host.openChat(`${c.id}/${sid}`) : undefined
    if (!chat) return
    chat.state = addRequest(chat.state as HermesChat, r) as HermesChat
    this.host.changed()
  }

  private onEvent(c: AgentConn, e: HermesEvent) {
    if (e.type === "sessions.changed") return this.scheduleList(c.id)
    const sid = e.session_id
    if (!sid) return
    const key = `${c.id}/${sid}`
    const buffer = this.buffers.get(key)
    if (buffer) return void buffer.push(e)
    this.commands(c.id).sideDone(sid, e)
    const chat = this.host.openChat(key)
    if (chat) chat.state = this.withConfig(c.id, applyEvent(chat.state as HermesChat, e) as HermesChat)
    if (e.type === "session.info" && typeof e.payload.running === "boolean") {
      const running = e.payload.running
      c.sessions = c.sessions.map((s) => (s.sessionId === sid ? { ...s, running } : s))
    }
    if (chat && (e.type === "session.title" || e.type === "session.info")) {
      const title = chat.state.title
      if (title) c.sessions = c.sessions.map((s) => (s.sessionId === sid && s.title !== title ? { ...s, title } : s))
      this.host.retitle(key)
    }
    if (e.type === "message.complete") {
      this.scheduleList(c.id)
      // Ход кончился, а субагенты и фоновые процессы могли остаться: не ждать опроса.
      const live = this.live(c.id)
      void live.refreshRoster()
      if (live.hasStats(sid)) void live.refreshStats(sid)
    }
    this.host.changed()
  }
}
