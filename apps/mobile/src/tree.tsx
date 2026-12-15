// Дерево библиотеки на телефоне: папка за папкой, касание открывает; «⋯» или долгое нажатие:
// переименовать, перенести, удалить в корзину. Внизу: новая заметка и новая папка.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { listen } from "@tauri-apps/api/event"
import { EllipsisVertical, FileText, Folder, FolderInput, FolderPlus, Pencil, Plus, Search, Trash2 } from "lucide-react"
import type { SyncStatus } from "@nakama/plugin-api"
import { errText, files, type Node } from "./api"
import { Header, SyncBadge } from "./app"
import { t } from "./i18n"
import type { MobileLibrary, NodeRef } from "./library"
import { Sheet, SheetItem } from "./sheet"
import { ghost, input, outline, primary } from "./ui"

/** Изменения файлов библиотеки (наблюдатель ядра). */
function useFileChanges(fn: (paths: string[]) => void) {
  const ref = useRef(fn)
  useEffect(() => {
    ref.current = fn
  })
  useEffect(() => {
    const un = listen<{ paths: string[] }>("files://changed", (e) => ref.current(e.payload.paths))
    return () => void un.then((f) => f())
  }, [])
}

/** Последнее прочитанное дерево: переход в папку и «Назад» показывают его сразу, свежее приходит следом. */
const lastTree = new Map<string, Node[]>()

function findDir(nodes: Node[], dir: string): Node[] {
  if (!dir) return nodes
  let list = nodes
  for (const part of dir.split("/")) list = list.find((n) => n.kind === "dir" && n.name === part)?.children ?? []
  return list
}

/** Все папки дерева по порядку, с глубиной (выбор папки для переноса). */
function allDirs(nodes: Node[], depth = 0, out: { path: string; name: string; depth: number }[] = []) {
  for (const n of nodes) {
    if (n.kind !== "dir") continue
    out.push({ path: n.path, name: n.name, depth })
    allDirs(n.children ?? [], depth + 1, out)
  }
  return out
}

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/")
const label = (n: { name: string; kind: string }) => (n.kind === "file" ? n.name.replace(/\.(md|markdown)$/i, "") : n.name)

type SheetState =
  | { kind: "actions"; node: Node }
  | { kind: "rename"; node: Node }
  | { kind: "move"; node: Node }
  | { kind: "create"; what: "note" | "dir" }
  | null

