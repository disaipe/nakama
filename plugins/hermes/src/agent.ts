/**
 * Состояние плагина: соединение с Hermes (через `ctx.hermes`), список сессий и открытые чаты.
 * Hermes это источник истины: сессии и история живут в нём, плагин держит только то, что видно.
 */
import { HermesError, type HermesEvent, type HermesRequest, type HermesStatus, type PluginContext, type TabOpenMode } from "@nakama/plugin-api"

import {
  addUserInput,
  libraryCompletion,
  libraryQuery,
  prependHistory,
  promptText,
  type CompletionToken,
} from "@nakama/agent-chat/chat-model.ts"
import {
  addRequest,
  applyEvent,
  applySnapshot,
  approvalFields,
  dropQuestion,
  emptyChat,
  fromTranscript,
  settleInput,
  type ChatState,
  type Question,
} from "./model.ts"
import {
  busyMode,
  completionKind,
  EMPTY_CATALOG,
  parseCatalog,
  parseDispatch,
  planSlash,
  preview,
  retryText,
  rollbackRequest,
  slashBubble,
  undoCount,
  userDisplayText,
  userTurnFromEnd,
  type BusyMode,
  type SlashCatalog,
  type SlashPlan,
  type SnapshotRow,
} from "./slash.ts"
import { TERMINAL_INSERT } from "@nakama/agent-chat/shell-block.ts"
import { countWork, isUnread, keepSubscribed, nextMarks, parseRoster, sameRoster, sessionStatus, type LiveWork, type ReadMarks, type SessionStatus, type WorkCounts } from "./status.ts"

import { EMPTY_WORK, parseWork, sameWork, type SessionWork } from "@nakama/agent-chat/work.ts"
import { parseStats, sameStats, type SessionStats } from "./session-stats.ts"
import { matchRows, openTreeSessions } from "./tree-sessions.ts"
import { branchThrough, findUserRow, questionOf, userOrdinal } from "./message-actions.ts"
import { moveProject, PROJECT_SORTS, projectForCwd, projectLanes, toggleHidden, sessionProjects, sessionsShown, type SessionsShown, toProject, type Lane, type Project, type ProjectSort, type ProjectView } from "./projects-model.ts"
import { branchParents } from "./branches.ts"
import { viewKind, type OpenFile, type PathRef } from "@nakama/agent-chat/path-links.ts"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"

export const CHAT_PAGE = "chat"
/** Ресурс вкладки ещё не созданной сессии (форма новой сессии). */
export const DRAFT = "new:"

/** Подключение «этот компьютер» (`ctx.hermes.connections()`). */
export const LOCAL = "local"

/**
 * Ресурс вкладки: id сессии (или черновика) с подключением и профилем. Этот компьютер как раньше:
 * профиль по умолчанию без префикса, другой: `@<профиль>/<id>`; удалённое подключение:
 * `~<подключение>/<профиль или пусто>/<id>`. Имена профилей Hermes: `[a-z0-9_.-]`, id подключений:
 * буквы и цифры: косой черты в них нет.
 */
export function tabResource(connection: string, profile: string | null, id: string): string
export function tabResource(profile: string | null, id: string): string
export function tabResource(a: string | null, b: string | null, c?: string): string {
  const [connection, profile, id] = c === undefined ? [LOCAL, a, b as string] : [a as string, b, c]
  if (connection !== LOCAL) return `~${connection}/${profile ?? ""}/${id}`
  return profile ? `@${profile}/${id}` : id
}
export function parseResource(resource: string): { connection: string; profile: string | null; id: string } {
  const remote = /^~([A-Za-z0-9]+)\/([^/]*)\/(.*)$/.exec(resource)
  if (remote) return { connection: remote[1], profile: remote[2] || null, id: remote[3] }
  const m = /^@([^/]+)\/(.*)$/.exec(resource)
  return m ? { connection: LOCAL, profile: m[1], id: m[2] } : { connection: LOCAL, profile: null, id: resource }
}
export const isDraft = (resource: string) => parseResource(resource).id.startsWith(DRAFT)
export const SPACE = "agent"

export interface SessionRow {
  id: string
  title: string
  preview: string
  source: string
  running: boolean
  pinned: boolean
  messages: number
  lastActive: number
  cwd: string
  model: string
}

/** Вложение и вариант автодополнения: общие с полем ввода пакета (`complete.slash` / `complete.path`). */
import type { Attachment, CompletionItem } from "@nakama/agent-chat/chat-model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
export type { Attachment, CompletionItem }

/** Провайдер и его модели (`model.options`). */
export interface ModelProvider {
  slug: string
  name: string
  models: string[]
  current: boolean
}

/** Уровни рассуждений Hermes (`VALID_REASONING_EFFORTS`). */
export const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const

export interface Chat {
  state: ChatState
  loading: boolean
  error: string | null
  /** Курсор более старой истории (`null`: история загружена целиком). */
  olderCursor: string | null
  loadingOlder: boolean
  /** Подписка этого сокета (`session.detach`). */
  subscription: string | null
  /** Кадры, пришедшие во время загрузки: применяются после снимка. */
  buffer: HermesEvent[] | null
}

const HISTORY_PAGE = 60
const LIST_LIMIT = 100
/** Склейка обновлений списка: события сессий приходят пачками. */
const LIST_DEBOUNCE_MS = 400
/** Опрос `subagent.roster`: событий об этом gateway не шлёт (Hermes desktop опрашивает так же). */
const ROSTER_POLL_MS = 5000
/** Сколько сессий просить у `projects.tree` (и строк сессий в ответе). */
const TREE_SESSIONS = 1000

const str = (v: unknown) => (typeof v === "string" ? v : "")
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {})

export function toRow(raw: unknown): SessionRow | null {
  const r = obj(raw)
  const id = str(r.session_id) || str(r.id)
  if (!id) return null
  return {
    id,
    title: str(r.title),
    preview: str(r.preview),
    source: str(r.source),
    running: r.running === true,
    pinned: r.pinned === true,
    messages: typeof r.message_count === "number" ? r.message_count : 0,
    // `last_active_at`: `session.list`, `last_active`: строки `projects.tree`.
    lastActive: typeof r.last_active_at === "number" ? r.last_active_at : typeof r.last_active === "number" ? r.last_active : typeof r.started_at === "number" ? r.started_at : 0,
    cwd: str(r.cwd) || str(r.workspace),
    model: str(r.model),
  }
}

/** Живые и сохранённые сессии одним списком: без повторов, пустые только открытые; закреплённые сверху. */
export function mergeSessions(live: SessionRow[], stored: SessionRow[], keep: Set<string>): SessionRow[] {
  const byId = new Map<string, SessionRow>()
  for (const row of [...stored, ...live]) byId.set(row.id, row)
  return [...byId.values()]
    .filter((r) => r.messages > 0 || r.title || keep.has(r.id))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive)
}

const NO_ATTACHMENTS: Attachment[] = []

const imageMime = (name: string) => {
  const ext = /\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? "png"
  return `image/${ext === "jpg" ? "jpeg" : ext}`
}

const toCompletions = (raw: unknown[] | undefined): CompletionItem[] =>
  (raw ?? []).map(obj).flatMap((r) => (str(r.text) ? [{ text: str(r.text), display: str(r.display) || str(r.text), meta: str(r.meta) }] : []))

/** Сколько документов библиотеки предлагать на `@…`. */
const LIBRARY_LIMIT = 20

/** Отказы `steer`/`redirect`, после которых текст можно отправить следующим ходом (агент его не видел). */
const UNDELIVERED = new Set(["execution_not_ready", "stale_generation", "unsupported_control"])

/** Список не пришёл в срок: повторить через `LIST_RETRY_MS`, ошибку показать с `LIST_QUIET_MISSES`-го раза подряд. */
const LIST_RETRY_MS = 5_000
const LIST_QUIET_MISSES = 3
/** `/compress`: ждать ответа (вызов модели) и сколько раз повторить тот же запрос, если не дождались. */
const COMPRESS_TIMEOUT_MS = 600_000
const COMPRESS_RETRIES = 3

