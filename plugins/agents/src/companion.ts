/**
 * Связь с телефоном (docs/plans/agent-companion.md): плагин отражает сессии разрешённых агентов
 * и проектов в канал компаньона (`ctx.companion`) и выполняет команды телефона через то же
 * хранилище, что и окно (`AgentsStore`). Формат файлов и проверки: `companion-model.ts`.
 *
 * Протокол 2 (docs/plans/agent-host.md): окно пишет в свою папку хоста `hosts/<id устройства>/`
 * (роль `pc`) и читает команды из её `inbox/`; ядро синхронизирует у хоста только эту папку.
 * Корневые файлы протокола 1, которые писал этот ПК, удаляются при включённой связи.
 */
import type { CompanionStatus, PluginContext } from "@nakama/plugin-api"
import type { Attachment, Item } from "@nakama/agent-chat/chat-model.ts"
import { folderName } from "@nakama/agent-chat/session-tree.ts"

import {
  CHUNK,
  COMMAND_TTL_MS,
  HEARTBEAT_MS,
  HOST_PATH,
  LIVE_MS,
  INDEX_PATH,
  PROTOCOL,
  attachmentPath,
  attachmentsReady,
  checkAttachment,
  checkCommand,
  chunkItems,
  chunkPath,
  headPath,
  hostBase,
  hostModels,
  inboxEntry,
  imageName,
  inside,
  isImageMime,
  isLiveHello,
  legacyFiles,
  legacyOwned,
  liveFrom,
  liveViewers,
  outboxPath,
  parseCommand,
  pathKey,
  pushDone,
  pushLog,
  selectSessions,
  trimItem,
  type AttachmentFile,
  type Command,
  type HeadFile,
  type HostAgent,
  type HostFile,
  type HostModel,
  type HostTreeProject,
  type IndexEntry,
  type LiveTurn,
  type LogEntry,
  type Outcome,
  type Reason,
} from "@nakama/agent-chat/companion-model.ts"
import { agentGlyph, sessionKey, splitKey, type AgentsStore } from "./store.ts"
import { CompanionMedia, usedMedia, type PreviewMaker } from "./companion-media.ts"
import { CompanionFiles } from "./companion-files.ts"

/** Проект, доступный с телефона: главная папка (новые сессии) и все папки (какие сессии видны). */
export interface PhoneProject {
  path: string
  name: string
  folders: string[]
}

const KEYS = {
  agents: "phone.agents",
  projects: "phone.projects",
  allAgents: "phone.allAgents",
  allProjects: "phone.allProjects",
  respond: "phone.respond",
  log: "phone.log",
  done: "phone.done",
  models: "phone.models",
} as const

/** Ключи состояния связи (журнал, обработанные команды, модели агентов): `ctx.state`, не настройки. */
export const COMPANION_STATE_KEYS = [KEYS.log, KEYS.done, KEYS.models]

/** Пауза между снимками сессий во время хода. */
const MIRROR_MS = 2000
/** Предел сообщения живого канала в байтах (у ядра около 390 КБ). */
const LIVE_TEXT_LIMIT = 380_000

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Chat = NonNullable<ReturnType<AgentsStore["openChat"]>>

/** Где работает связь: окно nakama на ПК (`pc`, по умолчанию) или `nakama-host` без окна (`host`). */
export interface PhoneLinkOptions {
  /** Роль хоста в `host.json`. */
  role?: HostFile["role"]
  /** Копии картинок (по умолчанию canvas окна). */
  preview?: PreviewMaker
}

/** Состояние сессии в сообщении живого канала (как в `head.json`). */
const liveFields = (chat: Chat) => ({
  running: !!chat.state.running,
  status: chat.state.status,
  model: chat.state.model,
  error: chat.error,
  permissions: chat.permissions,
  forms: chat.forms,
  questions: chat.state.questions,
  queued: chat.queue.length,
})

export class PhoneLink {
  revision = 0
  /** Состояние канала; `null`: выключен; `undefined`: ещё не прочитано. */
  status: CompanionStatus | null | undefined = undefined
  /** API канала есть в ядре (старый `bin/nakama`: нет). */
  readonly available: boolean
  private listeners = new Set<() => void>()
  private stop: (() => void)[] = []
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private mirrorTimer: ReturnType<typeof setTimeout> | null = null
  private lastMirror = 0
  private mirrorChain: Promise<void> = Promise.resolve()
  /** Записанное содержимое по путям канала (не писать то же). */
  private written = new Map<string, string>()
  /** Элементы закрытых кусков ленты по путям: те же объекты, значит кусок не менялся. */
  private chunkRefs = new Map<string, readonly Item[]>()
  /** Команды, которые уже взяты в работу этим экземпляром. */
  private taken = new Set<string>()
  private inboxBusy: Promise<void> | null = null
  private inboxAgain = false
  /** Подпись `head.json` без метки `at` по пути: метка меняется только с содержимым. */
  private headSigs = new Map<string, string>()
  /** id этого устройства на сервере: папка хоста `hosts/<id>/`; `null`: ещё не известен. */
  device: string | null = null
  /** Живой канал: отписка, сколько телефонов слушает, посланное по сессиям. */
  private liveOff: (() => void) | null = null
  liveOthers = 0
  /** Кто слушает канал сейчас (другие устройства) и кто из них телефон (прислал `hello`). */
  private liveDevices: string[] = []
  private phones = new Set<string>()
  /** Отправлено сообщений живого канала (для проверок). */
  liveCount = 0
  private liveSent = new Map<string, readonly Item[]>()
  private liveSigs = new Map<string, string>()
  private liveTimer: ReturnType<typeof setTimeout> | null = null
  private lastLive = 0
  private liveChain: Promise<void> = Promise.resolve()
  /** Последняя ошибка живого канала в журнале (повтор той же не пишется). */
  private liveError: string | null = null
  /** Картинки лент: копии и оригиналы по запросу. */
  private readonly media: CompanionMedia
  /** Файлы из ответов по запросу телефона. */
  private readonly files: CompanionFiles

