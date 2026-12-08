/** История открытого рабочего каталога: коммиты порциями, граф, метки, выбранный коммит. */
import type { GitCommit, GitCommitDetails, GitRef, PluginContext } from "@nakama/plugin-api"

import { GraphLayout } from "./graph.ts"
import { Observable } from "./observable.ts"
import { badgesByCommit, existingBranches, type Badge } from "./refs.ts"
import { REPO_PAGE, type Repos } from "./repos.ts"

/** `branches`: только выбранные ветки (`History.branches`). */
export type Scope = "all" | "current" | "branches"
export const SCOPE_DEFAULT: Scope = "all"

const PAGE = 500

export class History extends Observable {
  /** Рабочий каталог, чья история загружена. */
  path: string | null = null
  commits: GitCommit[] = []
  /** Граф; `null` при поиске: найденные коммиты не связаны в линии. */
  layout: GraphLayout | null = null
  badges = new Map<string, Badge[]>()
  loading = false
  /** Всё загружено. */
  done = false
  error?: string

  scope: Scope
  /** Выбранные ветки (полные имена) для `scope: "branches"`. */
  branches: string[]
  /** Поиск по сообщению, автору и хешу сразу. */
  search = ""

  selected: string | null = null
  details: GitCommitDetails | null = null
  detailsError?: string

  /** Номер загрузки: ответы прежних загрузок отбрасываются. */
  private generation = 0
  private refs: GitRef[] = []
  /** Неотправленные коммиты текущей ветки (от HEAD) для «Отменить» и «Удалить коммит». */
  local: string[] = []

  constructor(
    private ctx: PluginContext,
    private repos: Repos,
  ) {
    super()
    this.scope = ctx.settings.get<Scope>("historyScope", SCOPE_DEFAULT)
    this.branches = ctx.settings.get<string[]>("historyBranches", [])
  }

  get searching() {
    return this.search.trim() !== ""
  }

  /** Показать историю рабочего каталога (повторный вызов с тем же ничего не делает). */
  open(path: string) {
    if (this.path === path) return
    this.path = path
    this.commits = []
    this.layout = null
    this.badges = new Map()
    this.refs = []
    this.local = []
    this.done = false
    this.selected = null
    this.details = null
    void this.reload()
  }

  setScope(scope: Scope) {
    this.scope = scope
    this.ctx.settings.set("historyScope", scope)
    void this.reload()
  }

  /** Ветки и удалённые ветки репозитория для выбора в фильтре. */
  get branchRefs(): GitRef[] {
    return this.refs.filter((r) => r.kind !== "tag")
  }

  /** Выбранные ветки, которые ещё существуют (пусто: фильтр показывает текущую ветку). */
  get selectedBranches(): string[] {
    return existingBranches(this.branches, this.refs)
  }

  /** Растёт при `showBranch`: список прокручивается к выбранному коммиту. */
  revealed = 0

  /**
   * Клик по ветке в левой панели: история только этой ветки, её последний коммит выбран.
   * `name`: полное имя ссылки (`refs/heads/x`, `refs/remotes/origin/x`).
   */
  async showBranch(path: string, name: string, oid: string) {
    this.branches = [name]
    this.ctx.settings.set("historyBranches", this.branches)
    this.scope = "branches"
    this.ctx.settings.set("historyScope", this.scope)
    this.search = ""
    if (this.path !== path) {
      this.path = path
      this.commits = []
      this.layout = null
      this.badges = new Map()
      this.refs = []
      this.done = false
    }
    this.selected = null
    this.details = null
    await this.reload()
    if (this.path !== path) return
    await this.select(oid)
    // Правая панель «Коммит» видна только с выбранным коммитом, перечитываем открытую страницу.
    if (this.ctx.pages.current() === REPO_PAGE) this.ctx.pages.open(REPO_PAGE)
    this.revealed++
    this.notify()
  }

  /**
   * Показать коммит по ссылке из другого плагина (хеш в чате агента): история рабочего каталога
   * без поиска, коммит выбран и прокручен к нему. Его нет в истории выбранных веток: все ветки.
   */
  async showCommit(path: string, oid: string) {
    this.search = ""
    if (this.path !== path) {
      this.path = path
      this.commits = []
      this.layout = null
      this.badges = new Map()
      this.refs = []
      this.local = []
      this.done = false
    }
    this.selected = null
    this.details = null
    await this.reload()
    if (this.path !== path) return
    if (!this.commits.some((c) => c.oid === oid) && this.scope !== "all") {
      this.scope = "all"
      this.ctx.settings.set("historyScope", this.scope)
      await this.reload()
      if (this.path !== path) return
    }
    await this.select(oid)
    if (this.ctx.pages.current() === REPO_PAGE) this.ctx.pages.open(REPO_PAGE)
    this.revealed++
    this.notify()
  }

