/**
 * Изменяющие операции плагина: подготовка, отмена изменений, коммит, fetch/pull/push/sync.
 * Состояние — по рабочим каталогам: идущая операция (прогресс, отмена) и плашка с ошибкой.
 */
import { GitError, type GitPullMode, type PluginContext } from "@nakama/plugin-api"

import { shortOid } from "./format.ts"
import { Observable } from "./observable.ts"
import type { Repos } from "./repos.ts"

export type OpKind = "fetch" | "pull" | "push" | "sync" | "commit" | "pushTags" | "deleteRemote"
export const PULL_MODE_DEFAULT: GitPullMode = "ff-only"

export interface Running {
  kind: OpKind
  /** Шаг sync, который идёт сейчас. */
  step?: "fetch" | "pull" | "push"
  /** Последняя строка прогресса git. */
  progress: string
  abort: AbortController
}

/** Что можно сделать прямо из плашки ошибки. */
export type ProblemAction =
  | { kind: "publish"; remote: string }
  | { kind: "pullAndPush" }
  | { kind: "forcePush" }
  | { kind: "pull"; mode: GitPullMode }
  | { kind: "showChanges" }

export interface Problem {
  op: OpKind
  /** Код `GitError` (`rejected`, `auth`, …) или `failed`. */
  code: string
  /** Вывод git — в раскрывающемся блоке. */
  detail: string
  actions: ProblemAction[]
}

/** Действия для ошибки: чистая логика (тесты в Node). */
export function actionsFor(code: string, ctx: { remotes: string[]; branch: string | null }): ProblemAction[] {
  switch (code) {
    case "no_upstream":
      return ctx.branch ? ctx.remotes.slice(0, 3).map((remote) => ({ kind: "publish" as const, remote })) : []
    case "rejected":
      return [{ kind: "pullAndPush" }, { kind: "forcePush" }]
    case "diverged":
      return [
        { kind: "pull", mode: "rebase" },
        { kind: "pull", mode: "merge" },
      ]
    case "conflict":
      return [{ kind: "showChanges" }]
    default:
      return []
  }
}

/** Куда отправить или откуда получить. */
export type RemoteTarget =
  /** По отслеживаемой ветке (`git push` / `git pull` без аргументов). */
  | { kind: "upstream" }
  /** В ветку с тем же именем на этом удалённом; `setUpstream` — сделать её отслеживаемой. */
  | { kind: "remote"; remote: string; setUpstream: boolean }
  /** Удалённых несколько, а отслеживаемой ветки нет — спросить. */
  | { kind: "choose"; remotes: string[] }
  /** Удалённых нет. */
  | { kind: "none" }

/**
 * Выбор удалённого репозитория для push/pull/sync (чистая логика).
 * `explicit` — пользователь выбрал удалённый сам (стрелка у кнопки).
 */
export function pickTarget(upstream: string | null, remotes: readonly string[], explicit?: string): RemoteTarget {
  const own = upstream ? upstream.slice(0, upstream.indexOf("/")) : null
  if (explicit) return explicit === own ? { kind: "upstream" } : { kind: "remote", remote: explicit, setUpstream: !upstream }
  if (upstream) return { kind: "upstream" }
  if (remotes.length === 0) return { kind: "none" }
  if (remotes.length === 1) return { kind: "remote", remote: remotes[0], setUpstream: true }
  return { kind: "choose", remotes: [...remotes] }
}

/** Открытый выбор удалённого у кнопки операции. */
export interface Choosing {
  path: string
  op: "push" | "pull" | "sync"
  remotes: string[]
  /** Удалённый отслеживаемой ветки (отмечается в списке). */
  current: string | null
  /** Только у push: отмеченные параметры — с ними уйдёт push в любой выбранный удалённый. */
  flags: PushFlags
}

/** Push с параметрами — флажки под списком удалённых у стрелки ▾ кнопки Push (сочетаются). */
export const PUSH_VARIANTS = ["forceWithLease", "noVerify", "followTags"] as const
export type PushVariant = (typeof PUSH_VARIANTS)[number]
export type PushFlags = Partial<Record<PushVariant, boolean>>
export const PUSH_FLAG: Record<PushVariant, string> = {
  forceWithLease: "--force-with-lease",
  noVerify: "--no-verify",
  followTags: "--follow-tags",
}

