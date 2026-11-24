import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react"
import { useSetting, useT, type FileNode, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  ChevronRightIcon,
  CirclePauseIcon,
  CloudAlertIcon,
  CloudIcon,
  CloudOffIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FileTypeIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderSearchIcon,
  PaperclipIcon,
  RefreshCwIcon,
  StarIcon,
  StarOffIcon,
  TriangleAlertIcon,
  EllipsisIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Library, type NodeRef, type RenameTarget, type RootState } from "./library"
import { createFileMenus } from "./file-menu"
import { useObservable } from "./observable"
import { extOf, fileKind } from "./paths"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"

const indent = (depth: number) => ({ paddingLeft: 8 + depth * 14 })

/** Имя файла без расширения — как в Obsidian (у не-заметок расширение — отдельной меткой); полное имя в подсказке. */
const displayName = (name: string) => {
  const ext = extOf(name)
  return ext ? name.slice(0, name.length - ext.length - 1) : name
}

export function createSidebarTree(ctx: PluginContext, library: Library) {
  const KIND_ICON = { note: FileTextIcon, image: FileImageIcon, pdf: FileTypeIcon, other: FileIcon }
  const t = (key: string) => () => ctx.i18n.t(key)
  const { menuFor } = createFileMenus(ctx, library)

  // Папка, над которой держат перетаскиваемое: раскрыть, если задержались (как в Dolphin).
  let expandTimer: { key: string; timer: ReturnType<typeof setTimeout> } | null = null
  const stopExpand = () => {
    if (expandTimer) clearTimeout(expandTimer.timer)
    expandTimer = null
  }
  const opOf = (e: { ctrlKey: boolean; metaKey: boolean }): "copy" | "move" => (e.ctrlKey || e.metaKey ? "copy" : "move")

  /**
   * Обработчики строки дерева: правый клик — меню, F2 — переименовать, Delete — в корзину,
   * Ctrl+C / Ctrl+X / Ctrl+V — копировать, вырезать, вставить (по физической клавише — в любой
   * раскладке), Esc — забыть скопированное. Перетаскивание: строка — источник (не корень),
   * папка и корень — цель (на файл — в его папку); с Ctrl — копия.
   */
  function rowHandlers(node: NodeRef, isRoot = false) {
    const dest = Library.destOf(node)
    const destKey = `${dest.root}\0${dest.dir}`
    return {
      onContextMenu: (e: MouseEvent) => {
        e.preventDefault()
        ctx.ui.contextMenu(e, menuFor(node, isRoot))
      },
      onKeyDown: (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
          const key = e.code === "KeyC" ? "copy" : e.code === "KeyX" ? "cut" : e.code === "KeyV" ? "paste" : null
          if (!key || (isRoot && key !== "paste")) return
          e.preventDefault()
          if (key === "paste") void library.paste(node)
          else library.setClipboard(key, node)
          return
        }
        if (e.key === "Escape" && library.clipboard) {
          e.preventDefault()
          library.clearClipboard()
          return
        }
        if (isRoot) return
        if (e.key === "F2") {
          e.preventDefault()
          library.startRename(node)
        } else if (e.key === "Delete") {
          e.preventDefault()
          void library.trash(node)
        }
      },
      ...(isRoot
        ? {}
        : {
            draggable: true,
            onDragStart: (e: DragEvent) => {
              library.dragging = { root: node.root, path: node.path, kind: node.kind }
              e.dataTransfer.effectAllowed = "copyMove"
              e.dataTransfer.setData("text/plain", node.path)
            },
            onDragEnd: () => {
              library.dragging = null
              library.setDropTarget(null)
              stopExpand()
            },
          }),
      onDragOver: (e: DragEvent) => {
        const dragged = library.dragging
        if (!dragged || !Library.canDrop(dragged, dest.root, dest.dir, opOf(e), true)) {
          library.setDropTarget(null)
          return
        }
        e.preventDefault()
        e.dataTransfer.dropEffect = opOf(e)
        library.setDropTarget(destKey)
        if (node.kind === "dir" && node.path && !library.isExpanded(node.root, node.path)) {
          if (expandTimer?.key !== destKey) {
            stopExpand()
            expandTimer = {
              key: destKey,
              timer: setTimeout(() => {
                expandTimer = null
                if (library.dropTarget === destKey) library.setExpanded(node.root, node.path, true)
              }, 700),
            }
          }
        } else stopExpand()
      },
      onDrop: (e: DragEvent) => {
        const dragged = library.dragging
        e.preventDefault()
        library.dragging = null
        library.setDropTarget(null)
        stopExpand()
        if (dragged) void library.transfer(dragged, dest.root, dest.dir, opOf(e), true)
      },
    }
  }

  /** Подсветка папки (или корня), куда упадёт перетаскиваемое; вырезанное — приглушено. */
  const rowState = (node: NodeRef) =>
    cn(
      node.kind === "dir" && library.dropTarget === `${node.root}\0${node.path}` && "bg-sidebar-accent ring-2 ring-sidebar-ring ring-inset",
      library.isCut(node) && "opacity-50",
    )

  /** Имя прямо в дереве: Enter — сохранить, Esc — отменить, уход фокуса — сохранить. */
  function RenameInput({ node, depth, icon }: { node: RenameTarget; depth: number; icon: React.ReactNode }) {
    const tr = useT(ctx)
    const original = node.path.split("/").pop() ?? node.path
    const [value, setValue] = useState(node.kind === "file" ? displayName(original) : original)
    const [error, setError] = useState<string | null>(null)
    const input = useRef<HTMLInputElement>(null)
    const busy = useRef(false)
    const done = useRef(false)

    useEffect(() => {
      input.current?.focus()
      input.current?.select()
    }, [])

    const commit = async () => {
      if (busy.current || done.current) return
      busy.current = true
      const err = await library.commitRename(node, value)
      busy.current = false
      if (err) {
        setError(err)
        input.current?.focus()
      } else {
        done.current = true
      }
    }

    return (
      <div data-ml-rename={node.path}>
        <div className={cn(row, "hover:bg-transparent")} style={indent(depth)}>
          <span className="w-3.5 shrink-0" />
          {icon}
          <input
            ref={input}
            value={value}
            aria-label={tr("menu.rename")}
            title={tr("renameHint")}
            aria-invalid={!!error || undefined}
            onChange={(e) => {
              setValue(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === "Enter") {
                e.preventDefault()
                void commit()
              } else if (e.key === "Escape") {
                e.preventDefault()
                done.current = true // blur после Esc не должен сохранять
                library.cancelRename()
              }
            }}
            onBlur={() => void commit()}
            className="h-6 min-w-0 flex-1 rounded-sm border border-sidebar-ring bg-background px-1.5 text-sm text-foreground outline-none aria-invalid:border-destructive"
          />
        </div>
        {error && (
          <p className="py-0.5 pr-2 text-xs text-destructive" style={{ paddingLeft: 8 + depth * 14 + 20 }}>
            {error}
          </p>
        )}
      </div>
    )
  }

  /** Звёздочка справа в строке: видна при наведении, у избранного — всегда (залитая). */
  function Star({ node, name }: { node: NodeRef; name: string }) {
    const tr = useT(ctx)
    const on = library.isFavorite(node)
    const label = tr(on ? "menu.unfavorite" : "menu.favorite")
    return (
      <button
        type="button"
        tabIndex={-1}
        className={cn(
          "absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-sm",
          on
            ? "text-amber-500 dark:text-amber-400"
            : "text-sidebar-foreground/50 opacity-0 group-hover/node:opacity-100 hover:text-sidebar-foreground",
        )}
        title={label}
        aria-label={`${label}: ${name}`}
        aria-pressed={on}
        data-ml-star={node.path}
        onClick={() => library.toggleFavorite(node)}
      >
        <StarIcon className={cn("size-3.5", on && "fill-current")} />
      </button>
    )
  }

  /** Значок синхронизации у корня: идёт, готово, нет сети, ошибка, пауза, конфликты. */
  function SyncBadge({ root }: { root: string }) {
    const tr = useT(ctx)
    const s = library.sync.statusOf(root)
    if (!s) return null
    const conflict = s.conflicts > 0
    const Icon =
      s.state === "syncing" ? RefreshCwIcon : s.state === "offline" ? CloudOffIcon : s.state === "paused" ? CirclePauseIcon : s.state === "idle" && !conflict ? CloudIcon : CloudAlertIcon
    const label = conflict && s.state !== "error" ? tr("sync.conflicts", { count: s.conflicts }) : tr(`sync.state.${s.state}`)
    return (
      <Icon
        className={cn(
          "ml-auto size-3.5 shrink-0",
          s.state === "syncing" && "animate-spin opacity-60",
          (s.state === "idle" || s.state === "offline" || s.state === "paused") && !conflict && "opacity-60",
          conflict && "text-amber-500 dark:text-amber-400",
          (s.state === "error" || s.state === "locked") && "text-destructive",
        )}
        aria-label={label}
        data-ml-sync-badge={s.state}
        data-conflicts={s.conflicts || undefined}
      >
        <title>{label}</title>
      </Icon>
    )
  }

  const isRenaming = (root: string, path: string) =>
    library.renaming?.root === root && library.renaming.path === path

  function Node({ root, node, depth }: { root: string; node: FileNode; depth: number }) {
    const ref: NodeRef = { root, path: node.path, kind: node.kind }
    if (node.kind === "file") {
      const kind = fileKind(node.path)
      const KindIcon = KIND_ICON[kind]
      const icon = <KindIcon className="size-4 shrink-0 opacity-60" />
      const ext = kind === "note" ? "" : extOf(node.name)
      if (isRenaming(root, node.path)) return <RenameInput node={library.renaming!} depth={depth} icon={icon} />
      const active = library.isOpen({ root, path: node.path })
      return (
        <div className="group/node relative">
          <button
            type="button"
            className={cn(row, "pr-7", active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground", rowState(ref))}
            style={indent(depth)}
            title={node.path}
            data-ml-node={node.path}
            data-kind={kind}
            data-active={active || undefined}
            // Клик — «browse», двойной — постоянная вкладка, средняя кнопка — новая (что именно — настройка приложения).
            onClick={() => library.open({ root, path: node.path })}
            onDoubleClick={() => library.open({ root, path: node.path }, "keep")}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              library.open({ root, path: node.path }, "new")
            }}
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            {...rowHandlers(ref)}
          >
            <span className="w-3.5 shrink-0" />
            {icon}
            <span className="truncate">{displayName(node.name)}</span>
            {library.sync.conflictOf({ root, path: node.path }) && (
              <TriangleAlertIcon
                className="size-3.5 shrink-0 text-amber-500 dark:text-amber-400"
                aria-label={ctx.i18n.t("sync.conflict.short")}
                data-ml-sync-conflict={node.path}
              >
                <title>{ctx.i18n.t("sync.conflict.short")}</title>
              </TriangleAlertIcon>
            )}
            {ext && (
              <span className="ml-auto shrink-0 rounded-sm bg-sidebar-accent px-1 text-[10px] leading-4 font-medium text-sidebar-foreground/70 uppercase">
                {ext}
              </span>
            )}
          </button>
          <Star node={ref} name={node.name} />
        </div>
      )
    }
    const open = library.isExpanded(root, node.path)
    const Icon = open ? FolderOpenIcon : FolderIcon
    return (
      <>
        {isRenaming(root, node.path) ? (
          <RenameInput node={library.renaming!} depth={depth} icon={<Icon className="size-4 shrink-0 opacity-60" />} />
        ) : (
          <div className="group/node relative">
            <button
              type="button"
              className={cn(row, "pr-7", rowState(ref))}
              style={indent(depth)}
              title={node.path}
              aria-expanded={open}
              data-ml-node={node.path}
              onClick={() => library.setExpanded(root, node.path, !open)}
              {...rowHandlers(ref)}
            >
              <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90")} />
              <Icon className="size-4 shrink-0 opacity-60" />
              <span className="truncate">{node.name}</span>
              {library.attachmentDir(root) === node.path && (
                <PaperclipIcon className="size-3.5 shrink-0 opacity-60" aria-label={ctx.i18n.t("attachmentsFolder")} data-ml-attachments />
              )}
            </button>
            <Star node={ref} name={node.name} />
          </div>
        )}
        {open && node.children?.map((child) => <Node key={child.path} root={root} node={child} depth={depth + 1} />)}
      </>
    )
  }

  function Root({ state }: { state: RootState }) {
    const tr = useT(ctx)
    const { info } = state
    const open = library.isExpanded(info.path, "")
    return (
      <div data-ml-root={info.path}>
        <div className="group/root relative">
          <button
            type="button"
            className={cn(row, "pr-8 font-medium", rowState({ root: info.path, path: "", kind: "dir" }))}
            style={indent(0)}
            title={info.path}
            aria-expanded={open}
            data-ml-root-row={info.path}
            onClick={() => library.setExpanded(info.path, "", !open)}
            {...rowHandlers({ root: info.path, path: "", kind: "dir" }, true)}
          >
            <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90")} />
            {info.exists ? (
              <FolderIcon className="size-4 shrink-0 opacity-60" />
            ) : (
              <TriangleAlertIcon className="size-4 shrink-0 text-destructive" />
            )}
            <span className="truncate">{info.name}</span>
            <SyncBadge root={info.path} />
          </button>
          {/* Меню папки — те же пункты, что по правому клику (в том числе «Убрать из библиотеки»). */}
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute top-0.5 right-1 opacity-0 group-hover/root:opacity-100 focus-visible:opacity-100"
            title={tr("menu.root")}
            aria-label={tr("menu.root")}
            aria-haspopup="menu"
            data-ml-root-menu={info.path}
            onClick={(e) => {
              // Под кнопкой, по её правому краю.
              const r = e.currentTarget.getBoundingClientRect()
              ctx.ui.contextMenu({ clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, menuFor({ root: info.path, path: "", kind: "dir" }, true))
            }}
          >
            <EllipsisIcon />
          </Button>
        </div>
        {open && (
          <>
            {!info.exists && <Hint depth={1}>{tr("folderMissing")}</Hint>}
            {state.error && <Hint depth={1} error>{state.error}</Hint>}
            {info.exists && !state.error && state.tree === null && <Hint depth={1}>{tr("loading")}</Hint>}
            {info.exists && state.tree?.length === 0 && <Hint depth={1}>{tr("noFiles")}</Hint>}
            {state.tree?.map((node) => <Node key={node.path} root={info.path} node={node} depth={1} />)}
          </>
        )}
      </div>
    )
  }

  /**
   * «Избранное» над папками (как «Закладки» в Obsidian): клик по файлу — открыть, по папке —
   * показать её в дереве раскрытой. Delete убирает из избранного (сам файл не трогает).
   */
  function FavoritesGroup() {
    const tr = useT(ctx)
    const [open, setOpen] = useSetting<boolean>(ctx, "favoritesOpen", true)
    const list = library.favorites
    if (list.length === 0) return null
    return (
      <div data-testid="ml-favorites" className="mb-1">
        <button
          type="button"
          className={cn(row, "font-medium")}
          style={indent(0)}
          aria-expanded={open}
          data-ml-favorites-toggle
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90")} />
          <StarIcon className="size-4 shrink-0 fill-current text-amber-500 dark:text-amber-400" />
          <span className="min-w-0 flex-1 truncate">{tr("favorites")}</span>
          <span className="text-xs text-sidebar-foreground/60 tabular-nums">{list.length}</span>
        </button>
        {open &&
          list.map((f) => {
            const found = library.nodeAt(f.root, f.path)
            const missing = found === null
            const name = f.path.split("/").pop() ?? f.path
            const kind = f.kind === "dir" ? null : fileKind(f.path)
            const KindIcon = kind ? KIND_ICON[kind] : FolderIcon
            const ext = kind && kind !== "note" ? extOf(name) : ""
            const rootName = library.roots.find((r) => r.info.path === f.root)?.info.name ?? f.root
            const active = f.kind === "file" && library.isOpen(f)
            const resource = `${f.root}/${f.path}`
            const activate = (how?: "keep" | "new") =>
              f.kind === "dir" ? library.showInTree(resource, { expand: true }) : library.open(f, how)
            return (
              <button
                key={resource}
                type="button"
                className={cn(row, active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground", missing && "opacity-50")}
                style={indent(1)}
                title={missing ? `${rootName} / ${f.path} — ${tr("favoriteMissing")}` : `${rootName} / ${f.path}`}
                data-ml-favorite={f.path}
                data-root={f.root}
                data-missing={missing || undefined}
                onClick={() => !missing && activate()}
                onDoubleClick={() => !missing && f.kind === "file" && activate("keep")}
                onAuxClick={(e) => {
                  if (e.button !== 1 || missing || f.kind === "dir") return
                  e.preventDefault()
                  activate("new")
                }}
                onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                onContextMenu={(e: MouseEvent) => {
                  e.preventDefault()
                  const remove: MenuItem = { label: t("menu.unfavorite"), icon: StarOffIcon, shortcut: "Del", onSelect: () => library.toggleFavorite(f) }
                  const show: MenuItem = { label: t("menu.showInLibrary"), icon: FolderSearchIcon, onSelect: () => library.showInTree(resource, { expand: true }) }
                  ctx.ui.contextMenu(e, missing ? [remove] : f.kind === "dir" ? [show, remove] : menuFor(f, false, "favorites"))
                }}
                onKeyDown={(e: KeyboardEvent) => {
                  if (e.key !== "Delete") return
                  e.preventDefault()
                  library.toggleFavorite(f)
                }}
              >
                <span className="w-3.5 shrink-0" />
                <KindIcon className="size-4 shrink-0 opacity-60" />
                <span className="truncate">{f.kind === "file" ? displayName(name) : name}</span>
                {ext && (
                  <span className="ml-auto shrink-0 rounded-sm bg-sidebar-accent px-1 text-[10px] leading-4 font-medium text-sidebar-foreground/70 uppercase">
                    {ext}
                  </span>
                )}
              </button>
            )
          })}
      </div>
    )
  }

  function Hint({ depth, error, children }: { depth: number; error?: boolean; children: React.ReactNode }) {
    return (
      <p
        className={cn("py-1 pr-2 text-xs", error ? "text-destructive" : "text-sidebar-foreground/60")}
        style={{ paddingLeft: 8 + depth * 14 + 20 }}
      >
        {children}
      </p>
    )
  }

  return function SidebarTree() {
    const tr = useT(ctx)
    useObservable(library)
    useObservable(library.sync)
    if (!library.ready) return <Hint depth={0}>{tr("loading")}</Hint>
    if (library.error) return <Hint depth={0} error>{library.error}</Hint>
    if (library.roots.length === 0) {
      return (
        <div className="flex flex-col items-start gap-2 px-2 py-1">
          <p className="text-xs text-sidebar-foreground/60">{tr("empty")}</p>
          <Button size="sm" variant="outline" data-ml-add-root onClick={() => void library.addRoot()}>
            {tr("addFolder")}
          </Button>
        </div>
      )
    }
    return (
      <div className="flex flex-col gap-0.5" data-testid="ml-tree">
        <FavoritesGroup />
        {library.roots.map((state) => (
          <Root key={state.info.path} state={state} />
        ))}
      </div>
    )
  }
}
