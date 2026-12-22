import { useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { useSetting, useT, useViewState, type GitDiffKind, type GitFileStatus, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { ResizeHandle } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import {
  ArchiveIcon,
  ArrowLeftToLineIcon,
  ArrowRightToLineIcon,
  CheckCheckIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderIcon,
  ListIcon,
  ListTreeIcon,
  MinusIcon,
  PlusIcon,
  Undo2Icon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { buildTree, dirName, fileName, groupChanges, GROUPS, toneOf, type Entry, type Group, type TreeNode } from "./changes.ts"
import { createCommitBox } from "./commit-box.tsx"
import type { DiffStore } from "./diff-store.ts"
import type { Ops } from "./ops.ts"
import type { Sequence } from "./sequence.ts"
import { createStashForm } from "./stash-panel.tsx"
import { useFitHeight, useWide, useWidth } from "./layout.ts"
import { Observable, useObservable } from "./observable.ts"
import type { Repos, TreeState } from "./repos.ts"

type View = "list" | "tree"

/** Свёрнутые папки дерева изменений (на время работы приложения). */
class CollapsedDirs extends Observable {
  private set = new Set<string>()
  has(key: string) {
    return this.set.has(key)
  }
  toggle(key: string) {
    if (!this.set.delete(key)) this.set.add(key)
    this.notify()
  }
}
const VIEW_DEFAULT: View = "list"
/** Ширина списка изменений рядом с diff, px. */
const LIST_DEFAULT = 320
const LIST_MIN = 200

/** Какие изменения показывать для файла из группы: конфликт как есть в рабочем каталоге. */
const DIFF_KIND: Record<Group, GitDiffKind> = { conflicts: "worktree", staged: "staged", unstaged: "worktree", untracked: "untracked" }

/** Изменённые файлы рабочего каталога: группы, список или дерево папок; справа diff выбранного. */
export function createChangesPanel(
  ctx: PluginContext,
  repos: Repos,
  diff: DiffStore,
  ops: Ops,
  seq: Sequence,
  DiffView: React.ComponentType<{ className?: string }>,
) {
  const t = (key: string) => () => ctx.i18n.t(key)
  const CommitBox = createCommitBox(ctx, ops)
  const StashForm = createStashForm(ctx, seq)
  const collapsedDirs = new CollapsedDirs()

  /** Пути для операции: у переименования в индексе также и прежний путь (иначе удаление останется подготовленным). */
  const pathsOf = (entries: Entry<GitFileStatus>[]) =>
    entries.flatMap((e) => (e.group === "staged" && e.file.origPath ? [e.file.path, e.file.origPath] : [e.file.path]))

  type Action = {
    id: "stage" | "unstage" | "discard" | "resolve" | "ours" | "theirs"
    label: string
    icon: typeof PlusIcon
    danger?: boolean
    run: () => void
  }

  /** Что можно сделать с файлами группы. */
  function actionsFor(root: string, group: Group, entries: Entry<GitFileStatus>[]): Action[] {
    const paths = pathsOf(entries)
    const tr = (k: string) => ctx.i18n.t(k)
    const stage: Action = { id: "stage", label: tr("action.stage"), icon: PlusIcon, run: () => void ops.stage(root, paths) }
    const discard: Action = {
      id: "discard",
      label: tr("action.discard"),
      icon: Undo2Icon,
      danger: true,
      run: () => void ops.discard(root, paths, group === "untracked" ? paths.length : 0),
    }
    switch (group) {
      case "staged":
        return [{ id: "unstage", label: tr("action.unstage"), icon: MinusIcon, run: () => void ops.unstage(root, paths) }]
      case "unstaged":
      case "untracked":
        return [discard, stage]
      case "conflicts": {
        // Своя и их версия: по одному файлу (для группы только «отметить решёнными»).
        const one = entries.length === 1 ? entries[0].file.path : null
        const op = seq.operationOf(root)
        const sides: Action[] = one
          ? [
              { id: "ours", label: tr(op === "rebase" ? "action.oursRebase" : "action.ours"), icon: ArrowLeftToLineIcon, run: () => void seq.resolve(root, one, "ours") },
              { id: "theirs", label: tr(op === "rebase" ? "action.theirsRebase" : "action.theirs"), icon: ArrowRightToLineIcon, run: () => void seq.resolve(root, one, "theirs") },
            ]
          : []
        return [...sides, { id: "resolve", label: tr("action.resolve"), icon: CheckCheckIcon, run: () => void (one ? seq.resolve(root, one) : ops.stage(root, paths)) }]
      }
    }
  }

  function menuFor(root: string, entry: Entry<GitFileStatus>): MenuItem[] {
    const path = entry.file.path
    const acts = actionsFor(root, entry.group, [entry])
    return [
      ...acts.filter((a) => !a.danger).map((a) => ({ label: () => a.label, icon: a.icon, onSelect: a.run })),
      // Удалённого файла на диске нет: открывать нечего.
      ...(entry.code !== "D" && repos.canOpenFile
        ? [{ label: t("menu.openExternal"), icon: ExternalLinkIcon, onSelect: () => void repos.openFile(root, path) }]
        : []),
      { label: t("menu.copyPath"), icon: CopyIcon, onSelect: () => void repos.copy(`${root}/${path}`) },
      { label: t("menu.copyRelative"), icon: CopyIcon, onSelect: () => void repos.copy(path) },
      ...acts
        .filter((a) => a.danger)
        .flatMap((a): MenuItem[] => [{ type: "separator" }, { label: () => a.label, icon: a.icon, danger: true, onSelect: a.run }]),
    ]
  }

  /** Кнопки действий у строки или группы. */
  function Actions({ actions, scope, className }: { actions: Action[]; scope: string; className?: string }) {
    return (
      <span className={cn("flex shrink-0 items-center", className)}>
        {actions.map((a) => (
          <Button
            key={a.id}
            variant="ghost"
            size="icon-xs"
            title={a.label}
            aria-label={`${a.label}: ${scope}`}
            data-git-action={a.id}
            onClick={(e) => {
              e.stopPropagation()
              a.run()
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <a.icon />
          </Button>
        ))}
      </span>
    )
  }

  function Code({ code }: { code: string }) {
    const tr = useT(ctx)
    return (
      <span
        className={cn("w-4 shrink-0 text-center font-mono text-xs font-semibold", `git-tone-${toneOf(code)}`)}
        title={tr(`code.${code}`)}
      >
        {code}
      </span>
    )
  }

  function FileRow({ root, entry, depth, showDir }: { root: string; entry: Entry<GitFileStatus>; depth: number; showDir: boolean }) {
    const tr = useT(ctx)
    const { file } = entry
    const dir = dirName(file.path)
    const title = file.origPath ? `${file.path}\n${tr("renamedFrom", { path: file.origPath })}` : file.path
    const kind = DIFF_KIND[entry.group]
    const t = diff.target
    const selected = !!t && t.path === root && t.kind === kind && t.file === file.path
    const open = () => diff.open({ path: root, kind, file: file.path, origPath: kind === "staged" ? file.origPath : null })
    return (
      <div
        tabIndex={0}
        role="option"
        aria-selected={selected}
        className={cn(
          "group/row flex h-7 min-w-0 cursor-pointer items-center gap-2 rounded-md pr-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-muted",
        )}
        style={{ paddingLeft: 8 + depth * 16 }}
        title={title}
        data-git-file={file.path}
        data-group={entry.group}
        data-code={entry.code}
        onClick={open}
        onKeyDown={(e: KeyboardEvent) => {
          if (e.code === "Enter" || e.code === "Space") {
            e.preventDefault()
            open()
          }
        }}
        onContextMenu={(e: MouseEvent) => {
          e.preventDefault()
          ctx.ui.contextMenu(e, menuFor(root, entry))
        }}
      >
        <Code code={entry.code} />
        <span className={cn("truncate", entry.code === "D" && "line-through decoration-muted-foreground/60")}>
          {fileName(file.path)}
        </span>
        {showDir && dir && <span className="min-w-0 truncate text-xs text-muted-foreground">{dir}</span>}
        {file.origPath && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">← {file.origPath}</span>
        )}
        <Actions
          actions={actionsFor(root, entry.group, [entry])}
          scope={file.path}
          className="ml-auto opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 group-aria-selected/row:opacity-100"
        />
      </div>
    )
  }

  /**
   * Дерево папок группы. Папку сворачивают щелчком, Enter/Space или стрелками;
   * свёрнутые запоминаются на время работы приложения (ключ: каталог, группа и путь).
   */
  function Tree({ root, group, nodes, depth }: { root: string; group: Group; nodes: TreeNode<GitFileStatus>[]; depth: number }) {
    const tr = useT(ctx)
    useObservable(collapsedDirs)
    return (
      <>
        {nodes.map((node) => {
          if (node.kind !== "dir") {
            return <FileRow key={`f:${node.entry.file.path}`} root={root} entry={node.entry} depth={depth} showDir={false} />
          }
          const key = `${root}\0${group}\0${node.path}`
          const open = !collapsedDirs.has(key)
          return (
            <div key={`d:${node.path}`} data-git-dir={node.path} data-open={open}>
              <div
                role="button"
                tabIndex={0}
                aria-expanded={open}
                aria-label={tr(open ? "collapse" : "expand")}
                className="flex h-7 min-w-0 cursor-pointer items-center gap-1 rounded-md pr-2 text-sm text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                style={{ paddingLeft: 8 + depth * 16 - 4 }}
                title={node.path}
                data-git-dir-toggle
                onClick={() => collapsedDirs.toggle(key)}
                onKeyDown={(e: KeyboardEvent) => {
                  if (e.code === "Enter" || e.code === "Space") {
                    e.preventDefault()
                    collapsedDirs.toggle(key)
                  } else if ((e.code === "ArrowLeft" && open) || (e.code === "ArrowRight" && !open)) {
                    e.preventDefault()
                    collapsedDirs.toggle(key)
                  }
                }}
              >
                <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-70 transition-transform", open && "rotate-90")} />
                <FolderIcon className="size-4 shrink-0 opacity-70" />
                <span className="truncate">{node.name}</span>
              </div>
              {open && <Tree root={root} group={group} nodes={node.children} depth={depth + 1} />}
            </div>
          )
        })}
      </>
    )
  }

  return function ChangesPanel({ tree }: { tree: TreeState }) {
    const tr = useT(ctx)
    useObservable(diff)
    const [view, setView] = useSetting<View>(ctx, "changesView", VIEW_DEFAULT)
    const [stashing, setStashing] = useState(false)
    const files = tree.status?.files ?? []
    const groups = groupChanges(files)
    const root = tree.wt.path
    const open = !!diff.target && (diff.target.kind !== "commit" || !!diff.target.stash) && diff.target.path === root
    const [listWidth, setListWidth] = useViewState<number>(ctx, "changesListWidth", LIST_DEFAULT)
    const box = useRef<HTMLDivElement>(null)
    const wide = useWide()
    const boxWidth = useWidth(box)
    // Списку не больше 60 % ширины, diff остаётся читаемым.
    const maxList = Math.max(LIST_MIN, Math.round(boxWidth * 0.6))
    const width = Math.min(Math.max(listWidth, LIST_MIN), maxList)
    const split = open && wide
    // Колонки тянутся до низа окна от своего места: страница не прокручивается, прокрутка у каждой колонки своя
    // (иначе низ колонок, с полосой горизонтальной прокрутки diff, уходит за край окна).
    const fitHeight = useFitHeight(box, split)
    return (
      // Diff открыт на широком окне: список и diff: две колонки высотой в окно под шапкой,
      // у каждой своя прокрутка; ширина списка задаётся ручкой между ними.
      <div
        ref={box}
        className={cn("flex min-w-0 flex-col gap-4", split && "grid gap-0")}
        style={split ? { gridTemplateColumns: `${width}px minmax(0, 1fr)`, height: fitHeight ?? undefined } : undefined}
        data-git-changes-layout={split ? "split" : "stack"}
      >
        <div className={cn("relative min-h-0 min-w-0", open && !wide && "hidden")}>
        <section
          className={cn("flex min-w-0 flex-col gap-2", split && "h-full overflow-y-auto pr-3")}
          data-testid="git-changes"
          data-count={files.length}
          data-view={view}
        >
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold">{tr("changes.title")}</h3>
            {files.length > 0 && <span className="text-xs text-muted-foreground tabular-nums">{files.length}</span>}
            <div className="ml-auto flex items-center gap-0.5">
              <Button
                variant={stashing ? "secondary" : "ghost"}
                size="icon-xs"
                className="mr-1"
                disabled={files.length === 0 && !stashing}
                title={tr("stash.pushHint")}
                aria-label={tr("stash.push")}
                aria-pressed={stashing}
                data-git-stash-push
                onClick={() => setStashing(!stashing)}
              >
                <ArchiveIcon />
              </Button>
              <Button
                variant={view === "list" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-pressed={view === "list"}
                title={tr("view.list")}
                aria-label={tr("view.list")}
                data-git-view="list"
                onClick={() => setView("list")}
              >
                <ListIcon />
              </Button>
              <Button
                variant={view === "tree" ? "secondary" : "ghost"}
                size="icon-xs"
                aria-pressed={view === "tree"}
                title={tr("view.tree")}
                aria-label={tr("view.tree")}
                data-git-view="tree"
                onClick={() => setView("tree")}
              >
                <ListTreeIcon />
              </Button>
            </div>
          </div>
          {stashing && <StashForm root={root} onDone={() => setStashing(false)} />}
          {tree.status && <CommitBox tree={tree} staged={groups.staged.length} />}
          {tree.status?.truncated && (
            <div className="rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm">{tr("changes.truncated")}</div>
          )}
          {!tree.status && !tree.error && <p className="text-sm text-muted-foreground">{tr("loading")}</p>}
          {tree.status && files.length === 0 && (
            <p className="text-sm text-muted-foreground" data-testid="git-clean">
              {tr("changes.empty")}
            </p>
          )}
          {GROUPS.filter((g) => groups[g].length > 0).map((g) => (
            <div key={g} className="flex min-w-0 flex-col" data-git-group={g}>
              <div className="flex h-7 items-center gap-2 pr-1 pl-2 text-xs font-medium text-muted-foreground">
                <span>{tr(`group.${g}`)}</span>
                <span className="tabular-nums">{groups[g].length}</span>
                <Actions actions={actionsFor(root, g, groups[g])} scope={tr(`group.${g}`)} className="ml-auto" />
              </div>
              {view === "tree" ? (
                <Tree root={root} group={g} nodes={buildTree(groups[g])} depth={0} />
              ) : (
                groups[g].map((entry) => (
                  <FileRow key={entry.file.path} root={root} entry={entry} depth={0} showDir />
                ))
              )}
            </div>
          ))}
        </section>
        {split && (
          <ResizeHandle
            edge="right"
            value={width}
            min={LIST_MIN}
            max={maxList}
            defaultValue={LIST_DEFAULT}
            onChange={setListWidth}
            label={tr("changes.resize")}
            data-testid="git-changes-resize"
          />
        )}
        </div>
        {open && <DiffView className={cn(split && "h-full min-h-0 overflow-y-auto pl-3")} />}
      </div>
    )
  }
}
