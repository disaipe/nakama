/**
 * Меню проекта Hermes (правый щелчок по заголовку) и перетаскивание заголовков групп: общее у
 * плагина hermes и дерева «Агентов». Данные проекта хранит Hermes, порядок групп: плагин.
 */
import { useState, type DragEvent } from "react"
import type { MenuItem } from "@nakama/plugin-api"
import {
  ArchiveIcon,
  ArrowUpIcon,
  ArrowDownIcon,
  CircleSlashIcon,
  CopyIcon,
  EyeOffIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderInputIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  PaletteIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  StarIcon,
  Trash2Icon,
} from "lucide-react"

import { colorSwatch, PROJECT_COLORS, PROJECT_ICONS, projectIcon } from "./project-look.tsx"
import { laneTargets, type Lane, type Project } from "./projects-model.ts"

/** Место группы среди переставляемых: «Выше»/«Ниже»; `null`: переставлять нельзя (поиск). */
export interface GroupPlace {
  index: number
  shown: string[]
}

/** Что меню проекта делает (плагин привязывает к своему Hermes). */
export interface ProjectMenuOps {
  newSession: () => void
  startRename: () => void
  /** Сдвиг среди видимых на одну позицию. */
  shift: (delta: -1 | 1) => void
  setLook: (look: { color?: string | null; icon?: string | null }) => void
  /** Папка в файловом менеджере; нет: Hermes на другой машине. */
  openFolder?: (path: string) => void
  copyPath: (path: string) => void
  setPrimary: (path: string) => void
  removeFolder: (path: string) => void
  addFolder: () => void
  /** Диалог настроек проекта: вместо подменю «Цвет», «Значок», «Папки». */
  openSettings?: () => void
  hide: () => void
  archive: () => void
  remove: () => void
}

/**
 * Пункты меню проекта (как у Hermes desktop): сессия, имя, порядок, цвет, значок, папки, скрыть, архив,
 * удалить. С `openSettings` цвет, значок и папки правятся в диалоге: в меню один пункт «Настройки проекта…».
 */
export function projectMenu(t: (key: string) => string, p: Project, place: GroupPlace | null, ops: ProjectMenuOps): MenuItem[] {
  const folders: MenuItem[] = p.folders.map((f) => ({
    label: f.path,
    icon: f.primary ? StarIcon : FolderIcon,
    items: [
      ...(ops.openFolder ? [{ label: t("project.openFolder"), icon: FolderOpenIcon, onSelect: () => ops.openFolder!(f.path) }] : []),
      { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => ops.copyPath(f.path) },
      { type: "separator" },
      { label: t("project.setPrimary"), icon: StarIcon, disabled: f.primary, onSelect: () => ops.setPrimary(f.path) },
      { label: t("project.removeFolder"), icon: FolderMinusIcon, danger: true, disabled: p.folders.length < 2, onSelect: () => ops.removeFolder(f.path) },
    ],
  }))
  const look: MenuItem[] = ops.openSettings
    ? [{ label: t("project.settings"), icon: SettingsIcon, onSelect: ops.openSettings }]
    : [
        {
          label: t("project.color"),
          icon: PaletteIcon,
          items: [
            { label: t("project.noColor"), icon: CircleSlashIcon, checked: !p.color, onSelect: () => ops.setLook({ color: null }) },
            { type: "separator" },
            ...PROJECT_COLORS.map((c, i) => ({ label: t(`color.${i}`), icon: colorSwatch(c), checked: p.color === c, onSelect: () => ops.setLook({ color: c }) })),
          ],
        },
        {
          label: t("project.icon"),
          icon: projectIcon(p.icon) ?? FolderIcon,
          items: [
            { label: t("project.noIcon"), icon: FolderIcon, checked: !p.icon, onSelect: () => ops.setLook({ icon: null }) },
            { type: "separator" },
            ...PROJECT_ICONS.map(([name, Icon]) => ({ label: t(`icon.${name}`), icon: Icon, checked: p.icon === name, onSelect: () => ops.setLook({ icon: name }) })),
          ],
        },
        { label: t("project.folders"), icon: FolderIcon, items: [...folders, { type: "separator" }, { label: t("project.addFolder"), icon: FolderPlusIcon, onSelect: ops.addFolder }] },
      ]
  return [
    { label: t("project.newSession"), icon: PlusIcon, onSelect: ops.newSession },
    { label: t("project.rename"), icon: PencilIcon, shortcut: "F2", onSelect: ops.startRename },
    { label: t("project.moveUp"), icon: ArrowUpIcon, disabled: !place || place.index === 0, onSelect: () => ops.shift(-1) },
    { label: t("project.moveDown"), icon: ArrowDownIcon, disabled: !place || place.index === place.shown.length - 1, onSelect: () => ops.shift(1) },
    ...look,
    { label: t("project.hide"), icon: EyeOffIcon, onSelect: ops.hide },
    { label: t("project.archive"), icon: ArchiveIcon, onSelect: ops.archive },
    { type: "separator" },
    { label: t("project.delete"), icon: Trash2Icon, danger: true, onSelect: ops.remove },
  ]
}

