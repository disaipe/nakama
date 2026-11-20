import { useEffect, useState } from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"

import type { DocSession } from "./document"
import type { Library } from "./library"
import { useDocRevision, useObservable } from "./observable"
import { activeHeading } from "./outline"

const PREVIEW_HEADINGS = "[data-testid=ml-preview] :is(h1, h2, h3, h4, h5, h6)"
/** Заголовок считается «текущим», когда поднялся выше этой линии (шапка + панель редактора). */
const SPY_LINE_PX = 130

/** В просмотре текущий раздел — последний заголовок, ушедший выше линии под шапкой. */
function usePreviewActive(enabled: boolean) {
  const [active, setActive] = useState(-1)
  useEffect(() => {
    if (!enabled) return
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const all = document.querySelectorAll<HTMLElement>(PREVIEW_HEADINGS)
        let i = -1
        all.forEach((h, n) => {
          if (h.getBoundingClientRect().top <= SPY_LINE_PX) i = n
        })
        setActive(all.length ? Math.max(i, 0) : -1)
      })
    }
    update()
    // Прокручивается не окно, а контейнер страницы — слушаем все прокрутки.
    document.addEventListener("scroll", update, { capture: true, passive: true })
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener("scroll", update, { capture: true })
    }
  }, [enabled])
  return active
}

export function createOutlinePanel(ctx: PluginContext, library: Library) {
  /** Переход к заголовку: в редакторе — курсор и прокрутка, в просмотре — к n-му заголовку статьи. */
  function reveal(session: DocSession, index: number, from: number) {
    if (ctx.settings.get<string>("mode", "edit") === "preview") {
      const all = document.querySelectorAll<HTMLElement>(PREVIEW_HEADINGS)
      all[index]?.scrollIntoView({ block: "start", behavior: "smooth" })
    } else {
      session.reveal(from)
    }
  }

  return function OutlinePanel() {
    const t = useT(ctx)
    useObservable(library)
    const session = library.session
    useObservable(session)
    // Перерисовка не чаще 150 мс, а не на каждое нажатие клавиши; заголовки кэширует сессия.
    useDocRevision(session)
    const [mode] = useSetting<string>(ctx, "mode", "edit")
    const previewActive = usePreviewActive(mode === "preview" && !!session)
    const state = session?.state ?? null
    if (!session || !state) return null
    const headings = session.headings()
    if (headings.length === 0) return <p className="px-2 py-1 text-xs text-sidebar-foreground/60">{t("noHeadings")}</p>

    const minLevel = Math.min(...headings.map((h) => h.level))
    // В редакторе — раздел под курсором, в просмотре — раздел на экране.
    const active = mode === "preview" ? previewActive : activeHeading(headings, state.selection.main.head)
    return (
      <nav className="flex flex-col gap-px" data-testid="ml-outline" aria-label={t("outline")}>
        {headings.map((h, i) => (
          <button
            key={`${i}:${h.from}`}
            type="button"
            data-ml-heading={i}
            data-level={h.level}
            data-active={i === active || undefined}
            title={h.text}
            className={cn(
              "w-full truncate rounded-md py-1 pr-2 text-left text-sm text-sidebar-foreground/80 outline-none",
              "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              h.level === minLevel && "font-medium text-sidebar-foreground",
              i === active && "bg-sidebar-accent text-sidebar-accent-foreground",
            )}
            style={{ paddingLeft: 8 + (h.level - minLevel) * 12 }}
            onClick={() => reveal(session, i, h.from)}
          >
            {h.text}
          </button>
        ))}
      </nav>
    )
  }
}
