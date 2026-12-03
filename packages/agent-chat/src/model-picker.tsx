import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { CheckIcon, SearchIcon } from "lucide-react"

import { highlight } from "./chat-model.ts"
import { filterPickerGroups, type PickerGroup } from "./model-options.ts"

/** Ширина окна и сколько места нужно снизу, чтобы открыть его вниз. */
const WIDTH = 380
const ROOM_BELOW = 380

/** Уровень рассуждений внизу окна: применяется сразу, окно не закрывает. */
export interface PickerLevels {
  title: string
  options: { value: string; label: string }[]
  current: string | null
  onPick: (value: string) => void
}

/**
 * Окно выбора модели (как у Hermes): поиск по всем группам, модели группами по провайдеру,
 * прокрутка; внизу уровень рассуждений. ↑↓: по моделям, Enter: выбрать, Esc: закрыть.
 * Данные даёт драйвер (`load`), окно не знает протокола.
 */
export function ModelPicker({
  ctx,
  anchor,
  load,
  current,
  onPick,
  onClose,
  levels,
  testPrefix = "agents",
}: {
  ctx: PluginContext
  anchor: HTMLElement
  load: () => Promise<PickerGroup[]>
  /** Значение текущей модели. */
  current: string | null
  onPick: (value: string) => void
  onClose: () => void
  levels?: PickerLevels
  /** Начало `data-testid` (`<prefix>-model-picker`). */
  testPrefix?: string
}) {
  const t = useT(ctx)
  const [groups, setGroups] = useState<PickerGroup[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0, top: 0 })

  useEffect(() => {
    let live = true
    load().then(
      (r) => {
        if (!live) return
        setGroups(r)
        // Выделение на текущей модели (порядок как в списке без поиска).
        const flat = filterPickerGroups(r, "").flatMap((g) => g.models)
        const i = flat.findIndex((m) => m.value === current)
        if (i >= 0) setIndex(i)
      },
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      live = false
    }
    // Список один раз при открытии.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // У кнопки: вниз, если хватает места, иначе вверх; по правому краю кнопки, не за окно.
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const left = Math.max(8, Math.min(r.left, window.innerWidth - WIDTH - 8))
      setPos(window.innerHeight - r.bottom >= ROOM_BELOW ? { left, top: r.bottom + 4 } : { left, bottom: window.innerHeight - r.top + 4 })
    }
    place()
    window.addEventListener("resize", place)
    return () => window.removeEventListener("resize", place)
  }, [anchor])

  // Щелчок мимо окна и кнопки: закрыть.
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const target = e.target as Node
      if (!box.current?.contains(target) && !anchor.contains(target)) onClose()
    }
    document.addEventListener("mousedown", down, true)
    return () => document.removeEventListener("mousedown", down, true)
  }, [anchor, onClose])

  const found = useMemo(() => (groups ? filterPickerGroups(groups, query) : []), [groups, query])
  const flat = useMemo(() => found.flatMap((g) => g.models), [found])
  const selected = Math.min(index, Math.max(flat.length - 1, 0))

  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[data-selected=true]")?.scrollIntoView({ block: "nearest" })
  }, [selected, query])

  const pick = (i: number) => {
    const m = flat[i]
    if (!m) return
    if (m.value !== current) onPick(m.value)
    onClose()
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      if (flat.length) setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length)
    } else if (e.key === "Enter") {
      e.preventDefault()
      pick(selected)
    } else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  let n = -1
  return (
    <div
      ref={box}
      role="dialog"
      aria-label={t("picker.title")}
      data-testid={`${testPrefix}-model-picker`}
      style={{ position: "fixed", width: WIDTH, ...pos }}
      className="z-50 flex flex-col overflow-hidden rounded-lg border bg-popover text-sm text-popover-foreground shadow-lg"
      onKeyDown={onKey}
    >
      <div className="flex items-center gap-2 border-b px-2.5 py-2">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          value={query}
          placeholder={t("picker.search")}
          aria-label={t("picker.search")}
          data-testid={`${testPrefix}-model-search`}
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div ref={list} role="listbox" className="max-h-72 overflow-y-auto p-1" data-testid={`${testPrefix}-model-list`}>
        {!groups && !error && (
          <div className="flex items-center gap-2 px-2 py-2 text-muted-foreground">
            <Spinner className="size-4" />
            {t("picker.loading")}
          </div>
        )}
        {error && (
          <p className="px-2 py-2 text-destructive">
            {t("picker.error")}: {error}
          </p>
        )}
        {groups && found.length === 0 && <p className="px-2 py-2 text-muted-foreground">{t("picker.notFound")}</p>}
        {found.map((g) => (
          <div key={g.slug} role="group" aria-label={g.name} data-provider={g.slug}>
            <div className="flex justify-between px-2 pt-2 pb-0.5 text-[11px] tracking-wide text-muted-foreground uppercase">
              <span className="truncate">
                {g.name}
                {g.current ? ` · ${t("picker.current")}` : ""}
              </span>
              <span className="shrink-0 pl-2 tabular-nums">{query.trim() ? t("picker.found", { n: g.models.length, total: g.total }) : g.total}</span>
            </div>
            {g.models.map((m) => {
              n++
              const i = n
              const [before, hit, after] = highlight(m.label, query)
              return (
                <button
                  key={m.value}
                  type="button"
                  role="option"
                  aria-selected={i === selected}
                  data-selected={i === selected}
                  data-model={m.value}
                  title={m.label === m.value ? undefined : m.value}
                  className={cn("flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left", i === selected && "bg-accent text-accent-foreground")}
                  onMouseMove={() => setIndex(i)}
                  onClick={() => pick(i)}
                >
                  <span className="w-3.5 shrink-0">{m.value === current && <CheckIcon className="size-3.5" />}</span>
                  <span className="min-w-0 truncate font-mono text-xs">
                    {before}
                    {hit && <mark className="bg-transparent font-semibold text-primary">{hit}</mark>}
                    {after}
                  </span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
      {levels && levels.options.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t px-2.5 py-2" data-testid={`${testPrefix}-reasoning`}>
          <span className="text-xs text-muted-foreground">{levels.title}</span>
          <div className="flex flex-wrap gap-1">
            {levels.options.map((level) => {
              const on = levels.current === level.value
              return (
                <button
                  key={level.value}
                  type="button"
                  aria-pressed={on}
                  data-level={level.value}
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground",
                    on && "border-primary bg-primary text-primary-foreground hover:text-primary-foreground",
                  )}
                  onClick={() => !on && levels.onPick(level.value)}
                >
                  {level.label}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