/** Переключить флажок; в результате — только включённые, в порядке `PUSH_VARIANTS`. */
export function togglePushFlag(flags: PushFlags, variant: PushVariant): PushFlags {
  const next: PushFlags = {}
  for (const v of PUSH_VARIANTS) if (v === variant ? !flags[v] : flags[v]) next[v] = true
  return next
}

/** Флаги git для подписи кнопки: `--no-verify --follow-tags`. */
export function pushFlagList(flags: PushFlags): string[] {
  return PUSH_VARIANTS.filter((v) => flags[v]).map((v) => PUSH_FLAG[v])
}

/** Ошибку отмены не показываем: пользователь сам остановил операцию. */
const isCancel = (e: unknown) => e instanceof GitError && e.code === "cancelled"

export class Ops extends Observable {
  running = new Map<string, Running>()
  problems = new Map<string, Problem>()
  /** Черновики сообщений коммита по рабочим каталогам. */
  drafts = new Map<string, string>()
  /** Растёт, когда черновик задали не из поля (squash, отменённый коммит): поле перечитывает его. */
  draftRevision = 0
  /** Список «куда / откуда» у кнопки Push, Pull или Sync. */
  choosing: Choosing | null = null
  /** Открыть настройки репозитория (удалённых нет — предложить добавить). */
  openSettings: (path: string) => void = () => {}

  private ctx: PluginContext
  private repos: Repos
  /** Открыть вкладку «Изменения» (конфликты). */
  private showChanges: () => void

  // Без свойств-параметров конструктора: файл импортируют тесты под node --test.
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

  dismiss(path: string) {
    if (this.problems.delete(path)) this.notify()
  }

  // ---------- файлы ----------

  async stage(path: string, files: string[]) {
    try {
      await this.ctx.git.stage(path, files)
    } catch (e) {
      this.toastError("error.stage", e)
    }
  }

  async unstage(path: string, files: string[]) {
    try {
      await this.ctx.git.unstage(path, files)
    } catch (e) {
      this.toastError("error.unstage", e)
    }
  }

  /** Отменить изменения после подтверждения; `untracked` — сколько из них новые (уйдут в корзину). */
  async discard(path: string, files: string[], untracked: number) {
    const one = files.length === 1
    const ok = await this.ctx.ui.confirm({
      title: one ? this.t("discard.titleOne", { name: files[0] }) : this.t("discard.title", { n: files.length }),
      description: untracked === files.length ? this.t("discard.trash") : this.t("discard.warning"),
      confirmLabel: this.t("discard.confirm"),
      danger: true,
    })
    if (!ok) return
    try {
      await this.ctx.git.discard(path, files)
    } catch (e) {
      this.toastError("error.discard", e)
    }
  }

  // ---------- коммит ----------

  /** Подставить сообщение в черновик, только если он пуст: набранный текст не теряем. */
  suggestDraft(path: string, message: string) {
    if ((this.drafts.get(path) ?? "").trim()) return
    this.drafts.set(path, message)
    this.draftRevision++
    this.notify()
  }

  /** Последнее сообщение — для amend. */
  async lastMessage(path: string): Promise<string> {
    const oid = this.repos.list.flatMap((r) => r.trees).find((t) => t.wt.path === path)?.info?.head.oid
    if (!oid) return ""
    try {
      return (await this.ctx.git.commit(path, oid)).message
    } catch {
      return ""
    }
  }

  /** Коммит подготовленного; `true` — получилось (черновик очищен). */
  async commit(path: string, message: string, amend: boolean): Promise<boolean> {
    if (this.running.has(path)) return false
    const abort = new AbortController()
    this.running.set(path, { kind: "commit", progress: "", abort })
    this.problems.delete(path)
    this.notify()
    try {
      const res = await this.ctx.git.createCommit(path, { message, amend, signal: abort.signal })
      this.drafts.delete(path)
      this.ctx.ui.toast(this.t(amend ? "commit.amended" : "commit.done", { oid: shortOid(res.oid) }), { kind: "success" })
      return true
    } catch (e) {
      if (!isCancel(e)) this.toastError("error.commit", e)
      return false
    } finally {
      this.running.delete(path)
      this.notify()
    }
  }

  // ---------- сеть ----------

