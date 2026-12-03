import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useT, type MenuItem, type PluginContext, type TerminalProfileInfo } from "@nakama/plugin-api"
import { cn } from "cn"
import {
  ArchiveIcon,
  CheckIcon,
  LayersIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SquareArrowOutUpRightIcon,
  SquareTerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"

import { TERM_PAGE, type Terminals } from "./terminals.ts"
import { Spinner } from "@nakama/plugin-api/ui"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
const activeRow = "bg-sidebar-accent font-medium text-sidebar-accent-foreground"

/** Секция «Терминалы»: открытые вкладки терминала и состояние их процессов. */
export function createSessionsSection(ctx: PluginContext, terms: Terminals) {
  /** Подсказка занятого терминала: «Выполняется: make». */
  const busyTip = (key: string) => {
    const b = terms.busy.get(key)
    return b ? ctx.i18n.t("busyTip", { command: b.command || "…" }) : null
  }

  const onF2 = (e: KeyboardEvent, key: string) => {
    if (e.key !== "F2") return
    e.preventDefault()
    terms.startRename(key)
  }

  /** Поле имени вместо строки: Enter: сохранить, Esc: отмена, пустое: автоматическое имя. */
  function RenameInput({ itemKey, value: initial, placeholder, icon }: { itemKey: string; value: string; placeholder: string; icon: ReactNode }) {
    const t = useT(ctx)
    const [value, setValue] = useState(initial)
    const input = useRef<HTMLInputElement>(null)
    const done = useRef(false)
    useEffect(() => {
      input.current?.focus()
      input.current?.select()
    }, [])
    const finish = (save: boolean) => {
      if (done.current) return
      done.current = true
      if (save && value.trim() !== initial) void terms.rename(itemKey, value)
      else terms.cancelRename()
    }
    return (
      <div className={cn(row, "hover:bg-transparent")} data-term-rename={itemKey}>
        {icon}
        <input
          ref={input}
          value={value}
          placeholder={placeholder}
          maxLength={100}
          aria-label={t("rename")}
          title={t("renameHint")}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === "Enter") {
              e.preventDefault()
              finish(true)
            } else if (e.key === "Escape") {
              e.preventDefault()
              finish(false)
            }
          }}
          onBlur={() => finish(true)}
          className="h-6 min-w-0 flex-1 rounded-sm border border-sidebar-ring bg-background px-1.5 text-sm text-foreground outline-none"
        />
      </div>
    )
  }

  return function Sessions() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)
    const active = useSyncExternalStore(ctx.tabs.subscribe, () => ctx.tabs.active(TERM_PAGE))
    const list = terms.sessionList()
    const background = terms.background

    const menu = (e: MouseEvent, id: string, state: string) => {
      e.preventDefault()
      const tmux = terms.isTmux(id)
      const items: MenuItem[] = [
        { label: t("restart"), icon: RotateCwIcon, disabled: state === "running", onSelect: () => void terms.restart(id) },
        { label: t("rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => terms.startRename(id) },
        { type: "separator" },
        ...(tmux && state === "running" ? [{ label: t("keepInBackground"), icon: ArchiveIcon, onSelect: () => terms.keepInBackground(id) }] : []),
        { label: t("closeTab"), icon: XIcon, onSelect: () => ctx.tabs.close(TERM_PAGE, id) },
      ]
      ctx.ui.contextMenu(e, items)
    }
    const bgMenu = (e: MouseEvent, name: string) => {
      e.preventDefault()
      ctx.ui.contextMenu(e, [
        { label: t("openInTab"), icon: SquareArrowOutUpRightIcon, onSelect: () => void terms.openBackground(name) },
        { label: t("rename"), icon: PencilIcon, shortcut: "F2", onSelect: () => terms.startRename(`bg:${name}`) },
        { type: "separator" },
        { label: t("kill"), icon: Trash2Icon, danger: true, onSelect: () => void terms.killBackground(name) },
      ])
    }
    return (
      <div className="flex flex-col gap-1">
        {list.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("noSessions")}</p>}
        {list.length > 0 && sessionRows()}
        {background.length > 0 && (
          <>
            <p className="px-2 pt-2 text-xs text-muted-foreground">{t("background")}</p>
            <ul className="flex flex-col gap-0.5" data-testid="term-background">
              {background.map((b) => {
                const auto = `${b.command} · ${b.path.split("/").pop() || "/"}`
                const key = `bg:${b.name}`
                return (
                  <li key={b.name}>
                    {terms.renaming === key ? (
                      <RenameInput itemKey={key} value={b.title ?? ""} placeholder={auto} icon={<LayersIcon className="size-4 shrink-0 opacity-60" />} />
                    ) : (
                      <button
                        type="button"
                        className={row}
                        data-term-background={b.name}
                        title={busyTip(key) ?? (b.title ? `${b.title} · ${b.command} · ${b.path}` : `${b.command} · ${b.path}`)}
                        onClick={() => void terms.openBackground(b.name)}
                        onDoubleClick={() => terms.startRename(key)}
                        onKeyDown={(e) => onF2(e, key)}
                        onContextMenu={(e) => bgMenu(e, b.name)}
                      >
                        {terms.busy.has(key) ? (
                          <Spinner className="size-4 shrink-0 text-muted-foreground" data-term-busy />
                        ) : (
                          <LayersIcon className="size-4 shrink-0 opacity-60" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{b.title || auto}</span>
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>
    )

    function sessionRows() {
      return (
      <ul className="flex flex-col gap-0.5" data-testid="term-sessions">
        {list.map((s) => (
          <li key={s.id}>
            {terms.renaming === s.id ? (
              <RenameInput
                itemKey={s.id}
                value={terms.meta(s.id)?.name ?? ""}
                placeholder={terms.autoTitle(s.id)}
                icon={<SquareTerminalIcon className="size-4 shrink-0" />}
              />
            ) : (
            <button
              type="button"
              className={cn(row, s.id === active && activeRow)}
              data-term-row={s.id}
              data-state={s.state}
              title={busyTip(s.id) ?? s.title}
              // Сеанс, переехавший в другое пространство, возвращается сюда.
              onClick={() => ctx.tabs.open({ page: TERM_PAGE, resource: s.id }, "keep", { space: "page" })}
              onDoubleClick={() => terms.startRename(s.id)}
              onKeyDown={(e) => onF2(e, s.id)}
              onContextMenu={(e) => menu(e, s.id, s.state)}
            >
              {terms.busy.has(s.id) ? (
                <Spinner className="size-4 shrink-0 text-muted-foreground" data-term-busy />
              ) : (
                <SquareTerminalIcon className={cn("size-4 shrink-0", s.state !== "running" && "opacity-50")} />
              )}
              <span className={cn("min-w-0 flex-1 truncate", s.state !== "running" && "text-muted-foreground")}>{s.title}</span>
              {terms.isTmux(s.id) && (
                <span title={t("inTmux")} className="shrink-0 text-muted-foreground">
                  <LayersIcon className="size-3.5" />
                </span>
              )}
            </button>
            )}
          </li>
        ))}
      </ul>
      )
    }
  }
}

/** Секция «Профили»: клик: новый терминал этим профилем. */
export function createProfilesSection(ctx: PluginContext, terms: Terminals, edit: (id: string | null) => void) {
  return function Profiles() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)

    const menu = (e: MouseEvent, p: TerminalProfileInfo) => {
      e.preventDefault()
      const items: MenuItem[] = [
        { label: t("newTerminal"), icon: PlusIcon, onSelect: () => void terms.create({ profile: p.id }) },
        {
          label: t("makeDefault"),
          icon: CheckIcon,
          checked: p.id === terms.defaultProfile,
          onSelect: () => void ctx.terminal.setDefaultProfile(p.id).then(() => terms.loadProfiles()),
        },
        { label: t("edit"), icon: PencilIcon, onSelect: () => edit(p.id) },
        { type: "separator" },
        {
          label: t("remove"),
          icon: Trash2Icon,
          danger: true,
          disabled: terms.profiles.length === 1,
          onSelect: () => void removeProfile(ctx, terms, p),
        },
      ]
      ctx.ui.contextMenu(e, items)
    }
    return (
      <ul className="flex flex-col gap-0.5" data-testid="term-profiles">
        {terms.profiles.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className={row}
              data-term-profile={p.id}
              title={t("profileHint")}
              onClick={() => void terms.create({ profile: p.id })}
              onContextMenu={(e) => menu(e, p)}
            >
              <SquareTerminalIcon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.tmux && (
                <span title={terms.tmuxVersion ? t("inTmux") : t("tmuxMissing")} className="shrink-0 text-muted-foreground">
                  <LayersIcon className="size-3.5" />
                </span>
              )}
              {!p.approved && (
                <span title={t("needsApproval")} className="shrink-0 text-muted-foreground">
                  <ShieldAlertIcon className="size-3.5" />
                </span>
              )}
              {p.id === terms.defaultProfile && <span className="shrink-0 text-xs text-muted-foreground">{t("default")}</span>}
            </button>
          </li>
        ))}
      </ul>
    )
  }
}

export async function removeProfile(ctx: PluginContext, terms: Terminals, p: TerminalProfileInfo) {
  const t = ctx.i18n.t
  const ok = await ctx.ui.confirm({ title: t("removeTitle", { name: p.name }), confirmLabel: t("remove"), danger: true })
  if (!ok) return
  try {
    await ctx.terminal.removeProfile(p.id)
  } catch (e) {
    ctx.ui.toast(t("errors.save"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
  }
  await terms.loadProfiles()
}