/**
 * «Перенести в проект» в меню сессии Hermes: проекты с основной папкой (скрытые и архивные не
 * предлагаются: сессия пропала бы из списка). Нет проектов: пункта нет.
 */
export function moveToProjectMenu(t: (key: string) => string, projects: readonly { id: string; name: string }[], current: string | null, move: (projectId: string) => void): MenuItem[] {
  if (!projects.length) return []
  return [{ label: t("project.move"), icon: FolderInputIcon, items: projects.map((p) => ({ label: p.name, checked: current === p.id, onSelect: () => move(p.id) })) }]
}

/** «Перенести в worktree» в меню сессии Hermes: полосы её проекта (`laneTargets`), текущая с галочкой. */
export function moveToLaneMenu(t: (key: string) => string, lanes: readonly Lane[], cwd: string, move: (path: string) => void): MenuItem[] {
  const targets = laneTargets(lanes, cwd)
  if (!targets.length) return []
  return [{ label: t("project.moveToWorktree"), icon: FolderGit2Icon, items: targets.map((l) => ({ label: l.label, checked: l.current, onSelect: () => move(l.path) })) }]
}

/** Перетаскивание заголовков групп: что тянут и куда упадёт (перед/после группы). */
export interface GroupDnd {
  dragging: string | null
  drop: { id: string; after: boolean } | null
  start: (id: string) => void
  over: (id: string, after: boolean) => void
  end: () => void
  /** Отпустили над группой `target`. */
  finish: (target: string, after: boolean) => void
}

/** Состояние перетаскивания; `onMove(id, target, after)`: отпустили. */
export function useGroupDnd(onMove: (id: string, target: string, after: boolean) => void): GroupDnd {
  const [dragging, setDragging] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null)
  const end = () => {
    setDragging(null)
    setDrop(null)
  }
  return {
    dragging,
    drop,
    start: (id) => setDragging(id),
    over: (id, after) => {
      if (drop?.id !== id || drop.after !== after) setDrop({ id, after })
    },
    end,
    finish: (target, after) => {
      if (dragging) onMove(dragging, target, after)
      end()
    },
  }
}

/** Половина строки под указателем: верхняя: встать перед группой, нижняя: после. */
const afterOf = (e: DragEvent) => {
  const r = e.currentTarget.getBoundingClientRect()
  return e.clientY > r.top + r.height / 2
}

/** Линия вставки на обёртке заголовка (`before:`) и полупрозрачность перетаскиваемого. */
export function dropLook(dnd: GroupDnd, id: string | null): { className: string; drop: "before" | "after" | undefined } {
  const drop = id && dnd.drop?.id === id ? (dnd.drop.after ? "after" : "before") : undefined
  const className = [
    drop ? "before:pointer-events-none before:absolute before:inset-x-1 before:h-0.5 before:rounded-full before:bg-sidebar-ring" : "",
    drop === "before" ? "before:-top-px" : drop === "after" ? "before:-bottom-px" : "",
    id && dnd.dragging === id ? "opacity-50" : "",
  ]
    .filter(Boolean)
    .join(" ")
  return { className, drop }
}

/** Обработчики обёртки (цель) и кнопки (источник) заголовка группы `id`; `movable`: переставлять можно. */
export function dndHandlers(dnd: GroupDnd, id: string | null, movable: boolean, label: string) {
  const target = !!id && movable && !!dnd.dragging && dnd.dragging !== id
  return {
    wrapper: {
      onDragOver: (e: DragEvent) => {
        if (!target) return
        e.preventDefault()
        e.dataTransfer.dropEffect = "move"
        dnd.over(id!, afterOf(e))
      },
      onDrop: (e: DragEvent) => {
        if (!target) return
        e.preventDefault()
        dnd.finish(id!, afterOf(e))
      },
    },
    source: {
      draggable: !!id && movable,
      onDragStart: (e: DragEvent) => {
        if (!id || !movable) return
        e.dataTransfer.effectAllowed = "move"
        e.dataTransfer.setData("text/plain", label)
        dnd.start(id)
      },
      onDragEnd: () => dnd.end(),
    },
  }
}
