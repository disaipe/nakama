/**
 * Состояние плагина: агенты (записи ядра со страницы «Агенты»), их подключения, сессии и чаты.
 * Все агенты работают одновременно; сессия в плагине: ключ `<агент>/<id сессии>` (вкладка, дерево,
 * настройки). Протокол агента скрыт за драйвером (`driver.ts`): сейчас ACP (`acp-driver.ts`).
 */
import type { ReactNode } from "react"
import { AgentError, type AgentCatalogEntry, type AgentInfo, type AgentInstallProgress, type AgentRecord, type ConfirmAnchor, type MenuItem, type PluginContext, type TabOpenMode } from "@nakama/plugin-api"

import { emptyAcpChat, setConfigValue, type AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"
import { oneLine } from "@nakama/agent-chat/hermes/commands.ts"
import { addUserInput, localId, type Attachment, type CompletionItem, type CompletionToken, type PendingInput, type Question, type UserItem } from "@nakama/agent-chat/chat-model.ts"
import { lostTurns } from "@nakama/agent-chat/hermes/model.ts"
import type { ComposerHost } from "@nakama/agent-chat/composer.tsx"
import { errorCode, type AgentFiles } from "@nakama/agent-chat/files.ts"
import type { MediaHost } from "@nakama/agent-chat/media-card.tsx"
import type { CommitHost, CommitLink } from "@nakama/agent-chat/commit-links.ts"
import { resolveSessionPath, viewKind } from "@nakama/agent-chat/path-links.ts"
import { TERMINAL_INSERT } from "@nakama/agent-chat/shell-block.ts"
import { agentFiles, type AgentFile, type SessionStats } from "@nakama/agent-chat/hermes/session-stats.ts"
import { EMPTY_WORK } from "@nakama/agent-chat/work.ts"
import type { WorkSource } from "@nakama/agent-chat/work-stack.tsx"
import { countWork, isUnread, nextMarks, sessionStatus, type ReadMarks, type SessionStatus } from "@nakama/agent-chat/session-status.ts"
import { patchMeta, toggleHidden, TreeSettings, type SessionMetaMap, type TreeGrouping, type TreeProject, type TreeSession } from "@nakama/agent-chat/session-tree.ts"
import { withWorktreeLanes, type RepoWorktree } from "@nakama/agent-chat/hermes/projects-model.ts"

import { AcpDriver } from "./acp-driver.ts"
import { AgentConn, type AgentDriver, type AgentSession, type Chat, type DriverHost, type PreparedPrompt, type SessionExtra } from "./driver.ts"
import { connectionOf, hermesAgent, HermesDriver, isHermes } from "./hermes-driver.ts"
import { libraryCompletions } from "@nakama/agent-chat/library-complete.ts"
import { mediaName } from "@nakama/agent-chat/media.ts"
import { REMOTE_FILE_PAGE, remoteFileResource } from "./remote-file.ts"
import { idleSessions, UNLOAD_AFTER_DEFAULT, UNLOAD_AFTER_KEY, UNLOAD_CHECK_MS } from "./unload.ts"

/** Команды плагина Git: ссылки на коммиты и репозиторий папки сессии. */
const GIT_FIND_COMMIT = "git.findCommit"
const GIT_SHOW_COMMIT = "git.showCommit"
const GIT_FIND_REPO = "git.findRepo"
const GIT_SHOW_REPO = "git.showRepo"

/** Ответ `git.findRepo(cwd)` плагина Git (`RepoLink` в `plugins/git/src/links.ts`). */
export interface SessionRepo {
  /** Рабочий каталог (репозиторий или его worktree). */
  path: string
  /** Имя репозитория. */
  name: string
  /** Имя связанного worktree; основной каталог: `null` (у старого плагина Git поля нет). */
  worktree?: string | null
  /** Ветка или короткий хеш (detached HEAD). */
  branch?: string | null
}

export { AgentConn, type Chat, type Form, type Permission, type QueuedPrompt } from "./driver.ts"

export const SPACE = "agents"
export const CHAT_PAGE = "chat"
/** Страница «Агенты»: каталог, установка, свои команды. */
export const AGENTS_PAGE = "agents"
/** Страница «Навыки»: опись навыков агентов компьютера. */
export const SKILLS_PAGE = "skills"
/** Страница «Телефон»: связь с телефоном (`companion.ts`). */
export const PHONE_PAGE = "phone"
/** Ресурс вкладки новой сессии (папка ещё не выбрана). */
export const NEW_RESOURCE = "new"
/** Свои ключи состояния вида (`ctx.state`): последняя папка формы, «тихие» при закрытии сессии. */
export const AGENTS_STATE_KEYS = ["lastCwd", "quietOnClose"] as const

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
export function treeRows(agent: string, sessions: readonly AgentSession[], meta: SessionMetaMap): AgentTreeSession[] {
  return sessions.map((s) => {
    const id = sessionKey(agent, s.sessionId)
    const m = meta[id]
    const row: AgentTreeSession = { id, agent, title: m?.title || s.title || "", cwd: s.cwd, pinned: !!m?.pinned || !!s.pinned, lastActive: s.updatedAt ?? 0 }
    if (m?.archived) row.archived = true
    if (s.source) row.source = s.source
    if (s.parent) row.parent = sessionKey(agent, s.parent)
    return row
  })
}

/** Значок агента в строке дерева: первая буква имени (общий код с телефоном: `@nakama/agent-chat/agent-glyph.ts`). */
export { agentGlyph } from "@nakama/agent-chat/agent-glyph.ts"

/**
 * Агент по умолчанию (форма новой сессии): выбранный (в форме или кнопкой на странице «Агенты»),
 * иначе поставленный из каталога, иначе первая своя команда.
 */
export function pickActive(agents: readonly AgentInfo[], chosen: string | null): AgentInfo | null {
  return agents.find((a) => a.id === chosen) ?? agents.find((a) => a.source) ?? agents[0] ?? null
}


/** Последний элемент ленты: по нему видно, прибавилось ли в ней что-то (подгрузка старого не в счёт). */
const lastItemId = (chat: Chat) => chat.state.items.at(-1)?.id ?? ""

/** Ключ `ctx.state`: модели и уровни агентов ACP, узнанные пробой или из сессий (`configCatalog`). */
const CONFIG_CATALOG = "agentConfig"

/**
 * Модели и уровни рассуждения из настроек сессии. Значение по умолчанию у сессии могло быть
 * изменено пользователем, поэтому `currentValue` берётся из запомненного пробой (`kept`), если оно
 * там есть.
 */
export function catalogOptions(options: AcpConfigOption[], kept: AcpConfigOption[] | null): AcpConfigOption[] {
  return options
    .filter((o) => (o.category === "model" || o.category === "thought_level") && o.options.length)
    .map((o) => ({ ...o, currentValue: kept ? (kept.find((k) => k.category === o.category)?.currentValue ?? "") : o.currentValue }))
}

/**
 * Что добавляет очередь задач к сессиям (ставит `QueueHost`): полоса цели над чатом сессии цели,
 * пункты меню сессии («Сделать целью…»), родитель строки в дереве (сессии задач под сессией цели).
 */
export interface SessionHooks {
  bar?: (key: string) => ReactNode
  menu?: (key: string) => MenuItem[]
  parent?: (key: string) => string | null
}

export class AgentsStore implements DriverHost {
  revision = 0
  sessionHooks: SessionHooks = {}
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
  /** Сессии, поднятые нами прочитанными: последний элемент ленты и конец подъёма (`untouched`). */
  private readonly quiet = new Map<string, { last: string; until: number }>()
  /**
   * Выгруженные прочитанными (`unload`): Claude CLI при выходе дописывает в файл сессии служебную
   * строку, и время сессии растёт без ответа. Такая сессия остаётся прочитанной, пока её снова не
   * откроют. Цена: продолжение выгруженной сессии в терминале не станет «новым».
   */
  private readonly unloaded = new Set<string>()
  /** Выгружены из меню, пока были на экране: вкладка показывает заглушку и не загружает сама (`resume`). */
  private readonly held = new Set<string>()
  /** Когда открытую сессию ACP последний раз видели занятой (выгрузка по простою). */
  private readonly lastUse = new Map<string, number>()
  /** Поле ввода общего чата по агентам: команды, `@путь`, файлы и буфер обмена ядра (один объект на агента). */
  private readonly composerHosts = new Map<string, ComposerHost>()
  /** Сессии, отмеченные во вкладках как идущие (у драйверов со своей очередью ход виден по событиям). */
  private busyTabs = new Set<string>()
  /** Вложения поля ввода по сессиям (переживают переключение вкладок). */
  private attachments = new Map<string, Attachment[]>()
  /** Файлы и команды из ответа по сессиям (`mediaHost`). */
  private mediaHosts = new Map<string, MediaHost>()
  /** Поиск коммитов в плагине Git по папке и хешу; не найденное перепроверяется через минуту (репозиторий могли подключить). */
  private commitLookups = new Map<string, { at: number; found?: CommitLink | null; link: Promise<CommitLink | null> }>()
  /** Дерево сессий слева: сворачивание, «Показать ещё», режим показа (настройки плагина). */
  readonly view: TreeSettings
  /** Поиск по сессиям (имя и папка). */
  query = ""
  /** Строка дерева в режиме переименования. */
  renaming: string | null = null
  /** Проект Hermes в режиме переименования (`TreeProject.key`). */
  renamingProject: string | null = null
  /** Форма новой сессии создаётся заново (папка из «+» у группы). */
  newFormKey = 0
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private badgeKey = ""
  private stop: (() => void)[] = []
  private listeners = new Set<() => void>()
  /**
   * Сессии, открытые прочитанными, когда прежний экземпляр плагина выгружался или окно
   * закрывалось (`quietOnClose`): ключ и время сессии в тот момент. Процесс агента при выходе
   * трогает файл сессии (Claude CLI дописывает служебную строку), и время сессии растёт без ответа.
   */
  private closedQuiet: Record<string, number>
  /** Когда этот экземпляр плагина впервые подключился к агенту: рост времени до него от выхода прежнего процесса. */
  private readonly connectedAt = new Map<string, number>()
  /** `git worktree list` репозиториев плагина (`ctx.git.repos()`): полосы worktree без сессий в проектах Hermes этого компьютера. */
  private worktrees = new Map<string, RepoWorktree[]>()
  private readonly ctx: PluginContext
  private readonly driver: AcpDriver
  /** Драйвер Hermes: программа, подключения и профили (карточка Hermes на странице «Агенты»). */
  readonly hermes: HermesDriver

  constructor(ctx: PluginContext) {
    this.ctx = ctx
    // Запись прежнего экземпляра действует один раз: после сбоя без закрытия не останется старой.
    this.closedQuiet = { ...ctx.state.get<Record<string, number>>("quietOnClose", {}) }
    if (Object.keys(this.closedQuiet).length) ctx.state.set("quietOnClose", {})
    this.view = new TreeSettings(ctx.settings, () => this.changed(), ctx.state)
    this.driver = new AcpDriver(ctx, this)
    this.hermes = new HermesDriver(ctx, this)
  }

  /** Драйвер агента: подключение Hermes или агент ACP. */
  private driverOf(agent: string): AgentDriver {
    return isHermes(agent) ? this.hermes : this.driver
  }

  /** Файлы ответа сессии: читает ядро для её агента. */
  /** Файл с телефона вложением сообщения в папке `cwd` (как его передать, решает драйвер агента). */
  attachFile(agent: string, cwd: string, name: string, base64: string): Promise<Attachment> {
    return this.driverOf(agent).attachFile(agent, cwd, name, base64)
  }

  filesOf(key: string): AgentFiles {
    const agent = this.agentOf(key) ?? ""
    return this.driverOf(agent).files(agent)
  }

  /** Поле ввода сессии (один объект на агента: он в зависимостях эффектов поля). */
  composerHostOf(key: string): ComposerHost {
    const agent = this.agentOf(key) ?? this.active?.id ?? ""
    let host = this.composerHosts.get(agent)
    if (!host) {
      host = { complete: (k, token) => this.complete(k, token), ...this.driverOf(agent).picker(agent) }
      this.composerHosts.set(agent, host)
    }
    return host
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
  private session(key: string): AgentSession | null {
    const k = splitKey(key)
    if (!k) return null
    return this.conns.get(k.agent)?.sessions.find((s) => s.sessionId === k.sid) ?? null
  }

  /** Последняя активность сессии (секунды Unix) или `null`. */
  lastActiveOf(key: string): number | null {
    const t = this.session(key)?.updatedAt
    return t ? Math.floor(t / 1000) : null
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

  /** Папка сессии на этом компьютере (для терминала); Hermes по SSH или по адресу: `null`. */
  localCwdOf(key: string): string | null {
    const agent = this.agentOf(key)
    if (!agent || (isHermes(agent) && connectionOf(agent) !== "local")) return null
    return this.cwdOf(key)
  }

  /**
   * Файлы и команды из ответа (общий `Markdown`): пути ссылками (от папки сессии), просмотр в
   * странице «Файл» ядра рядом с чатом, двоичные программой, команды оболочки в терминал. Один
   * объект на сессию (он в зависимостях компонентов ленты).
   */
  mediaHost(key: string): MediaHost {
    const terminal = this.ctx.commands.has(TERMINAL_INSERT)
    const commits = this.commitHost(key)
    const cacheKey = `${key}\0${terminal}\0${!!commits}`
    let host = this.mediaHosts.get(cacheKey)
    if (host) return host
    const t = this.ctx.i18n.t
    const resolve = async (path: string) => {
      const full = resolveSessionPath(path, this.cwdOf(key))
      if (!full) this.ctx.ui.toast(t("errors.resolvePath"), { kind: "error", description: path })
      return full
    }
    host = {
      files: this.filesOf(key),
      resolvePath: resolve,
      viewPath: (ref) =>
        void resolve(ref.path).then((path) => {
          if (path) this.viewFile(key, { path, line: ref.line, endLine: ref.endLine })
        }),
      openMedia: (path) => this.viewFile(key, { path }),
      openFile: (path) => void this.openFile(path, key),
      openFolder: this.folderOpener(key),
      toTerminal: terminal ? (command, options) => void this.toTerminal(key, command, options) : undefined,
      commits,
    }
    this.mediaHosts.set(cacheKey, host)
    return host
  }

  /**
   * Хеши коммитов ссылками на плагин Git: только когда он включён и сессия на этом компьютере
   * (у удалённого подключения репозитории на другой машине).
   */
  private commitHost(key: string): CommitHost | undefined {
    if (!this.ctx.commands.has(GIT_FIND_COMMIT) || this.filesOf(key).remote) return undefined
    return {
      find: (hash) => {
        const cwd = this.cwdOf(key)
        const id = `${cwd ?? ""}\0${hash}`
        const hit = this.commitLookups.get(id)
        if (hit && (hit.found !== null || Date.now() - hit.at < 60_000)) return hit.link
        const entry: { at: number; found?: CommitLink | null; link: Promise<CommitLink | null> } = {
          at: Date.now(),
          link: this.ctx.commands.execute<CommitLink | null>(GIT_FIND_COMMIT, cwd, hash).catch(() => null),
        }
        void entry.link.then((link) => (entry.found = link))
        this.commitLookups.set(id, entry)
        return entry.link
      },
      known: (hash) => this.commitLookups.get(`${this.cwdOf(key) ?? ""}\0${hash}`)?.found ?? null,
      show: (link, where) => void this.gitCommand(GIT_SHOW_COMMIT, link.path, link.oid, where),
    }
  }

  /** Репозиторий Git, в котором лежит папка сессии (шапка чата): рабочий каталог, имя, worktree, ветка; нет: `null`. */
  async repoOf(key: string): Promise<SessionRepo | null> {
    const cwd = this.cwdOf(key)
    if (!cwd || !this.ctx.commands.has(GIT_FIND_REPO) || this.filesOf(key).remote) return null
    return this.ctx.commands.execute<SessionRepo | null>(GIT_FIND_REPO, cwd).catch(() => null)
  }

  showRepo(path: string, where: { space: boolean }) {
    void this.gitCommand(GIT_SHOW_REPO, path, where)
  }

  private async gitCommand(id: string, ...args: unknown[]) {
    try {
      await this.ctx.commands.execute(id, ...args)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.git"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
  }

  /** Файл из папки сессии программой по умолчанию (ядро: только внутри папок сессий, не исполняемые). */
  /**
   * Показать файл сессии соседней вкладкой: страница «Файл» ядра, а у удалённого подключения Hermes
   * своя страница (файл читается с хоста). Двоичный: программой этого компьютера (с хоста: нельзя).
   */
  viewFile(key: string, ref: { path: string; line?: number; endLine?: number }) {
    const { path, line, endLine } = ref
    const remote = this.filesOf(key).remote
    if (viewKind(path) === "external") {
      if (remote) this.ctx.ui.toast(this.ctx.i18n.t("errors.remoteExternal"), { description: path })
      else void this.openFile(path, key)
    } else if (remote) {
      const tab = { page: REMOTE_FILE_PAGE, resource: remoteFileResource({ key, path, line, endLine }), title: mediaName(path), tooltip: path }
      this.ctx.tabs.open(tab, "keep", { side: true })
    } else this.ctx.pages.openFile(path, { ...(line ? { line } : {}), ...(endLine ? { endLine } : {}), side: true })
  }

  async openFile(path: string, key: string): Promise<void> {
    const agent = this.agentOf(key) ?? ""
    try {
      await this.driverOf(agent).openFile(agent, path)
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

  /** Агент умеет ветку сессии. */
  canFork(key: string): boolean {
    const c = this.connOf(key)
    return !!c && this.driverOf(c.id).canFork(c)
  }

  /**
   * Ветка: копия сессии со всей историей у агента (ACP ветвит сессию целиком, поэтому только у
   * последнего ответа). Новая сессия открывается вкладкой.
   */
  async fork(key: string): Promise<string | null> {
    const k = splitKey(key)
    const cwd = this.cwdOf(key)
    if (!k || !cwd) return null
    const c = this.conn(k.agent)
    try {
      const sid = await this.driverOf(k.agent).fork(c, k.sid, cwd)
      const next = sessionKey(k.agent, sid)
      const title = this.titleOf(key)
      c.sessions = [{ sessionId: sid, cwd, title: title || null, updatedAt: Date.now() }, ...c.sessions]
      this.changed()
      void this.refreshSessions(k.agent)
      this.openTab(next)
      return next
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.branch"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      return null
    }
  }

  /**
   * Варианты дополнения: `/команда` агента сессии, `@путь` внутри папки сессии (записи читает ядро),
   * а первыми документы markdown-library по `@имя` (агенту этого компьютера, и в форме новой сессии).
   */
  async complete(key: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }> {
    const k = key ? splitKey(key) : null
    const agent = k?.agent ?? this.active?.id ?? null
    const local = !!agent && !(isHermes(agent) && connectionOf(agent) !== "local")
    const [library, own] = await Promise.all([
      local ? libraryCompletions(this.ctx, token) : [],
      key && k ? this.driverOf(k.agent).complete(this.conn(k.agent), k.sid, this.chat(key).state, this.cwdOf(key), token) : { items: [], replaceFrom: null },
    ])
    return { items: [...library, ...own.items], replaceFrom: own.replaceFrom }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  /** Чат открытой сессии (событиям закрытой чат не заводится). */
  openChat(key: string): Chat | undefined {
    return this.chats.get(key)
  }

  /** Имя сессии сменилось у агента: вкладка. */
  retitle(key: string) {
    this.ctx.tabs.update(CHAT_PAGE, key, { title: this.titleOf(key) })
  }

  changed() {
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
    const idle = setInterval(() => this.unloadIdle(), UNLOAD_CHECK_MS)
    this.stop.push(
      this.ctx.app.onBeforeClose(() => this.rememberQuiet()),
      this.ctx.tabs.subscribe(() => this.scheduleSync()),
      this.ctx.pages.subscribe(() => this.scheduleSync()),
      () => window.removeEventListener("focus", onFocus),
      () => clearInterval(idle),
    )
    this.watchWorktrees()
  }

  /** Worktree репозиториев плагина: сейчас и при каждом изменении их списка (`git worktree add/remove`). */
  private watchWorktrees() {
    const git = this.ctx.git
    if (typeof git?.worktrees !== "function") return
    const load = async (repo: string) => {
      const list = await git.worktrees(repo).catch(() => null)
      if (list) this.worktrees.set(repo, list.filter((w) => !w.bare && !w.prunable && w.exists).map((w) => ({ path: w.path, branch: w.branch, main: w.main })))
      else this.worktrees.delete(repo)
      this.changed()
    }
    void git.repos().then(
      (repos) => repos.forEach((r) => void load(r.path)),
      () => {},
    )
    this.stop.push(
      git.onChange((c) => {
        if (c.what.includes("worktrees")) void load(c.repo)
      }),
    )
  }

  /** Отметки прочтения и отметка пространства: после пачки изменений, не на каждое событие хода. */
  private scheduleSync() {
    if (this.syncTimer) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      this.syncMarks()
      this.syncBadge()
      this.syncBusy()
      this.syncNotify()
    }, 100)
  }

  /** Сессии с ходом и открытые вопросы при прошлой сверке (уведомления о конце хода и вопросах). */
  private wasRunning = new Set<string>()
  private asked = new Set<string>()

  /** Сообщить о конце хода и новом вопросе агента в сессии не на экране (как у hermes). */
  private syncNotify() {
    const running = new Set<string>()
    const asked = new Set<string>()
    for (const [key, chat] of this.chats) {
      if (chat.state.running || chat.queue.length) running.add(key)
      for (const q of [...chat.permissions.map((p) => p.requestId), ...chat.forms.map((f) => f.requestId), ...chat.state.questions.map((q) => q.key)]) asked.add(`${key}\0${q}`)
    }
    for (const key of this.wasRunning) if (!running.has(key) && this.chats.has(key)) this.notifyDone(key)
    for (const q of asked) if (!this.asked.has(q)) this.notifyQuestion(q.slice(0, q.indexOf("\0")))
    this.wasRunning = running
    this.asked = asked
  }

  /** Всплывашка в окне в фокусе, иначе уведомление рабочего стола; сессия перед глазами: молча. */
  private notify(key: string, title: string, body: string, kind: "success" | "error" | "info") {
    if (!this.ctx.settings.get("notify", true) || this.seen(key)) return
    const t = this.ctx.i18n.t
    const open = () => this.openTab(key)
    if (this.ctx.app.isFocused()) this.ctx.ui.toast(title, { kind, description: body, action: { label: t("notify.open"), onSelect: open } })
    else void this.ctx.ui.desktopNotify({ title, body, actionLabel: t("notify.open") }).then((clicked) => clicked && open())
  }

  private notifyDone(key: string) {
    const items = this.chats.get(key)?.state.items ?? []
    const last = [...items].reverse().find((i) => i.kind === "assistant")
    const t = this.ctx.i18n.t
    const outcome = last?.kind === "assistant" ? last.outcome : undefined
    const failed = outcome === "failed" || !!(last?.kind === "assistant" && last.error)
    const body = last?.kind === "assistant" && last.text.trim() ? oneLine(last.text) : outcome ? t(`outcome.${outcome}`, { defaultValue: outcome }) : ""
    this.notify(key, t(failed ? "notify.failed" : "notify.done", { title: this.titleOf(key) }), body, failed ? "error" : "success")
  }

  private notifyQuestion(key: string) {
    const chat = this.chats.get(key)
    const q = chat?.state.questions.at(-1)
    const p = chat?.permissions.at(-1)
    const body = q ? q.command || q.questions[0]?.question || q.description : (p?.title ?? chat?.forms.at(-1)?.message ?? "")
    this.notify(key, this.ctx.i18n.t("notify.question", { title: this.titleOf(key) }), oneLine(body ?? ""), "info")
  }

  /** Вкладки сессий с ходом у драйверов со своей очередью (Hermes): по состоянию чата из событий. */
  private syncBusy() {
    const busy = new Set([...this.chats].filter(([key, c]) => c.state.running && this.driverOf(this.agentOf(key) ?? "").ownQueue).map(([key]) => key))
    for (const key of busy) if (!this.busyTabs.has(key)) this.setBusy(key, true)
    for (const key of this.busyTabs) if (!busy.has(key)) this.setBusy(key, false)
    this.busyTabs = busy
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
    const sources = this.view.hiddenSources()
    // Архив виден своей группой, только если он показан («Вид»); сессия вкладки видна всегда.
    const archive = this.view.showArchive()
    return this.agents.flatMap((a) => {
      const rows = treeRows(a.id, this.conns.get(a.id)?.sessions ?? [], this.meta)
      const parent = this.sessionHooks.parent
      if (parent) for (const r of rows) if (!r.parent) r.parent = parent(r.id) ?? undefined
      // В архиве ветка не держится за родителя: группа «Архив» плоская.
      for (const r of rows) if (r.archived) delete r.parent
      return rows.filter((r) => r.id === active || (!hidden.includes(a.id) && !(r.source && sources.includes(r.source)) && (!r.archived || archive)))
    })
  }

  /** Сессий в архиве плагина (для «Вида»). */
  archivedCount(): number {
    return Object.values(this.meta).filter((m) => m.archived).length
  }

  /** Внешние источники сессий всех агентов (и скрытые): «Вид» → «Источники». */
  knownSources(): string[] {
    const all = new Set<string>()
    for (const c of this.conns.values()) for (const s of c.sessions) if (s.source) all.add(s.source)
    return [...all].sort()
  }

  /**
   * Группы дерева: проекты Hermes этого компьютера (их папки собирают сессии любого агента),
   * источники и полосы worktree по настройкам «Вида».
   */
  treeGrouping(): TreeGrouping {
    const projects = new Map<string, TreeProject>()
    const repos = [...this.worktrees.values()]
    for (const a of this.agents)
      if (isHermes(a.id))
        for (const p of this.conns.get(a.id)?.projects ?? []) {
          // Папки удалённого Hermes на этом компьютере не проверить: полосы только от Hermes.
          const local = a.id === hermesAgent("local") && repos.length
          projects.set(p.key, local ? { ...p, lanes: withWorktreeLanes(p.lanes, [p.path, ...p.folders], repos) } : p)
        }
    return { projects: [...projects.values()], splitSources: this.view.splitSources(), byLane: this.view.byLane() }
  }

  /**
   * Фоновая работа сессий по ключам (`<агент>/<id>`) для стека над полем ввода и панели: у Hermes
   * субагенты и процессы, у ACP сведений нет. Один объект на всё время (он в зависимостях опроса).
   */
  readonly workSource: WorkSource = {
    workOf: (key) => {
      const k = splitKey(key)
      return k && isHermes(k.agent) ? this.hermes.live(k.agent).workOf(k.sid) : EMPTY_WORK
    },
    hasLiveWork: (key) => {
      const k = splitKey(key)
      return !!k && isHermes(k.agent) && this.hermes.live(k.agent).hasLiveWork(k.sid)
    },
    refreshWork: async (key) => {
      const k = splitKey(key)
      if (k && isHermes(k.agent)) await this.hermes.live(k.agent).refreshWork(k.sid)
    },
  }

  /** Счётчики `/status` сессии Hermes (`session.stats`); у ACP: `null`. */
  statsOf(key: string): SessionStats | null {
    const k = splitKey(key)
    return k && isHermes(k.agent) ? this.hermes.live(k.agent).statsOf(k.sid) : null
  }

  /** Сессия Hermes (у неё счётчики, фоновая работа, файлы агента). */
  isHermesSession(key: string): boolean {
    return isHermes(splitKey(key)?.agent)
  }

  statsAvailable(key: string): boolean {
    const k = splitKey(key)
    return !!k && isHermes(k.agent) && this.hermes.live(k.agent).statsAvailable
  }

  async refreshStats(key: string) {
    const k = splitKey(key)
    if (k && isHermes(k.agent)) await this.hermes.live(k.agent).refreshStats(k.sid)
  }

  /** Файлы агента (`MEDIA:` в ответах загруженной истории), свежие сверху. */
  agentFilesOf(key: string): AgentFile[] {
    const chat = this.chats.get(key)
    return chat ? agentFiles(chat.state.items) : []
  }

  /** «Показать в чате» из правой панели: лента сессии прокручивает к сообщению. */
  revealRequest: { key: string; itemId: string; rev: number } | null = null

  revealItem(key: string, itemId: string) {
    this.revealRequest = { key, itemId, rev: ++this.uiRev }
    this.changed()
  }

  doneReveal(rev: number) {
    if (this.revealRequest?.rev === rev) this.revealRequest = null
  }

  /** Агент Hermes, чей проект `key` (проекты хранит Hermes). */
  projectAgent(key: string): string | null {
    for (const a of this.agents) if (isHermes(a.id) && this.conns.get(a.id)?.projects.some((p) => p.key === key)) return a.id
    return null
  }

  /** Проект по ключу. */
  project(key: string): TreeProject | null {
    for (const c of this.conns.values()) for (const p of c.projects) if (p.key === key) return p
    return null
  }

  /** Подключённый Hermes, у которого создаётся новый проект (пока только этот компьютер). */
  get projectHost(): string | null {
    return this.agents.find((a) => isHermes(a.id) && this.conns.get(a.id)?.connected)?.id ?? null
  }

  /** «Новый проект из папки»: создаёт Hermes, группа раскрыта, имя сразу в правке. */
  async createProject() {
    const agent = this.projectHost
    if (!agent) return
    const created = await this.hermes.projects(agent).create()
    if (!created) return
    if (this.view.collapsed().includes(`project:${created.id}`)) this.view.toggle(`project:${created.id}`)
    this.startRenameProject(created.id)
  }

  /** Проект Hermes для известной папки (настройки проекта доски «Задачи»): без диалога выбора. */
  async createProjectAt(path: string) {
    const agent = this.projectHost
    if (agent) await this.hermes.projects(agent).create(path)
  }

  startRenameProject(key: string | null) {
    this.renamingProject = key
    this.changed()
  }

  async renameProject(key: string, name: string) {
    this.renamingProject = null
    this.changed()
    const agent = this.projectAgent(key)
    const p = this.project(key)?.hermes
    if (agent && p) await this.hermes.projects(agent).rename(p, name)
  }

  /** Правка проекта `key` у его Hermes; `null`: проект неизвестен. */
  hermesProjects(key: string) {
    const agent = this.projectAgent(key)
    return agent ? this.hermes.projects(agent) : null
  }

  /** Проекты, в которые можно перенести сессию Hermes `key`: того же Hermes, с основной папкой, не скрытые. */
  projectsFor(key: string): { id: string; name: string; cwd: string }[] {
    const agent = this.agentOf(key)
    if (!agent || !isHermes(agent)) return []
    const hidden = this.view.hiddenProjects()
    return (this.conns.get(agent)?.projects ?? []).flatMap((p) => (p.hermes?.primaryPath && !hidden.includes(p.key) ? [{ id: p.key, name: p.name, cwd: p.hermes.primaryPath }] : []))
  }

  /** Перенести сессию Hermes в другую папку своего проекта: основной каталог или worktree (полоса дерева). */
  async moveToFolder(key: string, cwd: string) {
    const c = this.connOf(key)
    const sid = splitKey(key)?.sid
    if (c && sid && isHermes(c.id)) await this.hermes.moveToProject(c, sid, cwd)
  }

  /** Перенести сессию Hermes в проект (её папка: основная папка проекта). */
  async moveToProject(key: string, projectKey: string) {
    const c = this.connOf(key)
    const sid = splitKey(key)?.sid
    const target = this.projectsFor(key).find((p) => p.id === projectKey)
    if (c && sid && target) await this.hermes.moveToProject(c, sid, target.cwd)
  }

  private get meta(): SessionMetaMap {
    return this.ctx.settings.get<SessionMetaMap>("sessionMeta", {})
  }

  /** Своё имя и закрепление сессий (зеркало для телефона). */
  get sessionMeta(): SessionMetaMap {
    return this.meta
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
    return this.ctx.state.get<ReadMarks>("readMarks", {})
  }

  private lastActive(key: string): number {
    return this.session(key)?.updatedAt ?? 0
  }

  /** Состояние строки: ждёт ответа (разрешение или форма агента), ход идёт, новый ответ. */
  statusOf(key: string): SessionStatus {
    const chat = this.chats.get(key)
    return sessionStatus({
      waiting: !!(chat?.permissions.length || chat?.forms.length || chat?.state.questions.length || (chat && lostTurns(chat.state).length)),
      running: !!chat?.state.running || (!chat && !!this.session(key)?.running),
      background: this.background(key),
      unread: isUnread(this.marks, key, this.lastActive(key)),
    })
  }

  /** Настройки формы новой сессии агента (модель, рассуждения); нет: строки в форме нет. */
  formConfig(agent: string | null): AcpConfigOption[] | null {
    return agent ? (this.driverOf(agent).formConfig?.(agent) ?? null) : null
  }

  /** Пробы списка моделей по агенту: идущая (промис) и ошибка последней. */
  private readonly probes = new Map<string, Promise<void>>()
  private readonly probeErrors = new Map<string, string>()

  /**
   * Модели и уровни рассуждения агента без своей сессии (роли очереди, выбор модели до создания
   * сессии): форма новой сессии (Hermes), любая открытая сессия агента, иначе запомненные пробой
   * (`probeConfig`, хранятся в `ctx.state` до следующей пробы). `currentValue`: значение агента по
   * умолчанию, если оно известно из пробы. Неизвестно: `null`.
   */
  configCatalog(agent: string | null): AcpConfigOption[] | null {
    if (!agent) return null
    const form = this.formConfig(agent)
    if (form?.length) return form
    const kept = this.ctx.state.get<Record<string, AcpConfigOption[]>>(CONFIG_CATALOG, {})[agent] ?? null
    for (const [key, chat] of this.chats) {
      if (this.agentOf(key) !== agent) continue
      const opts = catalogOptions(chat.state.configOptions, kept)
      if (opts.length) {
        if (JSON.stringify(opts) !== JSON.stringify(kept)) this.keepCatalog(agent, opts)
        return opts
      }
    }
    return kept
  }

  /** Проба идёт: список моделей агента ещё не известен, но скоро будет. */
  probingConfig(agent: string): boolean {
    return this.probes.has(agent)
  }

  /** Ошибка последней пробы (агент не запустился, нет папки); удачная проба её снимает. */
  probeError(agent: string): string | null {
    return this.probeErrors.get(agent) ?? null
  }

  private keepCatalog(agent: string, opts: AcpConfigOption[]) {
    this.ctx.state.set(CONFIG_CATALOG, { ...this.ctx.state.get<Record<string, AcpConfigOption[]>>(CONFIG_CATALOG, {}), [agent]: opts })
  }

  /**
   * Узнать модели агента ACP без хода: сессия во временно взятой папке (папка последней сессии
   * агента, иначе первая из `folders`), настройки из ответа `session/new`, затем сессия
   * закрывается и удаляется у агента (pi иначе показал бы её в списке пустой). Токены не тратятся.
   * Hermes: модели в форме, проба не нужна.
   */
  probeConfig(agent: string, folders: string[] = []): Promise<void> {
    if (isHermes(agent)) return Promise.resolve()
    let p = this.probes.get(agent)
    if (!p) {
      p = this.runProbe(agent, folders).finally(() => {
        this.probes.delete(agent)
        this.changed()
      })
      this.probes.set(agent, p)
      this.changed()
    }
    return p
  }

  private async runProbe(agent: string, folders: string[]) {
    const t = this.ctx.i18n.t
    const c = this.conn(agent)
    if (!c.connected) await this.connect(agent)
    // Запуск уже шёл (страница «Агенты», другой вызов): дождаться его конца, а не считать агента не запущенным.
    for (let i = 0; i < 600 && c.connecting; i++) await new Promise((r) => setTimeout(r, 200))
    if (!c.connected) {
      this.probeErrors.set(agent, c.connectError ?? t("errors.notConnected"))
      return
    }
    const cwd = [...c.sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).find((s) => s.cwd)?.cwd ?? folders[0]
    if (!cwd) {
      this.probeErrors.set(agent, t("models.noFolder"))
      return
    }
    let sid: string | null = null
    try {
      const r = await this.driver.create(c, cwd)
      sid = r.sessionId
      const opts = catalogOptions(r.state.configOptions, null)
      if (!opts.length) throw new Error(t("models.none"))
      this.keepCatalog(agent, opts)
      this.probeErrors.delete(agent)
    } catch (e) {
      this.probeErrors.set(agent, e instanceof Error ? e.message : String(e))
    } finally {
      if (sid) {
        if (this.driver.canClose(c)) await this.driver.closeSession(c, sid).catch(() => {})
        await this.driver.deleteSession(c, sid).catch(() => {})
        void this.refreshSessions(agent, true)
      }
    }
  }

  /** Выбрать папку для агента: у удалённого подключения Hermes папки хоста, иначе системный диалог. */
  pickFolder(agent: string | null, title: string): Promise<string | null> {
    if (agent && isHermes(agent)) return this.hermes.pickFolder(agent, title)
    return this.ctx.agents.pickFolder({ title })
  }

  /**
   * Открыть папку в файловом менеджере: у Hermes этого компьютера как у плагина hermes, у агентов
   * ACP ядром (только внутри папок сессий); удалённый агент: нет.
   */
  folderOpener(key: string): ((path: string) => void) | undefined {
    const agent = this.agentOf(key)
    if (!agent) return undefined
    if (!isHermes(agent)) {
      if (this.filesOf(key).remote) return undefined
      return (path) => void this.ctx.agents.openFolder(path).catch((e: unknown) => this.toastError(e))
    }
    const ops = this.hermes.projects(agent)
    return ops.canOpenFolder ? (path) => void ops.openFolder(path) : undefined
  }

  /** У сессии Hermes после хода работают субагенты или фоновые процессы (`subagent.roster`). */
  private background(key: string): boolean {
    const k = splitKey(key)
    return !!k && isHermes(k.agent) && this.hermes.live(k.agent).hasLiveWork(k.sid)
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
    const next = nextMarks(this.marks, all, (id) => this.seen(id) || this.untouched(id) || this.unloaded.has(id) || this.quietSinceClose(id))
    if (!next) return
    this.ctx.state.set("readMarks", next)
    this.revision++
    this.listeners.forEach((fn) => fn())
  }

  /**
   * Время сессии выросло от нашего же подъёма (`open`), а не от ответа: Claude CLI при `--resume`
   * дописывает в файл сессии служебные строки, и время файла становится временем подъёма. Такая
   * сессия остаётся прочитанной, если время не позже конца подъёма и в ленте с тех пор ничего не
   * прибавилось. Время позже (сессию продолжили в терминале), новый ход или уведомление агента:
   * снова новое.
   */
  private untouched(key: string): boolean {
    const q = this.quiet.get(key)
    if (!q) return false
    const chat = this.chats.get(key)
    if (chat && !chat.state.running && lastItemId(chat) === q.last && this.lastActive(key) <= q.until) return true
    this.quiet.delete(key)
    return false
  }

  /**
   * Сессия была открыта прочитанной, когда прежний экземпляр плагина закрылся, и её время выросло
   * до того, как этот экземпляр подключился к агенту: это выход прежнего процесса агента, а не
   * ответ. Цена: продолжение сессии в терминале, пока nakama закрыта, тоже не станет «новым».
   */
  private quietSinceClose(key: string): boolean {
    const at = this.closedQuiet[key]
    if (at === undefined) return false
    const k = splitKey(key)
    // Подключение уже есть, а `connect` ещё не дописал время (сессию открыли изнутри `start`): сейчас.
    const since = k ? (this.connectedAt.get(k.agent) ?? (this.conns.get(k.agent)?.connected ? Date.now() : undefined)) : undefined
    if (since === undefined) return false
    if (this.lastActive(key) <= since) return true
    delete this.closedQuiet[key]
    return false
  }

  /** Запомнить открытые прочитанные сессии агентов ACP перед выгрузкой плагина или закрытием окна (`quietSinceClose`). */
  private rememberQuiet() {
    const out: Record<string, number> = {}
    for (const [key, chat] of this.chats) {
      const k = splitKey(key)
      // И ещё поднимаемые (`loading`): процесс агента уже открыл сессию и тронет её при выходе.
      if (!k || isHermes(k.agent) || !(chat.loaded || chat.loading) || chat.state.running) continue
      const at = this.lastActive(key)
      if (!isUnread(this.marks, key, at)) out[key] = at
    }
    // Выгруженные: время файла могло вырасти от выхода процесса сессии уже после чтения списка.
    for (const key of this.unloaded) out[key] = this.lastActive(key)
    this.ctx.state.set("quietOnClose", out)
  }

  /** «Отметить прочитанной» / «непрочитанной» из меню строки. */
  setUnread(key: string, unread: boolean) {
    const at = this.lastActive(key)
    this.unloaded.delete(key)
    this.ctx.state.set("readMarks", { ...this.marks, [key]: unread ? at - 1 : at })
    this.changed()
  }

  /** Отметка пространства «Агенты»: сессии в работе (и с фоновой работой Hermes) и ждущие ответа у всех агентов. */
  private syncBadge() {
    const keys = new Set(this.chats.keys())
    for (const c of this.conns.values()) {
      for (const s of c.sessions) if (s.running) keys.add(sessionKey(c.id, s.sessionId))
      if (isHermes(c.id)) for (const sid of this.hermes.live(c.id).roster.keys()) keys.add(sessionKey(c.id, sid))
    }
    const c = countWork([...keys].map((id) => this.statusOf(id)))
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

  /** Закрепить: у агента, если он хранит закрепление (Hermes), иначе в настройках плагина. */
  setPinned(key: string, pinned: boolean) {
    const k = splitKey(key)
    if (k && this.driverOf(k.agent).sessionOps(k.agent).pin) return void this.agentPin(k.agent, k.sid, pinned)
    this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { pinned }))
    this.changed()
  }

  /**
   * Правки строк, которые агент ещё не подтвердил списком: список, запрошенный до записи,
   * иначе вернул бы старое значение и строка мигнула бы назад. Снимается, когда список совпал.
   */
  private pendingRows = new Map<string, { patch: Partial<AgentSession>; until: number }>()

  private holdRow(agent: string, sid: string, patch: Partial<AgentSession>) {
    const key = sessionKey(agent, sid)
    const prev = this.pendingRows.get(key)?.patch
    this.pendingRows.set(key, { patch: { ...prev, ...patch }, until: Date.now() + 15000 })
    const c = this.conn(agent)
    c.sessions = c.sessions.map((s) => (s.sessionId === sid ? { ...s, ...patch } : s))
  }

  private withPending(agent: string, list: AgentSession[]): AgentSession[] {
    if (!this.pendingRows.size) return list
    const now = Date.now()
    return list.map((s) => {
      const key = sessionKey(agent, s.sessionId)
      const p = this.pendingRows.get(key)
      if (!p) return s
      const same = Object.entries(p.patch).every(([k, v]) => !!s[k as keyof AgentSession] === !!v && (typeof v !== "string" || s[k as keyof AgentSession] === v))
      if (same || p.until < now) {
        this.pendingRows.delete(key)
        return s
      }
      return { ...s, ...p.patch }
    })
  }

  private async agentPin(agent: string, sid: string, pinned: boolean) {
    const c = this.conn(agent)
    const before = c.sessions
    this.holdRow(agent, sid, { pinned })
    this.changed()
    try {
      await this.driverOf(agent).pinSession(c, sid, pinned)
    } catch (e) {
      this.pendingRows.delete(sessionKey(agent, sid))
      c.sessions = before
      this.ctx.ui.toast(this.ctx.i18n.t("errors.pin"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      this.changed()
    }
  }

  /**
   * В архив: у агента со своим архивом (Hermes) там, строка уходит из списка; у остальных метка в
   * настройках плагина, строка уходит в группу «Архив» (видна, если архив показан). Вкладка
   * закрывается. `quiet`: ошибка не показывается, ответ `false` (массовое действие очереди).
   */
  async archive(key: string, quiet = false): Promise<boolean> {
    const k = splitKey(key)
    if (!k) return false
    try {
      if (this.driverOf(k.agent).sessionOps(k.agent).archive) {
        const c = this.conn(k.agent)
        await this.driverOf(k.agent).archiveSession(c, k.sid)
        c.sessions = c.sessions.filter((s) => s.sessionId !== k.sid)
      } else {
        this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { archived: true }))
      }
      this.chats.delete(key)
      this.ctx.tabs.close(CHAT_PAGE, key)
      this.changed()
      return true
    } catch (e) {
      if (!quiet) this.ctx.ui.toast(this.ctx.i18n.t("errors.archive"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
      return false
    }
  }

  /** Вернуть из архива плагина. */
  unarchive(key: string) {
    this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { archived: false }))
    this.changed()
  }

  isArchived(key: string): boolean {
    return !!this.meta[key]?.archived
  }

  canArchive(key: string): boolean {
    return !!splitKey(key) && !this.isArchived(key)
  }

  startRename(key: string) {
    this.renaming = key
    this.changed()
  }

  /** Своё имя сессии (пустое: снова имя от агента); `null`: отмена. Агент хранит имена сам (Hermes): у него. */
  rename(key: string, title: string | null) {
    this.renaming = null
    const k = splitKey(key)
    if (title != null && k && this.driverOf(k.agent).sessionOps(k.agent).rename) {
      this.changed()
      if (title.trim() && title.trim() !== this.titleOf(key)) void this.agentRename(k.agent, k.sid, key, title.trim())
      return
    }
    if (title != null) {
      this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { title: title.trim() }))
      this.ctx.tabs.update(CHAT_PAGE, key, { title: this.titleOf(key) })
    }
    this.changed()
  }

  /** Просьба команды к окну чата (`/undo` кладёт текст в поле, `/model` открывает окно выбора). */
  uiRequest: { key: string; kind: "prefill" | "model"; text: string; rev: number } | null = null
  private uiRev = 0

  requestUi(key: string, kind: "prefill" | "model", text = "") {
    this.uiRequest = { key, kind, text, rev: ++this.uiRev }
    this.changed()
  }

  /** Окно выполнило просьбу. */
  doneRequest(rev: number) {
    if (this.uiRequest?.rev === rev) this.uiRequest = null
  }

  private async agentRename(agent: string, sid: string, key: string, title: string) {
    const c = this.conn(agent)
    const before = c.sessions
    // Новое имя сразу в строке: Hermes отвечает не мгновенно.
    this.holdRow(agent, sid, { title })
    this.changed()
    try {
      await this.driverOf(agent).renameSession(c, sid, title)
      const chat = this.chats.get(key)
      if (chat) chat.state = { ...chat.state, title }
      this.ctx.tabs.update(CHAT_PAGE, key, { title })
    } catch (e) {
      this.pendingRows.delete(key)
      c.sessions = before
      this.ctx.ui.toast(this.ctx.i18n.t("errors.rename"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
    this.changed()
  }

  /** «+» у группы: форма новой сессии с этой папкой (агент: по умолчанию; `agent`: выбрать в форме). */
  newIn(cwd: string, agent?: string, text?: string) {
    if (agent) this.use(agent)
    // Текст в поле формы (задача расписания с агентом): форма читает черновик при создании.
    if (text !== undefined) this.ctx.state.set("drafts", { ...this.ctx.state.get<Record<string, string>>("drafts", {}), [NEW_RESOURCE]: text })
    this.ctx.state.set("lastCwd", cwd)
    this.newFormKey++
    this.openNewForm()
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
      const [acp, hermes] = await Promise.all([this.ctx.agents.list(), this.hermes.agents()])
      this.agents = [...acp, ...hermes]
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
      await this.driverOf(agent).start(c)
      if (!this.connectedAt.has(agent)) this.connectedAt.set(agent, Date.now())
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
    await this.driverOf(agent).stop(agent)
    this.forget(agent)
    await this.connect(agent)
  }

  /**
   * Разрешить подключение Hermes: ядро спрашивает одобрение программы или подключения (и пароль
   * «адреса»), затем подключение становится агентом и подключается.
   */
  async allowHermes(connection: string): Promise<void> {
    const agent = hermesAgent(connection)
    try {
      await this.ctx.hermes.connect({ connection, profile: this.hermes.profileOf(agent) })
    } catch (e) {
      // Отказ в диалоге ядра: выбор пользователя, не ошибка.
      if (errorCode(e) !== "declined") this.toastError(e)
      await this.loadAgents()
      return
    }
    await this.loadAgents()
    if (this.info(agent)) await this.reconnect(agent)
  }

  /** Подключить заново подключение Hermes; ещё не агент (не одобрено): разрешить. */
  async connectHermes(connection: string): Promise<void> {
    const agent = hermesAgent(connection)
    if (this.info(agent)) await this.reconnect(agent)
    else await this.allowHermes(connection)
  }

  /** Программа Hermes этого компьютера (пусто: по умолчанию); новая потребует одобрения. */
  async setHermesProgram(program: string): Promise<void> {
    try {
      await this.ctx.hermes.setProgram(program)
    } catch (e) {
      this.toastError(e)
    }
    await this.loadAgents()
    if (this.info(hermesAgent("local"))) await this.reconnect(hermesAgent("local"))
  }

  /** Профиль подключения Hermes: вкладки сессий прежнего профиля закрываются, агент подключается заново. */
  async setHermesProfile(agent: string, profile: string | null): Promise<void> {
    if (profile === this.hermes.profileOf(agent)) return
    for (const key of this.ctx.tabs.list(CHAT_PAGE)) if (this.agentOf(key) === agent) this.ctx.tabs.close(CHAT_PAGE, key)
    await this.hermes.setProfile(agent, profile)
    this.forget(agent)
    await this.connect(agent)
  }

  /**
   * Процесс агента завершился сам или его закрыли в обход хранилища (переустановка командной
   * строкой хоста): лента остаётся на экране, но сессия считается незагруженной, и `open` после
   * запуска агента поднимает её в новом процессе. Запросы разрешений прежнего процесса недействительны.
   */
  lost(agent: string) {
    for (const [key, chat] of this.chats) {
      if (this.agentOf(key) !== agent || chat.loading) continue
      chat.loaded = false
      chat.permissions = []
      chat.forms = []
    }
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


  /** Ответ на форму агента: значения полей (`accept`), «Отклонить» (`decline`) или отмена. */
  async answerForm(key: string, requestId: string, answer: Record<string, string | boolean> | "decline" | "cancel"): Promise<boolean> {
    const chat = this.chats.get(key)
    const form = chat?.forms.find((f) => f.requestId === requestId)
    const c = this.connOf(key)
    if (!chat || !form || !c) return false
    if (!(await this.driverOf(c.id).answerForm(c, form, answer))) return false
    chat.forms = chat.forms.filter((f) => f.requestId !== requestId)
    this.changed()
    return true
  }

  /**
   * Способы входа агента в терминале (`terminal` из `initialize`: у pi один, у Claude Code подписка
   * и консоль Anthropic); пусто: нет способа или нет плагина «Терминал».
   */
  loginMethods(agent: string): { id: string; name: string; command: string }[] {
    return this.driverOf(agent).loginMethods(agent)
  }

  /** Вход: команда агента во встроенном терминале (`method`: id способа, иначе первый); затем «Перезапустить агента». */
  login(agent: string, method?: string): Promise<void> {
    return this.driverOf(agent).login(agent, method)
  }

  /** Ответ на вопрос о разрешении: вариант агента или отмена (`null`). */
  async answerPermission(key: string, requestId: string, optionId: string | null) {
    const chat = this.chats.get(key)
    const c = this.connOf(key)
    if (!chat || !c) return
    chat.permissions = chat.permissions.filter((p) => p.requestId !== requestId)
    this.changed()
    await this.driverOf(c.id).answerPermission(c, requestId, optionId)
  }

  /** Ходы сессии, потерянные при перезапуске агента: пока они есть, очередь стоит (карточка в ленте). */
  lostOf(key: string): PendingInput[] {
    const chat = this.chats.get(key)
    return chat ? lostTurns(chat.state) : []
  }

  /** «Отбросить ход и продолжить»: агент снимает потерянный ход, очередь идёт дальше. */
  async discardLost(key: string) {
    const k = splitKey(key)
    const chat = this.chats.get(key)
    const driver = k && this.driverOf(k.agent)
    if (!k || !chat || !driver?.discardLost) return
    try {
      await driver.discardLost(this.conn(k.agent), k.sid, chat)
    } catch (e) {
      this.toastError(e)
    }
    this.changed()
  }

  /** «Проверить снова»: задача потерянного хода, возможно, ещё идёт; паузу снимет сам агент. */
  async recheckLost(key: string): Promise<"alive" | "dead" | "unverified"> {
    const k = splitKey(key)
    const chat = this.chats.get(key)
    const driver = k && this.driverOf(k.agent)
    if (!k || !chat || !driver?.recheckLost) return "unverified"
    try {
      return await driver.recheckLost(this.conn(k.agent), k.sid, chat)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("lost.recheckFailed", { reason: e instanceof Error ? e.message : String(e) }), { kind: "error" })
      return "unverified"
    }
  }

  /** Сообщение из очереди агента (`ownQueue`): агент убирает его, пузырь уходит. */
  async cancelQueued(key: string, item: UserItem) {
    const k = splitKey(key)
    if (!k) return
    try {
      await this.driverOf(k.agent).cancelQueued(this.conn(k.agent), k.sid, item)
      const chat = this.chats.get(key)
      if (chat) chat.state = { ...chat.state, items: chat.state.items.filter((it) => it.id !== item.id) }
      this.changed()
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Более ранние сообщения сессии («Показать ранние» в начале ленты). */
  async loadOlder(key: string): Promise<void> {
    const k = splitKey(key)
    const chat = this.chats.get(key)
    if (!k || !chat?.olderCursor || chat.loadingOlder) return
    chat.loadingOlder = true
    this.changed()
    try {
      await this.driverOf(k.agent).loadOlder(this.conn(k.agent), k.sid, chat)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("errors.history"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
    chat.loadingOlder = false
    this.changed()
  }

  /** Агент сессии умеет откат к сообщению и ветку от ответа (Hermes). */
  canRewind(key: string): boolean {
    const k = splitKey(key)
    return !!k && this.driverOf(k.agent).canRewind(k.agent)
  }

  rewindTo(key: string, itemId: string, mode: "rerun" | "edit", anchor?: ConfirmAnchor): Promise<void> {
    const k = splitKey(key)
    return k ? this.driverOf(k.agent).rewindTo(this.conn(k.agent), k.sid, itemId, mode, anchor) : Promise.resolve()
  }

  /**
   * Ветка от ответа (после подтверждения: у кнопки поповером, из меню диалогом); агент так не умеет:
   * ветка всей сессии (ACP `session/fork`).
   */
  async branchFrom(key: string, itemId: string, anchor?: ConfirmAnchor): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const t = this.ctx.i18n.t
    const ok = await this.ctx.ui.confirm({ title: t("msg.branchTitle"), description: t("msg.branchBody"), confirmLabel: t("msg.branchConfirm"), anchor })
    if (!ok) return
    if (!(await this.driverOf(k.agent).branchFrom(this.conn(k.agent), k.sid, itemId))) await this.fork(key)
  }

  /** Что сделает Enter во время хода сессии (подсказка поля). */
  busyMode(key: string): "queue" | "steer" | "interrupt" {
    const k = splitKey(key)
    return k ? this.driverOf(k.agent).busyMode(k.agent, k.sid) : "queue"
  }

  /** Ответ на вопрос агента в ленте (Hermes: разрешение команды или clarify); карточка уходит сразу. */
  async answerQuestion(key: string, q: Question, answer: { choice: string } | { answers: Record<string, string | null> | null }) {
    const k = splitKey(key)
    if (!k) return
    try {
      await this.driverOf(k.agent).answerQuestion(this.conn(k.agent), k.sid, q, answer)
    } catch (e) {
      if (e instanceof AgentError && e.code === "not_found") this.ctx.ui.toast(this.ctx.i18n.t("question.gone"), { kind: "info" })
      else this.toastError(e)
    }
    const chat = this.chats.get(key)
    if (chat) chat.state = { ...chat.state, questions: chat.state.questions.filter((x) => x.key !== q.key) }
    this.changed()
  }

  toastError(e: unknown) {
    this.ctx.ui.toast(e instanceof Error ? e.message : String(e), { kind: "error" })
  }

  /**
   * Все сессии агента (страницами по `nextCursor`). Идущее чтение не повторяется; `fresh`: после
   * правки (проект, перенос) нужен список, прочитанный после неё: ещё одно чтение следом.
   */
  refreshSessions(agent: string, fresh = false): Promise<void> {
    const c = this.conn(agent)
    if (fresh && c.sessionsReady) return c.sessionsReady.then(() => this.refreshSessions(agent))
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
      c.sessions = this.withPending(c.id, await this.driverOf(c.id).listSessions(c))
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
      chat = { state: emptyAcpChat(), loading: false, loaded: false, error: null, permissions: [], forms: [], queue: [], olderCursor: null, loadingOlder: false }
      this.chats.set(key, chat)
    }
    return chat
  }

  /** Открыть сессию: история повтором `session/load` (один раз за жизнь процесса агента). */
  /** `keep`: старая лента остаётся на экране, пока драйвер не заменит её целиком (перезагрузка Hermes). */
  async open(key: string, keep = false): Promise<void> {
    const k = splitKey(key)
    const chat = this.chat(key)
    if (!k || chat.loaded || chat.loading || this.held.has(key) || !this.conns.get(k.agent)?.connected) return
    const c = this.conn(k.agent)
    chat.loading = true
    // Папку сессии знает список агента: после перезагрузки окна он может ещё грузиться.
    if (!this.session(key)) await (c.sessionsReady ?? this.refreshSessions(k.agent))
    const session = this.session(key)
    chat.error = null
    if (!keep || !chat.state.items.length) chat.state = { ...emptyAcpChat(), title: session?.title ?? null }
    chat.held = chat.state.items
    this.changed()
    // Прочитанная до подъёма остаётся прочитанной, пока в ленте нет нового (`untouched`).
    // Прочитана и время выросло только от выхода прежнего процесса (`quietSinceClose`): тоже прочитана.
    const wasRead = !isUnread(this.marks, key, this.lastActive(key)) || this.quietSinceClose(key) || this.unloaded.has(key)
    this.unloaded.delete(key)
    try {
      if (!session) throw new AgentError("not_found", this.ctx.i18n.t("chat.gone"))
      await this.driverOf(k.agent).load(c, k.sid, session, chat)
      chat.loaded = true
      if (wasRead) {
        this.quiet.set(key, { last: lastItemId(chat), until: Date.now() })
        // Новое время сессии от подъёма поглощается, только пока этот экземпляр плагина помнит подъём:
        // перечитать список сразу, а не при следующем ходе (иначе после перезагрузки плагина или окна
        // сессия станет «новой»). У Hermes подъём время сессии не трогает.
        if (!isHermes(k.agent)) void this.refreshSessions(k.agent, true)
      }
    } catch (e) {
      chat.error = e instanceof Error ? e.message : String(e)
      this.driverOf(k.agent).checkAuth(c, e)
    } finally {
      chat.loading = false
      chat.held = undefined
      this.changed()
    }
  }

  /** Открыть заново: после ошибки загрузки («Повторить» в ленте) или по просьбе драйвера (`keep`). */
  reopen(key: string, keep = false): Promise<void> {
    const chat = this.chat(key)
    chat.loaded = false
    chat.error = null
    return this.open(key, keep)
  }

  /** Новая сессия агента в папке; ответ: ключ сессии. */
  async newSession(agent: string, cwd: string, title?: string, config?: Record<string, string>, extra?: SessionExtra): Promise<string | null> {
    const c = this.conn(agent)
    const driver = this.driverOf(agent)
    try {
      const r = await driver.create(c, cwd, title, config, extra)
      const key = sessionKey(agent, r.sessionId)
      const chat = this.chat(key)
      chat.state = r.state
      chat.loaded = true
      c.sessions = [{ sessionId: r.sessionId, cwd, title: title?.trim() || null, updatedAt: Date.now() }, ...c.sessions]
      c.needsLogin = false
      this.changed()
      return key
    } catch (e) {
      if (!driver.checkAuth(c, e)) this.toastError(e)
      return null
    }
  }

  /**
   * Сообщение: текст и вложения (блоки для агента собирает драйвер). Во время хода сообщение ждёт
   * в очереди плагина: до начала его хода у пузыря отметка «в очереди». Ответ: `false`, если
   * сообщение не ушло (нет агента, драйвер отказал: вложения не принимаются).
   */
  async send(key: string, text: string, attachments: Attachment[] = [], how?: "queue"): Promise<boolean> {
    const chat = this.chat(key)
    const c = this.connOf(key)
    if (!c) return false
    const driver = this.driverOf(c.id)
    const ready = await driver.prepare(c, text, attachments)
    if (!ready) return false
    const prompt = ready
    const item = { ...(addUserInput(chat.state, text, localId("in"), ready.files, ready.images).items.at(-1) as UserItem) }
    // Очередь у самого агента: сообщение уходит сразу, ход и очередь видны по событиям.
    if (driver.ownQueue) {
      const k = splitKey(key)
      if (k) await driver.turn(c, k.sid, chat, item, prompt, how)
      c.sessions = c.sessions.map((x) => (x.sessionId === k?.sid ? { ...x, updatedAt: Date.now() } : x))
      this.changed()
      return true
    }
    if (chat.state.running || chat.queue.length) {
      chat.queue = [...chat.queue, { item: { ...item, queued: true }, prompt }]
      this.changed()
      return true
    }
    await this.run(key, item, prompt)
    return true
  }

  /** Убрать сообщение из очереди (ещё не ушло агенту). */
  unqueue(key: string, itemId: string) {
    const chat = this.chat(key)
    chat.queue = chat.queue.filter((q) => q.item.id !== itemId)
    this.changed()
  }

  /** Ход: сообщение в ленту, `session/prompt` до конца хода, затем следующее из очереди. */
  private async run(key: string, item: UserItem, prompt: PreparedPrompt): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const c = this.conn(k.agent)
    const chat = this.chat(key)
    this.setBusy(key, true)
    await this.driverOf(k.agent).turn(c, k.sid, chat, item, prompt)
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
    await this.driverOf(k.agent).cancel(this.conn(k.agent), k.sid).catch((e) => this.toastError(e))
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
      const apply = await this.driverOf(k.agent).setConfig(this.conn(k.agent), k.sid, configId, value)
      chat.state = apply(chat.state)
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
    await this.removeNow(key).catch((e) => this.toastError(e))
  }

  /** Удалить сессию у агента без вопроса (подтверждение уже было: массовое действие очереди). */
  async removeNow(key: string): Promise<void> {
    const k = splitKey(key)
    if (!k) return
    const c = this.conn(k.agent)
    await this.driverOf(k.agent).deleteSession(c, k.sid)
    c.sessions = c.sessions.filter((s) => s.sessionId !== k.sid)
    if (this.meta[key]) this.ctx.settings.set("sessionMeta", patchMeta(this.meta, key, { pinned: false, title: "", archived: false }))
    this.chats.delete(key)
    this.ctx.tabs.close(CHAT_PAGE, key)
    this.changed()
  }

  /** Сессия занята: ход, очередь, вопрос агента или идёт загрузка; такую не выгружать. */
  private chatBusy(chat: Chat): boolean {
    return chat.loading || chat.state.running || !!(chat.queue.length || chat.permissions.length || chat.forms.length || chat.state.questions.length)
  }

  /** Сессию можно выгрузить: агент ACP держит её открытой (свой процесс у адаптера) и умеет закрывать. */
  canUnload(key: string): boolean {
    const k = splitKey(key)
    if (!k || isHermes(k.agent)) return false
    const c = this.conns.get(k.agent)
    return !!this.chats.get(key)?.loaded && !!c?.connected && this.driver.canClose(c)
  }

  /** Выгрузка недоступна, пока сессия занята (пункт меню неактивен). */
  unloadBlocked(key: string): boolean {
    const chat = this.chats.get(key)
    return !chat || this.chatBusy(chat)
  }

  /**
   * Выгрузить сессию: `session/close` завершает её процесс у адаптера, чат забывается. Вкладка
   * сессии на экране загрузит её снова (`session/load`), остальные: при открытии.
   */
  async unload(key: string): Promise<void> {
    const k = splitKey(key)
    const chat = this.chats.get(key)
    if (!k || !chat || !this.canUnload(key) || this.chatBusy(chat)) return
    const wasRead = !isUnread(this.marks, key, this.lastActive(key))
    try {
      await this.driver.closeSession(this.conn(k.agent), k.sid)
    } catch (e) {
      this.toastError(e)
      return
    }
    if (this.chats.get(key) !== chat) return
    // На экране: вкладка не поднимает сессию сама, иначе выгрузка тут же отменилась бы.
    if (this.ctx.pages.current() === CHAT_PAGE && this.ctx.tabs.shown(CHAT_PAGE).includes(key)) this.held.add(key)
    this.chats.delete(key)
    this.quiet.delete(key)
    this.lastUse.delete(key)
    if (wasRead) this.unloaded.add(key)
    this.changed()
  }

  /** Выгрузить сессии ACP без хода, которых не видно на экране, после простоя из настроек. */
  private unloadIdle() {
    const minutes = this.ctx.settings.get<number | null>(UNLOAD_AFTER_KEY, UNLOAD_AFTER_DEFAULT) ?? UNLOAD_AFTER_DEFAULT
    const onScreen = this.ctx.pages.current() === CHAT_PAGE ? this.ctx.tabs.shown(CHAT_PAGE) : []
    const open = [...this.chats]
      .filter(([key, chat]) => chat.loaded && this.canUnload(key))
      .map(([key, chat]) => ({ key, busy: this.chatBusy(chat) || onScreen.includes(key) }))
    for (const key of idleSessions(open, this.lastUse, Date.now(), minutes)) void this.unload(key)
  }

  /** Сессия выгружена из меню на экране: вместо чата заглушка с «Загрузить». */
  isHeld(key: string): boolean {
    return this.held.has(key)
  }

  /** «Загрузить» на заглушке (и щелчок по строке слева): вкладка снова загружает сессию. */
  resume(key: string) {
    if (!this.held.delete(key)) return
    this.changed()
  }

  /** Как открывать сессию щелчком: своя вкладка или текущая вкладка чата (настройка «Открывать вкладки для сессий»). */
  get openHow(): TabOpenMode {
    return this.ctx.settings.get("sessionTabs", true) ? "keep" : "replace"
  }

  /** Форма новой сессии: своя вкладка, а без вкладок для сессий: текущая вкладка чата. Всегда в левой половине. */
  openNewForm() {
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: NEW_RESOURCE, title: this.ctx.i18n.t("untitled") }, this.openHow, { group: "left" })
  }

  /**
   * Открыть сессию вкладкой; `"new"`: всегда новая вкладка (меню, средняя кнопка). Новая вкладка
   * всегда в левой половине, даже если в фокусе правая; уже открытая: переход на неё, где она есть.
   */
  openTab(key: string, how: TabOpenMode = this.openHow) {
    this.resume(key)
    this.ctx.tabs.open({ page: CHAT_PAGE, resource: key, title: this.titleOf(key), tooltip: this.tooltipOf(key) }, how, { group: "left" })
  }

  dispose() {
    this.rememberQuiet()
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.hermes.dispose()
    this.stop.splice(0).forEach((fn) => fn())
    this.ctx.spaces.setBadge(SPACE, null)
    this.listeners.clear()
  }
}