  /** Роль хоста в `host.json`. */
  private readonly role: HostFile["role"]

  constructor(
    private readonly ctx: PluginContext,
    private readonly store: AgentsStore,
    options: PhoneLinkOptions = {},
  ) {
    this.available = typeof ctx.companion?.status === "function"
    this.role = options.role ?? "pc"
    this.media = new CompanionMedia(ctx, (key) => store.filesOf(key), () => this.base, options.preview)
    this.files = new CompanionFiles(ctx, (key) => store.filesOf(key), () => this.base)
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

  /** Папка хоста в канале (`hosts/<id>/`). */
  private get base(): string {
    if (!this.device) throw new Error("device id is unknown")
    return hostBase(this.device)
  }

  /** Полный путь файла хоста. */
  private at(rel: string): string {
    return this.base + rel
  }

  // ---------- настройки ----------

  /** «Все агенты»: разрешены все одобренные, в том числе будущие; выбор по одному сохраняется. */
  get allAgents(): boolean {
    return this.ctx.settings.get<boolean>(KEYS.allAgents, false)
  }

  /** «Все проекты»: разрешены все проекты и папки из списка страницы (`candidates`). */
  get allProjects(): boolean {
    return this.ctx.settings.get<boolean>(KEYS.allProjects, false)
  }

  /** Разрешённые агенты (с «Все»: все одобренные). */
  get agents(): string[] {
    if (this.allAgents) return this.store.agents.filter((a) => a.approved).map((a) => a.id)
    return this.chosenAgents
  }

  /** Агенты, включённые по одному. */
  get chosenAgents(): string[] {
    return this.ctx.settings.get<string[]>(KEYS.agents, [])
  }

  /** Разрешённые проекты (с «Все»: весь список страницы). */
  get projects(): PhoneProject[] {
    return this.allProjects ? this.candidates() : this.chosenProjects
  }

  /** Проекты, включённые по одному (и добавленные вручную папки). */
  get chosenProjects(): PhoneProject[] {
    return this.ctx.settings.get<PhoneProject[]>(KEYS.projects, [])
  }

  get respond(): boolean {
    return this.ctx.settings.get<boolean>(KEYS.respond, true)
  }

  get log(): LogEntry[] {
    return this.ctx.state.get<LogEntry[]>(KEYS.log, [])
  }

  setAllAgents(on: boolean) {
    this.ctx.settings.set(KEYS.allAgents, on)
    if (on && this.status) for (const id of this.agents) if (!this.store.conn(id).connected) void this.store.connect(id)
    this.settingsChanged()
  }

  setAllProjects(on: boolean) {
    this.ctx.settings.set(KEYS.allProjects, on)
    this.settingsChanged()
  }

  setAgent(agent: string, on: boolean) {
    const list = this.chosenAgents.filter((a) => a !== agent)
    this.ctx.settings.set(KEYS.agents, on ? [...list, agent] : list)
    if (on && this.status) void this.store.connect(agent)
    this.settingsChanged()
  }

  setProject(project: PhoneProject, on: boolean) {
    const list = this.chosenProjects.filter((p) => p.path !== project.path)
    this.ctx.settings.set(KEYS.projects, on ? [...list, project] : list)
    this.settingsChanged()
  }

  setRespond(on: boolean) {
    this.ctx.settings.set(KEYS.respond, on)
    this.settingsChanged()
  }

  private settingsChanged() {
    this.changed()
    if (!this.status) return
    void this.writeHost()
    this.scheduleMirror(true)
  }

  /**
   * Настройки или агенты изменились не через эту страницу (командная строка `nakama-host`):
   * `host.json` и снимок заново, разрешённые одобренные агенты запускаются.
   */
  applySettings() {
    if (this.status) {
      for (const id of this.agents) {
        const c = this.store.conn(id)
        if (this.store.info(id)?.approved && !c.connected && !c.connecting) void this.store.connect(id)
      }
    }
    this.settingsChanged()
  }

  // ---------- жизненный цикл ----------

  async init() {
    if (!this.available) {
      this.status = null
      this.changed()
      return
    }
    this.stop.push(
      this.ctx.companion.onStatus((s) => {
        const was = !!this.status
        this.status = s
        this.changed()
        if (!was) void this.started()
        // После прохода синхронизации пришедшие команды уже на диске.
        if (s.state === "idle") this.processInbox()
      }),
      this.store.subscribe(() => {
        this.scheduleMirror()
        this.scheduleLive()
      }),
    )
    await this.refresh()
  }

  async refresh() {
    if (!this.available) return
    try {
      const was = !!this.status
      this.status = await this.ctx.companion.status()
      this.changed()
      if (this.status && !was) await this.started()
      if (!this.status) this.stopped()
    } catch (e) {
      this.ctx.log.warn("phone status:", e instanceof Error ? e.message : String(e))
    }
  }

  private starting: Promise<void> | null = null

  /** Связь включена: агенты для телефона запускаются, ПК отмечается в сети, первый снимок (один раз). */
  private started(): Promise<void> {
    this.starting ??= this.start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async start() {
    if (!(await this.resolveDevice())) return
    await this.migrate()
    if (!this.store.agentsLoaded) await this.store.loadAgents()
    for (const id of this.agents) {
      const info = this.store.info(id)
      const c = this.store.conn(id)
      if (info?.approved && !c.connected && !c.connecting && !c.connectError) void this.store.connect(id)
    }
    if (!this.heartbeat) this.heartbeat = setInterval(() => void this.writeHost(), HEARTBEAT_MS)
    this.startLive()
    await this.writeHost()
    this.scheduleMirror(true)
    this.processInbox()
  }

  /** id своего устройства из подключения канала (папка хоста). */
  private async resolveDevice(): Promise<boolean> {
    if (this.device) return true
    try {
      const account = this.status?.account
      this.device = (await this.ctx.sync.accounts()).find((a) => a.id === account)?.deviceId ?? null
    } catch (e) {
      this.ctx.log.warn("phone device:", e instanceof Error ? e.message : String(e))
    }
    if (!this.device) this.ctx.log.warn("phone: no device id for the channel account")
    return !!this.device
  }

  /**
   * Перенос с протокола 1: файлы этого ПК в корне канала (`host.json`, `sessions/`, `media/`,
   * `files/`, `outbox/`) удаляются, `host.json` последним (по нему узнаётся, что файлы свои).
   * Команды телефонов в корневом `inbox/` не трогаются: их автор телефон.
   */
  private async migrate() {
    try {
      const root = await this.ctx.companion.read<HostFile>(HOST_PATH).catch(() => null)
      if (!legacyOwned(root, await this.ctx.sync.deviceName().catch(() => "nakama"))) return
      const files = legacyFiles(await this.ctx.companion.list(""))
      for (const path of [...files.filter((p) => p !== HOST_PATH), HOST_PATH]) await this.ctx.companion.remove(path)
      this.ctx.log.info(`phone: protocol 1 files removed (${files.length})`)
    } catch (e) {
      this.ctx.log.warn("phone migrate:", e instanceof Error ? e.message : String(e))
    }
  }

  private stopped() {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    if (this.mirrorTimer) clearTimeout(this.mirrorTimer)
    this.mirrorTimer = null
    this.written.clear()
    this.chunkRefs.clear()
    this.headSigs.clear()
    this.media.reset()
    this.files.reset()
    this.liveOff?.()
    this.liveOff = null
    this.liveDevices = []
    this.phones.clear()
    this.setOthers(0)
    if (this.liveTimer) clearTimeout(this.liveTimer)
    this.liveTimer = null
  }

  // ---------- живой канал ----------

  /**
   * Слушать живой канал: кто из других устройств слушает (слать ход, только если среди них есть
   * телефон). Телефон о себе сообщает сам (`hello`, протокол 2); другие хосты тоже слушают канал,
   * но `hello` не шлют, и ход им не уходит.
   */
  private startLive() {
    const live = this.ctx.companion.live
    if (this.liveOff || typeof live?.listen !== "function") return
    this.liveOff = live.listen((e) => {
      if (e.kind === "ready" || e.kind === "presence") {
        this.liveDevices = e.others
        // Ушедший телефон, вернувшись, пришлёт `hello` снова.
        for (const d of [...this.phones]) if (!e.others.includes(d)) this.phones.delete(d)
        this.setOthers(liveViewers(this.liveDevices, this.phones).length)
        if (e.kind === "ready") this.liveError = null
      } else if (e.kind === "message") {
        if (!isLiveHello(e.value) || this.phones.has(e.device)) return
        this.phones.add(e.device)
        if (!this.liveDevices.includes(e.device)) this.liveDevices = [...this.liveDevices, e.device]
        this.setOthers(liveViewers(this.liveDevices, this.phones).length)
      } else if (e.kind === "closed") {
        this.liveDevices = []
        this.phones.clear()
        this.setOthers(0)
        // Старый сервер проверяется снова раз в 5 минут: в журнал одну строку, не каждую проверку.
        const text = e.error && e.error.code !== "offline" ? e.error.message : null
        if (text && text !== this.liveError) this.ctx.log.info("phone live:", text)
        this.liveError = text
      }
    })
  }

  /** Телефоны слушают: `liveOthers > 0`. Появились: базой становится текущая лента. */
  private setOthers(n: number) {
    const was = this.liveOthers
    this.liveOthers = n
    if (n > 0 && was === 0) {
      this.resetLive()
      this.scheduleLive()
    }
    if (n !== was) this.changed()
  }

  /** Посланное = текущая лента всех сессий; у идущего хода нет базы: он уйдёт с начала хода. */
  private resetLive() {
    this.liveSent.clear()
    this.liveSigs.clear()
    for (const r of this.sessions()) {
      const chat = this.store.openChat(r.key)
      if (!chat?.loaded || chat.state.running) continue
      this.liveSent.set(r.key, chat.state.items)
      this.liveSigs.set(r.key, JSON.stringify(liveFields(chat)))
    }
  }

  /** Сообщения живого канала не чаще раза в `LIVE_MS`. */
  private scheduleLive() {
    if (!this.status || this.liveOthers === 0 || this.liveTimer) return
    const wait = Math.max(0, this.lastLive + LIVE_MS - Date.now())
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null
      this.lastLive = Date.now()
      this.liveChain = this.liveChain.then(() => this.sendLive()).catch((e) => this.ctx.log.warn("phone live:", e instanceof Error ? e.message : String(e)))
    }, wait)
  }

