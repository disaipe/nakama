/** Меню веток, удалённых веток, тегов и коммитов — общие для левой панели и истории. */
import type { GitCommit, GitRef, MenuItem, PluginContext } from "@nakama/plugin-api"
import {
  ArrowRightLeftIcon,
  CloudOffIcon,
  CloudUploadIcon,
  CopyIcon,
  FolderGit2Icon,
  GitBranchPlusIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  RotateCcwIcon,
  CherryIcon,
  UndoDotIcon,
  Undo2Icon,
  LinkIcon,
  PencilIcon,
  StarIcon,
  StarOffIcon,
  TagIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react"

import { localName, trackCandidate, type Branches } from "./branches.ts"
import type { Favorites } from "./favorites.ts"
import type { Repos } from "./repos.ts"
import type { Sequence } from "./sequence.ts"
import type { Worktrees } from "./worktrees.ts"

export function createRefMenus(ctx: PluginContext, repos: Repos, branches: Branches, worktrees: Worktrees, seq: Sequence, favorites: Favorites) {
  /**
   * «Слить в текущую» и «Перенести текущую на»: нужна текущая ветка (не detached), не та же самая
   * ревизия и нет незавершённой операции.
   */
  function integrate(path: string, rev: string, label: string, same: boolean): MenuItem[] {
    const current = seq.branchOf(path)
    const blocked = !current || same || seq.operationOf(path) !== null
    return [
      {
        label: () => ctx.i18n.t("menu.mergeInto", { name: label, into: current ?? "HEAD" }),
        icon: GitMergeIcon,
        disabled: blocked,
        onSelect: () => seq.openMerge(path, rev, label),
      },
      {
        label: () => ctx.i18n.t("menu.rebaseOnto", { branch: current ?? "HEAD", onto: label }),
        icon: GitPullRequestArrowIcon,
        disabled: blocked,
        onSelect: () => void seq.rebase(path, rev, label),
      },
    ]
  }

  const t = (key: string, vars?: Record<string, string | number>) => () => ctx.i18n.t(key, vars)
  const remoteOf = (short: string) => short.slice(0, short.indexOf("/"))
  /** «В избранное» / «Убрать из избранного» для ветки `ref` (полное имя). */
  function favoriteItem(path: string, ref: string): MenuItem[] {
    const repo = repos.repoOf(path)?.repo.path
    if (!repo) return []
    const on = favorites.has(repo, ref)
    return [{ label: t(on ? "menu.unfavorite" : "menu.favorite"), icon: on ? StarOffIcon : StarIcon, onSelect: () => favorites.toggle(repo, ref) }]
  }
  const remotesIn = (refs: readonly GitRef[]) => [...new Set(refs.filter((r) => r.kind === "remote").map((r) => remoteOf(r.short)))]

  /** Локальная ветка `name` в рабочем каталоге `path`. */
  function branchMenu(path: string, name: string, options: { rename?: () => void } = {}): MenuItem[] {
    const refs = branches.refs(path)
    const ref = refs.find((r) => r.kind === "branch" && r.short === name)
    const current = repos.repoOf(path)?.trees.find((tr) => tr.wt.path === path)?.info?.head.branch === name
    const elsewhere = branches.worktreeWith(path, name)
    const candidate = ref && !ref.upstream ? trackCandidate(refs, name, remotesIn(refs)) : null
    const items: MenuItem[] = [
      {
        label: elsewhere && elsewhere !== path ? t("menu.openWorktree") : t("menu.switch"),
        icon: ArrowRightLeftIcon,
        disabled: current,
        onSelect: () => void branches.switch(path, { branch: name }),
      },
      { label: t("menu.newBranchFrom", { name }), icon: GitBranchPlusIcon, onSelect: () => ref && branches.openForm("branch", path, ref.oid, name) },
    ]
    // Ветку, выбранную в каком-то рабочем каталоге, второй раз git не выберет — тогда «Открыть worktree» выше.
    if (!elsewhere)
      items.push({ label: t("menu.newWorktree"), icon: FolderGit2Icon, onSelect: () => void worktrees.openAdd(path, { kind: "branch", name }) })
    items.push(...integrate(path, name, name, current))
    items.push(...favoriteItem(path, `refs/heads/${name}`))
    if (options.rename) items.push({ label: t("menu.rename"), icon: PencilIcon, shortcut: "F2", onSelect: options.rename })
    if (candidate) items.push({ label: t("menu.track", { upstream: candidate }), icon: LinkIcon, onSelect: () => void branches.setUpstream(path, name, candidate) })
    if (ref?.upstream)
      items.push({ label: t("menu.untrack", { upstream: ref.upstream }), icon: UnlinkIcon, onSelect: () => void branches.setUpstream(path, name, null) })
    items.push(
      { label: t("menu.copyName"), icon: CopyIcon, onSelect: () => void repos.copy(name, "copiedText") },
      { type: "separator" },
      {
        label: t("menu.deleteBranch"),
        icon: Trash2Icon,
        danger: true,
        // Выбранную ветку (здесь или в другом worktree) git не удалит.
        disabled: current || !!elsewhere,
        shortcut: "Del",
        onSelect: () => void branches.deleteBranch(path, name),
      },
    )
    return items
  }

  /** Удалённая ветка `origin/x`. */
  function remoteMenu(path: string, short: string): MenuItem[] {
    const ref = branches.refs(path).find((r) => r.kind === "remote" && r.short === short)
    const local = localName(short)
    const hasLocal = branches.refs(path).some((r) => r.kind === "branch" && r.short === local)
    return [
      {
        label: hasLocal ? t("menu.switchTo", { name: local }) : t("menu.checkoutRemote", { name: local }),
        icon: ArrowRightLeftIcon,
        onSelect: () => void branches.switch(path, hasLocal ? { branch: local } : { remote: short }),
      },
      {
        label: t("menu.newWorktree"),
        icon: FolderGit2Icon,
        // Локальная ветка уже есть — worktree для неё (или переход к уже открытому).
        onSelect: () => void worktrees.openAdd(path, hasLocal ? { kind: "branch", name: local } : { kind: "remote", short }),
      },
      { label: t("menu.newBranchFrom", { name: short }), icon: GitBranchPlusIcon, onSelect: () => ref && branches.openForm("branch", path, ref.oid, short) },
      ...integrate(path, short, short, false),
      ...favoriteItem(path, `refs/remotes/${short}`),
      { label: t("menu.copyName"), icon: CopyIcon, onSelect: () => void repos.copy(short, "copiedText") },
      { type: "separator" },
      {
        label: t("menu.deleteRemoteBranch", { remote: remoteOf(short) }),
        icon: CloudOffIcon,
        danger: true,
        onSelect: () => void branches.deleteRemote(path, remoteOf(short), "branch", local),
      },
    ]
  }

  function tagMenu(path: string, name: string): MenuItem[] {
    const ref = branches.refs(path).find((r) => r.kind === "tag" && r.short === name)
    return [
      { label: t("menu.pushTag"), icon: CloudUploadIcon, onSelect: () => void branches.pushTags(path, name) },
      { label: t("menu.pushAllTags"), icon: CloudUploadIcon, onSelect: () => void branches.pushTags(path) },
      { label: t("menu.newBranchFrom", { name }), icon: GitBranchPlusIcon, onSelect: () => ref && branches.openForm("branch", path, ref.oid, name) },
      integrate(path, name, name, false)[0],
      { label: t("menu.copyName"), icon: CopyIcon, onSelect: () => void repos.copy(name, "copiedText") },
      { type: "separator" },
      { label: t("menu.deleteTag"), icon: Trash2Icon, danger: true, onSelect: () => void branches.deleteTag(path, name) },
      { label: t("menu.deleteRemoteTag"), icon: CloudOffIcon, danger: true, onSelect: () => void branches.deleteRemoteTag(path, name) },
    ]
  }

  /** Пункты для коммита истории (перед копированием); `local` — неотправленные коммиты текущей ветки, от HEAD. */
  function commitItems(path: string, commit: GitCommit, local: readonly string[]): MenuItem[] {
    const oid = commit.oid
    return [
      { label: t("menu.newBranchHere"), icon: GitBranchPlusIcon, onSelect: () => branches.openForm("branch", path, oid) },
      { label: t("menu.newTagHere"), icon: TagIcon, onSelect: () => branches.openForm("tag", path, oid) },
      { label: t("menu.checkoutCommit"), icon: ArrowRightLeftIcon, onSelect: () => void branches.switch(path, { detach: oid }) },
      { label: t("menu.newWorktree"), icon: FolderGit2Icon, onSelect: () => void worktrees.openAdd(path, { kind: "commit", oid }) },
      { type: "separator" },
      ...historyItems(path, oid),
      ...localItems(path, commit, local),
      { type: "separator" },
    ]
  }

  /**
   * Для неотправленных коммитов текущей ветки: «Изменить сообщение», «Отменить последний коммит»
   * (только HEAD, изменения вернутся в подготовленные) и «Удалить коммит» (с изменениями, не корневой).
   */
  function localItems(path: string, commit: GitCommit, local: readonly string[]): MenuItem[] {
    const index = local.indexOf(commit.oid)
    const parent = commit.parents[0]
    if (index < 0 || !seq.branchOf(path)) return []
    const busy = seq.operationOf(path) !== null
    const head = repos.repoOf(path)?.trees.find((tr) => tr.wt.path === path)?.info?.head.oid
    const items: MenuItem[] = [
      { type: "separator" },
      { label: t("menu.rewordCommit"), icon: PencilIcon, disabled: busy, onSelect: () => void seq.openReword(path, commit.oid) },
    ]
    if (!parent) return items
    if (head === commit.oid)
      items.push({ label: t("menu.undoCommit"), icon: Undo2Icon, disabled: busy, onSelect: () => void seq.undoCommit(path, commit.oid, parent) })
    items.push({
      label: t("menu.dropCommit"),
      icon: Trash2Icon,
      danger: true,
      disabled: busy,
      onSelect: () => void seq.dropCommit(path, commit.oid, index),
    })
    return items
  }

  /** Cherry-pick, revert, reset — для коммита истории. */
  function historyItems(path: string, oid: string): MenuItem[] {
    const busy = seq.operationOf(path) !== null
    const head = repos.repoOf(path)?.trees.find((tr) => tr.wt.path === path)?.info?.head.oid
    const isHead = head === oid
    const branch = seq.branchOf(path) ?? "HEAD"
    return [
      { label: () => ctx.i18n.t("menu.cherryPick", { branch }), icon: CherryIcon, disabled: busy || isHead, onSelect: () => void seq.cherryPick(path, oid) },
      { label: t("menu.revert"), icon: UndoDotIcon, disabled: busy, onSelect: () => void seq.revert(path, oid) },
      {
        label: t("menu.reset", { branch }),
        icon: RotateCcwIcon,
        // На HEAD soft и mixed ничего не меняют; hard — сбросить незакоммиченные изменения.
        items: [
          { label: t("menu.resetSoft"), disabled: busy || isHead, onSelect: () => void seq.reset(path, oid, "soft") },
          { label: t("menu.resetMixed"), disabled: busy || isHead, onSelect: () => void seq.reset(path, oid, "mixed") },
          { label: t("menu.resetHard"), danger: true, disabled: busy, onSelect: () => void seq.reset(path, oid, "hard") },
        ],
      },
    ]
  }

  return { branchMenu, remoteMenu, tagMenu, commitItems }
}

export type RefMenus = ReturnType<typeof createRefMenus>
