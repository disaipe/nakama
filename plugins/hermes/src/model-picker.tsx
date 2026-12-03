import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CheckIcon, SearchIcon } from "lucide-react"

import { REASONING_LEVELS, type Agent, type ModelProvider } from "./agent.ts"
import { filterModels, highlight } from "@nakama/agent-chat/chat-model.ts"
import { Spinner } from "@nakama/plugin-api/ui"

/** Ширина окна и сколько места нужно снизу, чтобы открыть его вниз. */
const WIDTH = 380
const ROOM_BELOW = 380

export interface Route {
  model: string | null
  provider: string | null
  reasoning: string | null
}

/**
 * Окно выбора модели: поиск по всем провайдерам, модели группами, прокрутка; внизу уровень
 * рассуждений (применяется сразу, окно не закрывает). ↑↓: по моделям, Enter: выбрать, Esc: закрыть.
 * `defaultLabel`: пункт «как в профиле» у формы новой сессии.
 */
export function ModelPicker({
  ctx,
  agent,
  sessionId,
  anchor,
  route,
  onModel,
  onReasoning,
  onClose,
  allowDefault,
}: {
  ctx: PluginContext
  agent: Agent
  sessionId: string | null
  anchor: HTMLElement
  route: Route
  onModel: (model: string | null, provider: string | null) => void
  onReasoning: (level: string | null) => void
  onClose: () => void
  /** Форма новой сессии: пункт «Модель профиля» снимает выбор. */
  allowDefault?: boolean
}) {
  const t = useT(ctx)
  const [providers, setProviders] = useState<ModelProvider[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0, top: 0 })

  useEffect(() => {
    let live = true
    agent.modelOptions(sessionId).then(
      (r) => {
        if (!live) return
        setProviders(r.providers)
        // Выделение на текущей модели (порядок как в списке без поиска).
        const flat = filterModels(r.providers, "", route.provider).flatMap((g) => g.models.map((m) => ({ m, p: g.slug })))
        const i = flat.findIndex((x) => x.m === route.model && (!route.provider || route.provider === x.p))
        if (i >= 0) setIndex(i)
      },
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      live = false
    }
    // Список один раз при открытии; выбор модели в нём уже не перезагружает.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, sessionId])

  // У кнопки: вниз, если хватает места, иначе вверх; по правому краю кнопки, не за окно.
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const left = Math.max(8, Math.min(r.right - WIDTH, window.innerWidth - WIDTH - 8))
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

  const groups = useMemo(() => (providers ? filterModels(providers, query, route.provider) : []), [providers, query, route.provider])
  const flat = useMemo(() => groups.flatMap((g) => g.models.map((m) => ({ model: m, provider: g.slug }))), [groups])
  const selected = Math.min(index, Math.max(flat.length - 1, 0))

  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[data-selected=true]")?.scrollIntoView({ block: "nearest" })
  }, [selected, query])

  const pick = (i: number) => {
    const m = flat[i]
    if (!m) return
    onModel(m.model, m.provider)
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
      aria-label={t("model.title")}
      data-testid="hermes-model-picker"
      style={{ position: "fixed", width: WIDTH, ...pos }}
      className="z-50 flex flex-col overflow-hidden rounded-lg border bg-popover text-sm text-popover-foreground shadow-lg"
      onKeyDown={onKey}
    >
      <div className="flex items-center gap-2 border-b px-2.5 py-2">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          value={query}
          placeholder={t("model.search")}
          aria-label={t("model.search")}
          data-testid="hermes-model-search"
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div ref={list} role="listbox" className="max-h-72 overflow-y-auto p-1" data-testid="hermes-model-list">
        {allowDefault && !query.trim() && (
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left hover:bg-accent hover:text-accent-foreground"
            data-model=""
            onClick={() => {
              onModel(null, null)
              onClose()
            }}
          >
            <span className="w-3.5 shrink-0">{!route.model && <CheckIcon className="size-3.5" />}</span>
            <span className="min-w-0 truncate">{t("model.profileDefault", { model: agent.profileModel?.model ?? "" })}</span>
          </button>
        )}
        {!providers && !error && (
          <div className="flex items-center gap-2 px-2 py-2 text-muted-foreground">
            <Spinner className="size-4" />
            {t("model.loading")}
          </div>
        )}
        {error && <p className="px-2 py-2 text-destructive">{t("errors.model")}: {error}</p>}
        {providers && groups.length === 0 && <p className="px-2 py-2 text-muted-foreground">{t("model.notFound")}</p>}
        {groups.map((g) => (
          <div key={g.slug} role="group" aria-label={g.name} data-provider={g.slug}>
            <div className="flex justify-between px-2 pt-2 pb-0.5 text-[11px] tracking-wide text-muted-foreground uppercase">
              <span className="truncate">
                {g.name}
                {g.current ? ` · ${t("model.current")}` : ""}
              </span>
              <span className="shrink-0 pl-2 tabular-nums">{query.trim() ? t("model.found", { n: g.models.length, total: g.total }) : g.total}</span>
            </div>
            {g.models.map((m) => {
              n++
              const i = n
              const checked = m === route.model && (!route.provider || route.provider === g.slug)
              const [before, hit, after] = highlight(m, query)
              return (
                <button
                  key={m}
                  type="button"
                  role="option"
                  aria-selected={i === selected}
                  data-selected={i === selected}
                  data-model={m}
                  className={cn("flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left", i === selected && "bg-accent text-accent-foreground")}
                  onMouseMove={() => setIndex(i)}
                  onClick={() => pick(i)}
                >
                  <span className="w-3.5 shrink-0">{checked && <CheckIcon className="size-3.5" />}</span>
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
      <div className="flex flex-col gap-1.5 border-t px-2.5 py-2" data-testid="hermes-reasoning">
        <span className="text-xs text-muted-foreground">{t("reasoning.title")}</span>
        <div className="flex flex-wrap gap-1">
          {[...REASONING_LEVELS, null].map((level) => {
            const on = level === null ? !route.reasoning : route.reasoning === level
            return (
              <button
                key={level ?? "reset"}
                type="button"
                aria-pressed={on}
                data-level={level ?? ""}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground",
                  on && "border-primary bg-primary text-primary-foreground hover:text-primary-foreground",
                )}
                onClick={() => onReasoning(level)}
              >
                {level ? t(`reasoning.${level}`) : t("reasoning.reset")}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
