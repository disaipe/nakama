import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { useT, type FileNode, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  ChevronRightIcon,
  CopyIcon,
  FilePlusIcon,
  FileTextIcon,
  FolderIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderSearchIcon,
  PencilIcon,
  SquarePlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import type { Library, NodeRef, RenameTarget, RootState } from "./library"
import { useObservable } from "./observable"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"

const indent = (depth: number) => ({ paddingLeft: 8 + depth * 14 })

/** Имя файла без .md — как в Obsidian; полное имя в подсказке. */
const displayName = (name: string) => name.replace(/\.(md|markdown)$/i, "")

export function createSidebarTree(ctx: PluginContext, library: Library) {
  const t = (key: string) => () => ctx.i18n.t(key)
  const sep: MenuItem = { type: "separator" }

  /** Пункты меню: у корня, папки и файла свои. */
  function menuFor(node: NodeRef, isRoot: boolean): MenuItem[] {
    const { root, path, kind } = node
    const create: MenuItem[] = [
      { label: t("menu.newFile"), icon: FilePlusIcon, onSelect: () => void library.newFile(root, path) },
      { label: t("menu.newFolder"), icon: FolderPlusIcon, onSelect: () => void library.newFolder(root, path) },
    ]
    const edit: MenuItem[] = [
      { label: t("menu.rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => library.startRename(node) },
      { label: t("menu.delete"), icon: Trash2Icon, shortcut: "Del", danger: true, onSelect: () => void library.trash(node) },
    ]
    const system: MenuItem[] = [
      { label: t("menu.reveal"), icon: FolderSearchIcon, onSelect: () => void library.reveal(root, path) },
      { label: t("menu.copyPath"), icon: CopyIcon, onSelect: () => void library.copyPath(root, path) },
    ]
    if (isRoot) {
      return [
        ...create,
        sep,
        ...system,
        sep,
        { label: t("menu.removeRoot"), icon: FolderMinusIcon, onSelect: () => void library.removeRoot(root) },
      ]
    }
    if (kind === "dir") return [...create, sep, ...edit, sep, ...system]
    return [
      { label: t("menu.open"), icon: FileTextIcon, onSelect: () => library.open({ root, path }, "keep") },
      { label: t("menu.openNewTab"), icon: SquarePlusIcon, onSelect: () => library.open({ root, path }, "new") },
      sep,
      ...edit,
      sep,
      ...system,
    ]
  }

  /** Обработчики строки дерева: правый клик — меню, F2 — переименовать, Delete — в корзину. */
  function rowHandlers(node: NodeRef, isRoot = false) {
    return {
      onContextMenu: (e: MouseEvent) => {
        e.preventDefault()
        ctx.ui.contextMenu(e, menuFor(node, isRoot))
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (isRoot) return
        if (e.key === "F2") {
          e.preventDefault()
          library.startRename(node)
        } else if (e.key === "Delete") {
          e.preventDefault()
          void library.trash(node)
        }
      },
    }
  }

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

  const isRenaming = (root: string, path: string) =>
    library.renaming?.root === root && library.renaming.path === path

  function Node({ root, node, depth }: { root: string; node: FileNode; depth: number }) {
    const ref: NodeRef = { root, path: node.path, kind: node.kind }
    if (node.kind === "file") {
      const icon = <FileTextIcon className="size-4 shrink-0 opacity-60" />
      if (isRenaming(root, node.path)) return <RenameInput node={library.renaming!} depth={depth} icon={icon} />
      const active = library.isOpen({ root, path: node.path })
      return (
        <button
          type="button"
          className={cn(row, active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground")}
          style={indent(depth)}
          title={node.path}
          data-ml-node={node.path}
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
        </button>
      )
    }
    const open = library.isExpanded(root, node.path)
    const Icon = open ? FolderOpenIcon : FolderIcon
    return (
      <>
        {isRenaming(root, node.path) ? (
          <RenameInput node={library.renaming!} depth={depth} icon={<Icon className="size-4 shrink-0 opacity-60" />} />
        ) : (
          <button
            type="button"
            className={row}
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
          </button>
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
            className={cn(row, "pr-8 font-medium")}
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
          </button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute top-0.5 right-1 opacity-0 group-hover/root:opacity-100 focus-visible:opacity-100"
            title={tr("removeFolder")}
            aria-label={tr("removeFolder")}
            data-ml-remove-root={info.path}
            onClick={() => void library.removeRoot(info.path)}
          >
            <XIcon />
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
        {library.roots.map((state) => (
          <Root key={state.info.path} state={state} />
        ))}
      </div>
    )
  }
}
