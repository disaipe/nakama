import { useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react"
import { useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ChevronRightIcon, EraserIcon, KeyRoundIcon, LayersIcon, PencilIcon, PlugIcon, ServerIcon, StarIcon, Trash2Icon } from "lucide-react"

import { Input } from "@/components/ui/input"
import { FAVORITES, SAVED, groupItems, sshItems, toggleFavorite, type SshItem } from "./ssh-list.ts"
import type { Terminals } from "./terminals.ts"

const row =
  "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground outline-none " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"

/** Больше хостов — разделы по умолчанию свёрнуты и есть поиск. */
const MANY = 12

/** Секция «SSH»: хосты из ~/.ssh/config и свои; клик — подключиться в новой вкладке. */
export function createSshSection(ctx: PluginContext, terms: Terminals, editHost: (id: string | null) => void) {
  return function SshHosts() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)
    const [favorites, setFavorites] = useSetting<string[]>(ctx, "sshFavorites", [])
    const [open, setOpen] = useSetting<Record<string, boolean>>(ctx, "sshGroupsOpen", {})
    const [sshTmux] = useSetting(ctx, "sshTmux", false)
    const [query, setQuery] = useState("")

    const items = sshItems(terms.ssh.config, terms.ssh.saved)
    if (!terms.ssh.ssh) return <p className="px-2 py-1 text-xs text-muted-foreground">{t("ssh.missing")}</p>
    if (items.length === 0) return <p className="px-2 py-1 text-xs text-muted-foreground">{t("ssh.empty", { path: terms.ssh.configPath })}</p>

    const groups = groupItems(items, favorites, query.trim())
    const many = items.length > MANY
    const groupName = (id: string | null) =>
      id === FAVORITES ? t("ssh.favorites") : id === SAVED ? t("ssh.saved") : id === null ? t("ssh.ungrouped") : id
    const isOpen = (id: string | null) => !!query.trim() || (open[id ?? ""] ?? (id === FAVORITES || !many))
    const tmuxOk = !!terms.tmuxVersion

    const menu = (e: MouseEvent, item: SshItem) => {
      e.preventDefault()
      const fav = favorites.includes(item.key)
      const remembered = terms.ssh.remember.includes(item.key)
      const items: MenuItem[] = [
        { label: t("ssh.connect"), icon: PlugIcon, onSelect: () => void terms.connect(item.target) },
        ...(tmuxOk
          ? [{ label: sshTmux ? t("ssh.connectPlain") : t("ssh.connectTmux"), icon: LayersIcon, onSelect: () => void terms.connect(item.target, !sshTmux) }]
          : []),
        { type: "separator" },
        { label: fav ? t("ssh.unfavorite") : t("ssh.favorite"), icon: StarIcon, onSelect: () => setFavorites(toggleFavorite(favorites, item.key)) },
        {
          label: t("ssh.remember"),
          icon: KeyRoundIcon,
          checked: remembered,
          onSelect: () => void terms.setRemember(item.target, remembered ? "off" : "on"),
        },
        ...(terms.ssh.stored.includes(item.key)
          ? [{ label: t("ssh.forget"), icon: EraserIcon, onSelect: () => void terms.setRemember(item.target, "forget") }]
          : []),
        ...(item.target.kind === "saved"
          ? [
              { label: t("edit"), icon: PencilIcon, onSelect: () => editHost(item.target.kind === "saved" ? item.target.id : null) },
              { type: "separator" as const },
              { label: t("remove"), icon: Trash2Icon, danger: true, onSelect: () => void removeHost(item) },
            ]
          : []),
      ]
      ctx.ui.contextMenu(e, items)
    }
    const removeHost = async (item: SshItem) => {
      if (item.target.kind !== "saved") return
      const ok = await ctx.ui.confirm({ title: t("ssh.removeTitle", { name: item.title }), confirmLabel: t("remove"), danger: true })
      if (!ok) return
      await ctx.terminal.removeSshHost(item.target.id).catch((e) => ctx.ui.toast(String(e), { kind: "error" }))
      setFavorites(favorites.filter((k) => k !== item.key))
      await terms.refreshSsh()
    }
    const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        const first = groups[0]?.items[0]
        if (first) void terms.connect(first.target)
      } else if (e.key === "Escape") setQuery("")
    }

    return (
      <div className="flex flex-col gap-1" data-testid="term-ssh">
        {many && (
          <Input
            className="h-7 text-sm"
            placeholder={t("ssh.search")}
            value={query}
            data-testid="term-ssh-search"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
          />
        )}
        {groups.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("ssh.notFound")}</p>}
        {groups.map((g) => {
          const key = g.id ?? ""
          const expanded = isOpen(g.id)
          return (
            <div key={key} data-term-ssh-group={g.id === FAVORITES ? "favorites" : g.id === SAVED ? "saved" : key}>
              <button
                type="button"
                className={cn(row, "h-6 text-xs text-muted-foreground")}
                aria-expanded={expanded}
                onClick={() => setOpen({ ...open, [key]: !expanded })}
              >
                <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
                <span className="min-w-0 flex-1 truncate">{groupName(g.id)}</span>
                <span className="shrink-0 tabular-nums">{g.items.length}</span>
              </button>
              {expanded && (
                <ul className="flex flex-col gap-0.5">
                  {g.items.map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        className={cn(row, "pl-6")}
                        data-term-ssh={item.key}
                        title={[item.address, item.comment].filter(Boolean).join(" — ")}
                        onClick={() => void terms.connect(item.target)}
                        onContextMenu={(e) => menu(e, item)}
                      >
                        <ServerIcon className="size-4 shrink-0 opacity-70" />
                        <span className="min-w-0 flex-1 truncate">{item.title}</span>
                        {terms.ssh.remember.includes(item.key) && (
                          <span title={t("ssh.rememberOn")} className="shrink-0 text-muted-foreground">
                            <KeyRoundIcon className="size-3" />
                          </span>
                        )}
                        {favorites.includes(item.key) && g.id !== FAVORITES && <StarIcon className="size-3 shrink-0 text-muted-foreground" />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
      </div>
    )
  }
}
