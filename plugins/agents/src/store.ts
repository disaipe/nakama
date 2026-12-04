/**
 * Состояние плагина: агенты (записи ядра со страницы «Агенты»), их процессы, сессии и чаты.
 * Все агенты работают одновременно; сессия в плагине: ключ `<агент>/<id сессии>` (вкладка, дерево,
 * настройки). Протокол: Agent Client Protocol через `ctx.agents`; события в модель чата переводит
 * драйвер `@nakama/agent-chat/acp-chat.ts`.
 */
import {
  AgentError,
  type AgentCatalogEntry,
  type AgentInfo,
  type AgentInstallProgress,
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
  authState,
  terminalLogins,
  type AcpChat,
  type AcpForm,
  type AcpSession,
} from "@nakama/agent-chat/acp-chat.ts"
import { joinDir, pathCompletions, pathQuery, promptBlocks, promptCaps, slashCompletions, imageMime, type PromptPart } from "@nakama/agent-chat/acp-input.ts"
import { addUserInput, localId, type Attachment, type CompletionItem, type CompletionToken, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
import { errorCode, type AgentFiles } from "@nakama/agent-chat/files.ts"
import type { MediaHost } from "@nakama/agent-chat/media-card.tsx"
import { resolveSessionPath, viewKind } from "@nakama/agent-chat/path-links.ts"
import { TERMINAL_INSERT } from "@nakama/agent-chat/shell-block.ts"
import { countWork, isUnread, nextMarks, sessionStatus, type ReadMarks, type SessionStatus } from "@nakama/agent-chat/session-status.ts"
import { patchMeta, toggleHidden, TreeSettings, type SessionMetaMap, type TreeSession } from "@nakama/agent-chat/session-tree.ts"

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

/** Ключ сессии в плагине: агент и id сессии у агента (id агента ядра без `/`). */
export function sessionKey(agent: string, sid: string): string {
  return `${agent}/${sid}`
}

/** Агент и id сессии из ключа; `null`: прежний ключ без агента (до нескольких агентов). */
export function splitKey(key: string): { agent: string; sid: string } | null {
  const i = key.indexOf("/")
  return i > 0 ? { agent: key.slice(0, i), sid: key.slice(i + 1) } : null
}

/**
 * Прежние ключи (id сессии без агента) в настройке-словаре получают агента по умолчанию: до
 * нескольких агентов сессии были только у него. `keep`: служебные ключи (форма новой сессии).
 * `null`: менять нечего.
 */
export function migrateKeys<T>(map: Record<string, T>, agent: string, keep: readonly string[] = []): Record<string, T> | null {
  let changed = false
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(map)) {
    if (splitKey(k) || keep.includes(k)) {
      out[k] = v
      continue
    }
    changed = true
    const key = sessionKey(agent, k)
    if (!(key in map)) out[key] = v
  }
  return changed ? out : null
}

/** Строка дерева слева: сессия любого агента. */
export interface AgentTreeSession extends TreeSession {
  agent: string
}

/**
 * Строки дерева слева: своё имя и закрепление из настроек плагина (в ACP их нет) поверх списка
 * агента; время для «нового ответа»: последнее изменение сессии.
 */
export function treeRows(agent: string, sessions: readonly AcpSession[], meta: SessionMetaMap): AgentTreeSession[] {
  return sessions.map((s) => {
    const id = sessionKey(agent, s.sessionId)
    const m = meta[id]
    return { id, agent, title: m?.title || s.title || "", cwd: s.cwd, pinned: !!m?.pinned, lastActive: s.updatedAt ?? 0 }
  })
}

/** Значок агента в строке дерева: первая буква имени (у pi: «π», как на странице «Агенты»). */
export function agentGlyph(name: string): string {
  const n = name.trim()
  if (n.toLowerCase() === "pi") return "π"
  return (Array.from(n)[0] ?? "?").toUpperCase()
}

/**
 * Агент по умолчанию (форма новой сессии): выбранный (в форме или кнопкой на странице «Агенты»),
 * иначе поставленный из каталога, иначе первая своя команда.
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

/** Процесс одного агента в ядре и его сессии. */
export class AgentConn {
  readonly id: string
  status: AgentStatus | null = null
  /** Ошибка запуска агента (не одобрен, нет программы, файл окружения). */
  connectError: string | null = null
  connecting = false
  /** Агент просит войти (решение 13 плана): отправка недоступна, плашка над полем ввода. */
  needsLogin = false
  sessions: AcpSession[] = []
  sessionsLoading = false
  sessionsError: string | null = null
  /** Идущее чтение списка сессий: открытие сессии ждёт его, а не запускает второе. */
  sessionsReady: Promise<void> | null = null
  wired = false