  cancel(path: string) {
    this.running.get(path)?.abort.abort()
  }

  private pullMode(): GitPullMode {
    return this.ctx.settings.get<GitPullMode>("pullMode", PULL_MODE_DEFAULT)
  }

  /** Одна сетевая операция рабочего каталога: прогресс, отмена, плашка при ошибке. */
  async network(path: string, kind: OpKind, work: (run: Running) => Promise<string | null>) {
    if (this.running.has(path)) return
    const run: Running = { kind, progress: "", abort: new AbortController() }
    this.running.set(path, run)
    this.problems.delete(path)
    this.notify()
    try {
      const done = await work(run)
      if (done) this.ctx.ui.toast(done, { kind: "success" })
    } catch (e) {
      if (!isCancel(e)) await this.fail(path, run.step ?? kind, e)
    } finally {
      this.running.delete(path)
      this.notify()
      // Ветки и счётчики ↑↓ — сразу, не дожидаясь наблюдателя.
      void this.repos.refreshAll()
    }
  }

  private async fail(path: string, op: OpKind, e: unknown) {
    const code = e instanceof GitError ? e.code : "failed"
    const detail = e instanceof GitError ? e.stderr || e.message : String(e)
    const branch = this.tree(path)?.info?.head.branch ?? null
    let remotes: string[] = []
    if (code === "no_upstream") remotes = await this.ctx.git.remotes(path).catch(() => [])
    this.problems.set(path, { op, code, detail, actions: actionsFor(code, { remotes, branch }) })
  }

  private tree(path: string) {
    return this.repos.list.flatMap((r) => r.trees).find((t) => t.wt.path === path)
  }

  private step(run: Running, step: Running["step"]) {
    run.step = step
    run.progress = ""
    this.notify()
  }

  progress(run: Running) {
    return {
      signal: run.abort.signal,
      onProgress: (line: string) => {
        run.progress = line
        this.notify()
      },
    }
  }

  fetch(path: string) {
    return this.network(path, "fetch", async (run) => {
      await this.ctx.git.fetch(path, { prune: this.ctx.settings.get("fetchPrune", true), ...this.progress(run) })
      return this.t("done.fetch")
    })
  }

  /** Удалённые и отслеживаемая ветка рабочего каталога → куда идти. */
  private async target(path: string, explicit?: string): Promise<RemoteTarget> {
    const upstream = this.tree(path)?.info?.upstream?.name ?? null
    const remotes = explicit || upstream ? [] : await this.ctx.git.remotes(path).catch(() => [])
    return pickTarget(upstream, remotes, explicit)
  }

  /** Показать выбор удалённого у кнопки (`explicit` — стрелка ▾: выбор всегда). */
  async choose(path: string, op: Choosing["op"], flags: PushFlags = {}) {
    const remotes = await this.ctx.git.remotes(path).catch(() => [])
    if (remotes.length === 0) return this.noRemotes(path)
    const upstream = this.tree(path)?.info?.upstream?.name ?? null
    this.choosing = { path, op, remotes, current: upstream ? upstream.slice(0, upstream.indexOf("/")) : null, flags }
    this.notify()
  }

  /** Флажок параметра push в открытом списке. */
  togglePushFlag(variant: PushVariant) {
    const c = this.choosing
    if (!c || c.op !== "push") return
    this.choosing = { ...c, flags: togglePushFlag(c.flags, variant) }
    this.notify()
  }

  closeChooser() {
    if (!this.choosing) return
    this.choosing = null
    this.notify()
  }

  /** Выбрали удалённый в списке. */
  chosen(remote: string) {
    const c = this.choosing
    if (!c) return
    this.choosing = null
    this.notify()
    if (c.op === "push") return this.push(c.path, { ...c.flags, remote })
    if (c.op === "pull") return this.pull(c.path, undefined, remote)
    return this.sync(c.path, remote)
  }

  private noRemotes(path: string) {
    this.ctx.ui.toast(this.t("remote.none"), {
      kind: "warning",
      description: this.t("remote.noneHint"),
      action: { label: this.t("settings.open"), onSelect: () => this.openSettings(path) },
    })
  }

