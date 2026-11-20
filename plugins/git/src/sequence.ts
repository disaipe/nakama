/**
 * Операции над историей (merge, rebase, cherry-pick, revert, reset), незавершённая операция
 * (продолжить, пропустить, прервать), конфликты, stash и частичное индексирование.
 * Подтверждения и уведомления — здесь; UI только вызывает методы.
 */
import {
  GitError,
  type GitOperation,
  type GitResetMode,
  type GitStash,
  type GitStepResult,
  type PluginContext,
} from "@nakama/plugin-api"

import { shortOid } from "./format.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

export type MergeMode = "ff" | "no-ff"
export const MERGE_MODE_DEFAULT: MergeMode = "ff"

/** Что можно сделать с незавершённой операцией. */
export function controlsFor(op: GitOperation | null, conflicts: number): { continue: boolean; skip: boolean; abort: boolean } {
  if (!op || op === "bisect") return { continue: false, skip: false, abort: false }
  return { continue: conflicts === 0, skip: op !== "merge", abort: true }
}

/** Сообщение stash без служебного начала: `On main: текст` → `текст`, `WIP on main: abc текст` → как есть. */
export function stashTitle(message: string): string {
  const m = /^On [^:]+: (.*)$/.exec(message)
  return m ? m[1] : message
}

export class Sequence extends Observable {
  /** Записи stash по рабочим каталогам. */
  stashes = new Map<string, GitStash[]>()
  /** Идёт операция (кнопки недоступны). */
  busy = false

  private ctx: PluginContext
  private repos: Repos
  private showChanges: () => void

