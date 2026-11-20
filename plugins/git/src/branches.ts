/**
 * Ветки и теги: действия с подтверждениями и уведомлениями, форма «новая ветка / тег».
 * Сетевые (удалить на сервере, отправить теги) идут через `Ops` — с прогрессом и плашкой ошибки.
 */
import { GitError, type GitRef, type PluginContext } from "@nakama/plugin-api"

import { shortOid } from "./format.ts"
import { Observable } from "./observable.ts"
import type { Ops } from "./ops.ts"
import type { Repos } from "./repos.ts"

/** Открытая форма над вкладками страницы. */
export interface RefForm {
  kind: "branch" | "tag"
  /** Рабочий каталог. */
  path: string
  /** Коммит, от которого создаём. */
  oid: string
  /** Что показать в заголовке (`main`, `abc1234`). */
  from: string
  error?: string
  busy?: boolean
}

/** Удалённый репозиторий для тегов: отслеживаемой ветки, `origin` или первый. */
export function pickRemote(remotes: readonly string[], upstream: string | null): string | null {
  const own = upstream?.slice(0, upstream.indexOf("/"))
  if (own && remotes.includes(own)) return own
  if (remotes.includes("origin")) return "origin"
  return remotes[0] ?? null
}

/** Удалённая ветка с тем же именем, которую можно начать отслеживать. */
export function trackCandidate(refs: readonly Pick<GitRef, "kind" | "short">[], branch: string, remotes: readonly string[]): string | null {
  const names = new Set(refs.filter((r) => r.kind === "remote").map((r) => r.short))
  for (const remote of ["origin", ...remotes]) if (names.has(`${remote}/${branch}`)) return `${remote}/${branch}`
  return null
}

/** Локальное имя для удалённой ветки: `origin/feature/x` → `feature/x`. */
export const localName = (remoteBranch: string) => remoteBranch.slice(remoteBranch.indexOf("/") + 1)

export class Branches extends Observable {
  form: RefForm | null = null
  /** Ветка, которая сейчас переименовывается в левой панели: `<репозиторий>\0<ветка>`. */
  renaming: string | null = null

  private ctx: PluginContext
  private repos: Repos
  private ops: Ops

