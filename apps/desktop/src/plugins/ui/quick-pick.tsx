import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "cn"
import { SearchIcon } from "lucide-react"
import type { QuickPickItem } from "@nakama/plugin-api"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"
import { filterPick } from "@/lib/quick-pick"
import { useStore } from "@/lib/use-store"
import { quickPick, type QuickPickState } from "../host"
import { Spinner } from "@nakama/plugin-api/ui"

/** Список с поиском поверх окна (`ctx.ui.quickPick`). */
export function QuickPick() {
  const state = useStore(quickPick)
  if (!state) return null
  // Новый вызов: новое окно со своим поиском и выбором.
  return <QuickPickDialog key={state.n} state={state} />
}

function QuickPickDialog({ state }: { state: QuickPickState }) {
  const { t } = useTranslation()
  const { options } = state
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  // Куда вернуть фокус, если закрыли без выбора.
  const [before] = useState(() => document.activeElement as HTMLElement | null)
  const picked = useRef(false)
  const list = useRef<HTMLDivElement>(null)
  const items = useMemo(() => filterPick(options.items, query), [options.items, query])
  const sel = Math.min(index, items.length - 1)
  const alt = options.altLabel !== undefined

  useEffect(() => {
    list.current?.querySelector(`[data-pick-index="${sel}"]`)?.scrollIntoView({ block: "nearest" })
  }, [sel])

  const finish = (item: QuickPickItem | null, second = false) => {
    if (quickPick.get() !== state) return
    picked.current = item !== null
    quickPick.set(null)
    state.resolve(item ? { id: item.id, alt: second && alt } : null)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      if (items.length === 0) return
      const step = e.key === "ArrowDown" ? 1 : -1
      setIndex((sel + step + items.length) % items.length)
    } else if (e.key === "Enter") {
      e.preventDefault()
      const item = items[sel]
      if (item) finish(item, e.shiftKey)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && finish(null)}>
      <DialogContent
        showCloseButton={false}
        className="top-16 translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
        data-testid="quick-pick"
        onKeyDown={onKeyDown}
        onCloseAutoFocus={(e) => {
          // Выбор переводит фокус плагин (терминал), без выбора фокус возвращается туда, где был.
          e.preventDefault()
          if (!picked.current && before?.isConnected) before.focus()
        }}
      >
        <DialogTitle className="sr-only">{options.placeholder ?? t("quickPick.title")}</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setIndex(0)
            }}
            placeholder={options.placeholder ?? t("quickPick.title")}
            className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            data-testid="quick-pick-input"
          />
        </div>
        <div ref={list} role="listbox" className="max-h-80 overflow-y-auto p-1" data-testid="quick-pick-list">
          {items.length === 0 && <p className="px-2 py-3 text-center text-sm text-muted-foreground">{t("quickPick.empty")}</p>}
          {items.map((item, i) => {
            const Icon = item.icon
            const heading = item.group !== undefined && item.group !== items[i - 1]?.group
            return (
              <div key={item.id}>
                {heading && <div className="px-2 pt-2 pb-1 text-xs text-muted-foreground">{item.group}</div>}
                <div
                  role="option"
                  aria-selected={i === sel}
                  data-pick-index={i}
                  data-pick-id={item.id}
                  className={cn("flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm", i === sel && "bg-accent text-accent-foreground")}
                  onMouseMove={() => i !== sel && setIndex(i)}
                  onClick={(e) => finish(item, e.shiftKey)}
                >
                  {item.busy ? (
                    <Spinner className="size-4 shrink-0 text-muted-foreground" data-pick-busy="" />
                  ) : Icon ? (
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <span className="size-4 shrink-0" />
                  )}
                  {/* Название не сжимается (до 60% строки), длинное описание уступает место и видно в подсказке. */}
                  <span className="max-w-[60%] shrink-0 truncate">{item.label}</span>
                  {item.description && (
                    <span className="ml-auto min-w-0 truncate pl-2 text-xs text-muted-foreground" title={item.description}>
                      {item.description}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <Kbd>Enter</Kbd>
            {options.enterLabel ?? t("quickPick.open")}
          </span>
          {alt && (
            <span className="flex items-center gap-1.5" data-testid="quick-pick-alt">
              <Kbd>Shift+Enter</Kbd>
              {options.altLabel}
            </span>
          )}
          <span className="flex items-center gap-1.5">
            <Kbd>Esc</Kbd>
            {t("quickPick.close")}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