  constructor(ctx: PluginContext, repos: Repos, showChanges: () => void) {
    super()
    this.ctx = ctx
    this.repos = repos
    this.showChanges = showChanges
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

  private tree(path: string) {
    return this.repos.repoOf(path)?.trees.find((t) => t.wt.path === path)
  }

  /** Текущая ветка рабочего каталога (для подписей). */
  branchOf(path: string): string | null {
    return this.tree(path)?.info?.head.branch ?? null
  }

  operationOf(path: string): GitOperation | null {
    return this.tree(path)?.info?.operation ?? null
  }

  private async refresh(path: string) {
    const repo = this.repos.repoOf(path)?.repo.path
    if (repo) await this.repos.refresh(repo)
  }

  /** Запустить шаг: остановка — предупреждение и переход к «Изменениям», ошибка — уведомление. */
  private async run(path: string, errorKey: string, doneKey: string, vars: Record<string, string>, work: () => Promise<GitStepResult>) {
    if (this.busy) return
    this.busy = true
    this.notify()
    try {
      const r = await work()
      if (r.stopped) {
        this.ctx.ui.toast(this.t(`stopped.${r.stopped}`), { kind: "warning", description: this.t("stopped.hint") })
        this.showChanges()
      } else {
        this.ctx.ui.toast(this.t(doneKey, vars), { kind: "success" })
      }
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      if (code === "dirty") this.ctx.ui.toast(this.t(errorKey), { kind: "error", description: this.t("seq.dirty") })
      else if (code === "busy") this.ctx.ui.toast(this.t(errorKey), { kind: "error", description: this.t("seq.busy") })
      else this.toastError(errorKey, e)
    } finally {
      this.busy = false
      this.notify()
      await this.refresh(path)
    }
  }

  async merge(path: string, rev: string, label = rev) {
    const into = this.branchOf(path) ?? "HEAD"
    const noFf = this.ctx.settings.get<MergeMode>("mergeMode", MERGE_MODE_DEFAULT) === "no-ff"
    return this.run(path, "error.merge", "done.merge", { name: label, into }, () => this.ctx.git.merge(path, { rev, noFf }))
  }

  /** Перенести текущую ветку на `onto`: переписывает коммиты ветки — спросить. */
  async rebase(path: string, onto: string, label = onto) {
    const branch = this.branchOf(path)
    if (!branch) return
    const ok = await this.ctx.ui.confirm({
      title: this.t("rebase.title", { branch, onto: label }),
      description: this.t("rebase.description"),
      confirmLabel: this.t("rebase.confirm"),
    })
    if (!ok) return
    return this.run(path, "error.rebase", "done.rebase", { branch, onto: label }, () => this.ctx.git.rebase(path, onto))
  }

  cherryPick(path: string, oid: string) {
    return this.run(path, "error.cherryPick", "done.cherryPick", { oid: shortOid(oid) }, () => this.ctx.git.cherryPick(path, oid))
  }

  revert(path: string, oid: string) {
    return this.run(path, "error.revert", "done.revert", { oid: shortOid(oid) }, () => this.ctx.git.revert(path, oid))
  }

  async reset(path: string, oid: string, mode: GitResetMode) {
    const branch = this.branchOf(path) ?? "HEAD"
    const ok = await this.ctx.ui.confirm({
      title: this.t("reset.title", { branch, oid: shortOid(oid) }),
      description: this.t(`reset.${mode}Description`),
      confirmLabel: this.t("reset.confirm"),
      danger: mode === "hard",
    })
    if (!ok) return
    try {
      await this.ctx.git.reset(path, oid, mode)
      this.ctx.ui.toast(this.t("done.reset", { branch, oid: shortOid(oid) }), { kind: "success" })
    } catch (e) {
      this.toastError("error.reset", e)
    }
    await this.refresh(path)
  }

  /** Продолжить, пропустить, прервать (прервать — с подтверждением). */
  async control(path: string, action: "continue" | "skip" | "abort") {
    const op = this.operationOf(path)
    if (!op) return
    if (action === "abort") {
      const ok = await this.ctx.ui.confirm({
        title: this.t(`abort.${op}`),
        description: this.t("abort.description"),
        confirmLabel: this.t("abort.confirm"),
        danger: true,
      })
      if (!ok) return
    }
    return this.run(path, `error.${action}`, `done.${action}`, { op: this.t(`operation.${op}`) }, () => this.ctx.git.operation(path, action))
  }

  /** Конфликт файла: взять версию или отметить решённым. */
  async resolve(path: string, file: string, side?: "ours" | "theirs") {
    try {
      await this.ctx.git.resolve(path, file, side)
    } catch (e) {
      this.toastError("error.resolve", e)
    }
    await this.repos.refreshTrees(this.repos.repoOf(path)?.repo.path ?? path, [path])
  }

  // ---------- stash ----------

  async loadStashes(path: string) {
    try {
      this.stashes.set(path, await this.ctx.git.stashes(path))
    } catch (e) {
      this.ctx.log.warn("stashes", e)
    }
    this.notify()
  }

  async stashPush(path: string, options: { message?: string; includeUntracked: boolean }): Promise<boolean> {
    try {
      const saved = await this.ctx.git.stashPush(path, options)
      if (!saved) this.ctx.ui.toast(this.t("stash.nothing"))
      else this.ctx.ui.toast(this.t("stash.saved"), { kind: "success" })
      await this.loadStashes(path)
      await this.refresh(path)
      return saved
    } catch (e) {
      this.toastError("error.stash", e)
      return false
    }
  }

  async stashAction(path: string, entry: GitStash, action: "apply" | "pop" | "drop") {
    if (action === "drop") {
      const ok = await this.ctx.ui.confirm({
        title: this.t("stash.dropTitle", { name: stashTitle(entry.message) }),
        description: this.t("stash.dropDescription"),
        confirmLabel: this.t("stash.drop"),
        danger: true,
      })
      if (!ok) return
    }
    try {
      await this.ctx.git.stash(path, entry, action)
      this.ctx.ui.toast(this.t(`stash.done.${action}`), { kind: "success" })
    } catch (e) {
      const code = e instanceof GitError ? e.code : ""
      if (code === "conflict") {
        this.ctx.ui.toast(this.t("stash.conflict"), { kind: "warning", description: this.t("stash.conflictHint") })
      } else if (code === "dirty") {
        this.ctx.ui.toast(this.t("error.stashApply"), { kind: "error", description: this.t("stash.dirty") })
      } else this.toastError(action === "drop" ? "error.stashDrop" : "error.stashApply", e)
    }
    await this.loadStashes(path)
    await this.refresh(path)
  }

  // ---------- частичное индексирование ----------

  async applyPatch(path: string, file: string, patch: string, target: "stage" | "unstage" | "discard", lines: number) {
    if (target === "discard") {
      const ok = await this.ctx.ui.confirm({
        title: this.t("partial.discardTitle", { n: lines }),
        description: this.t("partial.discardDescription", { file }),
        confirmLabel: this.t("action.discard"),
        danger: true,
      })
      if (!ok) return false
    }
    try {
      await this.ctx.git.applyPatch(path, file, patch, target)
    } catch (e) {
      this.toastError("error.partial", e)
      return false
    }
    await this.repos.refreshTrees(this.repos.repoOf(path)?.repo.path ?? path, [path])
    return true
  }
}