  /** Цель известна — вернуть её; нет удалённых или их надо выбрать — показать и вернуть `null`. */
  private async resolve(path: string, op: Choosing["op"], explicit?: string, flags?: PushFlags) {
    const target = await this.target(path, explicit)
    if (target.kind === "none") {
      this.noRemotes(path)
      return null
    }
    if (target.kind === "choose") {
      // Флажки push не теряются: выбранный удалённый получит push с ними же.
      await this.choose(path, op, flags)
      return null
    }
    return target
  }

  async pull(path: string, mode: GitPullMode = this.pullMode(), remote?: string) {
    const target = await this.resolve(path, "pull", remote)
    if (!target) return
    const branch = this.tree(path)?.info?.head.branch ?? undefined
    return this.network(path, "pull", async (run) => {
      const from = target.kind === "remote" && branch ? { remote: target.remote, branch } : {}
      await this.ctx.git.pull(path, { mode, ...from, ...this.progress(run) })
      return this.t("done.pull")
    })
  }

  async push(path: string, options: PushFlags & { publish?: string; remote?: string } = {}) {
    const flags: PushFlags = { forceWithLease: options.forceWithLease, noVerify: options.noVerify, followTags: options.followTags }
    const target = await this.resolve(path, "push", options.publish ?? options.remote, flags)
    if (!target) return
    const branch = this.tree(path)?.info?.head.branch ?? undefined
    return this.network(path, "push", async (run) => {
      if (flags.forceWithLease) {
        const ok = await this.ctx.ui.confirm({
          title: this.t("force.title", { branch: branch ?? "HEAD" }),
          description: this.t("force.description"),
          confirmLabel: this.t("force.confirm"),
          danger: true,
        })
        if (!ok) return null
      }
      const to = target.kind === "remote" && branch ? { remote: target.remote, branch, setUpstream: target.setUpstream } : {}
      await this.ctx.git.push(path, { ...to, ...flags, ...this.progress(run) })
      if (target.kind === "remote") return this.t(target.setUpstream ? "done.publish" : "done.pushTo", { remote: target.remote })
      return this.t("done.push")
    })
  }

  /** Кнопка «Отправить» под флажками у стрелки ▾: туда же, куда обычный Push, с отмеченными параметрами. */
  pushWithFlags(path: string) {
    const flags = this.choosing?.op === "push" ? this.choosing.flags : {}
    this.closeChooser()
    return this.push(path, flags)
  }

  /**
   * Sync: fetch → pull (если есть что получать) → push (если есть что отправлять).
   * Без отслеживаемой ветки — как Push: в выбранный удалённый, и ветка начинает его отслеживать.
   */
  async sync(path: string, remote?: string) {
    const target = await this.resolve(path, "sync", remote)
    if (!target) return
    const branch = this.tree(path)?.info?.head.branch ?? undefined
    return this.network(path, "sync", async (run) => {
      this.step(run, "fetch")
      await this.ctx.git.fetch(path, { prune: this.ctx.settings.get("fetchPrune", true), ...this.progress(run) })
      if (target.kind === "remote" && target.setUpstream) {
        if (!branch) throw new GitError("no_upstream", "detached HEAD has no upstream")
        this.step(run, "push")
        await this.ctx.git.push(path, { remote: target.remote, branch, setUpstream: true, ...this.progress(run) })
        return this.t("done.publish", { remote: target.remote })
      }
      let info = await this.ctx.git.info(path)
      if (!info.upstream) throw new GitError("no_upstream", "the branch has no upstream")
      if (info.upstream.behind > 0) {
        this.step(run, "pull")
        await this.ctx.git.pull(path, { mode: this.pullMode(), ...this.progress(run) })
        info = await this.ctx.git.info(path)
      }
      if (info.upstream && info.upstream.ahead > 0) {
        this.step(run, "push")
        await this.ctx.git.push(path, this.progress(run))
      }
      return this.t("done.sync")
    })
  }

  /** Действие из плашки ошибки. */
  act(path: string, action: ProblemAction) {
    this.dismiss(path)
    switch (action.kind) {
      case "publish":
        return this.push(path, { publish: action.remote })
      case "pullAndPush":
        return this.sync(path)
      case "forcePush":
        return this.push(path, { forceWithLease: true })
      case "pull":
        return this.pull(path, action.mode)
      case "showChanges":
        return this.showChanges()
    }
  }
}
