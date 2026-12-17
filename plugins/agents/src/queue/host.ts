/**
 * Очередь задач в окне: диспетчер на каждый проект из репозиториев плагина agents
 * (`ctx.git.repos()`), роли и лимиты из настроек, пауза, действия доски и изменения попыток.
 * Страница «Задачи» (`tasks-page.tsx`) только рисует это состояние.
 */
import type { Dispose, GitFileStatus, GitRepo, GitWorktree, PluginContext, SettingField } from "@nakama/plugin-api"

import type { AgentsStore } from "../store.ts"
import { actionsFor, diffStat, planToRun, type TaskAction } from "./board.ts"
import { Dispatcher, TASKS_DIR, isoLocal } from "./dispatcher.ts"
import { gitQueueIo, parseCommand, watchQueue } from "./git-io.ts"
import { defaultRoles, mergeRoles, parseRolesMd, resolveRole, type Role, type RoleOverride } from "./roles.ts"
import { needsYou, openParents, type Limits } from "./schedule.ts"
import { accept, approve, comment, currentAttempt, finishGoal, goalSessions, planGoal, reassign, reject, retry, returnTask, sessionsNote, setReviewFixes, stop, unapprove } from "./state.ts"
import { storeAgents } from "./store-agents.ts"
import { isFlowGoal, type Lang, type NewTaskSpec, type ReviewFixes, type Task } from "./task.ts"

/** Ключи настроек очереди (поля в «Настройках»: этап 4б). */
export const QUEUE_SETTINGS = { roles: "queueRoles", total: "queueTotal", perAgent: "queuePerAgent", paused: "queuePaused", worktreeCommands: "queueWorktreeCommands" } as const
/** Выбранный на доске проект (состояние вида). */
const PROJECT_KEY = "queue.project"
/** Что показывает доска проекта: цель (id), задачи без цели или все цели полосами. */
const VIEW_KEY = "queue.view"
export type BoardView = { kind: "goal"; id: string } | { kind: "loose" } | { kind: "all" }

/** Чат, из которого делают цель («Сделать целью…» в меню сессии). */
export interface GoalSource {
  key: string
  agent: string
  title: string
  cwd: string | null
}
export const LIMITS_DEFAULT: Limits = { total: 3, perAgent: 2 }
/** Страница «Задачи» (id страницы плагина). */
export const TASKS_PAGE = "tasks"

/** Поля очереди в «Настройках» плагина (группа «Очередь задач»): лимиты мест и пауза. */
export function queueSettings(ctx: PluginContext): SettingField[] {
  const t = (key: string) => () => ctx.i18n.t(key)
  const group = t("tasks.settings.group")
  return [
    { key: QUEUE_SETTINGS.total, type: "number", label: t("tasks.settings.total"), description: t("tasks.settings.totalHint"), default: LIMITS_DEFAULT.total, min: 1, max: 20, group },
    { key: QUEUE_SETTINGS.perAgent, type: "number", label: t("tasks.settings.perAgent"), description: t("tasks.settings.perAgentHint"), default: LIMITS_DEFAULT.perAgent, min: 1, max: 20, group },
    { key: QUEUE_SETTINGS.paused, type: "toggle", label: t("tasks.settings.paused"), description: t("tasks.pauseHint"), default: false, group },
  ]
}

export interface ChangedFile {
  path: string
  status: GitFileStatus
  added: number
  removed: number
}

/** Изменения рабочей папки попытки (worktree или папка проекта). */
export interface AttemptChanges {
  dir: string
  files: ChangedFile[]
  truncated: boolean
}

const isRole = (x: unknown): x is Role => !!x && typeof x === "object" && typeof (x as Role).id === "string"

interface Project {
  repo: GitRepo
  dispatcher: Dispatcher
  overrides: RoleOverride[]
  off: Dispose
  /** Отпечаток сессий идущих попыток: проход нужен, только когда он изменился. */
  sessionsKey: string
}