  /** Изменения лент сессий телефона с прошлого сообщения: по сообщению на сессию. */
  private async sendLive() {
    const live = this.ctx.companion.live
    if (!this.status || !live || this.liveOthers === 0) return
    for (const r of this.sessions()) {
      const chat = this.store.openChat(r.key)
      if (!chat?.loaded) continue
      const items = chat.state.items
      const fields = liveFields(chat)
      const sig = JSON.stringify(fields)
      const from = liveFrom(this.liveSent.get(r.key), items) ?? (this.liveSigs.get(r.key) === sig ? null : items.length)
      if (from === null) continue
      const msg: LiveTurn = { protocol: PROTOCOL, kind: "turn", key: r.key, at: Date.now(), from, total: items.length, items: items.slice(from).map((x) => trimItem(x, this.media.ref)), ...fields }
      this.liveSent.set(r.key, items)
      this.liveSigs.set(r.key, sig)
      // Большое сообщение (длинный ход) не шлётся: телефон получит его файлами.
      if (new TextEncoder().encode(JSON.stringify(msg)).length > LIVE_TEXT_LIMIT) continue
      const got = await live.send(msg)
      this.liveCount++
      if (got === 0) {
        // Никто не слушает: до следующего состава (`presence`) не слать.
        this.liveDevices = []
        this.setOthers(0)
        return
      }
    }
  }