  constructor(id: string) {
    this.id = id
  }

  get connected() {
    return this.status?.state === "connected"
  }

  /** Сброс после перезапуска или смены записи: прежние сессии и состояние не действуют. */
  reset() {
    this.status = null
    this.connectError = null
    this.needsLogin = false
    this.sessions = []
    this.sessionsError = null
  }
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {})

export class AgentsStore {
  revision = 0
  /** Записи агентов плагина в ядре и агенты каталога. */
  agents: AgentInfo[] = []
  agentsLoaded = false
  catalog: AgentCatalogEntry[] = []
  catalogLoading = false
  catalogError: string | null = null
  /** Идёт установка, обновление или удаление агента каталога (его id). */
  installing: string | null = null
  /** Ход установки `installing` (события ядра) и время начала его этапа; `null`: событий ещё нет. */
  installProgress: (AgentInstallProgress & { since: number; elapsedMs: number }) | null = null
  /** Процессы агентов (по id записи ядра). */
  readonly conns = new Map<string, AgentConn>()
  /** Чаты по ключу сессии (`sessionKey`). */
  readonly chats = new Map<string, Chat>()
  readonly files: AgentFiles
  /** Поле ввода общего чата: команды агента, `@путь` по папке сессии, файлы и буфер обмена ядра. */
  readonly composerHost: ComposerHost
  /** Вложения поля ввода по сессиям (переживают переключение вкладок). */
  private attachments = new Map<string, Attachment[]>()
  /** Файлы и команды из ответа по сессиям (`mediaHost`). */
  private mediaHosts = new Map<string, MediaHost>()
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
  private readonly ctx: PluginContext

  constructor(ctx: PluginContext) {
    this.ctx = ctx
    this.view = new TreeSettings(ctx.settings, () => this.changed())
    // Файлы агента читает ядро: картинки, выбранные пользователем, и всё только внутри папок
    // сессий агентов плагина (`ctx.agents.readImage/readText/openFile`).
    this.files = {
      key: "agents",
      remote: false,
      readImage: async (path) => (path.startsWith("data:") ? path : ctx.agents.readImage(path)),
      readPreview: async () => {
        throw new AgentError("unsupported", "previews are only available in Hermes")
      },
      readText: async (path, session) => {
        const full = resolveSessionPath(path, this.cwdOf(session))
        if (!full) throw new AgentError("invalid", ctx.i18n.t("errors.resolvePath"))
        return ctx.agents.readText(full)
      },
      openExternal: (path) => ctx.agents.openFile(path),
    }
    this.composerHost = {
      complete: (key, token) => this.complete(key, token),
      pickFiles: (title) => ctx.agents.pickFiles({ title }),
      clipboardImage: () => ctx.agents.clipboardImage(),
      clipboardFiles: () => ctx.agents.clipboardFiles(),
    }
  }

  /** Процесс агента (создаётся при первом обращении). */
  conn(agent: string): AgentConn {
    let c = this.conns.get(agent)
    if (!c) {
      c = new AgentConn(agent)
      this.conns.set(agent, c)
    }
    return c
  }

  /** Агент сессии по ключу. */
  agentOf(key: string): string | null {
    return splitKey(key)?.agent ?? null
  }

  /** Процесс агента сессии; `null`: ключ без агента. */
  connOf(key: string): AgentConn | null {
    const agent = this.agentOf(key)
    return agent ? this.conn(agent) : null
  }

  /** Запись агента ядра (имя, программа); `null`: удалена. */
  info(agent: string | null): AgentInfo | null {
    return this.agents.find((a) => a.id === agent) ?? null
  }

  /** Сессия из списка её агента. */
  private session(key: string): AcpSession | null {
    const k = splitKey(key)
    if (!k) return null
    return this.conns.get(k.agent)?.sessions.find((s) => s.sessionId === k.sid) ?? null
  }

  /** Вложения поля ввода сессии. */
  attachmentsOf(key: string): Attachment[] {
    return this.attachments.get(key) ?? []
  }

  setAttachments(key: string, list: Attachment[]) {
    if (list.length) this.attachments.set(key, list)
    else this.attachments.delete(key)
    this.changed()
  }

  /** Папка сессии (из списка агента). */
  cwdOf(key: string): string | null {
    return this.session(key)?.cwd ?? null
  }