/** Одобрение с незакрытыми зависимостями на момент действия (журнал: «одобрена, ждёт T4»). */
const approveIn = (d: Dispatcher) => (t: Task) => approve(t, openParents(t, new Map(d.list().map((x) => [x.id, x]))))

export class QueueHost {
  readonly available: boolean
  revision = 0
  repos: GitRepo[] = []
  loaded = false
  error: string | null = null
  /** Чат ждёт диалога «Сделать целью» (страница «Задачи» его покажет). */
  goalSource: GoalSource | null = null
  private readonly ctx: PluginContext
  private readonly store: AgentsStore
  private readonly projects = new Map<string, Project>()
  private readonly listeners = new Set<() => void>()
  private readonly stop: Dispose[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(ctx: PluginContext, store: AgentsStore) {
    this.ctx = ctx
    this.store = store
    // Старое ядро без `git.listDir`/`createFile`: страница объясняет, что нужна новая версия.
    this.available = typeof ctx.git?.listDir === "function" && typeof ctx.git?.createFile === "function"
  }

  get lang(): Lang {
    return this.ctx.i18n.language.startsWith("ru") ? "ru" : "en"
  }

  subscribe = (fn: () => void): Dispose => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed = () => {
    this.revision++
    for (const fn of [...this.listeners]) fn()
  }

  async init() {
    if (!this.available) return
    // Изменения сессий (разрешения, конец хода, падение агента): проход, если касается попыток.
    this.stop.push(this.store.subscribe(() => this.onSessions()))
    this.stop.push(this.ctx.settings.subscribe(() => this.kickAll()))
    await this.reload()
  }

  dispose() {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    for (const p of this.projects.values()) {
      p.off()
      p.dispatcher.dispose()
    }
    this.projects.clear()
    this.stop.splice(0).forEach((fn) => fn())
    this.listeners.clear()
  }

  /** Перечитать список проектов (репозитории плагина) и завести диспетчеры. */
  async reload() {
    try {
      this.repos = await this.ctx.git.repos()
      this.error = null
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
    }
    this.loaded = true
    const keep = new Set(this.repos.filter((r) => r.exists).map((r) => r.path))
    for (const [path, p] of this.projects) {
      if (keep.has(path)) continue
      p.off()
      p.dispatcher.dispose()
      this.projects.delete(path)
    }
    for (const repo of this.repos) if (repo.exists && !this.projects.has(repo.path)) this.open(repo)
    this.changed()
  }

  /** Добавить проект: системный диалог выбора репозитория (`ctx.git.addRepo`). */
  async addProject(): Promise<string | null> {
    const repo = await this.ctx.git.addRepo({ title: this.ctx.i18n.t("tasks.addProjectTitle") })
    if (!repo) return null
    await this.reload()
    this.select(repo.path)
    return repo.path
  }

  private open(repo: GitRepo) {
    const project = repo.path
    const dispatcher: Dispatcher = new Dispatcher({
      project,
      io: gitQueueIo(this.ctx, project, () => parseCommand(this.worktreeCommand(project))),
      agents: storeAgents(this.store),
      roles: () => this.roles(project),
      limits: () => this.limits(),
      lang: this.lang,
      onError: (e) => this.toastError(e),
      onChange: () => this.changed(),
    })
    const p: Project = { repo, dispatcher, overrides: [], off: () => {}, sessionsKey: "" }
    p.off = watchQueue(this.ctx, project, () => void this.refresh(project))
    this.projects.set(project, p)
    void this.refresh(project)
  }

  /** Перечитать `.nakama/roles.md` и сделать проход. */
  private async refresh(project: string) {
    const p = this.projects.get(project)
    if (!p || this.disposed) return
    try {
      const text = (await this.ctx.git.readFile(project, ".nakama/roles.md").catch(() => null))?.content ?? null
      p.overrides = text ? parseRolesMd(text) : []
    } catch {
      p.overrides = []
    }
    await p.dispatcher.tick()
  }

  private kickAll() {
    for (const p of this.projects.values()) void p.dispatcher.tick()
    this.changed()
  }

  /** Сессии изменились: проход у проектов, где поменялось что-то важное для попыток. */
  private onSessions() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.disposed) return
      const agents = storeAgents(this.store)
      for (const p of this.projects.values()) {
        const key = JSON.stringify(
          p.dispatcher
            .list()
            .filter((t) => t.status === "running" || t.status === "waiting")
            .map((t) => {
              const s = currentAttempt(t)?.session
              const v = s ? agents.view(s) : null
              return [t.id, v && [v.connected, v.running, v.pending ?? false, v.needsLogin, v.permissions.map((x) => x.requestId), v.forms.map((x) => x.requestId)]]
            }),
        )
        if (key === p.sessionsKey) continue
        p.sessionsKey = key
        void p.dispatcher.tick()
      }
    }, 250)
  }

  private toastError(e: unknown) {
    this.ctx.ui.toast(this.ctx.i18n.t("tasks.errors.queue"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
  }

  /** Общие роли из настроек (нет: роли по умолчанию без агентов). */
  globalRoles(): Role[] {
    const saved = this.ctx.settings.get<unknown>(QUEUE_SETTINGS.roles, null)
    return Array.isArray(saved) && saved.every(isRole) ? saved : defaultRoles(this.lang)
  }

  roles(project: string | null): Role[] {
    const p = project ? this.projects.get(project) : null
    return mergeRoles(this.globalRoles(), p?.overrides ?? [])
  }

  get paused(): boolean {
    return this.ctx.settings.get(QUEUE_SETTINGS.paused, false)
  }

  setPaused(paused: boolean) {
    this.ctx.settings.set(QUEUE_SETTINGS.paused, paused)
  }

  /** Команды worktree проектов из настроек: путь проекта → строка команды. */
  private worktreeCommands(): Record<string, string> {
    const v = this.ctx.settings.get<unknown>(QUEUE_SETTINGS.worktreeCommands, {})
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {}
  }

  /** Команда worktree проекта (`bin/wt new {name} --base {base}`); пусто: обычный `git worktree add`. */
  worktreeCommand(project: string): string {
    const v = this.worktreeCommands()[project]
    return typeof v === "string" ? v : ""
  }

  setWorktreeCommand(project: string, text: string) {
    const next = { ...this.worktreeCommands() }
    if (text.trim()) next[project] = text.trim()
    else delete next[project]
    this.ctx.settings.set(QUEUE_SETTINGS.worktreeCommands, next)
  }

  limits(): Limits {
    const n = (key: string, d: number) => {
      const v = this.ctx.settings.get<unknown>(key, d)
      return typeof v === "number" && v >= 1 ? Math.floor(v) : d
    }
    return { total: n(QUEUE_SETTINGS.total, LIMITS_DEFAULT.total), perAgent: n(QUEUE_SETTINGS.perAgent, LIMITS_DEFAULT.perAgent), paused: this.paused }
  }

  /** Выбранный проект: сохранённый, иначе первый с задачами, иначе первый. */
  get project(): string | null {
    const saved = this.ctx.state.get<string | null>(PROJECT_KEY, null)
    if (saved && this.projects.has(saved)) return saved
    const withTasks = [...this.projects.values()].find((p) => p.dispatcher.list().length)
    return withTasks?.repo.path ?? this.repos.find((r) => r.exists)?.path ?? null
  }

  select(project: string) {
    this.ctx.state.set(PROJECT_KEY, project)
    this.changed()
  }

  tasks(project: string | null): Task[] {
    return project ? (this.projects.get(project)?.dispatcher.list() ?? []) : []
  }

  /** Первый проход проекта ещё идёт. */
  loading(project: string | null): boolean {
    return !!project && this.projects.has(project) && !this.projects.get(project)!.dispatcher.ready
  }

  textOf(project: string, id: string): string | null {
    return this.projects.get(project)?.dispatcher.textOf(id) ?? null
  }

  /** Число у пункта «Задачи»: ждут человека по всем проектам. */
  badge(): number {
    let n = 0
    for (const p of this.projects.values()) n += needsYou(p.dispatcher.list())
    return n
  }

  /** Сколько мест занято (идут и ждут ответа) по всем проектам. */
  busy(): number {
    let n = 0
    for (const p of this.projects.values()) n += p.dispatcher.list().filter((t) => t.status === "running" || t.status === "waiting").length
    return n
  }

  /** Агент задачи по роли (для строки «нет агента у роли»). */
  agentOf(project: string | null, t: Task): string | null {
    const r = resolveRole(t, this.roles(project))
    return "error" in r ? null : r.agent
  }

  agentName(agent: string | null): string | null {
    if (!agent) return null
    return this.store.info(agent)?.name ?? agent
  }

  /** Агенты для смены у задачи: все записи страницы «Агенты». */
  agentChoices(): { id: string; name: string }[] {
    return this.store.agents.map((a) => ({ id: a.id, name: a.name }))
  }

  /**
   * Модели агента для роли и смены у задачи: форма (Hermes), открытая сессия агента или список,
   * узнанный пробой (`loadModels`). Пусто: список ещё неизвестен.
   */
  modelChoices(agent: string | null): { value: string; name: string }[] {
    return this.choices(agent, "model")
  }

  /** Уровни рассуждения агента (категория `thought_level`), как `modelChoices`. */
  effortChoices(agent: string | null): { value: string; name: string }[] {
    return this.choices(agent, "thought_level")
  }

  /** Значение агента по умолчанию (что будет без выбора), если оно известно. */
  defaultOf(agent: string | null, category: "model" | "thought_level"): string | null {
    const o = this.option(agent, category)
    return (o?.currentValue && o.options.find((x) => x.value === o.currentValue)?.name) || o?.currentValue || null
  }

  /** Список моделей агента: известен, узнаётся сейчас, не удалось узнать (с причиной). */
  modelsState(agent: string | null): { state: "ready" | "loading" | "failed" | "unknown"; error: string | null } {
    if (!agent) return { state: "unknown", error: null }
    if (this.choices(agent, "model").length) return { state: "ready", error: null }
    if (this.store.probingConfig(agent)) return { state: "loading", error: null }
    const error = this.store.probeError(agent)
    return error ? { state: "failed", error } : { state: "unknown", error: null }
  }

  /** Узнать модели агента без хода (проба в папке его последней сессии или проекта очереди). */
  async loadModels(agent: string) {
    const p = this.store.probeConfig(
      agent,
      this.repos.filter((r) => r.exists).map((r) => r.path),
    )
    this.changed()
    await p
    this.changed()
  }

  private option(agent: string | null, category: "model" | "thought_level") {
    const opts = this.store.configCatalog(agent)
    return opts?.find((o) => o.category === category) ?? opts?.find((o) => o.id === category) ?? null
  }

  private choices(agent: string | null, category: "model" | "thought_level"): { value: string; name: string }[] {
    return this.option(agent, category)?.options ?? []
  }

  openSession(key: string) {
    this.store.openTab(key)
  }

  /** Вид доски проекта: сохранённый (если цель ещё есть), иначе `null` (страница выберет сама). */
  view(project: string | null): BoardView | null {
    if (!project) return null
    const v = this.ctx.state.get<Record<string, BoardView>>(VIEW_KEY, {})[project]
    if (!v || (v.kind === "goal" && !this.tasks(project).some((t) => t.id === v.id && t.kind === "goal"))) return null
    return v
  }

  setView(project: string, v: BoardView) {
    this.ctx.state.set(VIEW_KEY, { ...this.ctx.state.get<Record<string, BoardView>>(VIEW_KEY, {}), [project]: v })
    this.changed()
  }

  /** Открыть доску цели (из шапки сессии цели). */
  showGoal(project: string, id: string) {
    this.select(project)
    this.setView(project, { kind: "goal", id })
    this.ctx.pages.open(TASKS_PAGE)
  }

  /** Цель, чья это сессия (сессия цели); нет: `null`. */
  goalOfSession(key: string): { project: string; goal: Task } | null {
    for (const [project, p] of this.projects) {
      const goal = p.dispatcher.list().find((t) => isFlowGoal(t) && t.session === key)
      if (goal) return { project, goal }
    }
    return null
  }

  /**
   * Сессия цели для строки дерева: сессии задач цели стоят под сессией цели (её узел в дереве).
   * Ответ: ключ сессии цели или `null`.
   */
  sessionParent(key: string): string | null {
    for (const p of this.projects.values()) {
      const all = p.dispatcher.list()
      for (const t of all) {
        if (!t.parentGoal || !t.attempts.some((a) => a.session === key)) continue
        const g = all.find((x) => x.id === t.parentGoal)
        if (g && isFlowGoal(g) && g.session && g.session !== key) return g.session
      }
    }
    return null
  }

  /** «Сделать целью…» из меню сессии: открыть «Задачи» с диалогом цели, заполненным из чата. */
  goalFrom(source: GoalSource) {
    const project = this.projectOfDir(source.cwd)
    if (project) this.select(project)
    this.goalSource = source
    this.changed()
    this.ctx.pages.open(TASKS_PAGE)
  }

  clearGoalSource() {
    this.goalSource = null
    this.changed()
  }

  /** Проект, в котором лежит папка (сам проект или его worktree `<проект>.worktrees/…`). */
  projectOfDir(dir: string | null): string | null {
    if (!dir) return null
    const d = dir.replace(/\/+$/, "")
    const hit = this.repos.filter((r) => r.exists).find((r) => d === r.path || d.startsWith(`${r.path}/`) || d.startsWith(`${r.path}.worktrees/`))
    return hit?.path ?? null
  }

  /** Связанные worktree проекта (для «существующий worktree» в диалоге цели). */
  async worktrees(project: string): Promise<GitWorktree[]> {
    return (await this.ctx.git.worktrees(project)).filter((w) => !w.main && !w.bare && !w.prunable)
  }

  /** Текущая ветка папки (куда сольётся цель). */
  async branchOf(dir: string): Promise<string | null> {
    return (await this.ctx.git.info(dir)).head.branch ?? null
  }

  /**
   * «+ Цель»: идея (`backlog`) или сразу обсуждение (сессия цели открывается во вкладке). Ответ: id
   * цели или `null` (ошибка показана тостом).
   */
  async createGoal(project: string, spec: NewTaskSpec, discussNow: boolean): Promise<string | null> {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return null
    try {
      // «В идеи»: ничего не запускается, журнал так и говорит; «Обсудить сейчас» и чат: цель поставлена.
      const id = await d.create(spec, "backlog", !discussNow && !spec.session)
      this.setView(project, { kind: "goal", id })
      if (spec.session) this.store.openTab(spec.session)
      else if (discussNow) await this.discuss(project, id)
      return id
    } catch (e) {
      this.toastError(e)
      return null
    }
  }

  /** «Обсудить»: сессия цели с планировщиком во вкладке. */
  async discuss(project: string, id: string) {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return
    try {
      this.store.openTab(await d.discuss(id))
    } catch (e) {
      this.toastError(e)
    }
  }

  /** «Составить план»: ход планировщика в сессии цели (у идеи: новая сессия). */
  async planGoal(project: string, id: string) {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return
    await d.act(id, planGoal).catch((e) => this.toastError(e))
  }

  /**
   * Итог цели: закоммитить изменения папки цели сообщением итога и (`merge`, у своего worktree
   * цели) слить ветку цели в текущую ветку проекта. «Один коммит в конце»: слияние squash, в вашу
   * ветку один коммит; «коммит на задачу»: обычное слияние (перемотка, если можно). Конфликт:
   * цель остаётся на итоге, решение в плагине Git. Ответ: цель закрыта.
   */
  async finishGoal(project: string, id: string, message: string, merge: boolean, into?: string | null): Promise<boolean> {
    const d = this.projects.get(project)?.dispatcher
    const g = d?.list().find((t) => t.id === id)
    if (!d || !g) return false
    const t = (k: string, o?: Record<string, unknown>) => this.ctx.i18n.t(k, o)
    const dir = g.dir ?? project
    let temp: string | null = null
    try {
      let commit = await this.commitDir(dir, message)
      let merged: string | null = null
      if (merge && g.branch && dir !== project) {
        // Куда сливать: выбранная ветка (нет: текущая ветка проекта). Выгружена в папке проекта или
        // другом worktree: слияние там; нигде не выгружена: во временном worktree, его потом удаляем.
        const target = into ?? (await this.branchOf(project))
        const where = target ? (await this.mergeTargets(project, g)).find((x) => x.branch === target) : undefined
        let at = target ? (where?.dir ?? null) : project
        if (target && !where) throw new Error(t("tasks.errors.noBranch", { branch: target }))
        if (!at) {
          temp = await this.ctx.git.addWorktree(project, { location: { name: `merge-${g.id}-${Date.now().toString(36)}` }, branch: target! })
          at = temp
        }
        const st = await this.ctx.git.status(at)
        if (st.files.some((f) => f.index !== "." && f.index !== "?")) throw new Error(t("tasks.errors.projectStaged"))
        const r = await this.ctx.git.merge(at, { rev: g.branch, mode: g.commits === "end" ? "squash" : "ff" })
        if (r.stopped) {
          // Конфликт во временной папке решать негде: слияние отменяется. В вашей папке он остаётся
          // для плагина Git.
          if (temp) await this.ctx.git.operation(temp, "abort").catch(() => {})
          this.ctx.ui.toast(t(temp ? "tasks.errors.mergeStoppedTemp" : "tasks.errors.mergeStopped", { branch: g.branch, into: target ?? "HEAD" }), { kind: "error", description: r.output })
          return false
        }
        // Squash кладёт изменения в индекс без коммита: коммит итога в вашей ветке.
        if (g.commits === "end" && r.message !== undefined) commit = (await this.ctx.git.createCommit(at, { message })).oid
        merged = target ?? "HEAD"
      }
      await d.act(id, (x) => finishGoal(x, { commit: commit ? commit.slice(0, 7) : null, merged }))
      return true
    } catch (e) {
      this.toastError(e)
      return false
    } finally {
      if (temp) await this.ctx.git.removeWorktree(temp, { force: true }).catch((e) => this.toastError(e))
    }
  }

  /** «Закрыть без коммита»: цель закрыта, папка цели и ветки как есть (коммит делает человек). */
  async closeGoal(project: string, id: string): Promise<boolean> {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return false
    try {
      await d.act(id, (x) => finishGoal(x, { commit: null, merged: null, noCommit: true }))
      return true
    } catch (e) {
      this.toastError(e)
      return false
    }
  }

  /** Сколько сессий у цели: задач плана и самой цели (выбор в блоке «Итог»). */
  goalSessions(project: string, goal: Task): { tasks: string[]; goal: string[] } {
    return goalSessions(goal, this.tasks(project))
  }

  /**
   * Сессии закрытой цели в архив или удалить: задач плана и (`withGoal`) самой цели. Ошибки не
   * останавливают остальные; итог в журнал цели и тостом, если что-то не вышло.
   */
  async closeSessions(project: string, id: string, mode: "archive" | "delete", withGoal: boolean) {
    const d = this.projects.get(project)?.dispatcher
    const g = d?.list().find((t) => t.id === id)
    if (!d || !g) return
    const s = goalSessions(g, d.list())
    const keys = [...s.tasks, ...(withGoal ? s.goal : [])]
    if (!keys.length) return
    let failed = 0
    for (const key of keys) {
      const ok = mode === "archive" ? await this.store.archive(key, true) : await this.store.removeNow(key).then(() => true, () => false)
      if (!ok) failed++
    }
    await d.act(id, (x) => sessionsNote(x, mode, keys.length - failed, failed)).catch((e) => this.toastError(e))
    if (failed) this.ctx.ui.toast(this.ctx.i18n.t("tasks.sessions.failed", { count: failed }), { kind: "error" })
  }

  /**
   * Куда слить ветку цели: локальные ветки проекта (кроме самой ветки цели) и папка, где каждая
   * выгружена (папка проекта или другой worktree; `null`: нигде, слияние во временном worktree).
   */
  async mergeTargets(project: string, goal: Task): Promise<{ branch: string; dir: string | null; main: boolean }[]> {
    const [refs, trees] = await Promise.all([this.ctx.git.refs(project), this.ctx.git.worktrees(project).catch(() => [])])
    const out = new Map<string, string>()
    for (const w of trees) if (w.branch && !w.prunable) out.set(w.branch, w.path)
    const main = trees.find((w) => w.main)?.path ?? project
    return refs
      .filter((r) => r.kind === "branch" && r.short !== goal.branch)
      .map((r) => {
        const dir = out.get(r.short) ?? null
        return { branch: r.short, dir: dir && dir !== goal.dir ? dir : null, main: !!dir && dir === main }
      })
  }

  /** Закоммитить изменения папки (без своих файлов `.nakama/`); нечего: `null`. Ответ: хеш. */
  private async commitDir(dir: string, message: string): Promise<string | null> {
    const st = await this.ctx.git.status(dir)
    const files = st.files.filter((f) => !f.path.startsWith(".nakama/") && !f.submodule && f.kind !== "unmerged")
    if (!files.length) return null
    await this.ctx.git.stage(dir, [...new Set(files.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path])))])
    return (await this.ctx.git.createCommit(dir, { message })).oid
  }

  /**
   * После «Принять» задачи цели: коммит её изменений в папке цели, если так настроена цель
   * («коммит на задачу») или это своя ветка цели (там задачи коммитятся по одной, в вашу ветку итог
   * идёт одним коммитом). Не вышло (хуки): задача принята, тост с причиной.
   */
  private async commitAccepted(project: string, task: Task) {
    const g = task.parentGoal ? this.tasks(project).find((x) => x.id === task.parentGoal) : undefined
    if (!g || !isFlowGoal(g)) return
    const own = !!g.branch && !!g.dir && g.dir !== project
    if (g.commits !== "task" && !own) return
    try {
      await this.commitDir(g.dir ?? project, `${task.id}: ${task.title}`)
    } catch (e) {
      this.ctx.ui.toast(this.ctx.i18n.t("tasks.errors.taskCommit", { id: task.id }), { kind: "error", description: e instanceof Error ? e.message : String(e) })
    }
  }

  /** «Запустить план»: все задачи цели из «Плана» в очередь. */
  async runPlan(project: string, goal: string) {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return
    const ids = planToRun(d.list(), goal).map((t) => t.id)
    // Сама цель, ещё не запущенная (её «Запустить план» тоже одобряет: планировщик составит план).
    const g = d.list().find((t) => t.id === goal)
    // Цель новой версии план составляет «Составить план», а не одобрение.
    if (g?.status === "backlog" && !isFlowGoal(g)) ids.unshift(goal)
    for (const id of ids) await d.act(id, approveIn(d)).catch((e) => this.toastError(e))
  }

  /** Кнопка панели карточки. `text`: замечание или комментарий. */
  async act(project: string, id: string, action: TaskAction, text = "") {
    const d = this.projects.get(project)?.dispatcher
    const task = d?.list().find((t) => t.id === id)
    if (!d || !task || !actionsFor(task).includes(action)) return
    const at = isoLocal(new Date())
    try {
      switch (action) {
        case "approve":
          return await d.act(id, approveIn(d))
        case "unapprove":
          return await d.act(id, unapprove)
        case "accept":
          await d.act(id, accept)
          return await this.commitAccepted(project, task)
        case "fixes": {
          // Замечания: текст поля (человек мог поправить), без него: итог проверяющего.
          const remarks = text.trim() || (currentAttempt(task)?.summary ?? "")
          const fix = await d.requestFixes(id, remarks)
          this.ctx.ui.toast(this.ctx.i18n.t("tasks.fixes.created", { id: fix }))
          return
        }
        case "return":
          return await d.act(id, (t) => returnTask(t, text.trim()))
        case "reject":
          return await d.act(id, (t) => reject(t, text.trim()))
        case "retry":
          return await d.act(id, retry)
        case "comment":
          if (text.trim()) await d.act(id, (t) => comment(t, text.trim()))
          return
        case "stop": {
          const session = currentAttempt(task)?.session
          await d.act(id, (t) => stop(t, at))
          // Ход агента прерывается после записи: конец хода уже не переведёт задачу на проверку.
          if (session) await storeAgents(this.store).cancel?.(session)
          return
        }
      }
    } catch (e) {
      this.toastError(e)
    }
  }

  /** Цель: доработки после проверки сами (`auto`) или по кнопке «На доработку» (`manual`). */
  async setReviewFixes(project: string, goal: string, mode: ReviewFixes) {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return
    await d.act(goal, (t) => setReviewFixes(t, mode)).catch((e) => this.toastError(e))
  }

  /** Роль, агент или модель задачи: со следующей попытки (`null`: по роли). */
  async reassign(project: string, id: string, patch: Partial<Pick<Task, "role" | "agent" | "model">>) {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return
    // Другой агент: модель прежнего к нему не относится.
    const next = "agent" in patch && !("model" in patch) ? { ...patch, model: null } : patch
    await d.act(id, (t) => reassign(t, next)).catch((e) => this.toastError(e))
  }

  /** Рабочая папка попытки: worktree или папка проекта. */
  dirOf(project: string, task: Task, attempt = currentAttempt(task)): string | null {
    if (isFlowGoal(task)) return task.dir ?? project
    if (!attempt) return null
    return attempt.worktree ?? (task.workspace === "project" || task.kind === "goal" ? project : null)
  }

  /**
   * Диалог «+ Цель» / «+ Задача»: новый файл задачи. Цель сразу в очереди (планировщик составит
   * план), задача в «Плане» (ждёт одобрения). Ответ: id или `null` (ошибка показана тостом).
   */
  async createTask(project: string, spec: NewTaskSpec): Promise<string | null> {
    const d = this.projects.get(project)?.dispatcher
    if (!d) return null
    try {
      return await d.create(spec, spec.kind === "goal" ? "ready" : "backlog")
    } catch (e) {
      this.toastError(e)
      return null
    }
  }

  /** Общие роли в настройки (поле «Роли» в «Настройках»). */
  setRoles(roles: Role[]) {
    this.ctx.settings.set(QUEUE_SETTINGS.roles, roles)
  }

  /** Изменённые файлы рабочей папки попытки со счётчиками строк. */
  async changes(project: string, task: Task): Promise<AttemptChanges | null> {
    const dir = this.dirOf(project, task)
    if (!dir) return null
    const st = await this.ctx.git.status(dir)
    // Свои файлы очереди в изменения задачи не входят.
    const files = st.files.filter((f) => !f.path.startsWith(`${TASKS_DIR}/`) && !f.path.startsWith(".nakama/task/"))
    const out: ChangedFile[] = []
    for (const f of files.slice(0, 50)) {
      const d = await this.diff(dir, f).catch(() => "")
      out.push({ path: f.path, status: f, ...diffStat(d) })
    }
    return { dir, files: out, truncated: st.truncated || files.length > 50 }
  }

  /** Текст `git diff` файла попытки (неотслеживаемый: весь файл как новый). */
  async diff(dir: string, f: GitFileStatus): Promise<string> {
    const kind = f.kind === "untracked" ? "untracked" : f.worktree !== "." ? "worktree" : "staged"
    const d = await this.ctx.git.diff(dir, { kind, file: f.path, origPath: f.origPath })
    return d.text
  }
}
