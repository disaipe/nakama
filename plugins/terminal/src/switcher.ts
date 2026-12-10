import type { MenuItem, PluginContext, QuickPickItem } from "@nakama/plugin-api"
import { Columns2Icon, LayersIcon, PlusIcon, SearchIcon, SquareTerminalIcon } from "lucide-react"

import { BusyIcon, DimTerminalIcon } from "./menu-icons.tsx"
import type { Place, Terminals } from "./terminals.ts"

/** Рабочая папка активной вкладки (каталог проекта чата агента); старое ядро без `tabs.folder`: нет. */
const tabFolder = (ctx: PluginContext): string | undefined => (typeof ctx.tabs.folder === "function" ? (ctx.tabs.folder() ?? undefined) : undefined)

/**
 * Меню ярлыка «Терминал» на полосе вкладок: сеансы (щелчок: в пространстве «Терминал», значок
 * справа: рядом в открытом пространстве), сеансы tmux в фоне, новый терминал (в папке вкладки).
 */
export function launcherMenu(ctx: PluginContext, terms: Terminals): MenuItem[] {
  const t = ctx.i18n.t
  const cwd = tabFolder(ctx)
  const beside = (onSelect: () => void) => ({ label: t("openBeside"), icon: Columns2Icon, onSelect })
  const items: MenuItem[] = []
  for (const s of terms.sessionList()) {
    items.push({
      label: s.title,
      icon: terms.busy.has(s.id) ? BusyIcon : s.state === "running" ? SquareTerminalIcon : DimTerminalIcon,
      onSelect: () => terms.open(s.id, "home"),
      aside: beside(() => terms.open(s.id, "here")),
    })
  }
  for (const b of terms.background) {
    items.push({
      label: terms.backgroundName(b.name),
      icon: terms.busy.has(`bg:${b.name}`) ? BusyIcon : LayersIcon,
      onSelect: () => void terms.openBackground(b.name, "home"),
      aside: beside(() => void terms.openBackground(b.name, "here")),
    })
  }
  if (items.length) items.push({ type: "separator" })
  items.push(
    { label: t("newBeside"), icon: PlusIcon, shortcut: "Ctrl+Shift+`", onSelect: () => void terms.create({ cwd, place: "here" }) },
    {
      label: t("newWithProfile"),
      icon: PlusIcon,
      items: terms.profiles.map((p) => ({
        label: p.name,
        icon: SquareTerminalIcon,
        onSelect: () => void terms.create({ profile: p.id, cwd, place: "home" }),
        aside: beside(() => void terms.create({ profile: p.id, cwd, place: "here" })),
      })),
    },
    { label: t("switcher.title"), icon: SearchIcon, shortcut: "Ctrl+`", onSelect: () => void openSwitcher(ctx, terms) },
  )
  return items
}

/** Строки выбора: сеансы (недавние первыми), сеансы tmux в фоне, новые по профилям. */
function pickItems(ctx: PluginContext, terms: Terminals, options: { background: boolean; profiles: boolean }): QuickPickItem[] {
  const t = ctx.i18n.t
  const items: QuickPickItem[] = terms
    .byRecent()
    .filter((s) => s.state === "running")
    .map((s) => ({ id: `s:${s.id}`, label: s.title, description: terms.sessionHint(s.id), icon: SquareTerminalIcon, busy: terms.busy.has(s.id), group: t("sessions") }))
  if (options.background) {
    for (const b of terms.background) {
      items.push({ id: `bg:${b.name}`, label: terms.backgroundName(b.name), description: b.path, icon: LayersIcon, busy: terms.busy.has(`bg:${b.name}`), group: t("background") })
    }
  }
  if (options.profiles) {
    for (const p of terms.profiles) items.push({ id: `new:${p.id}`, label: t("switcher.new", { name: p.name }), icon: PlusIcon, group: t("newTerminal") })
  }
  return items
}

/** Выбранная строка переключателя → действие; `cwd`: папка новых терминалов (папка вкладки). */
async function run(terms: Terminals, id: string, place: Place, cwd: string | undefined) {
  if (id.startsWith("s:")) terms.open(id.slice(2), place)
  else if (id.startsWith("bg:")) await terms.openBackground(id.slice(3), place)
  else if (id.startsWith("new:")) await terms.create({ profile: id.slice(4), cwd, place })
}

/**
 * Переключатель терминалов (Ctrl+`): Enter: рядом, Shift+Enter: в пространстве «Терминал». Новый
 * терминал любого профиля открывается в рабочей папке вкладки (каталог проекта чата агента), если она есть.
 */
export async function openSwitcher(ctx: PluginContext, terms: Terminals) {
  const t = ctx.i18n.t
  // Папку берём до окна выбора: оно забирает ввод.
  const cwd = tabFolder(ctx)
  const r = await ctx.ui.quickPick({
    items: pickItems(ctx, terms, { background: true, profiles: true }),
    placeholder: t("switcher.placeholder"),
    enterLabel: t("switcher.beside"),
    altLabel: t("switcher.inSpace"),
  })
  if (r) await run(terms, r.id, r.alt ? "home" : "here", cwd)
}

/** Куда вставить команду (правый щелчок по «В терминал»): сеанс или новый в папке `cwd`. */
export async function pickTarget(ctx: PluginContext, terms: Terminals, cwd?: string): Promise<{ id: string } | { cwd?: string } | null> {
  const t = ctx.i18n.t
  const items = pickItems(ctx, terms, { background: false, profiles: false })
  items.push({ id: "new", label: t("switcher.newHere"), description: cwd, icon: PlusIcon, group: t("newTerminal") })
  const r = await ctx.ui.quickPick({ items, placeholder: t("switcher.target"), enterLabel: t("switcher.insert") })
  if (!r) return null
  return r.id === "new" ? { cwd } : { id: r.id.slice(2) }
}

/**
 * Клавиши из любого места окна (в том числе из терминала): Ctrl+`: переключатель, а если ввод уже в
 * терминале: обратно туда, откуда пришли; Ctrl+Shift+`: новый терминал рядом (в папке вкладки).
 */
export function bindKeys(ctx: PluginContext, terms: Terminals) {
  let back: HTMLElement | null = null
  const inTerminal = (el: Element | null) => !!el?.closest(".term-host")
  const onKey = (e: KeyboardEvent) => {
    if (e.code !== "Backquote" || !e.ctrlKey || e.altKey || e.metaKey || e.repeat) return
    // Открыто окно (диалог, выбор): клавиши его.
    if (document.querySelector("[role=dialog]")) return
    e.preventDefault()
    e.stopPropagation()
    if (e.shiftKey) {
      void terms.create({ cwd: tabFolder(ctx), place: "here" })
      return
    }
    const now = document.activeElement
    if (inTerminal(now) && back?.isConnected) {
      back.focus()
      back = null
      return
    }
    back = now instanceof HTMLElement && now !== document.body && !inTerminal(now) ? now : null
    void openSwitcher(ctx, terms)
  }
  window.addEventListener("keydown", onKey, true)
  ctx.onDispose(() => window.removeEventListener("keydown", onKey, true))
}
