/** Состояние плагина: репозитории, их рабочие каталоги, ветка, синхронизация и изменения. */
import {
  GitError,
  type GitChange,
  type GitInfo,
  type GitRef,
  type GitRepo,
  type GitStatus,
  type GitWorktree,
  type PluginContext,
} from "@nakama/plugin-api"

import { errorKey } from "./format.ts"
import { Observable } from "./observable.ts"

export const REPO_PAGE = "repo"

/** Рабочий каталог: основной (первый) или связанный worktree. */
export interface TreeState {
  wt: GitWorktree
  /** `null`: ещё не загружено или каталога нет. */
  info: GitInfo | null
  status: GitStatus | null
  error?: string
}

export interface RepoState {
  repo: GitRepo
  /** Первый: основной рабочий каталог. */
  trees: TreeState[]
  /** Ветки, удалённые ветки и теги (для списка в левой панели и меню). */
  refs?: GitRef[]
  error?: string
}

const baseName = (path: string) => path.slice(path.replace(/\/+$/, "").lastIndexOf("/") + 1) || path
export const treeName = (tree: TreeState) => baseName(tree.wt.path)

/** Основной рабочий каталог, пока список worktree не загружен (или каталога нет). */
const mainPlaceholder = (repo: GitRepo): TreeState => ({
  wt: {
    path: repo.path,
    head: null,
    branch: null,
    detached: false,
    bare: false,
    locked: null,
    prunable: null,
    main: true,
    exists: repo.exists,
  },
  info: null,
  status: null,
})

export class Repos extends Observable {
  list: RepoState[] = []
  ready = false
  /** Ошибка, из-за которой плагин не работает вовсе (нет git). */
  fatal?: string
  /** Рабочий каталог, открытый на странице (путь репозитория или его worktree). */
  selected: string | null

  private collapsed: Set<string>
  private jobs = new Map<string, { running: Promise<void>; again: (() => Promise<void>) | null }>()

  constructor(private ctx: PluginContext) {
    super()
    this.selected = ctx.state.get<string | null>("selected", null)
    this.collapsed = new Set(ctx.state.get<string[]>("collapsed", []))
  }

  /** Понятный пользователю текст ошибки git. */
  describe(e: unknown): string {
    const key = errorKey(e instanceof GitError ? e.code : undefined)
    if (key) return this.ctx.i18n.t(key)
    return e instanceof Error ? e.message : String(e)
  }

  private toastError(key: string, e: unknown) {
    this.ctx.ui.toast(this.ctx.i18n.t(key), {
      kind: "error",
      description: e instanceof GitError && e.stderr ? e.stderr : this.describe(e),
    })
  }

  async load() {
    try {
      await this.ctx.git.version()
      this.list = (await this.ctx.git.repos()).map((repo) => ({ repo, trees: [mainPlaceholder(repo)] }))
    } catch (e) {
      this.fatal = this.describe(e)
    }
    this.ready = true
    this.notify()
    await this.refreshAll()
  }

  /** Репозиторий, которому принадлежит рабочий каталог. */
  repoOf(path: string): RepoState | null {
    return this.list.find((r) => r.trees.some((t) => t.wt.path === path)) ?? null
  }

  /** Рабочий каталог репозитория для операций с ветками: открытый, если он этого репозитория, иначе основной. */
  workdirOf(repo: string): string {
    const state = this.list.find((r) => r.repo.path === repo)
    const selected = state?.trees.find((t) => t.wt.path === this.selected)
    return (selected ?? state?.trees[0])?.wt.path ?? repo
  }

  /** Открытый рабочий каталог и его репозиторий. */
  get current(): { repo: RepoState; tree: TreeState } | null {
    for (const repo of this.list) {
      const tree = repo.trees.find((t) => t.wt.path === this.selected)
      if (tree) return { repo, tree }
    }
    return null
  }

  /** `open: false`: только выбрать (вкладку страницы открывает вызывающий, например рядом с чатом). */
  select(path: string, open = true) {
    this.selected = path
    this.ctx.state.set("selected", path)
    this.notify()
    if (open) this.ctx.pages.open(REPO_PAGE)
  }

  isExpanded(repo: string) {
    return !this.collapsed.has(repo)
  }

  setExpanded(repo: string, open: boolean) {
    if (open) this.collapsed.delete(repo)
    else this.collapsed.add(repo)
    this.ctx.state.set("collapsed", [...this.collapsed])
    this.notify()
  }

  async add() {
    let repo: GitRepo | null
    try {
      repo = await this.ctx.git.addRepo({ title: this.ctx.i18n.t("pickRepo") })
    } catch (e) {
      this.toastError("error.add", e)
      return
    }
    if (!repo) return
    const added = repo
    if (!this.list.some((r) => r.repo.path === added.path)) {
      this.list = [...this.list, { repo: added, trees: [mainPlaceholder(added)] }]
    }
    this.select(added.path)
    await this.refresh(added.path)
  }