  async enable(options: { account: string; vault?: string; name?: string; passphrase: string }): Promise<boolean> {
    // Окно: хост канала (протокол 2), синхронизирует только свою папку.
    const ok = await this.ctx.companion.enable({ ...options, host: true })
    if (ok) await this.refresh()
    return ok
  }

  async disable() {
    await this.ctx.companion.disable()
    this.status = null
    this.device = null
    this.stopped()
    this.changed()
  }

  dispose() {
    this.stopped()
    this.stop.forEach((fn) => fn())
    this.stop = []
  }

  // ---------- запись ----------

  private async put(path: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value)
    if (this.written.get(path) === text) return
    await this.ctx.companion.write(path, value)
    this.written.set(path, text)
  }

  private async drop(path: string): Promise<void> {
    this.written.delete(path)
    this.chunkRefs.delete(path)
    await this.ctx.companion.remove(path)
  }

  private async writeHost() {
    if (!this.status || !this.device) return
    const agents = this.hostAgents()
    this.modelsSig = JSON.stringify(agents.map((a) => [a.id, a.models, a.model]))
    const host: HostFile = {
      protocol: PROTOCOL,
      name: await this.ctx.sync.deviceName().catch(() => "nakama"),
      role: this.role,
      id: this.device,
      seen: Date.now(),
      agents,
      projects: this.projects.map(({ path, name }) => ({ path, name })),
      respond: this.respond,
      tree: this.treeProjects(),
    }
    try {
      await this.put(this.at(HOST_PATH), host)
    } catch (e) {
      this.ctx.log.warn("phone host:", e instanceof Error ? e.message : String(e))
    }
  }

  /** Модели агентов в последнем `host.json`: изменились (агент подключился, открыта сессия): записать заново. */
  private modelsSig = ""

  private hostAgents(): HostAgent[] {
    return this.agents.flatMap((id) => {
      const info = this.store.info(id)
      if (!info?.approved) return []
      const agent: HostAgent = { id, name: info.name, glyph: agentGlyph(info.name) }
      // Логотип на телефоне: агент каталога и Hermes (`source` записи), у своей команды буква.
      if (info.source) agent.source = info.source
      const m = this.modelsOf(id)
      if (m) {
        agent.models = m.models
        agent.model = m.model
      }
      return [agent]
    })
  }

  /**
   * Модели новой сессии агента. Агент с моделью в форме новой сессии (Hermes): список и модель
   * профиля из формы. Агент ACP: список из настроек любой открытой сессии этого агента (модель по
   * умолчанию у него своя, поэтому `model: null`), запоминается в настройках плагина до следующего
   * запуска nakama.
   */
  modelsOf(agent: string): { models: HostModel[]; model: string | null } | null {
    const form = hostModels(this.store.formConfig(agent))
    if (form) return form
    let seen: HostModel[] | null = null
    for (const [key, chat] of this.store.chats) {
      if (splitKey(key)?.agent !== agent) continue
      const m = hostModels(chat.state.configOptions)
      if (m) {
        seen = m.models
        break
      }
    }
    const kept = this.ctx.state.get<Record<string, HostModel[]>>(KEYS.models, {})
    if (seen && JSON.stringify(kept[agent]) !== JSON.stringify(seen)) this.ctx.state.set(KEYS.models, { ...kept, [agent]: seen })
    const list = seen ?? kept[agent]
    return list?.length ? { models: list, model: null } : null
  }

  // ---------- зеркало сессий ----------

  /** Снимок не чаще раза в `MIRROR_MS`; `now`: без паузы. */
  scheduleMirror(now = false) {
    if (!this.status || !this.device) return
    if (this.mirrorTimer) {
      if (!now) return
      clearTimeout(this.mirrorTimer)
    }
    const wait = now ? 0 : Math.max(0, this.lastMirror + MIRROR_MS - Date.now())
    this.mirrorTimer = setTimeout(() => {
      this.mirrorTimer = null
      void this.runMirror()
    }, wait)
  }

  /** Снимок сейчас; снимки идут по одному. */
  private runMirror(): Promise<void> {
    this.lastMirror = Date.now()
    this.mirrorChain = this.mirrorChain.then(() => this.mirror()).catch((e) => this.ctx.log.warn("phone mirror:", e instanceof Error ? e.message : String(e)))
    return this.mirrorChain
  }

  /** Сессии, видимые телефону (разрешённые агенты и проекты, новые сверху). */
  sessions() {
    const folders = this.projects.flatMap((p) => p.folders)
    const meta = this.store.sessionMeta
    const rows = this.agents.flatMap((agent) =>
      (this.store.conns.get(agent)?.sessions ?? []).map((s) => {
        const key = sessionKey(agent, s.sessionId)
        const row: { key: string; agent: string; title: string; cwd: string; updated: number; running: boolean; pinned?: boolean; source?: string; parent?: string } = {
          key,
          agent,
          title: this.store.titleOf(key),
          cwd: s.cwd,
          updated: s.updatedAt ?? 0,
          running: !!s.running,
        }
        if (meta[key]?.pinned || s.pinned) row.pinned = true
        if (s.source) row.source = s.source
        if (s.parent) row.parent = sessionKey(agent, s.parent)
        return row
      }),
    )
    return selectSessions(rows, this.agents, folders)
  }

  /** Проекты дерева ПК, в которых есть сессии телефона (группы и полосы worktree на телефоне). */
  private treeProjects(): HostTreeProject[] {
    const cwds = this.sessions().map((s) => s.cwd)
    return this.store
      .treeGrouping()
      .projects.filter((p) => cwds.some((cwd) => [...p.folders, ...p.lanes.map((l) => l.path)].some((f) => inside(cwd, f))))
      .map(({ key, name, color, icon, path, folders, lanes }) => ({ key, name, color, icon, path, folders, lanes }))
  }

  private async mirror() {
    if (!this.status || !this.device) return
    const base = this.base
    const at = Date.now()
    const rows = this.sessions()
    const entries: IndexEntry[] = []
    const dirs = new Set<string>()
    const media = new Set<string>()
    for (const r of rows) {
      const dir = pathKey(r.key)
      const chat = this.store.openChat(r.key)
      const mirrored = !!chat?.loaded
      const waiting = chat ? chat.permissions.length + chat.forms.length + chat.state.questions.length : 0
      entries.push({ ...r, dir, running: r.running || !!chat?.state.running, waiting, mirrored })
      if (!chat || !mirrored) continue
      dirs.add(dir)
      const all = chat.state.items
      // Новая копия картинки (у nakama-host копию делает ядро, это дольше хода): живое сообщение
      // могло уйти с «ещё не передана» и новее снимка; послать ход заново, уже со ссылкой на копию.
      if ((await this.media.ensure(r.key, all)) && this.liveOthers > 0) {
        this.liveSent.delete(r.key)
        this.liveSigs.delete(r.key)
        this.scheduleLive()
      }
      usedMedia(all, this.media.ref, media)
      const chunks = chunkItems(all, this.media.ref)
      let wrote = false
      // Закрытый кусок с теми же объектами ленты не переписывается и не сериализуется.
      for (let n = 0; n < chunks.length; n++) {
        const path = this.at(chunkPath(dir, n))
        const refs = all.slice(n * CHUNK, (n + 1) * CHUNK)
        const cached = this.chunkRefs.get(path)
        if (cached && cached.length === refs.length && cached.every((x, i) => x === refs[i])) continue
        await this.put(path, chunks[n])
        this.chunkRefs.set(path, refs)
        wrote = true
      }
      const head: HeadFile = {
        protocol: PROTOCOL,
        key: r.key,
        agent: r.agent,
        title: r.title,
        cwd: r.cwd,
        running: !!chat.state.running,
        status: chat.state.status,
        model: chat.state.model,
        error: chat.error,
        updated: r.updated,
        items: all.length,
        chunks: chunks.length,
        permissions: chat.permissions,
        forms: chat.forms,
        questions: chat.state.questions,
        queued: chat.queue.length,
      }
      // Метка снимка `at` (живое состояние старше неё телефон не накладывает) меняется только с
      // содержимым: иначе `head.json` переписывался бы каждым снимком.
      const hp = this.at(headPath(dir))
      const sig = JSON.stringify(head)
      if (wrote || this.headSigs.get(hp) !== sig) {
        await this.put(hp, { ...head, at })
        this.headSigs.set(hp, sig)
      }
    }
    await this.put(this.at(INDEX_PATH), { protocol: PROTOCOL, updated: Date.now(), sessions: entries })
    // Модели агентов стали известны (подключение, открытая сессия ACP): `host.json` сразу, не по отметке.
    if (JSON.stringify(this.hostAgents().map((a) => [a.id, a.models, a.model])) !== this.modelsSig) await this.writeHost()
    // Лишнее: сессии, ушедшие из списка, и куски укоротившейся ленты.
    for (const path of await this.ctx.companion.list(this.at("sessions"))) {
      const m = /^sessions\/([^/]+)\/(?:head|items-(\d+))\.json$/.exec(path.slice(base.length))
      if (!m) continue
      const keep = dirs.has(m[1]) && (m[2] === undefined || Number(m[2]) < this.chunkCount(rows, m[1]))
      if (!keep) await this.drop(path)
    }
    await this.media.collect(media)
    await this.files.collect()
  }

  private chunkCount(rows: { key: string }[], dir: string): number {
    const row = rows.find((r) => pathKey(r.key) === dir)
    const chat = row && this.store.openChat(row.key)
    return chat ? Math.ceil(chat.state.items.length / CHUNK) : 0
  }

  // ---------- команды ----------

  processInbox() {
    if (!this.status || !this.device) return
    if (this.inboxBusy) {
      this.inboxAgain = true
      return
    }
    this.inboxBusy = this.readInbox()
      .catch((e) => this.ctx.log.warn("phone inbox:", e instanceof Error ? e.message : String(e)))
      .finally(() => {
        this.inboxBusy = null
        if (this.inboxAgain) {
          this.inboxAgain = false
          this.processInbox()
        }
      })
  }

  private async readInbox() {
    const base = this.base
    const inbox = await this.ctx.companion.list(this.at("inbox"))
    const ids = new Set<string>()
    for (const path of inbox) {
      const e = inboxEntry(path, base)
      if (!e) continue
      ids.add(e.id)
      if (this.taken.has(e.id)) continue
      // Уже выполнялась (команда ждёт, пока телефон её уберёт; ПК перезапускали): итог уже есть.
      // Итога нет (телефон прислал тот же id снова): отказ «уже выполнена».
      const done = new Set(this.ctx.state.get<string[]>(KEYS.done, []))
      const raw = await this.ctx.companion.read(path).catch(() => null)
      const cmd = parseCommand(raw, e.id)
      // Вложения синхронизируются своими файлами и могут прийти позже команды: ждать их до срока
      // команды (следующий проход синхронизации разберёт её снова), потом отказ по сроку.
      if (cmd && !done.has(e.id) && !attachmentsReady(cmd, e.device, inbox, base) && Math.abs(Date.now() - cmd.createdAt) <= COMMAND_TTL_MS) continue
      this.taken.add(e.id)
      if (done.has(e.id)) {
        const out = await this.ctx.companion.read<Outcome>(this.at(outboxPath(e.id))).catch(() => null)
        if (!out) await this.finish(e.id, e.device, cmd, { state: "rejected", reason: "repeat" }, `${e.id}:repeat`)
        continue
      }
      // Решение по команде одно: и отказ не пересматривается (после перезапуска с другими разрешениями).
      this.ctx.state.set(KEYS.done, pushDone(this.ctx.state.get<string[]>(KEYS.done, []), e.id))
      if (!cmd) {
        await this.finish(e.id, e.device, null, { state: "rejected", reason: "invalid" })
        continue
      }
      const reason = checkCommand(cmd, {
        now: Date.now(),
        agents: this.agents.filter((a) => this.store.info(a)?.approved),
        projects: this.projects.map((p) => p.path),
        sessions: new Set(this.sessions().map((s) => s.key)),
        done,
        respond: this.respond,
        models: new Map(this.agents.map((a) => [a, this.modelsOf(a)?.models.map((m) => m.value) ?? []])),
      })
      if (reason) {
        await this.finish(e.id, e.device, cmd, { state: "rejected", reason })
        continue
      }
      void this.run(cmd, e.device)
    }
    // Итог, чья команда уже убрана телефоном, больше не нужен.
    for (const path of await this.ctx.companion.list(this.at("outbox"))) {
      const id = /^outbox\/([^/]+)\.json$/.exec(path.slice(base.length))?.[1]
      if (!id || ids.has(id)) continue
      const out = await this.ctx.companion.read<Outcome>(path).catch(() => null)
      if (!out || out.state !== "accepted") await this.drop(path)
    }
    for (const id of this.taken) if (!ids.has(id)) this.taken.delete(id)
  }

  /** Итог команды: файл для телефона и строка журнала. */
  /** `logId`: своя строка журнала (повтор id не заменяет строку выполненной команды). */
  private async finish(id: string, device: string, cmd: Command | null, result: { state: Outcome["state"]; reason?: Reason; message?: string; session?: string }, logId = id) {
    // Итог «выполнена» телефон увидит вместе с лентой после хода, а не раньше неё.
    if (result.state === "done") await this.runMirror()
    const outcome: Outcome = { id, ...result, at: Date.now() }
    await this.put(this.at(outboxPath(id)), outcome).catch((e) => this.ctx.log.warn("phone outbox:", e instanceof Error ? e.message : String(e)))
    const entry: LogEntry = { id: logId, at: outcome.at, device, kind: cmd?.kind ?? "unknown", state: result.state }
    if (result.reason) entry.reason = result.reason
    const session = result.session ?? (cmd && "session" in cmd ? cmd.session : undefined)
    if (session) entry.session = session
    if (cmd?.kind === "new") {
      entry.agent = cmd.agent
      entry.project = cmd.project
    } else if (session) entry.agent = splitKey(session)?.agent
    this.ctx.state.set(KEYS.log, pushLog(this.log, entry))
    this.changed()
  }

  private async run(cmd: Command, device: string) {
    try {
      switch (cmd.kind) {
        case "new": {
          const files = await this.readAttachments(cmd, device)
          if (typeof files === "string") return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment", message: files })
          if (!(await this.ensureAgent(cmd.agent))) return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "offline" })
          // Модель: агенту с моделью в форме новой сессии (Hermes) при создании, агенту ACP настройкой сессии сразу после.
          const atCreate = !!cmd.model && !!this.store.formConfig(cmd.agent)
          const key = await this.store.newSession(cmd.agent, cmd.project, undefined, atCreate ? { model: cmd.model! } : undefined)
          if (!key) return await this.finish(cmd.id, device, cmd, { state: "failed", reason: "failed" })
          if (cmd.model && !atCreate) {
            const option = this.store.openChat(key)?.state.configOptions.find((o) => o.category === "model") ?? this.store.openChat(key)?.state.configOptions.find((o) => o.id === "model")
            if (option && option.currentValue !== cmd.model) await this.store.setConfig(key, option.id, cmd.model)
            const now = this.store.openChat(key)?.state.configOptions.find((o) => o.id === option?.id)?.currentValue
            if (!option || now !== cmd.model) return await this.finish(cmd.id, device, cmd, { state: "failed", reason: "model", session: key })
          }
          let attachments: Attachment[]
          try {
            attachments = await this.stageAttachments(cmd.agent, cmd.project, files)
          } catch (e) {
            return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment", message: errText(e), session: key })
          }
          await this.finish(cmd.id, device, cmd, { state: "accepted", session: key })
          this.scheduleMirror(true)
          if (!(await this.store.send(key, cmd.text, attachments))) return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment", session: key })
          return await this.finish(cmd.id, device, cmd, { state: "done", session: key })
        }
        case "prompt": {
          const files = await this.readAttachments(cmd, device)
          if (typeof files === "string") return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment", message: files })
          const agent = splitKey(cmd.session)?.agent
          if (!(await this.ensureAgent(agent))) return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "offline" })
          await this.store.open(cmd.session)
          let attachments: Attachment[]
          try {
            const cwd = this.sessions().find((r) => r.key === cmd.session)?.cwd ?? ""
            attachments = await this.stageAttachments(agent!, cwd, files)
          } catch (e) {
            return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment", message: errText(e) })
          }
          await this.finish(cmd.id, device, cmd, { state: "accepted" })
          if (!(await this.store.send(cmd.session, cmd.text, attachments))) return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "attachment" })
          return await this.finish(cmd.id, device, cmd, { state: "done" })
        }
        case "open":
          if (!(await this.ensureAgent(splitKey(cmd.session)?.agent))) return await this.finish(cmd.id, device, cmd, { state: "rejected", reason: "offline" })
          await this.store.open(cmd.session)
          this.scheduleMirror(true)
          return await this.finish(cmd.id, device, cmd, { state: "done" })
        case "file": {
          const r = await this.files.open(cmd.session, cmd.path)
          return await this.finish(cmd.id, device, cmd, r ? { state: "rejected", ...r } : { state: "done" })
        }
        case "media": {
          const reason = await this.media.original(cmd.media)
          return await this.finish(cmd.id, device, cmd, reason ? { state: "rejected", reason } : { state: "done" })
        }
        case "cancel":
          await this.store.cancel(cmd.session)
          return await this.finish(cmd.id, device, cmd, { state: "done" })
        case "respond": {
          const ok = await this.answer(cmd)
          return await this.finish(cmd.id, device, cmd, ok ? { state: "done" } : { state: "rejected", reason: "answered" })
        }
      }
    } catch (e) {
      await this.finish(cmd.id, device, cmd, { state: "failed", reason: "failed", message: e instanceof Error ? e.message : String(e) })
    }
  }

  /**
   * Файлы вложений команды из папки телефона (`attachmentPath`), сверенные с её списком (тип,
   * размер, base64). Ошибка (файла нет, не совпал): её текст. Файлы убирает телефон вместе с командой.
   */
  private async readAttachments(cmd: Extract<Command, { kind: "new" | "prompt" }>, device: string): Promise<{ name: string; mime: string; data: string }[] | string> {
    const out: { name: string; mime: string; data: string }[] = []
    for (const [n, ref] of (cmd.attachments ?? []).entries()) {
      const file = await this.ctx.companion.read<AttachmentFile>(this.at(attachmentPath(device, cmd.id, n))).catch(() => null)
      const problem = file ? checkAttachment(file, ref) : "attachment file is missing"
      if (problem || !file) return `${ref.name}: ${problem}`
      out.push({ name: ref.name, mime: ref.mime, data: file.data })
    }
    return out
  }

  /**
   * Вложения для `store.send`: картинки агенту картинкой (байтами), остальные файлы через драйвер
   * (ACP: в `<cwd>/.nakama/inbox/<день>/` и ссылкой, Hermes: байтами в его папку сессии).
   */
  private async stageAttachments(agent: string, cwd: string, files: { name: string; mime: string; data: string }[]): Promise<Attachment[]> {
    const out: Attachment[] = []
    for (const f of files) {
      if (isImageMime(f.mime)) out.push({ id: crypto.randomUUID(), kind: "image", name: imageName(f.name, f.mime), base64: f.data })
      else {
        if (!cwd) throw new Error("session folder is unknown")
        out.push(await this.store.attachFile(agent, cwd, f.name, f.data))
      }
    }
    return out
  }

  /**
   * Агент сессии запущен: процесс мог завершиться после прошлой команды (упал, переустановлен,
   * остановлен), тогда запуск заново, как при новой задаче. Не запустился: `false` («агент не запущен»).
   */
  private async ensureAgent(agent: string | undefined): Promise<boolean> {
    if (!agent) return false
    if (!this.store.conn(agent).connected) await this.store.connect(agent)
    return this.store.conn(agent).connected
  }

  /** Ответ на запрос агента; запроса уже нет (ответили на ПК): `false`. */
  private async answer(cmd: Extract<Command, { kind: "respond" }>): Promise<boolean> {
    const chat = this.store.openChat(cmd.session)
    if (!chat) return false
    const a = cmd.answer
    switch (a.kind) {
      case "permission":
        if (!chat.permissions.some((p) => p.requestId === a.requestId)) return false
        await this.store.answerPermission(cmd.session, a.requestId, a.optionId)
        return true
      case "form":
        return this.store.answerForm(cmd.session, a.requestId, a.answer)
      case "question": {
        const q = chat.state.questions.find((x) => x.key === a.key)
        if (!q) return false
        await this.store.answerQuestion(cmd.session, q, a.answer)
        return true
      }
    }
  }

  // ---------- страница ----------

  /**
   * Проекты на выбор: проекты Hermes (их папки), затем папки сессий вне проектов, свежие сверху;
   * отмеченные видны всегда.
   */
  candidates(): PhoneProject[] {
    const out = new Map<string, PhoneProject>()
    for (const p of this.chosenProjects) out.set(p.path, p)
    const projects = this.store.treeGrouping().projects
    for (const p of projects) if (!out.has(p.path)) out.set(p.path, { path: p.path, name: p.name, folders: [...new Set([p.path, ...p.folders])] })
    const loose = new Map<string, number>()
    for (const c of this.store.conns.values()) {
      for (const s of c.sessions) {
        if (!s.cwd || projects.some((p) => [p.path, ...p.folders].some((f) => inside(s.cwd, f)))) continue
        loose.set(s.cwd, Math.max(loose.get(s.cwd) ?? 0, s.updatedAt ?? 0))
      }
    }
    for (const [cwd] of [...loose].sort((a, b) => b[1] - a[1]).slice(0, 12)) if (!out.has(cwd)) out.set(cwd, { path: cwd, name: folderName(cwd), folders: [cwd] })
    return [...out.values()]
  }
}