/** Первая строка без Markdown-шума, для уведомления. */
const oneLine = (text: string) => {
  const line = text.replace(/[`*_#>]/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? ""
  return line.length > 140 ? `${line.slice(0, 139)}…` : line
}

export const describeError = (e: unknown) =>
  e instanceof HermesError ? (e.reason ?? e.message) : e instanceof Error ? e.message : String(e)

export class Agent {
  readonly ctx: PluginContext
  /** Подключение (`local`: этот компьютер): соединение ядра, ресурсы вкладок. */
  readonly connection: string
  /** Профиль Hermes (`null`: по умолчанию): соединение ядра, ресурсы вкладок. */
  readonly profile: string | null
  status: HermesStatus | null = null
  /** Подключиться не удалось (нет Hermes, отказ пользователя). */
  connectError: { code: string; message: string } | null = null
  sessions: SessionRow[] = []
  listLoaded = false
  listError: string | null = null
  /** Сколько раз подряд список не пришёл в срок. */
  private listMisses = 0
  storedCursor: string | null = null
  query = ""
  readonly chats = new Map<string, Chat>()
  /** Строка списка в режиме переименования. */
  renaming: string | null = null
  /** Проекты Hermes профиля и проект каждой сессии (`projects.tree`); `null`: gateway без проектов. */
  projects: Project[] | null = null
  sessionProject = new Map<string, string>()
  /** Полосы проектов (основной каталог и worktree) из `projects.tree`. */
  projectLanes = new Map<string, Lane[]>()
  /** Родитель каждой ветки (`_branched_from` строк `projects.tree`): ветки вложены под родителя. */
  branchParent = new Map<string, string>()
  /** Проект в режиме переименования. */
  renamingProject: string | null = null
  revision = 0

  private listeners = new Set<() => void>()
  private live: SessionRow[] = []
  private stored: SessionRow[] = []
  /** Незавершённые сессии из `projects.tree`: gateway не отдаёт их в `session.list`, пока не откроет (`tree-sessions.ts`). */
  private openTree: SessionRow[] = []
  private listTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private openTabs = new Set<string>()
  private tabTitles = new Map<string, string>()
  /** Вложения, ещё не отправленные, по сессиям (переживают переключение вкладок). */
  private pendingAttachments = new Map<string, Attachment[]>()
  private unsubscribe: (() => void)[] = []
  /** Сессии, где после хода работают субагенты и фоновые процессы (`subagent.roster`). */
  roster = new Map<string, LiveWork>()
  private rosterTimer: ReturnType<typeof setInterval> | null = null
  /** Метод недоступен (старое ядро или Hermes): не опрашивать до переподключения. */
  private rosterOff = false
  /** Субагенты и фоновые процессы открытых сессий (`subagent.list` + `process.list`). */
  private work = new Map<string, SessionWork>()
  private workOff = false
  /** `session.stats` по сессиям (правая панель); `statsOff`: ядро или gateway метода не знает. */
  private stats = new Map<string, SessionStats>()
  private statsOff = false
  /** Файл в панели рядом с чатом, по сессиям (у каждой вкладки чата свой). */
  private openFiles = new Map<string, OpenFile>()
  private fileRev = 0
  /** Команды Hermes (`commands.catalog`): синонимы и где команда выполняется. */
  slashCatalog: SlashCatalog = EMPTY_CATALOG
  /** Что делать с сообщением во время хода, по сессиям (`config.get busy`). */
  private busyModes = new Map<string, BusyMode>()
  /** Вкладка формы новой сессии → её папка. */
  private draftCwd = new Map<string, string>()
  /** Вкладка формы новой сессии → текст поля ввода. */
  private draftText = new Map<string, string>()
  /** `/btw` и `/bg`, ждущие ответа: `task_id` → строка в чате, которую заменит ответ. */
  private sideTasks = new Map<string, { session: string; notice: string; command: string; kind: "btw" | "bg" }>()
  /** Просьба команды к окну чата: текст в поле ввода (`prefill`) или окно выбора модели (`/model`). */
  uiRequest: { id: string; kind: "prefill" | "model"; text: string; rev: number } | null = null
  /** Прокрутить чат сессии к сообщению («Показать в чате»): лента виртуальная, сообщения может не быть в DOM. */
  revealRequest: { id: string; itemId: string; rev: number } | null = null
  private uiRev = 0
  /** Переключить профиль секции (`/profile <имя>`); ставит хранилище профилей. */
  switchProfile: ((name: string) => boolean) | null = null

  constructor(ctx: PluginContext, profile: string | null = null, connection: string = LOCAL) {
    this.ctx = ctx
    this.profile = profile
    this.connection = connection
    // Один объект на всё время жизни состояния: компоненты чата держат его в зависимостях эффектов.
    this.files = {
      key: `${connection}\0${profile ?? ""}`,
      remote: connection !== LOCAL,
      readImage: (path) => ctx.hermes.readImage(path, this.scope),
      readPreview: (path) => ctx.hermes.readPreview(path, this.scope),
      readText: (path, session) => ctx.hermes.readText(path, { ...this.scope, session }),
      openExternal: (path) => this.openExternal(path),
    }
    this.composerHost = {
      complete: (sessionId, token) => this.complete(sessionId, token),
      pickFiles: (title) => ctx.hermes.pickFiles({ title }),
      clipboardImage: () => ctx.hermes.clipboardImage(),
      clipboardFiles: () => ctx.hermes.clipboardFiles(),
    }
  }

  /** Соединение ядра этого состояния: подключение и профиль. */
  get scope(): { connection: string; profile: string | null } {
    return { connection: this.connection, profile: this.profile }
  }

  /** Hermes на другой машине: пути этого компьютера ему не видны, папки на хосте. */
  get remote(): boolean {
    return this.connection !== LOCAL
  }

  /** Файлы агента для общего чата: читает ядро в соединении этого состояния (подключение, профиль). */
  readonly files: AgentFiles

  /** Поле ввода общего чата: дополнение gateway, выбор файлов и буфер обмена ядра. */
  readonly composerHost: ComposerHost

  /** Папка на машине Hermes: на хосте: окно выбора плагина, здесь: системный диалог. */
  pickFolder: (title: string) => Promise<string | null> = (title) => this.ctx.hermes.pickFolder({ title })

  /** Отметки «прочитано» (общие для профилей: id сессий разные). */
  private get marks(): ReadMarks {
    return this.ctx.settings.get<ReadMarks>("readMarks", {})
  }

  /** Сессию видно: её вкладка на экране (в любой группе) и окно в фокусе. */
  private seen(id: string) {
    return this.ctx.app.isFocused() && this.ctx.tabs.shown(CHAT_PAGE).includes(this.resource(id))
  }

  /** Прочитать видимое и запомнить новые сессии прочитанными. */
  private syncMarks() {
    const next = nextMarks(this.marks, this.sessions, (id) => this.seen(id))
    if (next) this.ctx.settings.set("readMarks", next)
  }

  /** Состояние для точки в списке: ждёт ответа (вопрос в открытом чате), работает, новый ответ. */
  statusOf(s: SessionRow): SessionStatus {
    const chat = this.chats.get(s.id)
    return sessionStatus({
      waiting: !!chat?.state.questions.length,
      running: s.running || !!chat?.state.running,
      background: this.roster.has(s.id),
      unread: isUnread(this.marks, s.id, s.lastActive),
    })
  }

  private async refreshRoster() {
    if (this.disposed || !this.connected) return
    if (!this.rosterOff) {
      try {
        const next = parseRoster(await this.hermes.request("subagent.roster", {}, { timeoutMs: 10_000 }))
        if (!sameRoster(next, this.roster)) {
          this.roster = next
          this.changed()
        }
      } catch (e) {
        if (e instanceof HermesError && (e.code === "denied" || e.code === "gateway")) this.rosterOff = true
      }
    }
    // После свежего опроса: работа сессий без вкладки могла кончиться.
    this.releaseIdle()
  }

  /** Субагенты и фоновые процессы сессии для строки у поля ввода (опрашивает открытый чат). */
  workOf(id: string): SessionWork {
    return this.work.get(id) ?? EMPTY_WORK
  }

  /** `subagent.roster` сообщил о живой фоновой работе сессии (`WorkSource` пакета). */
  hasLiveWork(id: string): boolean {
    return this.roster.has(id)
  }

  /** Перечитать работу сессии: `subagent.list` и `process.list` (нужна живая сессия: открытый чат). */
  async refreshWork(id: string) {
    if (this.workOff || this.disposed || !this.connected) return
    const ask = (method: "subagent.list" | "process.list") =>
      this.hermes.request(method, { session_id: id }, { timeoutMs: 10_000 }).catch((e: unknown) => {
        if (e instanceof HermesError && (e.code === "denied" || e.code === "gateway")) this.workOff = true
        return null
      })
    const [subs, procs] = await Promise.all([ask("subagent.list"), ask("process.list")])
    const next = parseWork(subs, procs)
    if (sameWork(next, this.workOf(id))) return
    if (next.subagents.length || next.processes.length) this.work.set(id, next)
    else this.work.delete(id)
    this.changed()
  }

  /** Сведения `/status` о сессии для правой панели; `null`: ещё не прочитаны или недоступны. */
  statsOf(id: string): SessionStats | null {
    return this.stats.get(id) ?? null
  }

  get statsAvailable() {
    return !this.statsOff
  }

  /** Перечитать `session.stats`: панель открыла сессию, ход кончился, кнопка «Обновить», опрос во время хода. */
  async refreshStats(id: string) {
    if (this.statsOff || this.disposed || !this.connected) return
    let next: SessionStats
    try {
      next = parseStats(await this.hermes.request("session.stats", { session_id: id }, { timeoutMs: 10_000 }))
    } catch (e) {
      // Старый бинарник (метода нет в списке ядра) или старый Hermes: дальше не спрашивать.
      if (e instanceof HermesError && (e.code === "denied" || e.code === "gateway")) {
        this.statsOff = true
        this.changed()
      }
      return
    }
    if (sameStats(next, this.statsOf(id))) return
    this.stats.set(id, next)
    this.changed()
  }

  /**
   * Файл агента («Файлы агента» правой панели): картинку, HTML, Markdown и текст рядом с чатом
   * (этот компьютер: страница «Файл» ядра в соседней группе, удалённый: панель у чата), двоичные:
   * программой по умолчанию (у удалённого подключения: только уведомление).
   */
  openAgentFile(id: string, path: string) {
    this.showFile(id, path)
  }

  /** Файл агента программой по умолчанию (только этот компьютер; исполняемые ядро не откроет). */
  async openExternal(path: string) {
    try {
      await this.ctx.hermes.openFile(path)
    } catch (e) {
      const t = this.ctx.i18n.t
      if (e instanceof HermesError && e.code === "not_found") this.ctx.ui.toast(t("files.notFound"), { kind: "error", description: path })
      else this.ctx.ui.toast(t("errors.openFile"), { kind: "error", description: describeError(e) })
    }
  }

  /**
   * Команда из ответа в терминал (плагин «Терминал»): в строку ввода терминала на экране, иначе
   * нового в папке сессии рядом с чатом; `run`: и Enter; `choose`: спросить, в какой терминал.
   */
  async toTerminal(id: string, command: string, options: { run: boolean; choose: boolean }) {
    // Папка сессии: из списка, а сессии вне загруженного списка: её называет gateway (через ядро).
    const cwd = this.row(id)?.cwd || (await this.ctx.hermes.resolvePath(".", { ...this.scope, session: id }).catch(() => null)) || undefined
    try {
      await this.ctx.commands.execute<boolean>(TERMINAL_INSERT, command, { ...options, cwd })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("code.terminalOff"), { kind: "error", description: describeError(e) })
    }
  }

  /** Markdown-файл документом библиотеки (только внутри её папок), для правки. */
  async openInLibrary(path: string) {
    const opened = await this.ctx.commands.execute<boolean>("markdown-library.openPath", path).catch(() => false)
    if (!opened) this.ctx.ui.toast(this.ctx.i18n.t("viewer.notInLibrary"), { description: path })
  }

  /**
   * Путь из текста ответа (`` `docs/a.md` ``) как абсолютный: относительный ядро отсчитывает от
   * папки сессии (её называет gateway), `~`: от дома. Не вышло: уведомление и `null`.
   */
  async resolveAgentPath(id: string, path: string): Promise<string | null> {
    try {
      return await this.ctx.hermes.resolvePath(path, { ...this.scope, session: id })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.resolvePath"), { kind: "error", description: `${path}\n${describeError(e)}` })
      return null
    }
  }

  /**
   * Путь из текста ответа (`` `docs/a.md` ``, `src/a.ts:43`): в панели рядом с чатом (со строкой).
   * Панель открывается сразу с путём как есть, абсолютный путь от ядра подставляется следом;
   * не вышел: панель закрывается (уведомление показал `resolveAgentPath`).
   */
  async viewAgentPath(id: string, ref: PathRef) {
    // Этот компьютер: страница «Файл» ядра в соседней группе (с правкой); путь сначала абсолютный.
    if (!this.remote && viewKind(ref.path) !== "external") {
      const path = await this.resolveAgentPath(id, ref.path)
      if (path) this.showFile(id, path, ref.line, ref.endLine)
      return
    }
    if (viewKind(ref.path) === "external") {
      const path = await this.resolveAgentPath(id, ref.path)
      if (path) this.showFile(id, path)
      return
    }
    this.showFile(id, ref.path, ref.line, ref.endLine, true)
    const shown = this.openFiles.get(id)
    const path = await this.resolveAgentPath(id, ref.path)
    // Пока ядро отвечало, панель закрыли или открыли другой файл: не трогаем.
    if (this.openFiles.get(id) !== shown) return
    if (!path) return this.closeFile(id)
    const next: OpenFile = { ...shown!, path }
    delete next.pending
    this.openFiles.set(id, next)
    this.changed()
  }

  /** Показать файл в панели у чата сессии; двоичный программой по умолчанию. */
  private showFile(id: string, path: string, line?: number, endLine?: number, pending?: boolean) {
    const kind = viewKind(path)
    if (kind === "external") {
      if (this.remote) this.ctx.ui.toast(this.ctx.i18n.t("files.remote"), { description: path })
      else void this.openExternal(path)
      return
    }
    // Этот компьютер: страница «Файл» ядра рядом с чатом; удалённый: панель у чата (только чтение).
    if (!this.remote && !pending) {
      this.ctx.pages.openFile(path, { ...(line ? { line } : {}), ...(endLine ? { endLine } : {}), side: true })
      return
    }
    // Тот же файл снова: панель остаётся развёрнутой, если была.
    const full = this.openFiles.get(id)?.path === path && !!this.openFiles.get(id)?.full
    this.openFiles.set(id, { path, kind, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}), ...(full ? { full } : {}), ...(pending ? { pending } : {}), rev: ++this.fileRev })
    this.changed()
  }

  /** Файл в панели рядом с чатом сессии. */
  fileOf(id: string): OpenFile | null {
    return this.openFiles.get(id) ?? null
  }

  /** Панель файла на всю область (чат скрыт) или половиной. */
  setFileFull(id: string, full: boolean) {
    const f = this.openFiles.get(id)
    if (!f || !!f.full === full) return
    this.openFiles.set(id, { ...f, full })
    this.changed()
  }

  closeFile(id: string) {
    if (this.openFiles.delete(id)) this.changed()
  }

  /** «Отметить прочитанной» / «непрочитанной» из меню строки. */
  setUnread(id: string, unread: boolean) {
    const row = this.row(id)
    if (!row) return
    this.ctx.settings.set("readMarks", { ...this.marks, [id]: unread ? row.lastActive - 1 : row.lastActive })
    this.changed()
  }


  /** `ctx.hermes` этого профиля. */
  private readonly hermes = {
    request: <T = unknown>(method: Parameters<PluginContext["hermes"]["request"]>[0], params?: object, options?: { timeoutMs?: number }) =>
      this.ctx.hermes.request<T>(method, params, { ...options, ...this.scope }),
    respond: (id: HermesRequest["id"], result: object) => this.ctx.hermes.respond(id, result, this.scope),
  }

  /** Вкладки этого профиля: id сессий и черновиков. */
  private ownTabs(): string[] {
    return this.ctx.tabs
      .list(CHAT_PAGE)
      .map(parseResource)
      .filter((r) => r.connection === this.connection && r.profile === this.profile)
      .map((r) => r.id)
  }

  /** Ресурс вкладки сессии этого профиля. */
  resource(id: string) {
    return tabResource(this.connection, this.profile, id)
  }

  /** id сессии активной вкладки, если она этого профиля. */
  activeId(): string | null {
    const active = this.ctx.tabs.active(CHAT_PAGE)
    if (!active) return null
    const r = parseResource(active)
    return r.connection === this.connection && r.profile === this.profile ? r.id : null
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Изменилось состояние сессий: пересчитать отметку пространства (ставит `Profiles`). */
  onWork: (() => void) | null = null

  /** Сессии этого профиля в работе и ждущие ответа, для отметки пространства (без учёта поиска). */
  workCounts(): WorkCounts {
    const ids = new Set([...this.live.map((s) => s.id), ...this.sessions.map((s) => s.id), ...this.chats.keys(), ...this.roster.keys()])
    const running = new Set([...this.live, ...this.sessions].filter((s) => s.running).map((s) => s.id))
    return countWork(
      [...ids].map((id) => {
        const chat = this.chats.get(id)
        return sessionStatus({ waiting: !!chat?.state.questions.length, running: running.has(id) || !!chat?.state.running, background: this.roster.has(id), unread: false })
      }),
    )
  }

  private changed() {
    this.onWork?.()
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  async init() {
    const { ctx } = this
    const scope = this.scope
    this.unsubscribe.push(
      ctx.hermes.onStatus((s) => this.onStatus(s), scope),
      ctx.hermes.onEvent((e) => this.onEvent(e), scope),
      ctx.hermes.onRequest((r) => this.onRequest(r), scope),
      ctx.tabs.subscribe(() => this.onTabs()),
      ctx.pages.subscribe(() => this.onSeen()),
    )
    // Вернулись в окно: видимая сессия прочитана.
    const onFocus = () => setTimeout(() => this.onSeen(), 150)
    window.addEventListener("focus", onFocus)
    this.unsubscribe.push(() => window.removeEventListener("focus", onFocus))
    this.openTabs = new Set(this.ownTabs())
    await this.connect()
  }

  dispose() {
    this.disposed = true
    if (this.listTimer) clearTimeout(this.listTimer)
    if (this.rosterTimer) clearInterval(this.rosterTimer)
    this.unsubscribe.splice(0).forEach((fn) => fn())
    this.listeners.clear()
  }

  async connect() {
    this.connectError = null
    this.changed()
    try {
      this.onStatus(await this.ctx.hermes.connect(this.scope))
    } catch (e) {
      this.connectError = { code: e instanceof HermesError ? e.code : "io", message: describeError(e) }
      this.changed()
    }
  }

  get connected() {
    return this.status?.state === "connected"
  }

  private onStatus(s: HermesStatus) {
    const was = this.status?.state
    this.status = s
    if (s.state === "connected" && was !== "connected") {
      void this.refreshList()
      this.rosterOff = false
      this.workOff = false
      this.statsOff = false
      void this.refreshRoster()
      void this.refreshCatalog()
      this.rosterTimer ??= setInterval(() => void this.refreshRoster(), ROSTER_POLL_MS)
      // После переподключения: дочитать пропущенное в открытых чатах; первый раз: загрузить.
      for (const id of this.chats.keys()) {
        if (was === "reconnecting" && s.resumed.includes(id)) void this.catchUp(id)
        else void this.load(id)
      }
    }
    this.changed()
  }

  private onEvent(e: HermesEvent) {
    if (e.type === "sessions.changed") {
      this.scheduleList()
      return
    }
    const id = e.session_id
    if (!id) return
    if (e.type === "btw.complete" || e.type === "background.complete") this.sideDone(id, e)
    const chat = this.chats.get(id)
    if (chat) {
      if (chat.buffer) chat.buffer.push(e)
      else this.addQuestions(id, chat, (s) => applyEvent(s, e), e.payload)
      if (e.type === "message.complete") {
        this.scheduleList()
        // Ход кончился, а субагенты и фоновые процессы могли остаться: не ждать опроса.
        void this.refreshRoster()
        if (this.stats.has(id)) void this.refreshStats(id)
        this.notifyDone(id)
      }
      if (e.type === "session.info") this.patchRow(id, { running: chat.state.running })
      if (e.type === "session.title" || e.type === "session.info" || e.type === "message.start") this.retitle(id)
      this.changed()
    } else if (e.type === "session.info" && typeof e.payload.running === "boolean") {
      this.patchRow(id, { running: e.payload.running as boolean })
    }
  }

  private onRequest(r: HermesRequest) {
    const id = str(r.params.session_id)
    const chat = id ? this.chats.get(id) : undefined
    if (!chat) {
      // Вопрос в сессии без открытой вкладки. С вкладками для сессий: открыть её; без них:
      // вкладку не открывать и не заменять текущую: чат без вкладки, точка «ждёт ответа» и уведомление.
      if (!id) return
      const tabs = this.ctx.settings.get("sessionTabs", true)
      if (tabs) this.open(id)
      const opened = tabs ? this.chats.get(id) : this.chat(id)
      if (opened) this.addQuestions(id, opened, (s) => addRequest(s, r), r.params, tabs)
      this.changed()
      return
    }
    this.addQuestions(id, chat, (s) => addRequest(s, r), r.params)
    this.changed()
  }

  /**
   * Применить к чату событие или запрос; появился новый вопрос: сообщить. Вопрос приходит
   * событием (канонический gateway) или запросом (старый), бывает обоими: сообщить один раз.
   */
  private addQuestions(id: string, chat: Chat, apply: (s: ChatState) => ChatState, params: Record<string, unknown>, quiet = false) {
    const before = new Set(chat.state.questions.map((q) => q.key))
    chat.state = apply(chat.state)
    if (!quiet && chat.state.questions.some((q) => !before.has(q.key))) this.notifyQuestion(id, params)
  }

  /** Сессия перед глазами: её вкладка на экране (в любой группе), страница видна и окно в фокусе. */
  private watched(id: string): boolean {
    if (!this.ctx.app.isFocused() || !this.ctx.tabs.shown(CHAT_PAGE).includes(this.resource(id))) return false
    const page = document.querySelector<HTMLElement>(`[data-testid="hermes-page"][data-session="${CSS.escape(id)}"]`)
    return !!page && page.offsetParent !== null
  }

  /** Сообщить о событии в сессии не на экране: окно в фокусе: всплывашка, иначе: рабочий стол. */
  private notify(id: string, title: string, body: string, kind: "success" | "error" | "info") {
    if (!this.ctx.settings.get("notify", true) || this.watched(id)) return
    const t = this.ctx.i18n.t
    const open = () => this.open(id)
    if (this.ctx.app.isFocused()) {
      this.ctx.ui.toast(title, { kind, description: body, action: { label: t("notify.open"), onSelect: open } })
    } else {
      void this.ctx.ui.desktopNotify({ title, body, actionLabel: t("notify.open") }).then((clicked) => clicked && open())
    }
  }

  private notifyDone(id: string) {
    const chat = this.chats.get(id)
    const last = [...(chat?.state.items ?? [])].reverse().find((i) => i.kind === "assistant")
    const t = this.ctx.i18n.t
    const outcome = last?.kind === "assistant" ? last.outcome : undefined
    const failed = outcome === "failed" || !!(last?.kind === "assistant" && last.error)
    const body = last?.kind === "assistant" && last.text.trim() ? oneLine(last.text) : outcome ? t(`outcome.${outcome}`, { defaultValue: outcome }) : ""
    this.notify(id, t(failed ? "notify.failed" : "notify.done", { title: this.titleOf(id) }), body, failed ? "error" : "success")
  }

  private notifyQuestion(id: string, p: Record<string, unknown>) {
    const first = Array.isArray(p.questions) ? obj(p.questions[0]) : {}
    const text = approvalFields(str(p.command), str(p.description)).command || str(p.question) || str(first.question)
    this.notify(id, this.ctx.i18n.t("notify.question", { title: this.titleOf(id) }), oneLine(text), "info")
  }

  private patchRow(id: string, patch: Partial<SessionRow>) {
    if (!this.sessions.some((s) => s.id === id)) return
    const apply = (rows: SessionRow[]) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r))
    this.live = apply(this.live)
    this.stored = apply(this.stored)
    this.openTree = apply(this.openTree)
    this.rebuild()
  }

  private scheduleList() {
    if (this.listTimer) return
    this.listTimer = setTimeout(() => {
      this.listTimer = null
      void this.refreshList()
    }, LIST_DEBOUNCE_MS)
  }

  /** Перечитать список: живые сессии и первую страницу сохранённых (или поиск). */
  async refreshList() {
    if (this.disposed) return
    const query = this.query.trim() || null
    try {
      // Старый Hermes (до канонического gateway) не знает `scope`/`picker`: один список, поиск здесь.
      const old = this.status?.outdated === true
      const [live, stored] = old
        ? await this.hermes.request<{ sessions: unknown[] }>("session.list", { limit: LIST_LIMIT }).then((r) => {
            const q = query?.toLowerCase()
            const sessions = q ? r.sessions.filter((x) => JSON.stringify([obj(x).title, obj(x).preview]).toLowerCase().includes(q)) : r.sessions
            return [{ sessions: [] }, { sessions, next_cursor: null }] as const
          })
        : await Promise.all([
        query ? Promise.resolve({ sessions: [] }) : this.hermes.request<{ sessions: unknown[] }>("session.list", { scope: "live", picker: true, limit: 200 }),
        this.hermes.request<{ sessions: unknown[]; next_cursor?: string | null }>("session.list", { scope: "stored", picker: true, limit: LIST_LIMIT, query }),
      ])
      if (query !== (this.query.trim() || null)) return // пока ждали, поиск сменился
      await this.refreshProjects()
      this.live = live.sessions.map(toRow).filter((r): r is SessionRow => !!r)
      this.stored = stored.sessions.map(toRow).filter((r): r is SessionRow => !!r)
      this.storedCursor = stored.next_cursor ?? null
      this.rebuild()
      this.listLoaded = true
      this.listError = null
      this.listMisses = 0
      for (const id of this.chats.keys()) this.retitle(id)
    } catch (e) {
      // Gateway занят (сжатие пишет базу, чтение ждёт записи): старый список верен, повторить тихо.
      // Ошибка: если списка ещё нет, это не задержка или задержки идут подряд.
      const late = e instanceof HermesError && e.code === "timeout"
      this.listMisses = late ? this.listMisses + 1 : 0
      if (late && this.listLoaded && this.listMisses < LIST_QUIET_MISSES) {
        setTimeout(() => this.scheduleList(), LIST_RETRY_MS)
        return
      }
      this.listError = describeError(e)
    }
    this.changed()
  }

  /** Проекты и раскладка сессий по ним; старый Hermes без проектов: плоский список. */
  async refreshProjects() {
    try {
      const [list, tree] = await Promise.all([
        this.hermes.request<{ projects?: unknown[] }>("projects.list", {}),
        // Строки всех сессий (`preview_limit` = `session_limit`; 0 Hermes читает как 3) ради связей веток:
        // `session.list` их не отдаёт. Строка ~0,8 КиБ.
        this.hermes.request<unknown>("projects.tree", { preview_limit: TREE_SESSIONS, session_limit: TREE_SESSIONS }),
      ])
      this.projects = (list.projects ?? []).map(toProject).filter((x): x is Project => !!x)
      this.sessionProject = sessionProjects(tree)
      this.projectLanes = projectLanes(tree)
      this.branchParent = branchParents(tree)
      this.openTree = openTreeSessions(tree).map(toRow).filter((r): r is SessionRow => !!r)
    } catch (e) {
      if (!(e instanceof HermesError && (e.code === "timeout" || e.code === "disconnected"))) {
        this.projects = null
        this.openTree = []
      }
    }
  }

  project(id: string) {
    return this.projects?.find((p) => p.id === id) ?? null
  }

  /** Новый проект: папка в системном диалоге, имя по имени папки (сразу можно переименовать). */
  async createProject() {
    const t = this.ctx.i18n.t
    const path = await this.pickFolder(t("project.pickFolder"))
    if (!path) return
    const name = path.replace(/\/+$/, "").split("/").pop() || path
    await this.projectCall("errors.project", async () => {
      const r = await this.hermes.request<{ project?: unknown }>("projects.create", { name, folders: [path], primary_path: path })
      const created = toProject(r.project)
      await this.refreshList()
      if (created) {
        this.ctx.settings.set("collapsedProjects", this.collapsed().filter((x) => x !== created.id))
        this.startRenameProject(created.id)
      }
    })
  }

  startRenameProject(id: string | null) {
    this.renamingProject = id
    this.changed()
  }

  async renameProject(id: string, name: string) {
    this.renamingProject = null
    this.changed()
    const n = name.trim()
    if (!n || n === this.project(id)?.name) return
    await this.projectCall("errors.project", () => this.hermes.request("projects.update", { id, name: n }))
  }

  /** Цвет и значок проекта (`null`: сбросить); хранит Hermes, как Hermes desktop. */
  async setProjectLook(id: string, look: { color?: string | null; icon?: string | null }) {
    const params: Record<string, unknown> = { id }
    if (look.color !== undefined) params.color = look.color ?? ""
    if (look.icon !== undefined) params.icon = look.icon ?? ""
    await this.projectCall("errors.project", () => this.hermes.request("projects.update", params))
  }

  /** Папка проекта в файловом менеджере. */
  async openFolder(path: string) {
    try {
      await this.ctx.hermes.openFolder(path)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.openFolder"), { kind: "error", description: describeError(e) })
    }
  }

  async addProjectFolder(id: string) {
    const path = await this.pickFolder(this.ctx.i18n.t("project.addFolder"))
    if (path) await this.projectCall("errors.project", () => this.hermes.request("projects.add_folder", { id, path }))
  }

  async removeProjectFolder(id: string, path: string) {
    await this.projectCall("errors.project", () => this.hermes.request("projects.remove_folder", { id, path }))
  }

  async setProjectPrimary(id: string, path: string) {
    await this.projectCall("errors.project", () => this.hermes.request("projects.set_primary", { id, path }))
  }

  async archiveProject(id: string) {
    await this.projectCall("errors.project", () => this.hermes.request("projects.archive", { id }))
  }

  async deleteProject(id: string) {
    const t = this.ctx.i18n.t
    const ok = await this.ctx.ui.confirm({
      title: t("project.deleteTitle", { name: this.project(id)?.name ?? "" }),
      description: t("project.deleteDescription"),
      confirmLabel: t("project.delete"),
      danger: true,
    })
    if (ok) await this.projectCall("errors.project", () => this.hermes.request("projects.delete", { id }))
  }

  /** Перенести сессию в проект: её папка: основная папка проекта (агент работает дальше там). */
  async moveToProject(sessionId: string, projectId: string) {
    const cwd = this.project(projectId)?.primaryPath
    if (!cwd) return
    await this.projectCall("errors.move", async () => {
      await this.mutate(sessionId, "workspace", { cwd })
      this.patchRow(sessionId, { cwd })
      this.sessionProject.set(sessionId, projectId)
    })
  }

  /** Новая сессия в проекте: форма с основной папкой проекта. */
  newDraftIn(projectId: string) {
    this.newDraft(this.project(projectId)?.primaryPath ?? undefined)
  }

  /** Свёрнутые проекты секции (общие для профилей: id проектов разные). */
  collapsed(): string[] {
    return this.ctx.settings.get<string[]>("collapsedProjects", [])
  }

  toggleProject(id: string) {
    const list = this.collapsed()
    this.ctx.settings.set("collapsedProjects", list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
    this.changed()
  }

  /** Вид секции (меню «Вид»): порядок проектов; общий для профилей, как и свёрнутые проекты. */
  projectView(): ProjectView {
    const sort = this.ctx.settings.get<string>("projectSort", "activity")
    return {
      sort: (PROJECT_SORTS as readonly string[]).includes(sort) ? (sort as ProjectSort) : "activity",
      order: this.ctx.settings.get<string[]>("projectOrder", []),
      splitSources: this.splitSources(),
      hidden: this.hiddenProjects(),
    }
  }

  /** Сессии других источников (Telegram, cron…): своими группами под проектами. */
  splitSources(): boolean {
    return this.ctx.settings.get<boolean>("splitSources", true) !== false
  }

  setSplitSources(on: boolean) {
    this.ctx.settings.set("splitSources", on)
    this.changed()
  }

  /** Сессии проекта по worktree (полосам Hermes), у каждой полосы своя «Новая сессия». */
  groupByWorktree(): boolean {
    return this.ctx.settings.get<boolean>("groupByWorktree", false) === true
  }

  setGroupByWorktree(on: boolean) {
    this.ctx.settings.set("groupByWorktree", on)
    this.changed()
  }

  /** Ключ подключения и профиля в настройках (id проектов у каждого Hermes свои). */
  private get scopeKey() {
    return `${this.connection}/${this.profile ?? ""}`
  }

  /** Скрытые проекты этого подключения и профиля: не видны в списке вместе с сессиями. */
  hiddenProjects(): string[] {
    const all = this.ctx.settings.get<unknown>("hiddenProjects", {})
    const v = all && typeof all === "object" ? (all as Record<string, unknown>)[this.scopeKey] : null
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  }

  setProjectHidden(id: string, on: boolean) {
    const raw = this.ctx.settings.get<unknown>("hiddenProjects", {})
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {}
    const list = toggleHidden(this.hiddenProjects(), id, on)
    if (list.length) all[this.scopeKey] = list
    else delete all[this.scopeKey]
    this.ctx.settings.set("hiddenProjects", all)
    this.changed()
  }

  /** Скрытые проекты, которые ещё есть (удалённые и архивные из списка не показываются). */
  hiddenProjectList(): Project[] {
    const hidden = new Set(this.hiddenProjects())
    return (this.projects ?? []).filter((p) => hidden.has(p.id) && !p.archived)
  }

  /** Скрытые источники (ключи `sourceKey`); общие для всех подключений и профилей. */
  hiddenSources(): string[] {
    const v = this.ctx.settings.get<unknown>("hiddenSources", [])
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  }

  setHiddenSources(list: string[]) {
    this.ctx.settings.set("hiddenSources", list)
    this.changed()
  }

  /** Сменить порядок; ручной начинается с того, что видно сейчас (`shown`). */
  setProjectSort(sort: ProjectSort, shown: string[]) {
    if (sort === "manual") this.ctx.settings.set("projectOrder", moveProject(this.projectView().order, shown, "", "", false))
    this.ctx.settings.set("projectSort", sort)
    this.changed()
  }

  /** Перетаскивание и «Выше»/«Ниже»: порядок становится ручным. */
  reorderProjects(order: string[]) {
    this.ctx.settings.set("projectOrder", order)
    this.ctx.settings.set("projectSort", "manual")
    this.changed()
  }

  /** Какие сессии видны в проекте (`SessionsShown`); без своей записи: по прежней «Показывать все сессии». */
  sessionsShown(): SessionsShown {
    return sessionsShown(this.ctx.settings.get<unknown>("sessionsShown", null), this.ctx.settings.get("showAllSessions", false))
  }

  setSessionsShown(mode: SessionsShown) {
    this.ctx.settings.set("sessionsShown", mode)
    this.changed()
  }

  /** «Показывать все сессии»: без этого в проекте видны последние, закреплённые и открытые. */
  showAllSessions(): boolean {
    return this.sessionsShown() === "all"
  }

  /** Проекты, раскрытые целиком строкой «Показать ещё». */
  expanded(): string[] {
    return this.ctx.settings.get<string[]>("expandedProjects", [])
  }

  setExpanded(id: string, on: boolean) {
    const list = this.expanded().filter((x) => x !== id)
    this.ctx.settings.set("expandedProjects", on ? [...list, id] : list)
    this.changed()
  }

  /** Сессия открыта во вкладке: в свёрнутом проекте видна всегда. */
  isOpen(id: string) {
    return this.openTabs.has(id)
  }

  private async projectCall(errorKey: string, fn: () => Promise<unknown>) {
    try {
      await fn()
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t(errorKey), { kind: "error", description: describeError(e) })
    }
    await this.refreshList()
  }

  async loadMoreSessions() {
    if (!this.storedCursor) return
    try {
      const r = await this.hermes.request<{ sessions: unknown[]; next_cursor?: string | null }>("session.list", {
        scope: "stored",
        picker: true,
        limit: LIST_LIMIT,
        query: this.query.trim() || null,
        cursor: this.storedCursor,
      })
      this.stored = [...this.stored, ...r.sessions.map(toRow).filter((x): x is SessionRow => !!x)]
      this.storedCursor = r.next_cursor ?? null
      this.rebuild()
    } catch (e) {
      this.listError = describeError(e)
    }
    this.changed()
  }

  setQuery(q: string) {
    this.query = q
    this.changed()
    this.scheduleList()
  }

  private rebuild() {
    const keep = new Set([...this.openTabs, ...this.chats.keys()])
    // Строки дерева первыми: те же сессии из `live`/`stored` свежее (`running`, `pinned`) и заменяют их.
    const tree = this.status?.outdated === true ? [] : matchRows(this.openTree, this.query)
    this.sessions = mergeSessions(this.query.trim() ? [] : this.live, [...tree, ...this.stored], keep)
    this.syncMarks()
  }

  /** Сменилась видимая сессия (вкладка, страница, фокус окна): прочитать её. */
  private onSeen() {
    const before = this.marks
    this.syncMarks()
    if (this.marks !== before) this.changed()
  }

  row(id: string) {
    return this.sessions.find((s) => s.id === id) ?? null
  }

  /** Заголовок вкладки: название сессии, иначе начало первого сообщения. */
  titleOf(id: string) {
    const chat = this.chats.get(id)
    const row = this.row(id)
    const first = chat?.state.items.find((i) => i.kind === "user")
    return chat?.state.title || row?.title || row?.preview || (first?.kind === "user" ? first.text.slice(0, 60) : "") || this.ctx.i18n.t("untitled")
  }

  /** Заголовок вкладки сессии по названию (меняется после первого ответа и переименования). */
  private retitle(id: string) {
    if (!this.ownTabs().includes(id)) return
    const title = this.titleOf(id)
    if (this.tabTitles.get(id) === title) return
    this.tabTitles.set(id, title)
    this.ctx.tabs.update(CHAT_PAGE, this.resource(id), { title })
  }

  /** Как открывать сессию щелчком: своя вкладка или текущая вкладка чата (настройка «Открывать вкладки для сессий»). */
  private get openHow(): TabOpenMode {
    return this.ctx.settings.get("sessionTabs", true) ? "keep" : "replace"
  }

  /** Новая сессия или форма: новая вкладка, а без вкладок для сессий: текущая вкладка чата. */
  private get freshHow(): TabOpenMode {
    return this.ctx.settings.get("sessionTabs", true) ? "new" : "replace"
  }

  open(id: string, how: TabOpenMode = this.openHow) {
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: this.resource(id), title: this.titleOf(id), tooltip: this.row(id)?.cwd || undefined }, how)
    this.chat(id)
  }

  /** Чат сессии: загружается при первом обращении. */
  chat(id: string): Chat {
    let chat = this.chats.get(id)
    if (!chat) {
      chat = { state: emptyChat(), loading: true, error: null, olderCursor: null, loadingOlder: false, subscription: null, buffer: [] }
      this.chats.set(id, chat)
      if (this.connected) void this.load(id)
    }
    return chat
  }

  /** Подписаться на сессию и загрузить последнюю историю. */
  async load(id: string) {
    const chat = this.chats.get(id)
    if (!chat) return
    chat.loading = true
    chat.error = null
    chat.buffer = []
    this.changed()
    try {
      const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
      // Рассуждения gateway шлёт потоком, только если зритель их попросил (флаг сессии).
      if (this.ctx.settings.get("showReasoning", false)) {
        void this.hermes.request("config.set", { session_id: id, key: "show_reasoning", value: "1" }, { timeoutMs: 10_000 }).catch(() => {})
      }
      const page = await this.hermes.request<{ rows: unknown[]; next_cursor?: string | null }>("session.transcript", {
        session_id: id,
        order: "latest",
        limit: HISTORY_PAGE,
      })
      let state = applySnapshot({ ...emptyChat(), items: fromTranscript(page.rows) }, snap)
      for (const e of chat.buffer ?? []) state = applyEvent(state, e)
      chat.state = state
      chat.subscription = str(snap.subscription_id) || null
      void this.readBusyMode(id)
      chat.olderCursor = page.next_cursor ?? null
    } catch (e) {
      chat.error = describeError(e)
      // Сессии из дерева больше нет (удалили в другом окне): убрать из списка до следующего `projects.tree`.
      if (e instanceof HermesError && (e.code === "not_found" || e.reason === "not_found") && this.openTree.some((r) => r.id === id)) {
        this.openTree = this.openTree.filter((r) => r.id !== id)
        this.rebuild()
      }
    }
    chat.buffer = null
    chat.loading = false
    this.retitle(id)
    this.changed()
  }

  /** После переподключения: события, пропущенные без соединения; разрыв в истории: загрузить заново. */
  async catchUp(id: string) {
    const chat = this.chats.get(id)
    if (!chat) return
    try {
      const r = await this.hermes.request<{ events: unknown[]; snapshot_required?: boolean; truncated?: boolean }>("session.events.since", {
        session_id: id,
        last_sequence: chat.state.lastSeq,
        replay_epoch: chat.state.replayEpoch,
      })
      if (r.snapshot_required || r.truncated) return void this.load(id)
      for (const raw of r.events) {
        const e = obj(raw)
        // Кадр события как в потоке (`{type, payload, seq…}`), иногда обёрнутый в `params`.
        const frame = (e.params && typeof e.params === "object" ? e.params : e) as unknown as HermesEvent
        if (frame.type) chat.state = applyEvent(chat.state, frame)
      }
      this.changed()
    } catch {
      void this.load(id)
    }
  }

  async loadOlder(id: string) {
    const chat = this.chats.get(id)
    if (!chat?.olderCursor || chat.loadingOlder) return
    chat.loadingOlder = true
    this.changed()
    try {
      const page = await this.hermes.request<{ rows: unknown[]; next_cursor?: string | null }>("session.transcript", {
        session_id: id,
        order: "latest",
        limit: HISTORY_PAGE,
        cursor: chat.olderCursor,
      })
      chat.state = prependHistory(chat.state, fromTranscript(page.rows))
      chat.olderCursor = page.next_cursor ?? null
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.history"), { kind: "error", description: describeError(e) })
    }
    chat.loadingOlder = false
    this.changed()
  }

  /** Отправить сообщение; `/команда`: слэш-команда Hermes (в очередь не встаёт). */
  /**
   * Отправить из поля ввода. Во время хода текст (без вложений и не команда) идёт по настройке
   * Hermes `display.busy_input_mode`, как в Hermes desktop: `interrupt`: идущему ходу
   * (`session.redirect`), `steer`: поправкой (`session.steer`), `queue`: в очередь.
   * `how: "queue"`: в очередь явно (кнопка «Поставить в очередь»).
   */
  async submit(id: string, text: string, attachments: Attachment[] = [], how?: "queue") {
    const trimmed = text.trim()
    if (!trimmed && !attachments.length) return
    if (trimmed.startsWith("/") && !attachments.length) {
      const plan = planSlash(trimmed, this.slashCatalog)
      if (plan) return this.runSlash(id, trimmed, plan)
    }
    if (how !== "queue" && !attachments.length && this.chats.get(id)?.state.running) {
      const mode = await this.readBusyMode(id)
      if (mode !== "queue") return this.correct(id, mode, text)
    }
    return this.sendPrompt(id, text, text, attachments)
  }

  /** Что делать с сообщением во время хода (последнее прочитанное; до чтения: очередь). */
  busyModeOf(id: string): BusyMode {
    return this.busyModes.get(id) ?? "queue"
  }

  /** Прочитать `busy` у Hermes (настройку могли поменять); не вышло: последнее известное. */
  private async readBusyMode(id: string): Promise<BusyMode> {
    try {
      const r = await this.hermes.request<{ value?: unknown }>("config.get", { session_id: id, key: "busy" }, { timeoutMs: 10_000 })
      const mode = busyMode(r.value)
      if (this.busyModes.get(id) !== mode) {
        this.busyModes.set(id, mode)
        this.changed()
      }
      return mode
    } catch {
      // Старый бинарник (`denied`) или gateway без ключа: как раньше: очередь.
      return this.busyModeOf(id)
    }
  }

  /**
   * Сообщение идущему ходу: пузырь сразу; Hermes передаст его агенту на ближайшей границе
   * инструмента (`redirect`) или поправкой после инструмента (`steer`). Хода уже нет или
   * Hermes его не увидел: то же сообщение следующим ходом.
   */
  private async correct(id: string, mode: Exclude<BusyMode, "queue">, text: string) {
    let chat = this.chat(id)
    const inputId = crypto.randomUUID()
    chat.state = addUserInput(chat.state, text, inputId)
    this.changed()
    const drop = () => {
      const c = this.chat(id)
      c.state = { ...c.state, items: c.state.items.filter((it) => !(it.kind === "user" && it.inputId === inputId)) }
    }
    try {
      const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
      const r = await this.hermes.request<{ status?: string; delivered?: boolean }>(mode === "steer" ? "session.steer" : "session.redirect", {
        session_id: id,
        text,
        execution_generation: snap.execution_generation ?? 0,
      })
      if (r.status === "redirected" || r.status === "queued") return this.changed()
      if (r.status === "rejected" && r.delivered !== false) {
        chat = this.chat(id)
        chat.state = settleInput(chat.state, inputId, { error: this.ctx.i18n.t("composer.correctionRejected") })
        return this.changed()
      }
    } catch (e) {
      // Отказ до того, как агент увидел текст (ход уже кончился и т. п.), как у Hermes desktop.
      if (!(e instanceof HermesError && UNDELIVERED.has(e.reason ?? ""))) {
        chat = this.chat(id)
        chat.state = settleInput(chat.state, inputId, { error: describeError(e) })
        return this.changed()
      }
    }
    // Ход кончился раньше, чем сообщение дошло: следующим ходом.
    drop()
    return this.sendPrompt(id, text, text)
  }

  /** Ход агента: `shown`: в пузыре, `body`: агенту (у команд и навыков они разные). */
  private async sendPrompt(id: string, shown: string, body: string, attachments: Attachment[] = []) {
    let chat = this.chat(id)
    const text = body
    const inputId = crypto.randomUUID()
    // Картинки видны сразу: вставленная своими байтами, выбранная по пути (ядро прочитает).
    const files = attachments.filter((a) => a.kind !== "image").map((a) => a.name)
    const pictures = attachments.filter((a) => a.kind === "image").map((a) => (a.base64 ? `data:${imageMime(a.name)};base64,${a.base64}` : (a.path ?? "")))
    chat.state = addUserInput(chat.state, shown, inputId, files, pictures.filter(Boolean))
    this.changed()
    try {
      // Вложения отправляются до хода: картинка ложится в папку gateway (путь в `attachments`), файл в папку сессии (ссылка в тексте).
      const refs: string[] = []
      const images: { path: string; mime: string }[] = []
      for (const a of attachments) {
        if (a.kind === "image") {
          const params = a.path ? { session_id: id, path: a.path } : { session_id: id, content_base64: a.base64, filename: a.name }
          const r = await this.hermes.request<{ path: string; mime: string }>("image.attach_bytes", params, { timeoutMs: 120_000 })
          images.push({ path: r.path, mime: r.mime })
        } else {
          const r = await this.hermes.request<{ ref_text: string }>("file.attach", { session_id: id, path: a.path, name: a.name }, { timeoutMs: 120_000 })
          refs.push(r.ref_text)
        }
      }
      const body = promptText(text, refs, images.length, this.ctx.i18n.t("composer.imagePrompt"))
      const r = await this.hermes.request<{ admission_id?: string; status?: string }>(
        "prompt.submit",
        { session_id: id, text: body, input_id: inputId, ...(images.length ? { attachments: images } : {}) },
        { timeoutMs: 60_000 },
      )
      chat = this.chat(id)
      chat.state = settleInput(chat.state, inputId, { admissionId: r.admission_id, queued: r.status === "queued" })
    } catch (e) {
      chat.state = settleInput(chat.state, inputId, { error: describeError(e) })
    }
    this.retitle(id)
    this.changed()
  }

  private notice(id: string, text: string, tone: "info" | "error" = "info"): void {
    this.addNotice(id, text, tone)
  }

  /** Строка в чате; ключ: чтобы потом заменить её ответом (`setNotice`). */
  private addNotice(id: string, text: string, tone: "info" | "error" = "info"): string {
    const chat = this.chat(id)
    const key = crypto.randomUUID()
    chat.state = { ...chat.state, items: [...chat.state.items, { kind: "notice", id: key, text, tone }] }
    this.changed()
    return key
  }

  /** Заменить строку ответа команды (ответ `/btw`, `/bg` на месте «отвечаю…»); нет её: добавить. */
  private setNotice(id: string, key: string, text: string, tone: "info" | "error" = "info") {
    const chat = this.chats.get(id)
    if (!chat) return
    const i = chat.state.items.findIndex((it) => it.kind === "notice" && it.id === key)
    if (i < 0) return void this.notice(id, text, tone)
    const items = [...chat.state.items]
    items[i] = { kind: "notice", id: key, text, tone }
    chat.state = { ...chat.state, items }
    this.changed()
  }

  /** Ответ `/btw` или `/bg` (событие сессии, из которой их задали). */
  private sideDone(id: string, e: HermesEvent) {
    const p = obj(e.payload)
    const taskId = str(p.task_id)
    const task = this.sideTasks.get(taskId)
    this.sideTasks.delete(taskId)
    const bg = e.type === "background.complete"
    const command = task?.command ?? (bg ? "/bg" : `/btw ${str(p.question)}`.trim())
    const text = str(p.text)
    const failed = text.startsWith("error:")
    if (bg) this.notify(id, `${this.ctx.i18n.t("slash.bgDone")}: ${this.titleOf(id)}`, oneLine(text), failed ? "error" : "success")
    if (this.chats.has(id)) this.setNotice(id, task?.notice ?? "", `${command}\n${text}`, failed ? "error" : "info")
  }

  async refreshCatalog() {
    try {
      this.slashCatalog = parseCatalog(await this.hermes.request("commands.catalog", {}, { timeoutMs: 30_000 }))
    } catch {
      // Без каталога синонимы не распознаются, команды всё равно уходят в Hermes.
    }
  }

  /** Слэш-команда: своё действие окна или `slash.exec` и ответ по его типу. */
  private async runSlash(id: string, command: string, plan: SlashPlan, depth = 0): Promise<void> {
    const t = this.ctx.i18n.t
    if (plan.kind === "local") return this.runLocal(id, command, plan)
    if (plan.kind === "later") return this.notice(id, t("slash.later", { name: plan.name }))
    if (plan.kind === "absent") return this.notice(id, t("slash.absent", { name: plan.name }))
    let raw: unknown
    try {
      raw = await this.hermes.request<Record<string, unknown>>("slash.exec", { session_id: id, command }, { timeoutMs: 120_000 })
    } catch (e) {
      return this.notice(id, `${command}: ${this.slashError(plan.name, e)}`, "error")
    }
    const d = parseDispatch(raw)
    if (d.type === "exec") return this.notice(id, `${command}${d.output ? `\n${d.output}` : ""}`)
    if (d.type === "alias") {
      const next = `/${d.target.replace(/^\//, "")}${plan.arg ? ` ${plan.arg}` : ""}`
      const nextPlan = planSlash(next, this.slashCatalog)
      if (depth < 3 && nextPlan) return this.runSlash(id, next, nextPlan, depth + 1)
      return this.notice(id, `${command}: ${t("slash.loop")}`, "error")
    }
    if (d.type !== "skill" && d.notice.trim()) this.notice(id, d.notice.trim())
    if (d.type === "prefill") return this.request(id, "prefill", d.message)
    if (!d.message.trim()) return this.notice(id, `${command}: ${t("slash.empty")}`, "error")
    return this.sendPrompt(id, slashBubble(d, command), d.message)
  }

  /** Отказ Hermes понятным текстом: почему не здесь и что сделать вместо (`data.detail`). */
  private slashError(name: string, e: unknown): string {
    const t = this.ctx.i18n.t
    if (!(e instanceof HermesError) || e.reason !== "unsupported_command") return describeError(e)
    const where = this.slashCatalog.surface[name]
    const detail = typeof e.gateway?.data?.detail === "string" ? e.gateway.data.detail : ""
    const why = where && ["terminal", "composer-voice", "messaging"].includes(where) ? t(`slash.where.${where}`) : t("slash.unsupported")
    return detail ? `${why}\n${detail}` : why
  }

  private request(id: string, kind: "prefill" | "model", text = "") {
    this.uiRequest = { id, kind, text, rev: ++this.uiRev }
    this.changed()
  }

  /** Окно выполнило просьбу команды. */
  revealItem(id: string, itemId: string) {
    this.revealRequest = { id, itemId, rev: ++this.uiRev }
    this.changed()
  }

  doneReveal(rev: number) {
    if (this.revealRequest?.rev === rev) this.revealRequest = null
  }

  doneRequest(rev: number) {
    if (this.uiRequest?.rev === rev) this.uiRequest = null
  }

  /** Команды, которые выполняет окно (Hermes для сессии gateway их не выполняет). */
  private async runLocal(id: string, command: string, plan: Extract<SlashPlan, { kind: "local" }>) {
    const t = this.ctx.i18n.t
    const cwd = this.row(id)?.cwd
    switch (plan.action) {
      case "new":
        if (plan.arg) await this.create({ cwd, title: plan.arg })
        else this.newDraft(cwd)
        return
      case "stop": {
        await this.interrupt(id)
        // Как у Hermes: /stop останавливает и фоновые процессы этой сессии (кнопка «Остановить»: только ход).
        try {
          const r = await this.hermes.request<{ killed?: number }>("process.stop", { session_id: id })
          if (r.killed) this.notice(id, `${command}\n${t("slash.killed", { count: r.killed })}`)
        } catch {
          // Старый Hermes без process.stop: ход всё равно остановлен.
        }
        return
      }
      case "compress":
        return this.compress(id, command, plan.arg)
      case "branch":
        return this.branch(id, command, plan.arg)
      case "undo":
      case "retry":
        return this.rewind(id, command, plan.action, plan.arg)
      case "steer":
        return this.steer(id, command, plan.arg)
      case "btw":
      case "bg":
        return this.side(id, command, plan.action, plan.arg)
      case "rollback":
        return this.rollback(id, command, plan.arg)
      case "agents":
        return this.agents(id, command)
      case "model": {
        if (!plan.arg) return this.request(id, "model")
        const m = /^(.*?)(?:\s+--provider[\s=]+(\S+))?\s*$/.exec(plan.arg)
        return this.setModel(id, (m?.[1] ?? plan.arg).trim(), m?.[2] ?? "")
      }
      case "sessions":
        this.setQuery(plan.arg)
        // Поиск в секции «Сессии»: туда же переходит фокус.
        setTimeout(() => document.querySelector<HTMLInputElement>("[data-testid=hermes-search]")?.focus(), 0)
        return
      case "queue": {
        const word = plan.arg.split(/\s+/)[0]?.toLowerCase() ?? ""
        if (!plan.arg || ["list", "edit", "rm", "move", "clear", "add"].includes(word)) {
          return this.notice(id, `${command}\n${t("slash.queueHint")}`)
        }
        return this.sendPrompt(id, plan.arg, plan.arg)
      }
      case "profile":
        if (!this.switchProfile?.(plan.arg)) this.notice(id, `${command}: ${t("slash.noProfile", { name: plan.arg })}`, "error")
        return
    }
  }

  /** Отказ команды: «сессия занята»: что сделать, остальное: как есть. */
  private commandError(e: unknown): string {
    if (!(e instanceof HermesError) || e.reason !== "session_busy") return describeError(e)
    return this.ctx.i18n.t(e.gateway?.data?.field === "compression" ? "slash.busyCompressing" : "slash.busy")
  }

  private failed(id: string, command: string, e: unknown) {
    this.notice(id, `${command}: ${this.commandError(e)}`, "error")
  }

  /**
   * `/compress [тема | --preview | here N]`: сжать контекст (вызов модели: долго); аргумент разбирает
   * Hermes. История заново: сжатое уходит в пересказ.
   */
  private async compress(id: string, command: string, focus: string) {
    const t = this.ctx.i18n.t
    const wait = this.addNotice(id, `${command}\n${t("slash.compressing")}`)
    let r: Record<string, unknown>
    try {
      r = await this.compressRequest(id, focus, () => this.setNotice(id, wait, `${command}\n${t("slash.compressPending")}`))
    } catch (e) {
      this.setNotice(id, wait, `${command}: ${this.commandError(e)}`, "error")
      return
    }
    if (str(r.status) === "pending") return this.setNotice(id, wait, `${command}\n${str(r.message) || t("slash.compressPending")}`)
    // `--preview`: только отчёт, ничего не записано.
    if (str(r.status) === "preview") return this.setNotice(id, wait, [command, ...(Array.isArray(r.lines) ? r.lines.map(str) : [])].join("\n"))
    const sum = obj(r.summary)
    const lines = [str(sum.headline), str(sum.token_line), str(sum.note)].filter(Boolean)
    if (str(r.status) === "noop") return this.setNotice(id, wait, `${command}\n${lines.join("\n")}`)
    // Сжатое уходит в пересказ: история: заново (строка «сжимаю…» при этом исчезает).
    await this.load(id)
    this.notice(id, `${command}\n${lines.join("\n")}`)
  }

  /**
   * Сжатие с повтором: ответа нет в срок или соединение пропало: тот же запрос (тот же
   * `request_id`) ещё раз. Gateway не сожмёт дважды: повтор ждёт идущее сжатие и возвращает его итог.
   */
  private async compressRequest(id: string, focus: string, onWait: () => void): Promise<Record<string, unknown>> {
    const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
    const frame = {
      session_id: id,
      request_id: crypto.randomUUID(),
      expected_revision: snap.revision ?? 0,
      expected_generation: snap.execution_generation ?? null,
      operation: "compress",
      payload: focus ? { focus } : {},
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.hermes.request<Record<string, unknown>>("session.mutate", frame, { timeoutMs: COMPRESS_TIMEOUT_MS })
      } catch (e) {
        const unknown = e instanceof HermesError && (e.code === "timeout" || e.code === "disconnected")
        if (!unknown || attempt >= COMPRESS_RETRIES) throw e
        onWait()
      }
    }
  }

  /** `/branch [название]`: копия разговора новой сессией, в новой вкладке. */
  private async branch(id: string, command: string, title: string) {
    try {
      const r = await this.mutate(id, "branch", title ? { title } : {})
      const child = str(r.branched_session_id)
      if (!child) throw new Error("no branched_session_id")
      // Вложить ветку под родителя сразу, до следующего `projects.tree`.
      this.branchParent = new Map(this.branchParent).set(child, id)
      this.notice(id, `${command}\n${this.ctx.i18n.t("slash.branched", { title: title || this.titleOf(id) })}`)
      this.scheduleList()
      this.open(child, this.freshHow)
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /**
   * `/undo [N]` и `/retry`: откатить N-й с конца ход пользователя (`session.mutate rewind`) по снимку
   * Hermes. `/undo` кладёт убранное сообщение в поле ввода, `/retry` отправляет его заново.
   */
  private async rewind(id: string, command: string, intent: "undo" | "retry", arg: string) {
    const t = this.ctx.i18n.t
    const n = intent === "retry" ? 1 : undoCount(arg)
    if (n == null) return void this.notice(id, `${command}\n${t("slash.undoUsage")}`)
    const nothing = t(intent === "retry" ? "slash.retryNothing" : "slash.undoNothing")
    try {
      const snap = await this.hermes.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      const target = userTurnFromEnd(Array.isArray(snap.messages) ? snap.messages : [], n)
      if (!target) return void this.notice(id, `${command}\n${nothing}`)
      const again = intent === "retry" ? retryText(target.content) : null
      if (intent === "retry" && again === null) return void this.notice(id, `${command}\n${t("slash.retryUnsupported")}`)
      if (intent === "retry" && !again) return void this.notice(id, `${command}\n${nothing}`)
      const r = await this.mutate(id, "rewind", { target_message_id: target.row_id })
      const count = Number(r.rewound_count ?? 0)
      if (str(r.status) === "nothing" || count <= 0) return void this.notice(id, `${command}\n${nothing}`)
      await this.load(id)
      if (intent === "retry") return this.sendPrompt(id, userDisplayText(again!), again!)
      const removed = obj(r.target_message)
      const text = typeof removed.content === "string" ? removed.content : (retryText(removed.content) ?? "")
      if (text.trim()) this.request(id, "prefill", text)
      // Файлы /undo не трогает: Hermes называет изменённые за эти ходы и подсказывает /rollback.
      const hint = await this.undoHint(id, removed)
      this.notice(id, [command, t("slash.undid", { count }), hint].filter(Boolean).join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /**
   * Откат к сообщению человека (кнопка у сообщения): всё после него уходит из разговора;
   * `rerun`: сообщение отправляется заново, `edit`: его текст в поле ввода. С ответа агента то же
   * от ответа агента («Ответить заново»): откат к вопросу, на который он отвечал.
   */
  async rewindTo(id: string, itemId: string, mode: "rerun" | "edit") {
    const t = this.ctx.i18n.t
    const chat = this.chats.get(id)
    if (!chat || chat.state.running) return
    const items = chat.state.items
    const at = items.findIndex((it) => it.id === itemId)
    const retry = items[at]?.kind === "assistant"
    const index = retry ? questionOf(items, at) : at
    const label = t(retry ? "msg.retry" : mode === "rerun" ? "msg.rewind" : "msg.rewindEdit")
    if (index < 0 || userOrdinal(items, index) == null) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
    const ok = await this.ctx.ui.confirm({
      title: t(retry ? "msg.retryTitle" : "msg.rewindTitle"),
      description: t(mode === "rerun" ? "msg.rewindBody" : "msg.rewindEditBody"),
      confirmLabel: t(mode === "rerun" ? "msg.rewindConfirm" : "msg.rewindEditConfirm"),
      danger: true,
    })
    if (!ok || this.chat(id).state.running) return
    try {
      const snap = await this.hermes.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      // Окно могло измениться, пока шло подтверждение: искать по свежему списку.
      const now = this.chat(id).state.items
      const fresh = now.indexOf(items[index])
      const target = fresh < 0 ? null : findUserRow(Array.isArray(snap.messages) ? snap.messages : [], now, fresh)
      if (!target) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      const again = retryText(target.content)
      if (mode === "rerun" && !again) return void this.notice(id, `${label}: ${t("slash.retryUnsupported")}`, "error")
      const r = await this.mutate(id, "rewind", { target_message_id: target.row_id })
      if (str(r.status) === "nothing" || Number(r.rewound_count ?? 0) <= 0) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      await this.load(id)
      if (mode === "rerun") return this.sendPrompt(id, userDisplayText(again!), again!)
      const removed = obj(r.target_message)
      const text = typeof removed.content === "string" ? removed.content : (retryText(removed.content) ?? again ?? "")
      if (text.trim()) this.request(id, "prefill", text)
      const hint = await this.undoHint(id, removed)
      this.notice(id, [t("msg.rewound", { count: Number(r.rewound_count) }), hint].filter(Boolean).join("\n"))
    } catch (e) {
      this.notice(id, `${label}: ${this.commandError(e)}`, "error")
    }
  }

  /** Ветка от ответа агента (кнопка у сообщения): разговор до этого ответа новой сессией в новой вкладке. */
  async branchFrom(id: string, itemId: string) {
    const t = this.ctx.i18n.t
    const label = t("msg.branch")
    try {
      const snap = await this.hermes.request<{ messages?: SnapshotRow[] }>("session.resume", { session_id: id }, { timeoutMs: 60_000 })
      const items = this.chat(id).state.items
      const through = branchThrough(Array.isArray(snap.messages) ? snap.messages : [], items, items.findIndex((it) => it.id === itemId))
      if (through === undefined) return void this.notice(id, `${label}: ${t("msg.notFound")}`, "error")
      const r = await this.mutate(id, "branch", through == null ? {} : { through_message_id: through })
      const child = str(r.branched_session_id)
      if (!child) throw new Error("no branched_session_id")
      // Вложить ветку под родителя сразу, до следующего `projects.tree`.
      this.branchParent = new Map(this.branchParent).set(child, id)
      this.notice(id, t("slash.branched", { title: this.titleOf(id) }))
      this.scheduleList()
      this.open(child, this.freshHow)
    } catch (e) {
      this.notice(id, `${label}: ${this.commandError(e)}`, "error")
    }
  }

  /** Подсказка Hermes после отката: какие файлы менялись в убранных ходах и как вернуть (`/rollback`). */
  private async undoHint(id: string, removed: Record<string, unknown>): Promise<string> {
    if (typeof removed.timestamp !== "number") return ""
    const listed = await this.hermes
      .request<{ undo_hint?: { text?: string } | null }>("rollback.list", {
        session_id: id,
        undo_since: removed.timestamp,
        ...(typeof removed.id === "number" ? { undo_message_id: removed.id } : {}),
      })
      .catch(() => null)
    return listed?.undo_hint?.text ?? ""
  }

  /** `/steer <текст>`: поправка идущему ходу; хода нет, следующим сообщением. */
  private async steer(id: string, command: string, text: string) {
    const t = this.ctx.i18n.t
    if (!text) return void this.notice(id, `${command}\n${t("slash.steerUsage")}`)
    if (!this.chat(id).state.running) {
      this.notice(id, `${command}\n${t("slash.steerNext")}`)
      return this.sendPrompt(id, text, text)
    }
    try {
      const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
      const r = await this.hermes.request<{ status?: string }>("session.steer", { session_id: id, text, execution_generation: snap.execution_generation ?? 0 })
      if (r.status === "queued" || r.status === "redirected") return void this.notice(id, `${command}\n${t("slash.steered", { text: preview(text) })}`)
    } catch (e) {
      if (!(e instanceof HermesError && e.reason === "stale_generation")) return this.failed(id, command, e)
    }
    // Ход кончился раньше, чем поправка дошла: слова следующим сообщением.
    this.notice(id, `${command}\n${t("slash.steerNext")}`)
    return this.sendPrompt(id, text, text)
  }

  /** `/btw <вопрос>` и `/bg <задача>`: отдельный агент; ответ придёт событием и встанет на место строки «отвечаю…». */
  private async side(id: string, command: string, kind: "btw" | "bg", text: string) {
    const t = this.ctx.i18n.t
    if (!text) return void this.notice(id, `${command}\n${t(kind === "btw" ? "slash.btwUsage" : "slash.bgUsage")}`)
    const key = this.addNotice(id, `${command}\n${t(kind === "btw" ? "slash.btwAsked" : "slash.bgStarted")}`)
    try {
      const r = await this.hermes.request<{ task_id?: string }>(kind === "btw" ? "prompt.btw" : "prompt.background", { session_id: id, text })
      if (r.task_id) this.sideTasks.set(r.task_id, { session: id, notice: key, command, kind })
    } catch (e) {
      this.setNotice(id, key, `${command}: ${describeError(e)}`, "error")
    }
  }

  /** `/rollback`: точки отката файлов папки сессии: список, разница, восстановление. */
  private async rollback(id: string, command: string, arg: string) {
    const t = this.ctx.i18n.t
    const req = rollbackRequest(arg)
    if (!req) return void this.notice(id, `${command}\n${t("slash.rollbackUsage")}`)
    try {
      const r = obj(await this.hermes.request(req.method, { session_id: id, ...req.params }, { timeoutMs: 120_000 }))
      if (req.method === "rollback.list") {
        if (r.enabled === false) return void this.notice(id, `${command}\n${t("slash.checkpointsOff")}`)
        const rows = Array.isArray(r.checkpoints) ? r.checkpoints.map(obj) : []
        if (!rows.length) return void this.notice(id, `${command}\n${t("slash.checkpointsEmpty")}`)
        const list = rows.map((c, i) => `${i + 1}. \`${str(c.hash).slice(0, 8)}\` ${str(c.timestamp)} ${str(c.message)}`.trimEnd())
        return void this.notice(id, [command, t("slash.checkpointsHeader"), ...list, "", t("slash.checkpointsHint")].join("\n"))
      }
      if (req.method === "rollback.diff") {
        const body = [str(r.stat), str(r.diff)].filter(Boolean).join("\n")
        return void this.notice(id, `${command}\n${body ? `\`\`\`diff\n${body.replace(/\n$/, "")}\n\`\`\`` : t("slash.noDiff")}`)
      }
      if (!r.success) return void this.notice(id, `${command}\n${t("slash.rollbackFailed", { error: str(r.error) || str(r.reason) || "?" })}`, "error")
      const lines = [t("slash.restored", { hash: str(r.restored_to) }), str(r.reason)]
      if (r.history_removed) lines.push(t("slash.rewound", { count: r.history_removed }))
      // Полный откат убирает и ходы разговора: история: заново.
      if (r.history_removed && !req.params.file_path) await this.load(id)
      this.notice(id, [command, ...lines.filter(Boolean)].join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /** `/agents`: субагенты и фоновые процессы этой сессии. */
  private async agents(id: string, command: string) {
    const t = this.ctx.i18n.t
    try {
      const [subs, procs] = await Promise.all([
        this.hermes.request<{ subagents?: unknown[] }>("subagent.list", { session_id: id }),
        this.hermes.request<{ processes?: unknown[] }>("process.list", { session_id: id }),
      ])
      const subagents = (Array.isArray(subs.subagents) ? subs.subagents : []).map(obj)
      const running = (Array.isArray(procs.processes) ? procs.processes : []).map(obj).filter((p) => !p.status || p.status === "running")
      if (!subagents.length && !running.length) return void this.notice(id, `${command}\n${t("slash.agentsEmpty")}`)
      const lines: string[] = [command]
      if (subagents.length) {
        lines.push(t("slash.subagents", { count: subagents.length }))
        for (const a of subagents) {
          const indent = "  ".repeat(Math.max(0, Number(a.depth ?? 1) - 1))
          const tools = a.tool_count ? ` · ${t("slash.toolCalls", { count: a.tool_count })}` : ""
          lines.push(`${indent}- [${str(a.status) || "running"}] ${str(a.goal) || str(a.subagent_id)}${tools}`)
        }
      }
      if (running.length) {
        lines.push(t("slash.processes", { count: running.length }))
        for (const p of running) lines.push(`- \`${str(p.command)}\``)
      }
      this.notice(id, lines.join("\n"))
    } catch (e) {
      this.failed(id, command, e)
    }
  }

  /** Команда в форме новой сессии: выполнить без сессии, если можно (`false`: нужна сессия). */
  draftCommand(text: string): boolean {
    const plan = planSlash(text, this.slashCatalog)
    if (plan?.kind !== "local") return false
    if (plan.action === "sessions") {
      this.setQuery(plan.arg)
      setTimeout(() => document.querySelector<HTMLInputElement>("[data-testid=hermes-search]")?.focus(), 0)
      return true
    }
    if (plan.action === "profile") return this.switchProfile?.(plan.arg) ?? false
    // /new и /stop в пустой форме ничего не меняют.
    return plan.action === "new" || plan.action === "stop"
  }

  /** Остановить текущий ход. */
  async interrupt(id: string) {
    try {
      const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
      await this.hermes.request("session.interrupt", { session_id: id, execution_generation: snap.execution_generation ?? 0 })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.interrupt"), { kind: "error", description: describeError(e) })
    }
  }

  /** Убрать сообщение из очереди. */
  async cancelQueued(id: string, admissionId: string) {
    try {
      await this.hermes.request("prompt.cancel", { session_id: id, admission_id: admissionId })
      const chat = this.chats.get(id)
      if (chat) {
        chat.state = { ...chat.state, items: chat.state.items.filter((i) => !(i.kind === "user" && i.admissionId === admissionId && i.queued)) }
        this.changed()
      }
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.cancel"), { kind: "error", description: describeError(e) })
    }
  }

  /** Ответ на подтверждение команды: каноническим методом, если есть `prompt_id`, иначе ответом на запрос gateway. */
  async answer(id: string, q: Question, value: string) {
    await this.reply(id, q, async () => {
      if (q.promptId && q.generation != null) {
        await this.hermes.request("approval.respond", { session_id: id, prompt_id: q.promptId, execution_generation: q.generation, choice: value })
      } else if (q.rpcId != null) await this.hermes.respond(q.rpcId, { choice: value })
    })
  }

  /**
   * Ответ на вопросы агента (clarify): `qid` → ответ или `null` (пропущен); `null` целиком: отказ
   * от всех. Запрос gateway получает весь пакет (`{answers}`, отказ: `{}`), канонический вопрос
   * с `prompt_id`: один ответ (`clarify.respond`).
   */
  async answerClarify(id: string, q: Question, answers: Record<string, string | null> | null) {
    await this.reply(id, q, async () => {
      if (q.promptId && q.generation != null) {
        const first = answers ? Object.values(answers)[0] : null
        await this.hermes.request("clarify.respond", { session_id: id, prompt_id: q.promptId, execution_generation: q.generation, answer: first ?? "" })
      } else if (q.rpcId != null) await this.hermes.respond(q.rpcId, answers ? { answers } : {})
    })
  }

  private async reply(id: string, q: Question, send: () => Promise<void>) {
    try {
      await send()
    } catch (e) {
      const gone = e instanceof HermesError && (e.code === "not_found" || e.reason === "stale_generation" || e.reason === "not_found")
      this.ctx.ui.toast(this.ctx.i18n.t(gone ? "question.gone" : "errors.answer"), { kind: gone ? "info" : "error", description: gone ? undefined : describeError(e) })
    }
    const chat = this.chats.get(id)
    if (chat) {
      chat.state = dropQuestion(chat.state, q.key)
      this.changed()
    }
  }

  /**
   * Вкладка новой сессии: форма с папкой и первым сообщением (сессия создаётся при отправке). `cwd`: папка
   * формы (проект, текущая сессия); без неё: последняя использованная или папка по умолчанию.
   */
  newDraft(cwd?: string, text?: string) {
    const resource = this.resource(`${DRAFT}${crypto.randomUUID()}`)
    const folder = cwd || this.ctx.settings.get<string>("lastCwd", "") || this.ctx.settings.get<string>("defaultCwd", "")
    if (folder) this.draftCwd.set(resource, folder)
    if (text) this.draftText.set(resource, text)
    this.ctx.tabs.open({ page: CHAT_PAGE, resource, title: this.ctx.i18n.t("new.title") }, this.freshHow)
  }

  /** Текст поля формы новой сессии (готовый запрос со страницы «Расписание»; меняется вводом). */
  draftMessage(resource: string | null): string {
    return (resource && this.draftText.get(resource)) || ""
  }

  setDraftMessage(resource: string | null, text: string) {
    if (!resource) return
    if (text) this.draftText.set(resource, text)
    else this.draftText.delete(resource)
  }

  /** Папка формы новой сессии (своя у каждой вкладки формы; меняется вводом). */
  draftFolder(resource: string | null): string {
    return (resource && this.draftCwd.get(resource)) || this.ctx.settings.get<string>("lastCwd", "") || this.ctx.settings.get<string>("defaultCwd", "")
  }

  setDraftFolder(resource: string | null, cwd: string) {
    if (resource) this.draftCwd.set(resource, cwd)
  }

  async create(
    options: { cwd?: string; title?: string; text?: string; draft?: string; attachments?: Attachment[]; route?: { model?: string; provider?: string; reasoning?: string | null } } = {},
  ) {
    try {
      const params: Record<string, unknown> = {}
      // Модель и рассуждения, выбранные в форме; не выбраны: как в профиле.
      if (options.route?.model) {
        params.model = options.route.model
        if (options.route.provider) params.provider = options.route.provider
      }
      if (options.route?.reasoning) params.reasoning = options.route.reasoning
      if (options.cwd?.trim()) params.cwd = options.cwd.trim()
      if (options.title?.trim()) params.title = options.title.trim()
      // Новая сессия в папке скрытого проекта возвращает его в список, иначе она пропадёт из вида.
      const into = params.cwd && this.projects ? projectForCwd(this.projects.filter((p) => !p.archived), String(params.cwd), this.projectLanes) : null
      if (into && this.hiddenProjects().includes(into.id)) this.setProjectHidden(into.id, false)
      const r = await this.hermes.request<Record<string, unknown>>("session.create", params, { timeoutMs: 60_000 })
      const id = str(r.session_id)
      if (!id) throw new Error("no session id")
      const chat: Chat = { state: applySnapshot(emptyChat(), r), loading: false, error: null, olderCursor: null, loadingOlder: false, subscription: str(r.subscription_id) || null, buffer: null }
      if (options.title?.trim()) chat.state = { ...chat.state, title: options.title.trim() }
      this.chats.set(id, chat)
      if (options.draft) {
        // Вкладка формы становится вкладкой сессии.
        this.ctx.tabs.retarget(CHAT_PAGE, options.draft, this.resource(id), () => ({ title: this.titleOf(id) }))
        this.ctx.tabs.keep(CHAT_PAGE, this.resource(id))
      } else this.open(id, this.freshHow)
      if (options.text?.trim() || options.attachments?.length) await this.submit(id, options.text ?? "", options.attachments)
      this.scheduleList()
      return id
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.create"), { kind: "error", description: describeError(e) })
      return null
    }
  }

  /** Правка сессии со свежими ревизией и поколением; устаревшие: один повтор с теми, что вернул gateway. */
  private async mutate(id: string, operation: string, payload: Record<string, unknown>) {
    const snap = await this.hermes.request<Record<string, unknown>>("session.resume", { session_id: id, omit_messages: true })
    const send = (revision: unknown, generation: unknown) =>
      this.hermes.request<Record<string, unknown>>("session.mutate", {
        session_id: id,
        request_id: crypto.randomUUID(),
        expected_revision: revision ?? 0,
        expected_generation: generation ?? null,
        operation,
        payload,
      })
    try {
      return await send(snap.revision, snap.execution_generation)
    } catch (e) {
      const data = e instanceof HermesError ? e.gateway?.data : undefined
      if (e instanceof HermesError && (e.reason === "revision_conflict" || e.reason === "stale_generation") && data) {
        return await send(data.revision, data.execution_generation)
      }
      throw e
    } finally {
      // Подписка ради правки не нужна, если чата нет.
      if (!this.chats.has(id)) {
        const sub = str(snap.subscription_id)
        if (sub) void this.hermes.request("session.detach", { session_id: id, subscription_id: sub }).catch(() => {})
      }
    }
  }

  startRename(id: string) {
    this.renaming = id
    this.changed()
  }

  cancelRename() {
    this.renaming = null
    this.changed()
  }

  async rename(id: string, title: string) {
    this.renaming = null
    this.changed()
    const t = title.trim()
    if (!t || t === this.row(id)?.title) return
    try {
      await this.mutate(id, "rename", { title: t })
      this.patchRow(id, { title: t })
      const chat = this.chats.get(id)
      if (chat) chat.state = { ...chat.state, title: t }
      this.ctx.tabs.update(CHAT_PAGE, this.resource(id), { title: t })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.rename"), { kind: "error", description: describeError(e) })
    }
    this.changed()
    this.scheduleList()
  }

  async setPinned(id: string, pinned: boolean) {
    try {
      await this.mutate(id, "sidebar", { pinned })
      this.patchRow(id, { pinned })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.pin"), { kind: "error", description: describeError(e) })
    }
    this.changed()
    this.scheduleList()
  }

  /**
   * Показывать рассуждения во всех чатах. Gateway шлёт их потоком, только если зритель попросил
   * (флаг сессии `show_reasoning`): открытым чатам флаг меняется сразу, новым при загрузке.
   * Вызывается при смене настройки (кнопка над полем или «Настройки»).
   */
  syncReasoning(on: boolean) {
    for (const id of this.chats.keys()) {
      void this.hermes.request("config.set", { session_id: id, key: "show_reasoning", value: on ? "1" : "0" }, { timeoutMs: 10_000 }).catch(() => {})
    }
  }

  attachmentsOf(id: string): Attachment[] {
    return this.pendingAttachments.get(id) ?? NO_ATTACHMENTS
  }

  setAttachments(id: string, list: Attachment[]) {
    if (list.length) this.pendingAttachments.set(id, list)
    else this.pendingAttachments.delete(id)
    this.changed()
  }

  /** Варианты автодополнения у курсора; путь только в открытой сессии (корень: её папка). */
  async complete(id: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const none = { items: [], replaceFrom: null }
    if (!this.connected) return none
    try {
      if (token.kind === "slash") {
        const r = await this.hermes.request<{ items?: unknown[]; replace_from?: number | null }>(
          "complete.slash",
          { text: token.query, ...(id ? { session_id: id } : {}) },
          { timeoutMs: 10_000 },
        )
        // Внешние функции Hermes desktop: не предлагать; команды следующих этапов с пометкой.
        const items = toCompletions(r.items).flatMap((item) => {
          const kind = completionKind(item.display, this.slashCatalog)
          return kind === "hide" ? [] : kind === "later" ? [{ ...item, meta: `${this.ctx.i18n.t("slash.later.meta")} · ${item.meta}` }] : [item]
        })
        return { items, replaceFrom: r.replace_from ?? null }
      }
      // `@TODO`: сначала документы библиотеки, затем варианты Hermes (их нет без сессии).
      const [library, items] = await Promise.all([
        this.libraryCompletions(token),
        id
          ? this.hermes
              .request<{ items?: unknown[] }>("complete.path", { session_id: id, word: token.query }, { timeoutMs: 10_000 })
              .then((r) => toCompletions(r.items))
              .catch(() => [])
          : [],
      ])
      return { items: [...library, ...items], replaceFrom: null }
    } catch {
      return none
    }
  }

  /**
   * Документы markdown-library по слову `@…` (только этот компьютер: путь подставляется локальный,
   * Hermes на другой машине его не прочтёт). Библиотека выключена: пусто.
   */
  private async libraryCompletions(token: CompletionToken): Promise<CompletionItem[]> {
    const query = libraryQuery(token)
    if (!query || this.remote) return []
    const found = await this.ctx.commands
      .execute<{ path: string; name: string; folder: string; rel: string }[]>("markdown-library.findFiles", query, LIBRARY_LIMIT)
      .catch(() => [])
    const label = this.ctx.i18n.t("composer.library")
    return Array.isArray(found) ? found.map((f) => libraryCompletion(f, label)) : []
  }

  /**
   * Провайдеры с ключами и их модели; с сессией: её модель, без: модель профиля по умолчанию
   * (запоминается для формы новой сессии).
   */
  async modelOptions(id: string | null): Promise<{ providers: ModelProvider[]; model: string; provider: string }> {
    const r = await this.hermes.request<{ providers?: unknown[]; model?: string; provider?: string }>(
      "model.options",
      id ? { session_id: id } : {},
      { timeoutMs: 30_000 },
    )
    const providers = (r.providers ?? [])
      .map(obj)
      .filter((p) => p.authenticated !== false && Array.isArray(p.models) && p.models.length > 0)
      .map((p) => ({ slug: str(p.slug), name: str(p.name) || str(p.slug), models: (p.models as unknown[]).map(str).filter(Boolean), current: p.is_current === true }))
    const out = { providers, model: str(r.model), provider: str(r.provider) }
    if (!id && out.model) {
      this.profileModel = { model: out.model, provider: out.provider }
      this.changed()
    }
    return out
  }

  /** Модель профиля по умолчанию (для подписи в форме новой сессии); загружается один раз. */
  profileModel: { model: string; provider: string } | null = null
  private profileModelLoading = false

  loadProfileModel() {
    if (this.profileModel || this.profileModelLoading || !this.connected) return
    this.profileModelLoading = true
    void this.modelOptions(null)
      .catch(() => {})
      .finally(() => (this.profileModelLoading = false))
  }

  /** Сменить модель сессии; дорогую или с большим контекстом gateway просит подтвердить. */
  async setModel(id: string, model: string, provider: string) {
    const t = this.ctx.i18n.t
    try {
      const route = provider ? { model, provider } : { model }
      let r = await this.mutate(id, "model", route)
      if (r.status === "confirmation_required" && typeof r.confirm === "string") {
        const ok = await this.ctx.ui.confirm({
          title: t("model.confirmTitle", { model }),
          description: str(r.confirm_message) || t("model.confirmDescription"),
          confirmLabel: t("model.confirm"),
        })
        if (!ok) return
        r = await this.mutate(id, "model", { ...route, confirm: r.confirm })
      }
      this.patchChat(id, { model: str(r.model) || model, provider: str(r.provider) || provider })
      this.patchRow(id, { model: str(r.model) || model })
    } catch (e) {
      this.ctx.ui.toast(t("errors.model"), { kind: "error", description: describeError(e) })
    }
  }

  /** Уровень рассуждений сессии; `null`: как в профиле. */
  async setReasoning(id: string, effort: string | null) {
    try {
      const r = await this.mutate(id, "reasoning", { effort })
      // Сброс возвращает уровень профиля: его пришлёт session.info; до него: без отметки.
      this.patchChat(id, { reasoning: typeof r.effort === "string" ? r.effort : null })
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.reasoning"), { kind: "error", description: describeError(e) })
    }
  }

  private patchChat(id: string, patch: Partial<ChatState>) {
    const chat = this.chats.get(id)
    if (!chat) return
    chat.state = { ...chat.state, ...patch }
    this.changed()
  }

  async archive(id: string) {
    try {
      await this.mutate(id, "archive", { archived: true })
      this.forget(id)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.archive"), { kind: "error", description: describeError(e) })
    }
    this.scheduleList()
  }

  async remove(id: string) {
    const t = this.ctx.i18n.t
    const ok = await this.ctx.ui.confirm({
      title: t("remove.title", { title: this.titleOf(id) }),
      description: t("remove.description"),
      confirmLabel: t("remove.confirm"),
      danger: true,
    })
    if (!ok) return
    try {
      await this.mutate(id, "delete", {})
      this.forget(id)
    } catch (e) {
      this.ctx.ui.toast(t("errors.remove"), { kind: "error", description: describeError(e) })
    }
    this.scheduleList()
  }

  /** Сессии больше нет в списке (удалена, в архиве): закрыть вкладку и забыть чат. */
  private forget(id: string) {
    this.chats.delete(id)
    this.sessions = this.sessions.filter((s) => s.id !== id)
    this.live = this.live.filter((s) => s.id !== id)
    this.stored = this.stored.filter((s) => s.id !== id)
    this.openTree = this.openTree.filter((s) => s.id !== id)
    this.ctx.tabs.close(CHAT_PAGE, this.resource(id))
    this.changed()
  }

  /** Закрыли вкладку (или сменили сессию в ней): отписаться от сессий без работы. */
  private onTabs() {
    this.openTabs = new Set(this.ownTabs())
    this.releaseIdle()
    this.onSeen()
  }

  /**
   * Отписаться от сессий без вкладки, где работа кончилась (сессия продолжает жить в Hermes).
   * Работающую держать: иначе её вопрос не дойдёт (`keepSubscribed`). Зовётся при смене вкладок
   * и после каждого опроса `subagent.roster` (конец хода, раз в `ROSTER_POLL_MS`).
   */
  private releaseIdle() {
    let released = false
    for (const [id, chat] of [...this.chats]) {
      if (this.openTabs.has(id) || id.startsWith(DRAFT)) continue
      const busy = keepSubscribed({
        loading: chat.loading,
        running: chat.state.running || !!this.row(id)?.running,
        waiting: chat.state.questions.length > 0,
        background: this.roster.has(id),
      })
      if (busy) continue
      this.chats.delete(id)
      released = true
      if (chat.subscription) void this.hermes.request("session.detach", { session_id: id, subscription_id: chat.subscription }).catch(() => {})
    }
    if (released) this.changed()
  }
}
