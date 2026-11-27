import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CheckIcon, ChevronDownIcon, CloudIcon, GitBranchIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { History } from "./history.ts"
import { useObservable } from "./observable.ts"

/** Больше веток — над списком поле фильтра. */
const FILTER_FROM = 8

/**
 * Какие ветки показывать в истории: «Все ветки», «Текущая ветка» и флажки отдельных веток.
 * Список — прямо в странице плагина, не в портале: стили плагина действуют только внутри неё.
 */
export function createBranchFilter(ctx: PluginContext, history: History) {
  return function BranchFilter() {
    const t = useT(ctx)
    useObservable(history)
    const [open, setOpen] = useState(false)
    const [query, setQuery] = useState("")
    const root = useRef<HTMLDivElement>(null)
    const button = useRef<HTMLButtonElement>(null)
    const panel = useRef<HTMLDivElement>(null)

    const close = (focus = true) => {
      setOpen(false)
      setQuery("")
      if (focus) button.current?.focus()
    }
    // Клик мимо — закрыть.
    useEffect(() => {
      if (!open) return
      const onDown = (e: MouseEvent) => {
        if (!root.current?.contains(e.target as Node)) close(false)
      }
      document.addEventListener("mousedown", onDown, true)
      return () => document.removeEventListener("mousedown", onDown, true)
    }, [open])
    // Открыли — фокус на первый пункт.
    useEffect(() => {
      if (open) panel.current?.querySelector<HTMLElement>("[data-git-filter-item]")?.focus()
    }, [open])

    const refs = history.branchRefs
    const selected = history.scope === "branches" ? history.selectedBranches : []
    const scope = history.scope === "branches" && selected.length === 0 ? "current" : history.scope
    const short = (name: string) => refs.find((r) => r.name === name)?.short ?? name
    const label =
      scope === "all" ? t("scope.all") : scope === "current" ? t("scope.current") : selected.length === 1 ? short(selected[0]) : t("scope.branches", { n: selected.length })
    const q = query.trim().toLowerCase()
    const shown = refs.filter((r) => !q || r.short.toLowerCase().includes(q))
    const groups = [
      { kind: "branch" as const, title: t("branches.local"), items: shown.filter((r) => r.kind === "branch") },
      { kind: "remote" as const, title: t("branches.remote"), items: shown.filter((r) => r.kind === "remote") },
    ].filter((g) => g.items.length > 0)

    /** ↑↓ — между пунктами, Esc — закрыть. */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        close()
        return
      }
      if (e.code !== "ArrowDown" && e.code !== "ArrowUp") return
      const items = [...(panel.current?.querySelectorAll<HTMLElement>("[data-git-filter-item]") ?? [])]
      const i = items.indexOf(document.activeElement as HTMLElement)
      const next = items[(i + (e.code === "ArrowDown" ? 1 : -1) + items.length) % items.length]
      if (next) {
        e.preventDefault()
        next.focus()
      }
    }

    const option = (id: "all" | "current", text: string) => (
      <button
        type="button"
        role="menuitemradio"
        aria-checked={scope === id}
        className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted"
        data-git-filter-item
        data-git-scope={id}
        onClick={() => {
          history.setScope(id)
          close()
        }}
      >
        <CheckIcon className={cn("size-4 shrink-0", scope !== id && "invisible")} />
        {text}
      </button>
    )

    return (
      <div ref={root} className="relative" onKeyDown={onKeyDown}>
        <Button
          ref={button}
          size="sm"
          variant="outline"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${t("scope.label")}: ${label}`}
          className="max-w-64"
          data-git-branch-filter={scope}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <GitBranchIcon />
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="opacity-60" />
        </Button>
        {open && (
          <div
            ref={panel}
            role="menu"
            aria-label={t("scope.label")}
            className="absolute top-full left-0 z-30 mt-1 flex max-h-96 w-72 flex-col rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
            data-testid="git-branch-filter"
          >
            {option("all", t("scope.all"))}
            {option("current", t("scope.current"))}
            <div className="-mx-1 my-1 h-px bg-border" role="separator" />
            {refs.length > FILTER_FROM && (
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("scope.filter")}
                aria-label={t("scope.filter")}
                className="mb-1 h-7 text-xs md:text-xs"
                data-git-filter-item
                data-git-filter-query
              />
            )}
            <div className="min-h-0 overflow-y-auto">
              {groups.map((g) => (
                <div key={g.kind} role="group" aria-label={g.title}>
                  <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">{g.title}</p>
                  {g.items.map((r) => {
                    const checked = selected.includes(r.name)
                    return (
                      <label
                        key={r.name}
                        className="flex h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-muted has-focus-visible:bg-muted"
                        title={r.short}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          className="size-4 shrink-0 accent-primary outline-none"
                          data-git-filter-item
                          data-git-filter-branch={r.name}
                          onChange={() => history.toggleBranch(r.name)}
                        />
                        {r.kind === "branch" ? (
                          <GitBranchIcon className="size-3.5 shrink-0 opacity-60" />
                        ) : (
                          <CloudIcon className="size-3.5 shrink-0 opacity-60" />
                        )}
                        <span className="min-w-0 truncate">{r.short}</span>
                      </label>
                    )
                  })}
                </div>
              ))}
              {groups.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("scope.noMatch")}</p>}
            </div>
          </div>
        )}
      </div>
    )
  }
}