  /**
   * Файлы и команды из ответа (общий `Markdown`): пути ссылками (от папки сессии), просмотр в
   * странице «Файл» ядра рядом с чатом, двоичные программой, команды оболочки в терминал. Один
   * объект на сессию (он в зависимостях компонентов ленты).
   */
  mediaHost(key: string): MediaHost {
    const terminal = this.ctx.commands.has(TERMINAL_INSERT)
    const cacheKey = `${key}\0${terminal}`
    let host = this.mediaHosts.get(cacheKey)
    if (host) return host
    const t = this.ctx.i18n.t
    const resolve = async (path: string) => {
      const full = resolveSessionPath(path, this.cwdOf(key))
      if (!full) this.ctx.ui.toast(t("errors.resolvePath"), { kind: "error", description: path })
      return full
    }
    host = {
      files: this.files,
      resolvePath: resolve,
      viewPath: (ref) =>
        void resolve(ref.path).then((path) => {
          if (!path) return
          if (viewKind(path) === "external") void this.openFile(path)
          else this.ctx.pages.openFile(path, { ...(ref.line ? { line: ref.line } : {}), ...(ref.endLine ? { endLine: ref.endLine } : {}), side: true })
        }),
      openMedia: (path) => {
        if (viewKind(path) === "external") void this.openFile(path)
        else this.ctx.pages.openFile(path, { side: true })
      },
      openFile: (path) => void this.openFile(path),
      toTerminal: terminal ? (command, options) => void this.toTerminal(key, command, options) : undefined,
    }
    this.mediaHosts.set(cacheKey, host)
    return host
  }

  /** Файл из папки сессии программой по умолчанию (ядро: только внутри папок сессий, не исполняемые). */
  async openFile(path: string): Promise<void> {
    try {
      await this.ctx.agents.openFile(path)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.openFile"), { kind: "error", description: `${path}\n${e instanceof Error ? e.message : String(e)}` })
    }
  }

