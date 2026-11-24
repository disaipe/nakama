/** Правка в просмотре изменений: какой вид выбран и сессия открытого файла. */
import type { GitChange, PluginContext } from "@nakama/plugin-api"

import { EditSession, editKey, type EditTarget } from "./edit-session.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

/** `view` — diff (выбор строк для подготовки), `edit` — правка прямо в diff, `file` — весь файл. */
export type EditMode = "view" | "edit" | "file"
const MODES: readonly EditMode[] = ["view", "edit", "file"]

export class EditStore extends Observable {
  mode: EditMode
  session: EditSession | null = null

  constructor(
    private ctx: PluginContext,
    private repos: Repos,
  ) {
    super()
    const saved = ctx.settings.get<EditMode>("diffEdit", "view")
    this.mode = MODES.includes(saved) ? saved : "view"
  }

  setMode(mode: EditMode) {
    if (mode === this.mode) return
    this.mode = mode
    this.ctx.settings.set("diffEdit", mode)
    this.notify()
  }

  /** Открытый для правки файл (или `null`); прежняя сессия сохраняется и закрывается. */
  sync(target: EditTarget | null) {
    const key = target ? editKey(target) : null
    if ((this.session ? editKey(this.session.target) : null) === key) return
    const old = this.session
    this.session = target ? new EditSession(this.ctx.git, target, (e) => this.repos.describe(e)) : null
    void old?.dispose()
    void this.session?.load()
    this.notify()
  }

  /** Изменились файлы, индекс или HEAD репозитория. */
  onRepoChange(change: GitChange) {
    const s = this.session
    if (!s) return
    const repo = this.repos.list.find((r) => r.repo.path === change.repo)
    if (!repo?.trees.some((t) => t.wt.path === s.target.path)) return
    if (change.what.includes("files") && change.worktrees.includes(s.target.path)) void s.onDiskChange()
    if (change.what.some((w) => w !== "files")) void s.onBaseChange()
  }

  flush() {
    return this.session?.flush() ?? Promise.resolve()
  }
}