  constructor(ctx: PluginContext, repos: Repos, ops: Ops) {
    super()
    this.ctx = ctx
    this.repos = repos
    this.ops = ops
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

  private done(key: string, vars?: Record<string, string | number>) {
    this.ctx.ui.toast(this.t(key, vars), { kind: "success" })
    void this.repos.refreshAll()
  }

  private refsOf(path: string): GitRef[] {
    return this.repos.repoOf(path)?.refs ?? []
  }

  /** Рабочий каталог, где ветка уже выбрана (git не даёт выбрать её во втором). */
  worktreeWith(path: string, branch: string): string | null {
    return this.repos.repoOf(path)?.trees.find((t) => t.info?.head.branch === branch)?.wt.path ?? null
  }

  // ---------- форма ----------

  openForm(kind: RefForm["kind"], path: string, oid: string, from = shortOid(oid)) {
    this.form = { kind, path, oid, from }
    this.notify()
  }

  closeForm() {
    this.form = null
    this.notify()
  }

  /** Создать из формы; ошибка имени — под полем, форма остаётся. */
  async submit(name: string, options: { switch?: boolean; message?: string }) {
    const f = this.form
    if (!f || f.busy) return
    const trimmed = name.trim()
    if (!trimmed) return
    this.form = { ...f, busy: true, error: undefined }
    this.notify()
    try {
      if (f.kind === "branch") {
        await this.ctx.git.createBranch(f.path, { name: trimmed, from: f.oid, switch: options.switch })
      } else {
        await this.ctx.git.createTag(f.path, { name: trimmed, oid: f.oid, message: options.message?.trim() || undefined })
      }
      this.form = null
      this.done(f.kind === "branch" ? (options.switch ? "branch.createdSwitched" : "branch.created") : "tag.created", { name: trimmed })
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      const error = code === "exists" ? this.t(`${f.kind}.exists`, { name: trimmed }) : code === "invalid" ? this.t("ref.invalidName") : this.repos.describe(e)
      this.form = { ...f, busy: false, error }
    }
    this.notify()
  }

  // ---------- ветки ----------

  /** Переключиться; ветка выбрана в другом worktree — открыть его; мешают изменения — предложить stash. */
  async switch(path: string, target: { branch: string } | { remote: string } | { detach: string }) {
    if ("branch" in target) {
      const other = this.worktreeWith(path, target.branch)
      if (other && other !== path) {
        this.repos.select(other)
        this.ctx.ui.toast(this.t("branch.inWorktree", { name: target.branch }))
        return
      }
      if (other === path) return
    }
    const label = "branch" in target ? target.branch : "remote" in target ? localName(target.remote) : shortOid(target.detach)
    // Подтверждение: двойной клик по ветке легко сделать случайно.
    const tree = this.repos.repoOf(path)?.trees.find((t) => t.wt.path === path)
    const changed = tree?.status?.files.length ?? 0
    const detach = "detach" in target
    const confirmed = await this.ctx.ui.confirm({
      title: this.t(detach ? "switch.detachTitle" : "switch.title", { name: label }),
      description: [
        this.t(detach ? "switch.detachDescription" : "remote" in target ? "switch.remoteDescription" : "switch.description", {
          name: label,
          remote: "remote" in target ? target.remote : "",
        }),
        changed ? this.t("switch.changes", { n: changed }) : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
      confirmLabel: this.t("switch.confirm"),
    })
    if (!confirmed) return
    try {
      await this.ctx.git.switch(path, target)
      this.done("branch.switched", { name: label })
    } catch (e) {
      if (!(e instanceof GitError && e.code === "dirty")) return this.toastError("error.switch", e)
      const ok = await this.ctx.ui.confirm({
        title: this.t("dirty.title", { name: label }),
        description: this.t("dirty.description"),
        confirmLabel: this.t("dirty.confirm"),
      })
      if (!ok) return
      try {
        const r = await this.ctx.git.switch(path, { ...target, stash: true })
        this.done(r.stashed ? "branch.switchedStashed" : "branch.switched", { name: label })
      } catch (e2) {
        this.toastError("error.switch", e2)
      }
    }
  }

  async rename(path: string, from: string, to: string): Promise<string | null> {
    const name = to.trim()
    if (!name || name === from) return null
    try {
      await this.ctx.git.renameBranch(path, from, name)
      this.done("branch.renamed", { from, to: name })
      return null
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      return code === "exists" ? this.t("branch.exists", { name }) : code === "invalid" ? this.t("ref.invalidName") : this.repos.describe(e)
    }
  }

  startRename(repo: string, branch: string | null) {
    this.renaming = branch === null ? null : `${repo}\0${branch}`
    this.notify()
  }

  /** Удалить: обычное подтверждение; не слита — второе, красное, и `-D`. */
  async deleteBranch(path: string, name: string) {
    const ok = await this.ctx.ui.confirm({
      title: this.t("branch.deleteTitle", { name }),
      description: this.t("branch.deleteDescription"),
      confirmLabel: this.t("branch.delete"),
    })
    if (!ok) return
    try {
      await this.ctx.git.deleteBranch(path, name)
      this.done("branch.deleted", { name })
    } catch (e) {
      if (!(e instanceof GitError && e.code === "not_merged")) return this.toastError("error.deleteBranch", e)
      const force = await this.ctx.ui.confirm({
        title: this.t("branch.notMergedTitle", { name }),
        description: this.t("branch.notMergedDescription"),
        confirmLabel: this.t("branch.forceDelete"),
        danger: true,
      })
      if (!force) return
      try {
        await this.ctx.git.deleteBranch(path, name, { force: true })
        this.done("branch.deleted", { name })
      } catch (e2) {
        this.toastError("error.deleteBranch", e2)
      }
    }
  }

  async setUpstream(path: string, branch: string, upstream: string | null) {
    try {
      await this.ctx.git.setUpstream(path, branch, upstream)
      this.done(upstream ? "branch.tracking" : "branch.untracked", { name: branch, upstream: upstream ?? "" })
    } catch (e) {
      this.toastError("error.upstream", e)
    }
  }

  /** Удалить ветку или тег на сервере — после красного подтверждения. */
  async deleteRemote(path: string, remote: string, kind: "branch" | "tag", name: string) {
    const ok = await this.ctx.ui.confirm({
      title: this.t(kind === "branch" ? "remote.deleteBranchTitle" : "remote.deleteTagTitle", { name, remote }),
      description: this.t("remote.deleteDescription"),
      confirmLabel: this.t("remote.delete"),
      danger: true,
    })
    if (!ok) return
    return this.ops.network(path, "deleteRemote", async (run) => {
      await this.ctx.git.deleteRemoteRef(path, { remote, kind, name, ...this.ops.progress(run) })
      return this.t("remote.deleted", { name, remote })
    })
  }

  // ---------- теги ----------

  async deleteTag(path: string, name: string) {
    const ok = await this.ctx.ui.confirm({
      title: this.t("tag.deleteTitle", { name }),
      description: this.t("tag.deleteDescription"),
      confirmLabel: this.t("tag.delete"),
    })
    if (!ok) return
    try {
      await this.ctx.git.deleteTag(path, name)
      this.done("tag.deleted", { name })
    } catch (e) {
      this.toastError("error.deleteTag", e)
    }
  }

  /** Удалённый репозиторий для тегов; нет ни одного — уведомление. */
  async remoteFor(path: string): Promise<string | null> {
    const remotes = await this.ctx.git.remotes(path).catch(() => [])
    const upstream = this.repos.repoOf(path)?.trees.find((t) => t.wt.path === path)?.info?.upstream?.name ?? null
    const remote = pickRemote(remotes, upstream)
    if (!remote) this.ctx.ui.toast(this.t("remote.none"), { kind: "warning" })
    return remote
  }

  async pushTags(path: string, tag?: string) {
    const remote = await this.remoteFor(path)
    if (!remote) return
    return this.ops.network(path, "pushTags", async (run) => {
      await this.ctx.git.pushTags(path, { remote, tag, ...this.ops.progress(run) })
      return this.t(tag ? "tag.pushed" : "tag.pushedAll", { name: tag ?? "", remote })
    })
  }

  async deleteRemoteTag(path: string, name: string) {
    const remote = await this.remoteFor(path)
    if (remote) await this.deleteRemote(path, remote, "tag", name)
  }

  refs(path: string) {
    return this.refsOf(path)
  }
}