  /** Команда из ответа в терминал (плагин «Терминал») в папке сессии; `run`: и Enter. */
  async toTerminal(key: string, command: string, options: { run: boolean; choose: boolean }): Promise<void> {
    try {
      await this.ctx.commands.execute<boolean>(TERMINAL_INSERT, command, { ...options, cwd: this.cwdOf(key) ?? undefined })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("code.terminalOff"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
  }

  /** Агент умеет ветку сессии (`session/fork`, возможность `sessionCapabilities.fork`). */
  canFork(key: string): boolean {
    const caps = this.connOf(key)?.status?.capabilities as Record<string, unknown> | null | undefined
    const session = obj(caps?.sessionCapabilities)
    return !!session.fork
  }

  /**
   * Ветка: копия сессии со всей историей у агента (`session/fork`; ACP ветвит сессию целиком,
   * поэтому только у последнего ответа). Новая сессия открывается вкладкой.
   */
  async fork(key: string): Promise<string | null> {
    const k = splitKey(key)
    const cwd = this.cwdOf(key)
    if (!k || !cwd) return null
    try {
      const r = await this.request<{ sessionId: string }>(k.agent, "session/fork", { sessionId: k.sid, cwd, mcpServers: [] }, LOAD_TIMEOUT)
      const next = sessionKey(k.agent, r.sessionId)
      const c = this.conn(k.agent)
      const title = this.titleOf(key)
      c.sessions = [{ sessionId: r.sessionId, cwd, title: title || null, updatedAt: Date.now() }, ...c.sessions]
      this.changed()
      void this.refreshSessions(k.agent)
      this.openTab(next)
      return next
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.branch"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      return null
    }
  }

  /** Варианты дополнения: `/команда` агента сессии, `@путь` внутри папки сессии (записи читает ядро). */
  async complete(key: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const none = { items: [], replaceFrom: null }
    if (!key) return none
    if (token.kind === "slash") return slashCompletions(this.chat(key).state.commands, token)
    const q = pathQuery(token)
    const cwd = this.cwdOf(key)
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

  /** Агенты, скрытые фильтром «Вида» (их сессий не видно и в поиске). */
  hiddenAgents(): string[] {
    return this.ctx.settings.get<string[]>("hiddenAgents", [])
  }

  setAgentHidden(agent: string) {
    this.ctx.settings.set("hiddenAgents", toggleHidden(this.hiddenAgents(), agent))
    this.changed()
  }

  showAllAgents() {
    this.ctx.settings.set("hiddenAgents", [])
    this.changed()
  }

  /** Скрытые агенты, которые ещё есть на странице «Агенты» (удалённые не в счёт). */
  hiddenShown(): string[] {
    const hidden = this.hiddenAgents()
    return this.agents.filter((a) => hidden.includes(a.id)).map((a) => a.id)
  }

  /**
   * Строки дерева слева: сессии всех агентов (своё имя и закрепление поверх списка агента), без
   * скрытых фильтром; сессия активной вкладки видна всегда.
   */
  treeSessions(active: string | null = null): AgentTreeSession[] {
    const hidden = this.hiddenAgents()
    return this.agents.flatMap((a) => {
      const rows = treeRows(a.id, this.conns.get(a.id)?.sessions ?? [], this.meta)
      return hidden.includes(a.id) ? rows.filter((r) => r.id === active) : rows
    })
  }

  private get meta(): SessionMetaMap {
    return this.ctx.settings.get<SessionMetaMap>("sessionMeta", {})
  }

  /** Имя сессии для вкладки и списка: своё, иначе от агента, иначе «Новая сессия». */
  titleOf(key: string): string {
    return this.meta[key]?.title || this.session(key)?.title || this.ctx.i18n.t("untitled")
  }

  /** Подсказка вкладки: агент (если их несколько) и папка. */
  tooltipOf(key: string): string | undefined {
    const name = this.agents.length > 1 ? this.info(this.agentOf(key))?.name : null
    return [name, this.cwdOf(key)].filter(Boolean).join(" · ") || undefined
  }

  private get marks(): ReadMarks {
    return this.ctx.settings.get<ReadMarks>("readMarks", {})
  }

  private lastActive(key: string): number {
    return this.session(key)?.updatedAt ?? 0
  }

  /** Состояние строки: ждёт ответа (разрешение или форма агента), ход идёт, новый ответ. */
  statusOf(key: string): SessionStatus {
    const chat = this.chats.get(key)
    return sessionStatus({
      waiting: !!(chat?.permissions.length || chat?.forms.length),
      running: !!chat?.state.running,
      unread: isUnread(this.marks, key, this.lastActive(key)),
    })
  }

  /** Сессия открыта во вкладке: в свёрнутой группе видна всегда. */
  isOpen(key: string): boolean {
    return this.ctx.tabs.list(CHAT_PAGE).includes(key)
  }

  /** Сессию видно: её вкладка на экране (в любой группе) и окно в фокусе. */
  private seen(key: string): boolean {
    return this.ctx.app.isFocused() && this.ctx.pages.current() === CHAT_PAGE && this.ctx.tabs.shown(CHAT_PAGE).includes(key)
  }

  /** Прочитать видимое и запомнить новые сессии прочитанными. */
  private syncMarks() {
    const all = [...this.conns.values()].flatMap((c) => c.sessions.map((s) => ({ id: sessionKey(c.id, s.sessionId), lastActive: s.updatedAt ?? 0 })))
    const next = nextMarks(this.marks, all, (id) => this.seen(id))
    if (!next) return
    this.ctx.settings.set("readMarks", next)
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  /** «Отметить прочитанной» / «непрочитанной» из меню строки. */
  setUnread(key: string, unread: boolean) {
    const at = this.lastActive(key)
    this.ctx.settings.set("readMarks", { ...this.marks, [key]: unread ? at - 1 : at })
    this.changed()
  }

  /** Отметка пространства «Агенты»: сессии в работе и ждущие ответа у всех агентов. */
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

  setPinned(key: string, pinned: boolean) {
    this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { pinned }))
    this.changed()
  }

  startRename(key: string) {
    this.renaming = key
    this.changed()
  }

  /** Своё имя сессии (пустое: снова имя от агента); `null`: отмена. */
  rename(key: string, title: string | null) {
    this.renaming = null
    if (title != null) {
      this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { title: title.trim() }))
      this.ctx.tabs.update(CHAT_PAGE, key, { title: this.titleOf(key) })
    }
    this.changed()
  }

