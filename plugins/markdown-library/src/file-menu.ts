/** Меню файлов и папок: дерево, «Избранное» и кнопка «⋯» на странице документа — одни и те же пункты. */
import type { MenuItem, PluginContext } from "@nakama/plugin-api"
import {
  CheckIcon,
  ClipboardPasteIcon,
  CloudIcon,
  GitCompareArrowsIcon,
  HistoryIcon,
  TriangleAlertIcon,
  CopyIcon,
  FilesIcon,
  ExternalLinkIcon,
  FilePlusIcon,
  FileTextIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  FolderSearchIcon,
  FolderTreeIcon,
  PaperclipIcon,
  PencilIcon,
  LinkIcon,
  RulerIcon,
  SearchIcon,
  ScissorsIcon,
  SquarePlusIcon,
  StarIcon,
  StarOffIcon,
  Trash2Icon,
} from "lucide-react"

import { EDITOR_PAGE, Library, type NodeRef } from "./library"
import { fileKind } from "./paths"
import type { Layout } from "./settings"

export type MenuPlace = "tree" | "favorites" | "page"

export function createFileMenus(ctx: PluginContext, library: Library) {
  const t = (key: string, vars?: Record<string, string>) => () => ctx.i18n.t(key, vars)
  const sep: MenuItem = { type: "separator" }

  /** «Ширина текста» документа: как в настройках или своя для этого документа. */
  function layoutMenu(node: NodeRef): MenuItem {
    const own = library.docLayout(node)
    const global = ctx.settings.get<Layout>("layout", "column")
    const check = (on: boolean) => (on ? CheckIcon : undefined)
    return {
      label: t("menu.layout"),
      icon: RulerIcon,
      items: [
        {
          label: t("menu.layout.default", { value: ctx.i18n.t(`settings.layout.${global}`) }),
          icon: check(own === null),
          onSelect: () => library.setDocLayout(node, null),
        },
        { label: t("settings.layout.column"), icon: check(own === "column"), onSelect: () => library.setDocLayout(node, "column") },
        { label: t("settings.layout.full"), icon: check(own === "full"), onSelect: () => library.setDocLayout(node, "full") },
      ],
    }
  }

  /** Синхронизация папки: диалог рисует страница документа — открыть её, если открыто другое. */
  function openSync(root: string) {
    if (ctx.pages.current() !== EDITOR_PAGE) ctx.pages.open(EDITOR_PAGE)
    library.sync.openDialog(root)
  }

  /** «История версий» и конфликт синхронизации у файла синхронизируемой папки. */
  function syncMenu(node: NodeRef): MenuItem[] {
    const sync = library.sync
    if (node.kind !== "file" || !sync.statusOf(node.root)) return []
    const file = { root: node.root, path: node.path }
    const items: MenuItem[] = [
      {
        label: t("sync.menu.history"),
        icon: HistoryIcon,
        onSelect: () => {
          if (ctx.pages.current() !== EDITOR_PAGE) ctx.pages.open(EDITOR_PAGE)
          void sync.openHistory(file)
        },
      },
    ]
    if (sync.conflictOf(file)) {
      items.push({
        label: t("sync.menu.conflict"),
        icon: TriangleAlertIcon,
        items: [
          ...(fileKind(node.path) === "note"
            ? [
                {
                  label: t("sync.conflict.merge"),
                  icon: GitCompareArrowsIcon,
                  onSelect: () => {
                    library.open(file, "keep")
                    void sync.startMerge(file)
                  },
                },
              ]
            : []),
          { label: t("sync.conflict.keepLocal"), onSelect: () => void sync.resolve(file, "local") },
          { label: t("sync.conflict.takeRemote"), onSelect: () => void sync.resolve(file, "remote") },
        ],
      })
    }
    return items
  }

  /** Пункты меню: у корня, папки и файла свои; в «Избранном» и на странице — без лишнего. */
  function menuFor(node: NodeRef, isRoot: boolean, place: MenuPlace = "tree"): MenuItem[] {
    const { root, path, kind } = node
    const resource = `${root}/${path}`
    const create: MenuItem[] = [
      { label: t("menu.newFile"), icon: FilePlusIcon, onSelect: () => void library.newFile(root, path) },
      { label: t("menu.newFolder"), icon: FolderPlusIcon, onSelect: () => void library.newFolder(root, path) },
    ]
    // На странице переименование идёт в дереве: показать там файл и открыть поле имени.
    const rename: MenuItem = {
      label: t("menu.rename"),
      icon: PencilIcon,
      shortcut: place === "tree" ? "F2" : undefined,
      onSelect: () => {
        if (place !== "tree") library.showInTree(resource)
        library.startRename(node)
      },
    }
    const del: MenuItem = {
      label: t("menu.delete"),
      icon: Trash2Icon,
      shortcut: place === "tree" ? "Del" : undefined,
      danger: true,
      onSelect: () => void library.trash(node),
    }
    const system: MenuItem[] = [
      { label: t("menu.reveal"), icon: FolderSearchIcon, onSelect: () => void library.reveal(root, path) },
      { label: t("menu.copyPath"), icon: CopyIcon, onSelect: () => void library.copyPath(root, path) },
    ]
    const attachments = library.attachmentDir(root)
    // Буфер дерева: Ctrl+C / Ctrl+X на элементе, Ctrl+V на папке (на файле — в его папку).
    const clip = library.clipboard
    const paste: MenuItem = {
      label: t("menu.paste"),
      icon: ClipboardPasteIcon,
      shortcut: "Ctrl+V",
      disabled: !clip || !Library.canDrop(clip.node, Library.destOf(node).root, Library.destOf(node).dir, clip.op === "cut" ? "move" : "copy"),
      onSelect: () => void library.paste(node),
    }
    const clipboard: MenuItem[] = [
      { label: t("menu.copy"), icon: FilesIcon, shortcut: "Ctrl+C", onSelect: () => library.setClipboard("copy", node) },
      { label: t("menu.cut"), icon: ScissorsIcon, shortcut: "Ctrl+X", onSelect: () => library.setClipboard("cut", node) },
      paste,
    ]
    if (isRoot) {
      return [
        ...create,
        paste,
        sep,
        { label: t("search.inLibrary"), icon: SearchIcon, shortcut: "Ctrl+Shift+F", onSelect: () => library.openSearch() },
        ...(library.sync.enabled ? [{ label: t("sync.menu"), icon: CloudIcon, onSelect: () => openSync(root) }] : []),
        sep,
        ...system,
        // Вложения сохраняются в другую папку — вернуть в корень.
        ...(attachments
          ? [{ label: t("menu.attachmentsRoot"), icon: PaperclipIcon, onSelect: () => library.setAttachmentDir(root, "") }]
          : []),
        sep,
        { label: t("menu.removeRoot"), icon: FolderMinusIcon, onSelect: () => void library.removeRoot(root) },
      ]
    }
    const favorite = library.isFavorite(node)
    const fav: MenuItem = {
      label: t(favorite ? "menu.unfavorite" : "menu.favorite"),
      icon: favorite ? StarOffIcon : StarIcon,
      ...(place === "favorites" ? { shortcut: "Del" } : {}),
      onSelect: () => library.toggleFavorite(node),
    }
    const showInLibrary: MenuItem = { label: t("menu.showInLibrary"), icon: FolderTreeIcon, onSelect: () => library.showInTree(resource) }
    if (kind === "dir") {
      const here = attachments === path
      const attach: MenuItem = {
        label: t(here ? "menu.attachmentsRoot" : "menu.attachmentsHere"),
        icon: PaperclipIcon,
        onSelect: () => library.setAttachmentDir(root, here ? "" : path),
      }
      return [...create, sep, ...clipboard, sep, fav, attach, rename, del, sep, ...system]
    }
    const note = fileKind(path) === "note"
    const backlinks: MenuItem = { label: t("menu.backlinks"), icon: LinkIcon, onSelect: () => void library.findBacklinks({ root, path }) }
    const external: MenuItem[] = note
      ? []
      : [{ label: t("file.openExternal"), icon: ExternalLinkIcon, onSelect: () => void library.openExternal(root, path) }]
    const synced = syncMenu(node)
    const syncPart = synced.length ? [sep, ...synced] : []
    if (place === "page") {
      return [...(note ? [layoutMenu(node), sep] : []), fav, backlinks, rename, showInLibrary, ...external, ...syncPart, sep, ...system, sep, del]
    }
    return [
      { label: t("menu.open"), icon: FileTextIcon, onSelect: () => library.open({ root, path }, "keep") },
      { label: t("menu.openNewTab"), icon: SquarePlusIcon, onSelect: () => library.open({ root, path }, "new") },
      // Заметку открывает сама библиотека; картинку, PDF и остальное можно отдать программе системы.
      ...external,
      sep,
      fav,
      backlinks,
      // В «Избранном» Del убирает отметку — переименование и удаление файла там не предлагаем.
      ...(place === "favorites" ? [showInLibrary] : [rename, del]),
      ...(place === "tree" ? [sep, ...clipboard] : []),
      ...syncPart,
      sep,
      ...system,
    ]
  }

  return { menuFor }
}
