/**
 * Операции над историей (merge, rebase, cherry-pick, revert, reset, отмена, удаление и
 * смена сообщения неотправленного коммита), незавершённая операция
 * (продолжить, пропустить, прервать), конфликты, stash и частичное индексирование.
 * Подтверждения и уведомления — здесь; UI только вызывает методы.
 */
import {
  GitError,
  type GitCommitDetails,
  type GitMergeMode,
  type GitOperation,
  type GitResetMode,
  type GitStash,
  type GitStepResult,
  type PluginContext,
} from "@nakama/plugin-api"

import { shortOid } from "./format.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

export const MERGE_MODES: readonly GitMergeMode[] = ["ff", "no-ff", "squash"]
export const MERGE_MODE_DEFAULT: GitMergeMode = "ff"

/** Форма диалога «Слияние». Выбор режима и флажка запоминается для следующего раза. */
export interface MergeForm {
  path: string
  rev: string
  /** Что сливаем — для подписей. */
  label: string
  into: string
  mode: GitMergeMode
  /** Остановиться перед коммитом слияния; у squash не показывается — коммита нет и так. */
  noCommit: boolean
}

/** Форма диалога «Изменить сообщение коммита». */
export interface RewordForm {
  path: string
  oid: string
  message: string
  /** Сообщение до правки: не изменилось — сохранять нечего. */
  original: string
}