  /** Отметить или снять ветку; ничего не выбрано: снова «Текущая ветка». */
  toggleBranch(name: string) {
    const now = this.scope === "branches" ? this.selectedBranches : []
    const next = now.includes(name) ? now.filter((n) => n !== name) : [...now, name]
    this.branches = next
    this.ctx.settings.set("historyBranches", next)
    this.setScope(next.length ? "branches" : "current")
  }

  setSearch(text: string) {
    this.search = text
    void this.reload()
  }

  /** Другие рабочие каталоги репозитория: их HEAD показываем в истории всех веток. */
  private worktrees() {
    for (const repo of this.repos.list) {
      if (repo.trees.some((t) => t.wt.path === this.path)) return repo.trees.map((t) => t.wt)
    }
    return []
  }

  private relabel() {
    const tree = this.repos.current?.tree
    this.badges = badgesByCommit(this.refs, {
      current: { path: this.path ?? "", branch: tree?.info?.head.branch ?? null, head: tree?.info?.head.oid ?? null },
      worktrees: this.worktrees().filter((w) => w.exists && !w.bare),
    })
  }

  /** Загрузить заново (сменились ветки, область или поиск); загруженный объём сохраняется. */
  async reload() {
    const path = this.path
    if (!path) return
    const gen = ++this.generation
    const keep = Math.max(PAGE, this.commits.length)
    this.loading = true
    this.error = undefined
    this.notify()
    try {
      // Для выбранных веток нужен свежий список ссылок: удалённые ветки отбрасываются.
      const [refs, local] = await Promise.all([this.ctx.git.refs(path), this.ctx.git.localCommits(path).catch(() => [])])
      if (gen !== this.generation) return
      this.refs = refs
      this.local = local
      const commits = await this.fetch(path, 0, keep)
      if (gen !== this.generation) return
      this.commits = commits
      this.done = this.searching || commits.length < keep
      this.layout = this.searching ? null : new GraphLayout().push(commits)
      this.relabel()
      if (this.selected && !commits.some((c) => c.oid === this.selected)) this.clearSelection()
    } catch (e) {
      if (gen !== this.generation) return
      this.commits = []
      this.layout = null
      this.error = this.repos.describe(e)
    }
    this.loading = false
    this.notify()
    // Выбранный коммит мог измениться (например, amend), подробности перечитаем.
    if (this.selected) void this.select(this.selected, true)
  }

  /** Следующая порция (виртуальный список дошёл до конца). */
  async loadMore() {
    const path = this.path
    if (!path || this.loading || this.done || this.searching) return
    const gen = this.generation
    this.loading = true
    this.notify()
    try {
      const more = await this.fetch(path, this.commits.length, PAGE)
      if (gen !== this.generation) return
      this.commits = [...this.commits, ...more]
      this.layout?.push(more)
      this.done = more.length < PAGE
    } catch (e) {
      if (gen !== this.generation) return
      this.error = this.repos.describe(e)
    }
    this.loading = false
    this.notify()
  }

  private async fetch(path: string, skip: number, limit: number): Promise<GitCommit[]> {
    const text = this.search.trim()
    const include = this.scope === "all" ? this.worktrees().flatMap((w) => (w.head && w.path !== path ? [w.head] : [])) : []
    // Выбранных веток не осталось (удалили): как «Текущая ветка».
    const refs = this.scope === "branches" ? this.selectedBranches : []
    return this.ctx.git.log(path, {
      all: this.scope === "all",
      include,
      refs,
      skip,
      limit,
      text: text || undefined,
    })
  }

  /** Снять выбор: правая панель «Коммит» скрывается. */
  private clearSelection() {
    this.selected = null
    this.details = null
    // Видимость секции пересчитывается при навигации, перечитываем открытую страницу.
    if (this.ctx.pages.current() === REPO_PAGE) this.ctx.pages.open(REPO_PAGE)
  }

  /** Выбрать коммит и загрузить его подробности. */
  async select(oid: string, force = false) {
    if (!this.path || (oid === this.selected && this.details && !force)) return
    this.selected = oid
    if (!force) this.details = null
    this.detailsError = undefined
    this.notify()
    const path = this.path
    try {
      const details = await this.ctx.git.commit(path, oid)
      if (this.selected !== oid || this.path !== path) return
      this.details = details
    } catch (e) {
      if (this.selected !== oid) return
      this.detailsError = this.repos.describe(e)
    }
    this.notify()
  }

  /** Ветки или HEAD изменились: перечитать; поменялась ветка рабочего каталога: только метки. */
  onRepoChange(repo: string, what: readonly string[]) {
    if (!this.path) return
    const mine = this.repos.list.find((r) => r.repo.path === repo)?.trees.some((t) => t.wt.path === this.path)
    if (!mine) return
    if (what.some((w) => w === "refs" || w === "worktrees")) void this.reload()
  }

  /** Состояние репозиториев обновилось (ветка, HEAD worktree): пересчитать метки. */
  onReposUpdate() {
    if (!this.path || this.refs.length === 0) return
    this.relabel()
    this.notify()
  }
}