  /** «+» у группы: форма новой сессии с этой папкой (агент: по умолчанию). */
  newIn(cwd: string) {
    this.ctx.settings.set("lastCwd", cwd)
    this.newFormKey++
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: NEW_RESOURCE, title: this.ctx.i18n.t("untitled") })
    this.changed()
  }

  /** Агент по умолчанию (`pickActive`): форма новой сессии начинает с него. */
  get active(): AgentInfo | null {
    return pickActive(this.agents, this.ctx.settings.get<string | null>("agentId", null))
  }

  /** Хоть один агент запускается (дерево показывает «Запуск агента…»). */
  get anyConnecting(): boolean {
    return this.agents.some((a) => {
      const c = this.conns.get(a.id)
      return !!c && (c.connecting || c.status?.state === "starting")
    })
  }

  /** Хоть один агент работает. */
  get anyConnected(): boolean {
    return this.agents.some((a) => this.conns.get(a.id)?.connected)
  }

  /** Записи агентов из ядра; процессы удалённых записей забываются. */
  async loadAgents(): Promise<void> {
    try {
      this.agents = await this.ctx.agents.list()
      for (const id of [...this.conns.keys()]) if (!this.agents.some((a) => a.id === id)) this.drop(id)
      this.migrate()
    } catch (e) {
      this.toastError(e)
    }
    this.agentsLoaded = true
    this.changed()
  }

  /**
   * До нескольких агентов ключом сессии был её id: вкладки, имена, закрепление, отметки прочтения
   * и черновики переходят к агенту по умолчанию (у него и были все сессии).
   */
  private migrate() {
    const agent = this.active?.id
    if (!agent) return
    const s = this.ctx.settings
    const meta = migrateKeys(s.get<SessionMetaMap>("sessionMeta", {}), agent)
    if (meta) s.set("sessionMeta", meta)
    const marks = migrateKeys(s.get<ReadMarks>("readMarks", {}), agent)
    if (marks) s.set("readMarks", marks)
    const drafts = migrateKeys(s.get<Record<string, string>>("drafts", {}), agent, [NEW_RESOURCE])
    if (drafts) s.set("drafts", drafts)
    for (const r of this.ctx.tabs.list(CHAT_PAGE)) {
      if (r === NEW_RESOURCE || splitKey(r)) continue
      const key = sessionKey(agent, r)
      this.ctx.tabs.retarget(CHAT_PAGE, r, key, () => ({ title: this.titleOf(key) }))
    }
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

  /**
   * Запустить все агенты страницы «Агенты», которые ещё не запущены и не упали (по одному: диалоги
   * одобрения ядра идут друг за другом).
   */
  connectAll(): Promise<void> {
    this.connectingAll ??= this.connectEach().finally(() => {
      this.connectingAll = null
    })
    return this.connectingAll
  }

  private connectingAll: Promise<void> | null = null

  private async connectEach(): Promise<void> {
    if (!this.agentsLoaded) await this.loadAgents()
    for (const a of this.agents) {
      const c = this.conn(a.id)
      if (c.connected || c.connecting || c.connectError || c.status?.state === "failed") continue
      await this.connect(a.id)
    }
  }

  /** Подключиться к агенту (запуск процесса; не одобрен: диалог ядра), затем список сессий. */
  async connect(agent: string): Promise<void> {
    const c = this.conn(agent)
    if (c.connecting) return
    if (!this.agentsLoaded) await this.loadAgents()
    if (!this.info(agent)) return
    c.connecting = true
    c.connectError = null
    this.changed()
    try {
      this.wire(c)
      // Сброс до запуска: агент может сообщить «нет входа» (auth/status_update) раньше, чем connect вернётся.
      c.needsLogin = false
      c.status = await this.ctx.agents.connect(agent)
      this.changed()
      await this.refreshSessions(agent)
    } catch (e) {
      c.connectError = e instanceof Error ? e.message : String(e)
      this.ctx.log.warn("connect failed:", errorCode(e) ?? "", c.connectError)
    } finally {
      c.connecting = false
      this.changed()
    }
  }

  /** Перезапуск агента: процесс закрывается, запуск заново. */
  async reconnect(agent: string): Promise<void> {
    await this.ctx.agents.disconnect(agent).catch(() => {})
    this.forget(agent)
    await this.connect(agent)
  }

  /** Процесс агента перезапущен или сменился: его сессии и чаты не действуют. */
  private forget(agent: string) {
    this.conns.get(agent)?.reset()
    for (const key of [...this.chats.keys()]) if (this.agentOf(key) === agent) this.chats.delete(key)
    this.changed()
  }

  /** Запись агента удалена: процесс и сессии забываются. */
  private drop(agent: string) {
    this.forget(agent)
    this.conns.delete(agent)
  }

  /** «По умолчанию для новых сессий» (страница «Агенты», выбор в форме новой сессии). */
  use(agent: string) {
    this.ctx.settings.set("agentId", agent)
    this.changed()
    const c = this.conn(agent)
    if (!c.connected && !c.connecting) void this.connect(agent)
  }

  /** Установить или обновить агента каталога (диалог ядра); агент запускается заново. */
  async install(catalogId: string, envFile?: string): Promise<void> {
    if (this.installing) return
    this.installing = catalogId
    this.changed()
    try {
      const onProgress = (p: AgentInstallProgress) => {
        // Этап идёт с первого его события: время на нём растёт с каждым новым (раз в секунду у npm).
        const since = this.installProgress?.stage === p.stage ? this.installProgress.since : null
        const now = Date.now()
        this.installProgress = { ...p, since: since ?? now, elapsedMs: now - (since ?? now) }
        this.changed()
      }
      const info = await this.ctx.agents.install(catalogId, envFile === undefined ? { onProgress } : { envFile, onProgress })
      await this.loadAgents()
      await this.loadCatalog()
      this.forget(info.id)
      await this.connect(info.id)
    } catch (e) {
      if (!(e instanceof AgentError && e.code === "declined")) this.toastError(e)
    } finally {
      this.installing = null
      this.installProgress = null
      this.changed()
    }
  }

  /** Удалить агента каталога (диалог ядра). */
  async uninstall(catalogId: string): Promise<void> {
    if (this.installing) return
    this.installing = catalogId
    this.changed()
    try {
      await this.ctx.agents.uninstall(catalogId)
      await this.loadAgents()
      await this.loadCatalog()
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
      const existed = !!record.id && this.agents.some((a) => a.id === record.id)
      const info = await this.ctx.agents.save(record)
      await this.loadAgents()
      if (existed) await this.reconnect(info.id)
      else await this.connect(info.id)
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
    try {
      await this.ctx.agents.remove(agentId)
      await this.loadAgents()
    } catch (e) {
      this.toastError(e)
    }
  }

  private wire(c: AgentConn) {
    if (c.wired) return
    c.wired = true
    const agent = c.id
    this.ctx.agents.onStatus(agent, (s) => {
      c.status = s
      this.changed()
    })
    this.ctx.agents.onEvent(agent, (e) => {
      // Агент сам сообщает, есть ли вход (claude-agent-acp): плашка «нужен вход» сразу, без хода.
      const auth = authState(e.method, e.params)
      if (auth !== null) {
        if (c.needsLogin !== !auth) {
          c.needsLogin = !auth
          this.changed()
        }
        return
      }
      if (e.method !== "session/update") return
      const sid = typeof e.params.sessionId === "string" ? e.params.sessionId : null
      if (!sid) return
      const key = sessionKey(agent, sid)
      const chat = this.chats.get(key)
      const update = obj(e.params.update)
      if (update.sessionUpdate === "session_info_update" && typeof update.title === "string") {
        c.sessions = c.sessions.map((x) => (x.sessionId === sid ? { ...x, title: update.title as string } : x))
        this.ctx.tabs.update(CHAT_PAGE, key, { title: this.titleOf(key) })
      }
      if (chat) chat.state = applyUpdate(chat.state, update, chat.loading)
      this.changed()
    })
    this.ctx.agents.onRequest(agent, (r) => this.onRequest(agent, r))
  }

  private onRequest(agent: string, r: AgentRequest) {
    const chatOf = () => this.chats.get(sessionKey(agent, typeof r.params.sessionId === "string" ? r.params.sessionId : ""))
    if (r.method === "session/request_permission") {
      const chat = chatOf()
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
      const chat = chatOf()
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
  async answerForm(key: string, requestId: string, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean> {
    const chat = this.chats.get(key)
    const form = chat?.forms.find((f) => f.requestId === requestId)
    const agent = this.agentOf(key)
    if (!chat || !form || !agent) return false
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
    await this.ctx.agents.respond(agent, requestId, { result }).catch((e) => this.toastError(e))
    return true
  }

  /**
   * Способы входа агента в терминале (`terminal` из `initialize`: у pi один, у Claude Code подписка
   * и консоль Anthropic); пусто: нет способа или нет плагина «Терминал».
   */
  loginMethods(agent: string): { id: string; name: string; command: string }[] {
    const a = this.info(agent)
    if (!a?.program || !this.ctx.commands.has(TERMINAL_INSERT)) return []
    return terminalLogins(this.conns.get(agent)?.status?.authMethods, a.program, a.args)
  }

  /** Вход: команда агента во встроенном терминале (`method`: id способа, иначе первый); затем «Перезапустить агента». */
  async login(agent: string, method?: string): Promise<void> {
    const methods = this.loginMethods(agent)
    const command = (methods.find((m) => m.id === method) ?? methods[0])?.command
    if (!command) return
    try {
      await this.ctx.commands.execute(TERMINAL_INSERT, command, { run: true })
      this.ctx.ui.toast(this.ctx.i18n.t("login.started"), { kind: "info" })
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Ответ на вопрос о разрешении: вариант агента или отмена (`null`). */
  async answerPermission(key: string, requestId: string, optionId: string | null) {
    const chat = this.chats.get(key)
    const agent = this.agentOf(key)
    if (!chat || !agent) return
    chat.permissions = chat.permissions.filter((p) => p.requestId !== requestId)
    this.changed()
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
    await this.ctx.agents.respond(agent, requestId, { result: { outcome } }).catch((e) => this.toastError(e))
  }

  private request<T>(agent: string, method: Parameters<PluginContext["agents"]["request"]>[1], params: object, timeoutMs?: number): Promise<T> {
    if (!this.conns.get(agent)?.connected) return Promise.reject(new AgentError("disconnected", this.ctx.i18n.t("errors.notConnected")))
    return this.ctx.agents.request<T>(agent, method, params, timeoutMs ? { timeoutMs } : undefined)
  }

  private toastError(e: unknown) {
    this.ctx.ui.toast(e instanceof Error ? e.message : String(e), { kind: "error" })
  }

  /** Агент просит войти: признак ставится, отправка блокируется. */
  private checkAuth(agent: string, e: unknown): boolean {
    if (e instanceof AgentError && authRequired(e.agent)) {
      this.conn(agent).needsLogin = true
      this.changed()
      return true
    }
    return false
  }

  /** Все сессии агента (страницами по `nextCursor`). */
  refreshSessions(agent: string): Promise<void> {
    const c = this.conn(agent)
    c.sessionsReady ??= this.loadSessions(c).finally(() => {
      c.sessionsReady = null
    })
    return c.sessionsReady
  }

  private async loadSessions(c: AgentConn): Promise<void> {
    if (!c.connected) return
    c.sessionsLoading = true
    this.changed()
    try {
      const all: AcpSession[] = []
      let cursor: string | null = null
      for (let page = 0; page < 50; page++) {
        const r: unknown = await this.request(c.id, "session/list", cursor ? { cursor } : {})
        const { sessions, nextCursor } = parseSessions(r)
        all.push(...sessions)
        if (!nextCursor) break
        cursor = nextCursor
      }
      c.sessions = all
      c.sessionsError = null
    } catch (e) {
      c.sessionsError = e instanceof Error ? e.message : String(e)
    } finally {
      c.sessionsLoading = false
      this.changed()
    }
  }

  chat(key: string): Chat {
    let chat = this.chats.get(key)
    if (!chat) {
      chat = { state: emptyAcpChat(), loading: false, loaded: false, error: null, permissions: [], forms: [], queue: [] }
      this.chats.set(key, chat)
    }
    return chat
  }

  /** Открыть сессию: история повтором `session/load` (один раз за жизнь процесса агента). */
  async open(key: string): Promise<void> {
    const k = splitKey(key)
    const chat = this.chat(key)
    if (!k || chat.loaded || chat.loading || !this.conns.get(k.agent)?.connected) return
    const c = this.conn(k.agent)
    chat.loading = true
    // Папку сессии знает список агента: после перезагрузки окна он может ещё грузиться.
    if (!this.session(key)) await (c.sessionsReady ?? this.refreshSessions(k.agent))
    const session = this.session(key)
    chat.error = null
    chat.state = { ...emptyAcpChat(), title: session?.title ?? null }
    this.changed()
    try {
      if (!session) throw new AgentError("not_found", this.ctx.i18n.t("chat.gone"))
      const r = await this.request(k.agent, "session/load", { sessionId: k.sid, cwd: session.cwd, mcpServers: [] }, LOAD_TIMEOUT)
      chat.state = finishReplay(applySessionSetup(chat.state, r))
      chat.loaded = true
    } catch (e) {
      chat.error = e instanceof Error ? e.message : String(e)
      this.checkAuth(k.agent, e)
    } finally {
      chat.loading = false
      this.changed()
    }
  }

  /** Открыть заново после ошибки загрузки («Повторить» в ленте). */
  reopen(key: string): Promise<void> {
    const chat = this.chat(key)
    chat.loaded = false
    chat.error = null
    return this.open(key)
  }

  /** Новая сессия агента в папке; ответ: ключ сессии. */
  async newSession(agent: string, cwd: string): Promise<string | null> {
    try {
      const r = await this.request<{ sessionId: string }>(agent, "session/new", { cwd, mcpServers: [] }, LOAD_TIMEOUT)
      const c = this.conn(agent)
      const key = sessionKey(agent, r.sessionId)
      const chat = this.chat(key)
      chat.state = applySessionSetup(emptyAcpChat(), r)
      chat.loaded = true
      c.sessions = [{ sessionId: r.sessionId, cwd, title: null, updatedAt: Date.now() }, ...c.sessions]
      c.needsLogin = false
      this.changed()
      return key
    } catch (e) {
      if (!this.checkAuth(agent, e)) this.toastError(e)
      return null
    }
  }

  /**
   * Сообщение: текст и вложения. Картинки уходят блоками `image` (выбранные файлом читает ядро),
   * если агент их принимает, иначе файлы ссылками `resource_link`. Во время хода сообщение ждёт
   * в очереди плагина: до начала его хода у пузыря отметка «в очереди».
   */
  async send(key: string, text: string, attachments: Attachment[] = []): Promise<void> {
    const chat = this.chat(key)
    const caps = promptCaps(this.connOf(key)?.status?.capabilities)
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
    await this.run(key, item, prompt)
  }

  /** Убрать сообщение из очереди (ещё не ушло агенту). */
  unqueue(key: string, itemId: string) {
    const chat = this.chat(key)
    chat.queue = chat.queue.filter((q) => q.item.id !== itemId)
    this.changed()
  }

  /** Ход: сообщение в ленту, `session/prompt` до конца хода, затем следующее из очереди. */
  private async run(key: string, item: UserItem, prompt: object[]): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const c = this.conn(k.agent)
    const chat = this.chat(key)
    chat.state = startTurn({ ...chat.state, items: [...chat.state.items, item] })
    this.setBusy(key, true)
    this.changed()
    try {
      const r = await this.request<{ stopReason?: string }>(k.agent, "session/prompt", { sessionId: k.sid, prompt }, PROMPT_TIMEOUT)
      chat.state = finishTurn(chat.state, r?.stopReason ?? null)
    } catch (e) {
      // Нужен вход: плашка над чатом; в ленте: ответ агента (причина от провайдера).
      this.checkAuth(k.agent, e)
      chat.state = finishTurn(chat.state, null, e instanceof Error ? e.message : String(e))
    }
    c.sessions = c.sessions.map((x) => (x.sessionId === k.sid ? { ...x, updatedAt: Date.now() } : x))
    const [next, ...rest] = chat.queue
    chat.queue = rest
    if (next && c.connected && !c.needsLogin) {
      const ready = { ...next.item }
      delete ready.queued
      return this.run(key, ready, next.prompt)
    }
    if (next) chat.queue = [next, ...rest]
    this.setBusy(key, false)
    this.changed()
    // Время изменения от самого агента: «новый ответ» сравнивает отметки с ним, и после перезапуска
    // окна (список заново от агента) отметка не разойдётся со своим временем.
    void this.refreshSessions(k.agent)
  }

  private setBusy(key: string, busy: boolean) {
    this.ctx.tabs.setBusy(CHAT_PAGE, key, busy)
  }

  async cancel(key: string): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    await this.request(k.agent, "session/cancel", { sessionId: k.sid }).catch((e) => this.toastError(e))
  }

  /** Модель, уровень рассуждений и другие настройки сессии агента. */
  async setConfig(key: string, configId: string, value: string): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const chat = this.chat(key)
    const before = chat.state
    chat.state = setConfigValue(chat.state, configId, value)
    this.changed()
    try {
      const r = await this.request(k.agent, "session/set_config_option", { sessionId: k.sid, configId, value })
      chat.state = applySessionSetup(chat.state, r)
    } catch (e) {
      chat.state = { ...chat.state, configOptions: before.configOptions, model: before.model, reasoning: before.reasoning }
      this.toastError(e)
    }
    this.changed()
  }

  /** Удалить сессию у агента (после подтверждения). */
  async remove(key: string): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const t = this.ctx.i18n.t
    const title = this.titleOf(key)
    const ok = await this.ctx.ui.confirm({ title: t("delete.title"), description: t("delete.description", { title }), confirmLabel: t("delete.confirm"), danger: true })
    if (!ok) return
    try {
      await this.request(k.agent, "session/delete", { sessionId: k.sid })
      const c = this.conn(k.agent)
      c.sessions = c.sessions.filter((s) => s.sessionId !== k.sid)
      if (this.meta[key]) this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { pinned: false, title: "" }))
      this.chats.delete(key)
      this.ctx.tabs.close(CHAT_PAGE, key)
      this.changed()
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Открыть сессию вкладкой; `"new"`: всегда новая вкладка (меню, средняя кнопка). */
  openTab(key: string, how?: "new") {
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: key, title: this.titleOf(key), tooltip: this.tooltipOf(key) }, how)
  }

  dispose() {
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.stop.splice(0).forEach((fn) => fn())
    this.ctx.spaces.setBadge(SPACE, null)
    this.listeners.clear()
  }
}