/** Лист с полем имени (новая заметка или папка, переименование). */
function NameSheet({ title, initial, placeholder, onSubmit, onClose }: { title: string; initial: string; placeholder: string; onSubmit: (name: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (!value.trim() || busy) return
    setBusy(true)
    setError("")
    try {
      await onSubmit(value)
    } catch (e) {
      setError(errText(e))
      setBusy(false)
    }
  }
  return (
    <Sheet title={title} onClose={onClose} testid="name-sheet">
      <form className="flex flex-col gap-2 p-2" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <input
          className={input}
          autoFocus
          value={value}
          placeholder={placeholder}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          data-testid="name-input"
        />
        {error && (
          <div className="text-sm text-destructive" data-testid="name-error">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button className={outline} type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          <button className={primary} type="submit" disabled={busy || !value.trim()} data-testid="name-ok">
            {t("save")}
          </button>
        </div>
      </form>
    </Sheet>
  )
}

/** Лист выбора папки для переноса: сама папка, её содержимое и текущая папка недоступны. */
function MoveSheet({ node, tree, onMove, onClose }: { node: Node; tree: Node[]; onMove: (dir: string) => Promise<void>; onClose: () => void }) {
  const [error, setError] = useState("")
  const from = parentOf(node.path)
  const blocked = (dir: string) => dir === from || (node.kind === "dir" && (dir === node.path || dir.startsWith(`${node.path}/`)))
  const pick = async (dir: string) => {
    setError("")
    try {
      await onMove(dir)
    } catch (e) {
      setError(errText(e))
    }
  }
  const row = (dir: string, name: string, depth: number) => (
    <button
      key={dir || "\0root"}
      className="flex w-full items-center gap-3 rounded-md py-3 pr-3 text-left active:bg-accent disabled:opacity-40"
      style={{ paddingLeft: `${12 + depth * 16}px` }}
      disabled={blocked(dir)}
      data-move-target={dir}
      onClick={() => void pick(dir)}
    >
      <Folder className="size-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
    </button>
  )
  return (
    <Sheet title={t("moveTitle", { name: label(node) })} onClose={onClose} testid="move-sheet">
      {error && <div className="px-3 pb-2 text-sm text-destructive">{error}</div>}
      {row("", t("library"), 0)}
      {allDirs(tree).map((d) => row(d.path, d.name, d.depth + 1))}
    </Sheet>
  )
}

export function TreeScreen({
  root,
  library,
  dir,
  status,
  onOpenDir,
  onOpenNote,
  onSearch,
  onSync,
  onBack,
}: {
  root: string
  library: MobileLibrary
  dir: string
  status: SyncStatus | null
  onOpenDir: (dir: string) => void
  onOpenNote: (path: string) => void
  onSearch: () => void
  onSync: () => void
  onBack?: () => void
}) {
  const [tree, setTree] = useState<Node[]>(() => lastTree.get(root) ?? [])
  const [error, setError] = useState("")
  const [sheet, setSheet] = useState<SheetState>(null)
  const close = useCallback(() => setSheet(null), [])
  const load = useCallback(
    () =>
      void files(root)
        .tree()
        .then((t) => (lastTree.set(root, t), setTree(t), setError("")))
        .catch((e) => setError(errText(e))),
    [root],
  )
  useEffect(load, [load])
  useFileChanges(load)
  const list = findDir(tree, dir)
  const ref = (n: Node): NodeRef => ({ path: n.path, kind: n.kind })

  const done = async (op: () => Promise<unknown>) => {
    await op()
    setSheet(null)
    load()
  }
  const remove = async (n: Node) => {
    setSheet(null)
    try {
      if (await library.trash(ref(n))) load()
    } catch (e) {
      setError(errText(e))
    }
  }

  let overlay: ReactNode = null
  if (sheet?.kind === "actions") {
    const n = sheet.node
    overlay = (
      <Sheet title={label(n)} onClose={close} testid="actions-sheet">
        <SheetItem icon={<Pencil className="size-5" />} label={t("rename")} testid="rename" onClick={() => setSheet({ kind: "rename", node: n })} />
        <SheetItem icon={<FolderInput className="size-5" />} label={t("move")} testid="move" onClick={() => setSheet({ kind: "move", node: n })} />
        <SheetItem icon={<Trash2 className="size-5" />} label={t("delete")} danger testid="delete" onClick={() => void remove(n)} />
      </Sheet>
    )
  } else if (sheet?.kind === "rename") {
    const n = sheet.node
    overlay = (
      <NameSheet
        title={t("rename")}
        initial={label(n)}
        placeholder={n.kind === "file" ? t("noteName") : t("folderName")}
        onClose={close}
        onSubmit={(name) => done(() => library.rename(ref(n), name))}
      />
    )
  } else if (sheet?.kind === "move") {
    const n = sheet.node
    overlay = <MoveSheet node={n} tree={tree} onClose={close} onMove={(to) => done(() => library.move(ref(n), to))} />
  } else if (sheet?.kind === "create") {
    const note = sheet.what === "note"
    overlay = (
      <NameSheet
        title={note ? t("newNote") : t("newFolder")}
        initial=""
        placeholder={note ? t("noteName") : t("folderName")}
        onClose={close}
        onSubmit={async (name) => {
          if (note) {
            const path = await library.createNote(dir, name)
            setSheet(null)
            onOpenNote(path)
          } else {
            await done(() => library.createDir(dir, name))
          }
        }}
      />
    )
  }

  return (
    <>
      <Header title={dir ? dir.split("/").pop()! : t("library")} onBack={onBack}>
        <button className={ghost} onClick={onSearch} aria-label={t("search")} data-testid="open-search">
          <Search className="size-5" />
        </button>
        <SyncBadge status={status} onClick={onSync} />
      </Header>
      {error && <div className="px-4 py-2 text-sm text-destructive">{error}</div>}
      {/* Дерево библиотеки (как боковое меню ПК): размер из «Размера шрифта бокового меню» (sidebar-size.ts). */}
      <ul className="min-h-0 flex-1 overflow-y-auto py-1" data-app-sidebar="left" data-testid="note-list" data-dir={dir}>
        {list.length === 0 && <li className="px-4 py-8 text-center text-sm text-muted-foreground">{t("empty")}</li>}
        {list.map((n) => (
          <li key={n.path} className="flex items-center">
            <button
              className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left active:bg-accent"
              data-node={n.path}
              onClick={() => (n.kind === "dir" ? onOpenDir(n.path) : onOpenNote(n.path))}
              onContextMenu={(e) => (e.preventDefault(), setSheet({ kind: "actions", node: n }))}
            >
              {n.kind === "dir" ? <Folder className="size-5 shrink-0 text-muted-foreground" /> : <FileText className="size-5 shrink-0 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate text-base">{label(n)}</span>
            </button>
            <button
              className="shrink-0 px-4 py-3 text-muted-foreground active:bg-accent"
              aria-label={t("actions")}
              data-node-menu={n.path}
              onClick={() => setSheet({ kind: "actions", node: n })}
            >
              <EllipsisVertical className="size-5" />
            </button>
          </li>
        ))}
      </ul>
      <div className="flex shrink-0 gap-2 border-t p-3">
        <button className={`${primary} flex-1`} onClick={() => setSheet({ kind: "create", what: "note" })} data-testid="new-note">
          <Plus className="size-4" /> {t("newNote")}
        </button>
        <button className={outline} onClick={() => setSheet({ kind: "create", what: "dir" })} aria-label={t("newFolder")} data-testid="new-folder">
          <FolderPlus className="size-4" /> {t("newFolder")}
        </button>
      </div>
      {overlay}
    </>
  )
}
