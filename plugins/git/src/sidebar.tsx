import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react"
import { sidebarPx, useSetting, useT, type GitCommitFile, type GitRef, type GitStash, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  ChevronRightIcon,
  CloudIcon,
  GitBranchIcon,
  CopyIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderMinusIcon,
  BrushCleaningIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderSearchIcon,
  LockIcon,
  LockOpenIcon,
  PackageOpenIcon,
  StarIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import type { Branches } from "./branches.ts"
import type { DiffStore } from "./diff-store.ts"
import { favoritesFirst, type Favorites } from "./favorites.ts"
import type { RefMenus } from "./ref-menus.ts"
import { stashTitle, type Sequence } from "./sequence.ts"
import type { Worktrees } from "./worktrees.ts"
import { REPO_PAGE, treeName, type RepoState, type Repos, type TreeState } from "./repos.ts"
import { useObservable } from "./observable.ts"
import { createAheadBehind, createHeadText } from "./status.tsx"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
const activeRow = "bg-sidebar-accent font-medium text-sidebar-accent-foreground"

/** Секция «Репозитории» левой панели: репозитории и вложенные связанные worktree. */
export function createSidebar(
  ctx: PluginContext,
  repos: Repos,
  branches: Branches,
  menus: RefMenus,
  worktrees: Worktrees,
  seq: Sequence,
  favorites: Favorites,
  diff: DiffStore,
  /** Показать историю ветки с её последним коммитом. */
  reveal: (path: string, ref: GitRef) => void,
  /** Открыть репозиторий или worktree: история переходит к его текущей ветке (вкладка не меняется). */
  openTree: (path: string, branch: string | null, oid: string | null) => void,
) {
  const t = (key: string) => () => ctx.i18n.t(key)
  const HeadText = createHeadText(ctx)
  const AheadBehind = createAheadBehind(ctx)

  function menuFor(path: string, isRepo: boolean): MenuItem[] {
    const state = repos.repoOf(path)
    const tree = state?.trees.find((tr) => tr.wt.path === path)
    const items: MenuItem[] = [
      { label: t("menu.open"), icon: FolderOpenIcon, onSelect: () => repos.select(path) },
      { label: t("menu.reveal"), icon: FolderSearchIcon, onSelect: () => void repos.reveal(path) },
      { label: t("menu.copyPath"), icon: CopyIcon, onSelect: () => void repos.copy(path) },
      { type: "separator" },
    ]
    if (isRepo) {
      const head = tree?.info?.head.oid
      if (head) items.push({ label: t("menu.newWorktree"), icon: FolderGit2Icon, onSelect: () => void worktrees.openAdd(path, { kind: "commit", oid: head }) })
      const missing = state?.trees.filter((tr) => !tr.wt.exists).length ?? 0
      if (missing > 0)
        items.push({
          label: () => ctx.i18n.t("menu.pruneWorktrees", { n: missing }),
          icon: BrushCleaningIcon,
          onSelect: () => void worktrees.prune(path),
        })
      items.push(
        { type: "separator" },
        { label: t("menu.remove"), icon: FolderMinusIcon, shortcut: "Del", onSelect: () => void repos.remove(path) },
      )
      return items
    }
    const locked = tree?.wt.locked !== null && tree?.wt.locked !== undefined
    items.push(
      locked
        ? { label: t("menu.unlockWorktree"), icon: LockOpenIcon, onSelect: () => void worktrees.setLocked(path, false) }
        : { label: t("menu.lockWorktree"), icon: LockIcon, onSelect: () => void worktrees.setLocked(path, true) },
      { label: t("menu.moveWorktree"), icon: FolderInputIcon, disabled: locked, onSelect: () => void worktrees.openMove(path) },
      { type: "separator" },
      {
        label: t("menu.removeWorktree"),
        icon: Trash2Icon,
        danger: true,
        disabled: locked,
        shortcut: "Del",
        onSelect: () => void worktrees.remove(path),
      },
    )
    return items
  }

  function Hint({ indent, error, children }: { indent: number; error?: boolean; children: React.ReactNode }) {
    return (
      <p
        className={cn("py-1 pr-2 text-xs", error ? "text-destructive" : "text-sidebar-foreground/60")}
        style={{ paddingLeft: sidebarPx(indent) }}
      >
        {children}
      </p>
    )
  }

  /** Ветка, ↑↓, незавершённая операция и точка «есть изменения» справа в строке. */
  function TreeBadges({ tree }: { tree: TreeState }) {
    const tr = useT(ctx)
    const { info, status } = tree
    const changes = status?.files.length ?? 0
    return (
      <>
        {info?.operation && (
          <span className="size-2 shrink-0 rounded-full bg-warning" title={tr(`operation.${info.operation}`)} />
        )}
        {changes > 0 && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-sidebar-foreground/60"
            title={tr("changesCount", { n: changes })}
            data-git-dirty={changes}
          />
        )}
        {info && <HeadText info={info} className="max-w-[45%] text-xs text-sidebar-foreground/60" />}
        {info && <AheadBehind info={info} className="text-sidebar-foreground/70" />}
      </>
    )
  }

  function rowEvents(path: string, isRepo: boolean, toggle?: (open: boolean) => void) {
    return {
      onClick: () => {
        const tree = repos.repoOf(path)?.trees.find((tr) => tr.wt.path === path)
        const branch = tree?.info?.head.branch ?? tree?.wt.branch ?? null
        const oid = tree?.info?.head.oid ?? tree?.wt.head ?? null
        // Другое дерево — история показывает его ветку; повторный клик фильтр не сбрасывает.
        if (repos.selected !== path) openTree(path, branch, oid)
        else repos.select(path)
      },
      onContextMenu: (e: MouseEvent) => {
        e.preventDefault()
        ctx.ui.contextMenu(e, menuFor(path, isRepo))
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === "Delete") {
          e.preventDefault()
          void (isRepo ? repos.remove(path) : worktrees.remove(path))
        } else if (toggle && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
          e.preventDefault()
          toggle(e.key === "ArrowRight")
        }
      },
    }
  }

  function Worktree({ tree, active }: { tree: TreeState; active: boolean }) {
    const tr = useT(ctx)
    const { wt } = tree
    return (
      <div
        data-git-worktree={wt.path}
        data-exists={wt.exists}
        data-branch={tree.info?.head.branch ?? undefined}
        data-locked={wt.locked !== null || undefined}
      >
        <button
          type="button"
          className={cn(row, active && activeRow, !wt.exists && "opacity-60")}
          style={{ paddingLeft: sidebarPx(30) }}
          title={wt.prunable ?? wt.path}
          disabled={!wt.exists}
          data-git-row
          data-active={active || undefined}
          {...rowEvents(wt.path, false)}
        >
          {wt.exists ? (
            <FolderIcon className="size-4 shrink-0 opacity-60" />
          ) : (
            <TriangleAlertIcon className="size-4 shrink-0 text-destructive" />
          )}
          <span className="min-w-0 flex-1 truncate">{treeName(tree)}</span>
          {wt.locked !== null && (
            <span className="shrink-0" title={wt.locked ? tr("lockedReason", { reason: wt.locked }) : tr("locked")}>
              <LockIcon className="size-3 opacity-60" />
            </span>
          )}
          <TreeBadges tree={tree} />
        </button>
        {tree.error && (
          <Hint indent={52} error>
            {tree.error}
          </Hint>
        )}
      </div>
    )
  }

  function Repo({ state, onPage }: { state: RepoState; onPage: boolean }) {
    const tr = useT(ctx)
    const { repo } = state
    const [main, ...linked] = state.trees
    const open = repos.isExpanded(repo.path)
    // Свернуть можно любой репозиторий: под ним worktree и группы веток.
    const toggle = (v: boolean) => repos.setExpanded(repo.path, v)
    const isActive = (path: string) => onPage && repos.selected === path
    return (
      <div
        data-git-repo={repo.path}
        data-exists={repo.exists}
        data-branch={main?.info?.head.branch ?? undefined}
        data-operation={main?.info?.operation ?? undefined}
      >
        <div className="relative">
          <button
            type="button"
            className={cn(row, "pl-6", isActive(repo.path) && activeRow, !repo.exists && "opacity-60")}
            title={repo.path}
            aria-expanded={open}
            data-git-row
            data-active={isActive(repo.path) || undefined}
            {...rowEvents(repo.path, true, toggle)}
          >
            {repo.exists ? (
              <FolderGit2Icon className="size-4 shrink-0 opacity-60" />
            ) : (
              <TriangleAlertIcon className="size-4 shrink-0 text-destructive" />
            )}
            <span className="min-w-0 flex-1 truncate">{repo.name}</span>
            {main && <TreeBadges tree={main} />}
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="absolute top-1.5 left-1 flex size-4 items-center justify-center rounded-sm text-sidebar-foreground/60 hover:text-sidebar-foreground"
            aria-label={tr(open ? "collapse" : "expand")}
            data-git-toggle
            onClick={() => toggle(!open)}
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} />
          </button>
        </div>
        {!repo.exists && <Hint indent={32}>{tr("missing")}</Hint>}
        {state.error && (
          <Hint indent={32} error>
            {state.error}
          </Hint>
        )}
        {main?.error && (
          <Hint indent={32} error>
            {main.error}
          </Hint>
        )}
        {open && linked.map((tree) => <Worktree key={tree.wt.path} tree={tree} active={isActive(tree.wt.path)} />)}
        {open && repo.exists && <BranchGroup state={state} kind="branch" />}
        {open && repo.exists && <BranchGroup state={state} kind="remote" />}
        {open && repo.exists && <StashGroup state={state} />}
      </div>
    )
  }

  /** Поле переименования ветки прямо в строке. */
  function RenameInput({ repo, path, name }: { repo: string; path: string; name: string }) {
    const tr = useT(ctx)
    const [value, setValue] = useState(name)
    const [error, setError] = useState<string | null>(null)
    const input = useRef<HTMLInputElement>(null)
    useEffect(() => {
      input.current?.focus()
      input.current?.select()
    }, [])
    const done = () => branches.startRename(repo, null)
    const submit = async () => {
      const err = await branches.rename(path, name, value)
      if (err) setError(err)
      else {
        if (value.trim() && value.trim() !== name) favorites.rename(repo, name, value.trim())
        done()
      }
    }
    return (
      <div className="flex flex-col py-0.5 pr-2" style={{ paddingLeft: sidebarPx(44) }}>
        <input
          ref={input}
          value={value}
          aria-label={tr("menu.rename")}
          aria-invalid={!!error}
          className="h-6 w-full min-w-0 rounded-md border border-sidebar-ring bg-sidebar px-1.5 font-mono text-xs outline-none aria-invalid:border-destructive"
          data-git-rename
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.code === "Enter" || e.code === "NumpadEnter") {
              e.preventDefault()
              void submit()
            } else if (e.code === "Escape") {
              e.preventDefault()
              done()
            }
          }}
          onBlur={done}
        />
        {error && (
          <span className="pt-0.5 text-xs text-destructive" role="alert" data-git-rename-error>
            {error}
          </span>
        )}
      </div>
    )
  }

  /**
   * Строка ветки: клик — история ветки, двойной клик — переключиться (с подтверждением), меню, F2, Del.
   * Звёздочка справа (при наведении; у избранной — всегда) — в избранное и обратно.
   */
  function BranchRow({ repo, path, refItem, current, inWorktree }: { repo: string; path: string; refItem: GitRef; current: boolean; inWorktree: boolean }) {
    const tr = useT(ctx)
    const local = refItem.kind === "branch"
    const name = refItem.short
    if (local && branches.renaming === `${repo}\0${name}`) return <RenameInput repo={repo} path={path} name={name} />
    const menu = () => (local ? menus.branchMenu(path, name, { rename: () => branches.startRename(repo, name) }) : menus.remoteMenu(path, name))
    const favorite = favorites.has(repo, refItem.name)
    const starLabel = tr(favorite ? "menu.unfavorite" : "menu.favorite")
    return (
      <div className="group/branch relative">
        <button
          type="button"
          className={cn(row, "pr-7", current && "font-medium", favorite && "git-favorite")}
          style={{ paddingLeft: sidebarPx(44) }}
          data-favorite={favorite || undefined}
          title={refItem.upstream ? tr("branchTracks", { name, upstream: refItem.upstream }) : name}
          data-git-branch={name}
          data-kind={refItem.kind}
          data-current={current || undefined}
          onClick={() => reveal(path, refItem)}
          onDoubleClick={() => void branches.switch(path, local ? { branch: name } : { remote: name })}
          onContextMenu={(e: MouseEvent) => {
            e.preventDefault()
            ctx.ui.contextMenu(e, menu())
          }}
          onKeyDown={(e: KeyboardEvent) => {
            if (local && e.code === "F2") {
              e.preventDefault()
              branches.startRename(repo, name)
            } else if (local && e.code === "Delete" && !current && !inWorktree) {
              e.preventDefault()
              void branches.deleteBranch(path, name)
            }
          }}
        >
          {local ? <GitBranchIcon className="size-3.5 shrink-0 opacity-60" /> : <CloudIcon className="size-3.5 shrink-0 opacity-60" />}
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {current && <CheckIcon className="size-3.5 shrink-0 opacity-70" aria-label={tr("currentBranch")} />}
          {!current && inWorktree && <FolderIcon className="size-3.5 shrink-0 opacity-50" aria-label={tr("branchInWorktree")} />}
        </button>
        <button
          type="button"
          tabIndex={-1}
          className={cn(
            "absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-sm",
            favorite ? "git-favorite" : "text-sidebar-foreground/50 opacity-0 group-hover/branch:opacity-100 hover:text-sidebar-foreground",
          )}
          title={starLabel}
          aria-label={`${starLabel}: ${name}`}
          aria-pressed={favorite}
          data-git-favorite={name}
          onClick={() => favorites.toggle(repo, refItem.name)}
        >
          <StarIcon className={cn("size-3.5", favorite && "fill-current")} />
        </button>
      </div>
    )
  }

  /** Свёртываемая группа «Ветки» или «Удалённые» под репозиторием. */
  function BranchGroup({ state, kind }: { state: RepoState; kind: "branch" | "remote" }) {
    const tr = useT(ctx)
    const [open, setOpen] = useSetting<string[]>(ctx, "branchGroupsOpen", [])
    const key = `${state.repo.path}\0${kind}`
    const expanded = open.includes(key)
    useObservable(favorites)
    const refs = favoritesFirst(
      (state.refs ?? []).filter((r) => r.kind === kind),
      favorites.of(state.repo.path),
    )
    if (refs.length === 0) return null
    const path = repos.workdirOf(state.repo.path)
    const currentBranch = state.trees.find((t) => t.wt.path === path)?.info?.head.branch ?? null
    const taken = new Set(state.trees.map((t) => t.info?.head.branch).filter((b): b is string => !!b))
    const toggle = () => setOpen(expanded ? open.filter((k) => k !== key) : [...open, key])
    return (
      <div data-git-branches={kind}>
        <button
          type="button"
          className={cn(row, "text-xs text-sidebar-foreground/70")}
          style={{ paddingLeft: sidebarPx(26) }}
          aria-expanded={expanded}
          data-git-branches-toggle={kind}
          onClick={toggle}
          onKeyDown={(e: KeyboardEvent) => {
            if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
              e.preventDefault()
              if (expanded !== (e.code === "ArrowRight")) toggle()
            }
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate">{tr(kind === "branch" ? "branches.local" : "branches.remote")}</span>
          <span className="tabular-nums">{refs.length}</span>
        </button>
        {expanded &&
          refs.map((r) => (
            <BranchRow
              key={r.name}
              repo={state.repo.path}
              path={path}
              refItem={r}
              current={kind === "branch" && r.short === currentBranch}
              inWorktree={kind === "branch" && taken.has(r.short)}
            />
          ))}
      </div>
    )
  }

  /** Файлы записи stash (загружаются при первом раскрытии). */
  const stashFiles = new Map<string, GitCommitFile[]>()
  async function filesOf(path: string, oid: string) {
    let files = stashFiles.get(oid)
    if (!files) {
      try {
        files = (await ctx.git.commit(path, oid)).files
      } catch (e) {
        ctx.log.warn("stash files", e)
        files = []
      }
      stashFiles.set(oid, files)
    }
    return files
  }

  /** Diff файла записи stash: «Изменения» рабочего каталога, справа. Без файла — первый. */
  async function showStash(path: string, oid: string, file?: GitCommitFile) {
    const f = file ?? (await filesOf(path, oid))[0]
    seq.revealStash(path)
    if (f) diff.open({ path, kind: "commit", oid, file: f.path, origPath: f.origPath, stash: true })
  }

  function stashMenu(path: string, entry: GitStash): MenuItem[] {
    return [
      { label: t("stash.show"), icon: ArchiveIcon, onSelect: () => void showStash(path, entry.oid) },
      { type: "separator" },
      { label: t("stash.apply"), icon: ArchiveRestoreIcon, onSelect: () => void seq.stashAction(path, entry, "apply") },
      { label: t("stash.pop"), icon: PackageOpenIcon, onSelect: () => void seq.stashAction(path, entry, "pop") },
      { label: t("menu.copySubject"), icon: CopyIcon, onSelect: () => void repos.copy(stashTitle(entry.message), "copiedText") },
      { type: "separator" },
      { label: t("stash.drop"), icon: Trash2Icon, danger: true, shortcut: "Del", onSelect: () => void seq.stashAction(path, entry, "drop") },
    ]
  }

  /**
   * Свёртываемая группа «Stash» под репозиторием. Записи общие для всех worktree репозитория;
   * применяются к рабочему каталогу, выбранному в панели (как и меню веток).
   */
  function StashGroup({ state }: { state: RepoState }) {
    const tr = useT(ctx)
    useObservable(seq)
    const [open, setOpen] = useSetting<string[]>(ctx, "branchGroupsOpen", [])
    const path = repos.workdirOf(state.repo.path)
    const tree = state.trees.find((t) => t.wt.path === path)
    // Состояние каталога обновилось (stash, checkout, коммит) — список перечитать.
    useEffect(() => {
      void seq.loadStashes(path)
    }, [path, tree?.info, tree?.status])
    const list = seq.stashes.get(path) ?? []
    if (list.length === 0) return null
    const key = `${state.repo.path}\0stash`
    const expanded = open.includes(key)
    const toggle = () => setOpen(expanded ? open.filter((k) => k !== key) : [...open, key])
    return (
      <div data-git-branches="stash">
        <button
          type="button"
          className={cn(row, "text-xs text-sidebar-foreground/70")}
          style={{ paddingLeft: sidebarPx(26) }}
          aria-expanded={expanded}
          data-git-branches-toggle="stash"
          onClick={toggle}
          onKeyDown={(e: KeyboardEvent) => {
            if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
              e.preventDefault()
              if (expanded !== (e.code === "ArrowRight")) toggle()
            }
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate">{tr("stash.title")}</span>
          <span className="tabular-nums">{list.length}</span>
        </button>
        {expanded && list.map((entry) => <StashEntry key={entry.oid} path={path} entry={entry} />)}
      </div>
    )
  }

  /** Запись stash: щелчок — раскрыть её файлы и показать diff первого; файл — его diff. */
  function StashEntry({ path, entry }: { path: string; entry: GitStash }) {
    useObservable(diff)
    const [open, setOpen] = useState(false)
    const [files, setFiles] = useState<GitCommitFile[] | null>(stashFiles.get(entry.oid) ?? null)
    const when = new Date(entry.time * 1000).toLocaleString(ctx.i18n.language, { dateStyle: "short", timeStyle: "short" })
    const toggle = (next: boolean) => {
      setOpen(next)
      if (!next) return
      void filesOf(path, entry.oid).then(setFiles)
      void showStash(path, entry.oid)
    }
    const target = diff.target
    return (
      <div data-git-stash-entry={entry.index}>
        <button
          type="button"
          className={row}
          style={{ paddingLeft: sidebarPx(40) }}
          title={`${entry.message}\n${when}`}
          aria-expanded={open}
          data-git-stash-row={entry.index}
          data-oid={entry.oid}
          onClick={() => toggle(!open)}
          onContextMenu={(e: MouseEvent) => {
            e.preventDefault()
            ctx.ui.contextMenu(e, stashMenu(path, entry))
          }}
          onKeyDown={(e: KeyboardEvent) => {
            if (e.code === "Delete") {
              e.preventDefault()
              void seq.stashAction(path, entry, "drop")
            } else if ((e.code === "ArrowRight" && !open) || (e.code === "ArrowLeft" && open)) {
              e.preventDefault()
              toggle(!open)
            }
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90")} />
          <ArchiveIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="min-w-0 flex-1 truncate">{stashTitle(entry.message)}</span>
        </button>
        {open &&
          files?.map((f) => {
            const selected = !!target && target.kind === "commit" && target.oid === entry.oid && target.file === f.path
            return (
              <button
                key={f.path}
                type="button"
                className={cn(row, "text-xs", selected && activeRow)}
                style={{ paddingLeft: sidebarPx(62) }}
                title={f.origPath ? `${f.path} ← ${f.origPath}` : f.path}
                data-git-stash-file={f.path}
                data-active={selected || undefined}
                onClick={() => void showStash(path, entry.oid, f)}
              >
                <span className="w-3 shrink-0 text-center font-mono font-semibold">{f.status}</span>
                <span className="min-w-0 flex-1 truncate">{f.path.split("/").pop()}</span>
              </button>
            )
          })}
      </div>
    )
  }

  return function Sidebar() {
    const tr = useT(ctx)
    useObservable(repos)
    useObservable(branches)
    const onPage = useSyncExternalStore(ctx.pages.subscribe, () => ctx.pages.current() === REPO_PAGE)
    if (!repos.ready) return <p className="px-2 py-1 text-xs text-sidebar-foreground/60">{tr("loading")}</p>
    if (repos.fatal)
      return (
        <p className="px-2 py-1 text-xs text-destructive" data-git-fatal>
          {repos.fatal}
        </p>
      )
    if (repos.list.length === 0) {
      return (
        <div className="flex flex-col items-start gap-2 px-2 py-1">
          <p className="text-xs text-sidebar-foreground/60">{tr("empty")}</p>
          <Button size="sm" variant="outline" data-git-add onClick={() => void repos.add()}>
            {tr("addRepo")}
          </Button>
        </div>
      )
    }
    return (
      <div className="flex flex-col gap-0.5" data-testid="git-repos">
        {repos.list.map((state) => (
          <Repo key={state.repo.path} state={state} onPage={onPage} />
        ))}
      </div>
    )
  }
}
