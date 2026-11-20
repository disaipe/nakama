/**
 * Worktree: создать (для ветки, удалённой ветки или коммита), перенести, удалить,
 * заблокировать, убрать записи отсутствующих. Форма — в `worktree-dialog.tsx`.
 */
import { GitError, type GitWorktreeTarget, type PluginContext } from "@nakama/plugin-api"

import { shortOid } from "./format.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

/** Имя каталога для ветки: `feature/x` → `feature-x` (одна составляющая пути). */
export function dirName(branch: string): string {
  const name = branch
    .trim()
    .replace(/[/\\\s]+/g, "-")
    .replace(/[\0:*?"<>|]/g, "")
    .replace(/^[.-]+/, "")
    .replace(/-+/g, "-")
    .replace(/-$/, "")
  return name.slice(0, 100)
}

/** Свободное имя: `x`, `x-2`, `x-3`… — среди уже занятых путей базы. */
export function freeName(name: string, base: string, taken: readonly string[]): string {
  const used = new Set(taken)
  if (!used.has(`${base}/${name}`)) return name
  for (let i = 2; ; i++) if (!used.has(`${base}/${name}-${i}`)) return `${name}-${i}`
}

export const parentOf = (path: string) => path.slice(0, path.replace(/\/+$/, "").lastIndexOf("/")) || "/"
export const baseName = (path: string) => {
  const p = path.replace(/\/+$/, "")
  return p.slice(p.lastIndexOf("/") + 1)
}

/** Откуда новый worktree. */
export type WorktreeSource =
  | { kind: "branch"; name: string }
  | { kind: "remote"; short: string }
  | { kind: "commit"; oid: string }

export interface WorktreeForm {
  mode: "add" | "move"
  /** Основной рабочий каталог репозитория. */
  repo: string
  /** add — откуда; move — нет. */
  source?: WorktreeSource
  /** move — переносимый worktree. */
  path?: string
  /** Выбранная база; `null` — каталог по умолчанию. */
  base: string | null
  /** Каталог по умолчанию (для подписи). */
  defaultBase: string
  name: string
  /** Новая ветка (для удалённой ветки и коммита). */
  newBranch: string
  error?: string
  busy?: boolean
}

/** Что передать в `addWorktree` по источнику и имени новой ветки. */
export function targetOf(source: WorktreeSource, newBranch: string): GitWorktreeTarget | null {
  const nb = newBranch.trim()
  switch (source.kind) {
    case "branch":
      return { branch: source.name }
    case "remote":
      return nb ? { newBranch: nb, remote: source.short } : null
    case "commit":
      return nb ? { newBranch: nb, from: source.oid } : { from: source.oid }
  }
}

export class Worktrees extends Observable {
  form: WorktreeForm | null = null

  private ctx: PluginContext
  private repos: Repos

  constructor(ctx: PluginContext, repos: Repos) {
    super()
    this.ctx = ctx
    this.repos = repos
  }

  private t(key: string, vars?: Record<string, string | number>) {
    return this.ctx.i18n.t(key, vars)
  }

  private toastError(key: string, e: unknown) {
    this.ctx.ui.toast(this.t(key), {
      kind: "error",
      description: e instanceof GitError && e.stderr ? e.stderr : this.repos.describe(e),
    })
  }

  private taken(repo: string): string[] {
    return this.repos.list.find((r) => r.repo.path === repo)?.trees.map((t) => t.wt.path) ?? []
  }

  /** Форма «Новый worktree». Ветка уже выбрана в каком-то рабочем каталоге — открыть его. */
  async openAdd(path: string, source: WorktreeSource) {
    const state = this.repos.repoOf(path)
    if (!state) return
    const repo = state.repo.path
    if (source.kind === "branch") {
      const busy = state.trees.find((t) => t.info?.head.branch === source.name)
      if (busy) {
        this.repos.select(busy.wt.path)
        this.ctx.ui.toast(this.t("branch.inWorktree", { name: source.name }))
        return
      }
    }
    let defaultBase: string
    try {
      defaultBase = await this.ctx.git.worktreeBase(repo)
    } catch (e) {
      return this.toastError("error.worktreeAdd", e)
    }
    const newBranch = source.kind === "remote" ? source.short.slice(source.short.indexOf("/") + 1) : ""
    const suggested =
      source.kind === "branch" ? source.name : source.kind === "remote" ? newBranch : shortOid(source.oid)
    this.repos.select(path)
    this.form = {
      mode: "add",
      repo,
      source,
      base: null,
      defaultBase,
      name: freeName(dirName(suggested) || "worktree", defaultBase, this.taken(repo)),
      newBranch,
    }
    this.notify()
  }

  /** Форма «Перенести»: база — текущий каталог worktree, имя — его имя. */
  async openMove(path: string) {
    const state = this.repos.repoOf(path)
    if (!state) return
    let defaultBase: string
    try {
      defaultBase = await this.ctx.git.worktreeBase(state.repo.path)
    } catch (e) {
      return this.toastError("error.worktreeMove", e)
    }
    const parent = parentOf(path)
    this.form = {
      mode: "move",
      repo: state.repo.path,
      path,
      base: parent === defaultBase ? null : parent,
      defaultBase,
      name: baseName(path),
      newBranch: "",
    }
    this.notify()
  }

  close() {
    if (!this.form) return
    this.form = null
    this.notify()
  }

  update(patch: Partial<Pick<WorktreeForm, "name" | "newBranch" | "base">>) {
    if (!this.form) return
    this.form = { ...this.form, ...patch, error: undefined }
    this.notify()
  }

  /** Системный диалог выбора базы. */
  async pickBase() {
    const f = this.form
    if (!f) return
    try {
      const picked = await this.ctx.git.pickWorktreeBase(f.repo, { title: this.t("worktree.pickTitle") })
      if (picked && this.form === f) this.update({ base: picked === f.defaultBase ? null : picked })
    } catch (e) {
      this.toastError("error.worktreeAdd", e)
    }
  }

  async submit() {
    const f = this.form
    if (!f || f.busy || !f.name.trim()) return
    const location = { base: f.base ?? undefined, name: f.name.trim() }
    let target: GitWorktreeTarget | null = null
    if (f.mode === "add") {
      target = targetOf(f.source!, f.newBranch)
      if (!target) return
    }
    this.form = { ...f, busy: true, error: undefined }
    this.notify()
    try {
      const path =
        f.mode === "add"
          ? await this.ctx.git.addWorktree(f.repo, { location, ...target! })
          : await this.ctx.git.moveWorktree(f.path!, location)
      this.form = null
      this.notify()
      await this.repos.refresh(f.repo)
      this.repos.setExpanded(f.repo, true)
      this.repos.select(path)
      this.ctx.ui.toast(this.t(f.mode === "add" ? "worktree.created" : "worktree.moved", { name: baseName(path) }), { kind: "success" })
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      const error =
        code === "exists"
          ? this.t(e instanceof GitError && e.message.startsWith("a branch named") ? "worktree.branchExists" : "worktree.dirExists")
          : code === "invalid"
            ? this.t("worktree.invalid")
            : code === "checked_out"
              ? this.t("error.checkedOut")
              : this.repos.describe(e)
      if (this.form?.busy) this.form = { ...f, busy: false, error }
      this.notify()
    }
  }

  /** Удалить worktree: с изменениями — красное подтверждение со списком файлов. */
  async remove(path: string) {
    const state = this.repos.repoOf(path)
    const tree = state?.trees.find((t) => t.wt.path === path)
    if (!state || !tree || tree.wt.main) return
    if (tree.wt.locked !== null) {
      this.ctx.ui.toast(this.t("worktree.lockedHint"), { kind: "warning" })
      return
    }
    const files = (await this.ctx.git.status(path).catch(() => null))?.files ?? tree.status?.files ?? []
    const paths = [...new Set(files.map((f) => f.path))]
    const shown = paths.slice(0, 8).join("\n")
    const more = paths.length > 8 ? `\n${this.t("worktree.more", { n: paths.length - 8 })}` : ""
    const ok = await this.ctx.ui.confirm({
      title: this.t("worktree.removeTitle", { name: baseName(path) }),
      description:
        paths.length > 0
          ? `${this.t("worktree.removeDirty", { n: paths.length })}\n${shown}${more}`
          : this.t("worktree.removeDescription", { path }),
      confirmLabel: this.t("worktree.remove"),
      danger: true,
    })
    if (!ok) return
    try {
      await this.ctx.git.removeWorktree(path, { force: paths.length > 0 })
    } catch (e) {
      return this.toastError("error.worktreeRemove", e)
    }
    if (this.repos.selected === path) this.repos.select(state.repo.path)
    await this.repos.refresh(state.repo.path)
    this.ctx.ui.toast(this.t("worktree.removed", { name: baseName(path) }), { kind: "success" })
  }

  async setLocked(path: string, locked: boolean) {
    const repo = this.repos.repoOf(path)?.repo.path
    try {
      if (locked) await this.ctx.git.lockWorktree(path)
      else await this.ctx.git.unlockWorktree(path)
    } catch (e) {
      return this.toastError(locked ? "error.worktreeLock" : "error.worktreeUnlock", e)
    }
    if (repo) await this.repos.refresh(repo)
  }

  /** Убрать записи worktree, каталогов которых нет. */
  async prune(repo: string) {
    try {
      await this.ctx.git.pruneWorktrees(repo)
    } catch (e) {
      return this.toastError("error.worktreePrune", e)
    }
    await this.repos.refresh(repo)
    this.ctx.ui.toast(this.t("worktree.pruned"), { kind: "success" })
  }
}
