import { useEffect, useRef, useSyncExternalStore } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { RotateCwIcon, SquareTerminalIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { TERM_PAGE, type Terminals } from "./terminals.ts"

/** Страница терминала: xterm активной вкладки; без вкладки — выбор профиля. */
export function createTerminalPage(ctx: PluginContext, terms: Terminals) {
  return function TerminalPage() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)
    const id = useSyncExternalStore(ctx.tabs.subscribe, () => ctx.tabs.active(TERM_PAGE))
    const host = useRef<HTMLDivElement>(null)
    const ready = terms.ready

    useEffect(() => {
      const box = host.current
      if (!id || !ready || !box) return
      const entry = terms.entry(id)
      box.appendChild(entry.el)
      if (!entry.opened) {
        entry.term.open(entry.el)
        entry.opened = true
        entry.fit.fit()
        void terms.attach(entry)
      } else {
        entry.fit.fit()
      }
      entry.term.focus()
      const ro = new ResizeObserver(() => {
        if (box.clientWidth > 0 && box.clientHeight > 0) entry.fit.fit()
      })
      ro.observe(box)
      return () => {
        ro.disconnect()
        entry.el.remove()
      }
    }, [id, ready])

    if (!id) {
      return (
        <div data-testid="term-page" data-state="empty" className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
          <div className="flex flex-wrap gap-2">
            {terms.profiles.map((p) => (
              <Button key={p.id} variant="outline" size="sm" data-term-new={p.id} onClick={() => void terms.create({ profile: p.id })}>
                <SquareTerminalIcon />
                {p.name}
              </Button>
            ))}
          </div>
        </div>
      )
    }

    const entry = ready ? terms.entry(id) : null
    const state = entry?.state ?? "starting"
    const exit = entry?.exit
    return (
      <div data-testid="term-page" data-state={state} data-session={id} className="flex h-[calc(100svh-var(--app-header)-2rem)] min-h-0 flex-col gap-2">
        {(state === "exited" || state === "lost") && (
          <div data-testid="term-banner" className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1">
              {state === "lost"
                ? t("banner.lost")
                : exit?.signal
                  ? t("banner.signal", { signal: exit.signal })
                  : t("banner.code", { code: exit?.code ?? 0 })}
            </span>
            <Button size="sm" data-term-action="restart" onClick={() => void terms.restart(id)}>
              <RotateCwIcon />
              {t("restart")}
            </Button>
            <Button size="sm" variant="outline" data-term-action="close" onClick={() => ctx.tabs.close(TERM_PAGE, id)}>
              <XIcon />
              {t("closeTab")}
            </Button>
          </div>
        )}
        <div ref={host} className="term-box min-h-0 flex-1 overflow-hidden rounded-lg border p-2" />
      </div>
    )
  }
}