  /** Убрать из списка (после подтверждения). Файлы и сам репозиторий не трогаются. */
  async remove(path: string) {
    const state = this.list.find((r) => r.repo.path === path)
    if (!state) return
    const { i18n } = this.ctx
    const ok = await this.ctx.ui.confirm({
      title: i18n.t("remove.title", { name: state.repo.name }),
      description: i18n.t("remove.description", { path }),
      confirmLabel: i18n.t("remove.confirm"),
    })
    if (!ok) return
    try {
      await this.ctx.git.removeRepo(path)
    } catch (e) {
      this.toastError("error.remove", e)
      return
    }
    this.list = this.list.filter((r) => r.repo.path !== path)
    if (this.selected && state.trees.some((t) => t.wt.path === this.selected)) {
      this.selected = null
      this.ctx.state.set("selected", null)
    }
    this.notify()
  }

  refreshAll() {
    return Promise.all(this.list.map((r) => this.refresh(r.repo.path)))
  }

  /**
   * Одна задача на ключ: пока она идёт, новые запросы склеиваются в один повтор:
   * шквал событий от checkout или сборки не запускает git десятки раз.
   */
  private serial(key: string, fn: () => Promise<void>): Promise<void> {
    const job = this.jobs.get(key)
    if (job) {
      job.again = fn
      return job.running
    }
    const running = fn().finally(() => {
      const again = this.jobs.get(key)?.again
      this.jobs.delete(key)
      if (again) void this.serial(key, again)
    })
    this.jobs.set(key, { running, again: null })
    return running
  }

  /** Перечитать репозиторий целиком: наличие каталога, список worktree, их состояние. */
  refresh(path: string): Promise<void> {
    return this.serial(`repo\0${path}`, () => this.loadRepo(path))
  }

  /** Перечитать только эти рабочие каталоги (изменились файлы). */
  refreshTrees(repo: string, paths: readonly string[]): Promise<unknown> {
    return Promise.all(paths.map((p) => this.serial(`tree\0${p}`, () => this.loadTree(repo, p))))
  }

  private patchRepo(path: string, fn: (r: RepoState) => RepoState) {
    this.list = this.list.map((r) => (r.repo.path === path ? fn(r) : r))
    this.notify()
  }

  private async loadRepo(path: string) {
    try {
      // Каталог могли удалить или вернуть: флаг `exists` берём свежий.
      const repo = (await this.ctx.git.repos()).find((r) => r.path === path)
      if (!repo) return
      if (!repo.exists) {
        this.patchRepo(path, () => ({ repo, trees: [mainPlaceholder(repo)], error: undefined }))
        return
      }
      const [wts, refs] = await Promise.all([this.ctx.git.worktrees(path), this.ctx.git.refs(path).catch(() => undefined)])
      const trees = await Promise.all(wts.filter((wt) => !wt.bare).map((wt) => this.readTree(wt)))
      this.patchRepo(path, () => ({ repo, trees, refs, error: undefined }))
    } catch (e) {
      this.patchRepo(path, (r) => ({ ...r, error: this.describe(e) }))
    }
  }

  private async loadTree(repo: string, path: string) {
    const state = this.list.find((r) => r.repo.path === repo)?.trees.find((t) => t.wt.path === path)
    if (!state) return
    const next = await this.readTree(state.wt)
    this.patchRepo(repo, (r) => ({ ...r, trees: r.trees.map((t) => (t.wt.path === path ? next : t)) }))
  }

  private async readTree(wt: GitWorktree): Promise<TreeState> {
    if (!wt.exists) return { wt, info: null, status: null }
    try {
      const { info, status } = await this.ctx.git.treeState(wt.path)
      return { wt, info, status }
    } catch (e) {
      return { wt, info: null, status: null, error: this.describe(e) }
    }
  }

  onChange(change: GitChange) {
    if (!this.list.some((r) => r.repo.path === change.repo)) return
    // Изменились только файлы: хватит статуса этих рабочих каталогов.
    if (change.what.every((w) => w === "files")) void this.refreshTrees(change.repo, change.worktrees)
    else void this.refresh(change.repo)
  }

  /** Скопировать в буфер обмена; `message`: ключ перевода для уведомления. */
  /** Открыть рабочий каталог в файловом менеджере. */
  async reveal(path: string) {
    try {
      await this.ctx.git.reveal(path)
    } catch (e) {
      this.toastError("error.reveal", e)
    }
  }

  /** Файл рабочего каталога программой по умолчанию (на старом ядре метода нет: ничего). */
  async openFile(path: string, file: string) {
    try {
      await this.ctx.git.openFile(path, file)
    } catch (e) {
      // Рабочий каталог открыт, значит `denied` здесь: исполняемый файл (открытие запустило бы его).
      if (e instanceof GitError && e.code === "denied")
        this.ctx.ui.toast(this.ctx.i18n.t("error.openFile"), { kind: "error", description: this.ctx.i18n.t("error.openFileLaunchable") })
      else this.toastError("error.openFile", e)
    }
  }

  /** Ядро умеет открывать файлы программой по умолчанию (старый бинарник: нет). */
  get canOpenFile() {
    return typeof this.ctx.git.openFile === "function"
  }

  async copy(text: string, message = "copied") {
    try {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        // Запасной путь для движков без Clipboard API.
        const area = document.createElement("textarea")
        area.value = text
        area.style.position = "fixed"
        area.style.opacity = "0"
        document.body.append(area)
        area.select()
        const ok = document.execCommand("copy")
        area.remove()
        if (!ok) throw new Error("clipboard is not available")
      }
      this.ctx.ui.toast(this.ctx.i18n.t(message), { kind: "success", description: text })
    } catch (e) {
      this.toastError("error.copy", e)
    }
  }
}