/** Список файлов для подтверждения: первые 8 столбиком и «…и ещё N». */
export function fileList(paths: readonly string[], more: (n: number) => string): string {
  const shown = paths.slice(0, 8).join("\n")
  return paths.length > 8 ? `${shown}\n${more(paths.length - 8)}` : shown
}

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
  /** Открытый диалог «Слияние». */
  mergeForm: MergeForm | null = null
  /** Открытый диалог «Изменить сообщение». */
  rewordForm: RewordForm | null = null
  /** Сообщение коммита изменено — у него новый хеш; задаёт main.tsx (выбрать его в истории). */
  onReworded: (path: string, oid: string, created: string) => void = () => {}
  /** Предложить текст черновика коммита (squash, отменённый коммит); задаёт main.tsx. */
  suggestDraft: (path: string, message: string) => void = () => {}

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

  /**
   * Запустить шаг: остановка — предупреждение и переход к «Изменениям», ошибка — уведомление.
   * `handle` — свой разбор итога; вернул `true` — обычные уведомления не нужны.
   */
  private async run(
    path: string,
    errorKey: string,
    doneKey: string,
    vars: Record<string, string>,
    work: () => Promise<GitStepResult>,
    handle?: (r: GitStepResult) => Promise<boolean>,
  ) {
    if (this.busy) return
    this.busy = true
    this.notify()
    try {
      const r = await work()
      if (handle && (await handle(r))) {
        // уведомил сам
      } else if (r.stopped) {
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

  // ---------- слияние ----------

  /** Диалог «Слияние» с выбором режима; открывает страницу рабочего каталога. */
  openMerge(path: string, rev: string, label = rev) {
    const saved = this.ctx.settings.get<GitMergeMode>("mergeMode", MERGE_MODE_DEFAULT)
    this.repos.select(path)
    this.mergeForm = {
      path,
      rev,
      label,
      into: this.branchOf(path) ?? "HEAD",
      mode: MERGE_MODES.includes(saved) ? saved : MERGE_MODE_DEFAULT,
      noCommit: this.ctx.settings.get<boolean>("mergeNoCommit", false),
    }
    this.notify()
  }

  updateMerge(patch: Partial<Pick<MergeForm, "mode" | "noCommit">>) {
    if (!this.mergeForm) return
    this.mergeForm = { ...this.mergeForm, ...patch }
    this.notify()
  }

  closeMerge() {
    this.mergeForm = null
    this.notify()
  }

  /** Слить с выбранными в диалоге опциями и запомнить их. */
  async submitMerge() {
    const f = this.mergeForm
    if (!f || this.busy) return
    this.ctx.settings.set("mergeMode", f.mode)
    this.ctx.settings.set("mergeNoCommit", f.noCommit)
    this.mergeForm = null
    const { path, rev, mode } = f
    const noCommit = mode !== "squash" && f.noCommit
    const vars = { name: f.label, into: f.into }
    return this.run(path, "error.merge", "done.merge", vars, () => this.ctx.git.merge(path, { rev, mode, noCommit }), async (r) => {
      if (mode === "squash") {
        if (r.message === undefined) {
          this.ctx.ui.toast(this.t("merge.upToDate", vars))
        } else {
          this.suggestDraft(path, r.message)
          this.ctx.ui.toast(this.t("done.squash", vars), { kind: "success", description: this.t("done.squashHint") })
          this.showChanges()
        }
        return true
      }
      if (r.stopped !== "merge" || !noCommit) return false
      // Остановился сам (`--no-commit`) или из-за конфликтов — разные подсказки.
      const status = await this.ctx.git.status(path).catch(() => null)
      if (status?.files.some((file) => file.kind === "unmerged")) return false
      this.ctx.ui.toast(this.t("done.mergePrepared", vars), { kind: "success", description: this.t("done.mergePreparedHint") })
      this.showChanges()
      return true
    })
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

  // ---------- отмена неотправленного коммита ----------

  /** Последний коммит уходит из ветки, его изменения — снова подготовлены, сообщение — в черновик. */
  async undoCommit(path: string, oid: string, parent: string) {
    const branch = this.branchOf(path) ?? "HEAD"
    const ok = await this.ctx.ui.confirm({
      title: this.t("undo.title", { oid: shortOid(oid) }),
      description: this.t("undo.description", { branch }),
      confirmLabel: this.t("undo.confirm"),
    })
    if (!ok) return
    const message = await this.ctx.git.commit(path, oid).then((c) => c.message, () => "")
    try {
      await this.ctx.git.reset(path, parent, "soft")
      if (message) this.suggestDraft(path, message)
      this.ctx.ui.toast(this.t("done.undo", { oid: shortOid(oid) }), { kind: "success", description: this.t("done.undoHint") })
      this.showChanges()
    } catch (e) {
      this.toastError("error.undo", e)
    }
    await this.refresh(path)
  }

  /** Удалить коммит вместе с изменениями (красное подтверждение со списком файлов); `later` — сколько коммитов после него. */
  async dropCommit(path: string, oid: string, later: number) {
    const branch = this.branchOf(path) ?? "HEAD"
    let commit: GitCommitDetails
    try {
      commit = await this.ctx.git.commit(path, oid)
    } catch (e) {
      return this.toastError("error.drop", e)
    }
    const subject = commit.message.split("\n")[0]
    const files = commit.files.map((f) => f.path)
    const parts = [
      subject,
      this.t("drop.description", { branch }),
      files.length ? `${this.t("drop.files", { n: files.length })}\n${fileList(files, (n) => this.t("worktree.more", { n }))}` : "",
      later > 0 ? this.t("drop.later", { n: later }) : "",
    ]
    const ok = await this.ctx.ui.confirm({
      title: this.t("drop.title", { oid: shortOid(oid) }),
      description: parts.filter(Boolean).join("\n\n"),
      confirmLabel: this.t("drop.confirm"),
      danger: true,
    })
    if (!ok) return
    return this.run(path, "error.drop", "done.drop", { oid: shortOid(oid) }, () => this.ctx.git.dropCommit(path, oid))
  }

  // ---------- сообщение неотправленного коммита ----------

  /** Открыть диалог с текущим сообщением коммита. */
  async openReword(path: string, oid: string) {
    let message: string
    try {
      message = (await this.ctx.git.commit(path, oid)).message
    } catch (e) {
      return this.toastError("error.reword", e)
    }
    this.rewordForm = { path, oid, message, original: message }
    this.notify()
  }

  updateReword(message: string) {
    if (!this.rewordForm) return
    this.rewordForm = { ...this.rewordForm, message }
    this.notify()
  }

  closeReword() {
    this.rewordForm = null
    this.notify()
  }

  /** Сохранить сообщение: коммит и более поздние пересоздаются, рабочий каталог не меняется. */
  async submitReword() {
    const f = this.rewordForm
    if (!f || this.busy || f.message.trim() === "") return
    if (f.message.trim() === f.original.trim()) return this.closeReword()
    this.rewordForm = null
    this.busy = true
    this.notify()
    try {
      const created = await this.ctx.git.rewordCommit(f.path, f.oid, f.message)
      this.ctx.ui.toast(this.t("done.reword", { oid: shortOid(f.oid), created: shortOid(created) }), { kind: "success" })
      this.onReworded(f.path, f.oid, created)
    } catch (e) {
      // Ошибка — диалог с введённым текстом возвращается, чтобы его не набирать заново.
      this.rewordForm = f
      if (e instanceof GitError && e.code === "busy") this.ctx.ui.toast(this.t("error.reword"), { kind: "error", description: this.t("seq.busy") })
      else this.toastError("error.reword", e)
    } finally {
      this.busy = false
      this.notify()
      await this.refresh(f.path)
    }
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

  /** Показать запись stash: страница рабочего каталога, вкладка «Изменения» (diff файла — справа). */
  revealStash(path: string) {
    this.repos.select(path)
    this.showChanges()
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
