import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { HermesError, useT, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, FolderOpenIcon, ImageOffIcon, LoaderCircleIcon, XIcon } from "lucide-react"

import type { Agent } from "./agent.ts"
import { copyText } from "./clipboard.ts"
import { mediaFolder, mediaKind, mediaName } from "./media.ts"
import { PreviewFrame } from "./preview-frame.tsx"

/** Картинка файла агента целиком (как увеличение картинки в сообщении). */
function ViewerImage({ ctx, agent, path }: { ctx: PluginContext; agent: Agent; path: string }) {
  const t = useT(ctx)
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Картинки ядро показывает только из папки Hermes и выбранные пользователем; остальные — программой.
  const [denied, setDenied] = useState(false)
  useEffect(() => {
    let alive = true
    ctx.hermes.readImage(path, agent.scope).then(
      (u) => alive && setUrl(u),
      (e) => {
        if (!alive) return
        setDenied(e instanceof HermesError && e.code === "denied")
        setError(e instanceof HermesError && e.code === "not_found" ? t("image.missing") : e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      alive = false
    }
  }, [ctx, agent, path, t])
  if (url) return <img src={url} alt={mediaName(path)} className="max-h-full max-w-full rounded-md object-contain" data-hermes-viewer-image />
  return (
    <div className="flex flex-col items-center gap-3 p-6 text-sm text-muted-foreground" data-hermes-viewer-state={error ? "error" : "loading"}>
      <div className="flex items-center gap-2">
        {error ? <ImageOffIcon className="size-4 shrink-0" /> : <LoaderCircleIcon className="size-4 animate-spin" />}
        {error && <span>{denied ? t("viewer.denied") : error}</span>}
      </div>
      {denied && !agent.remote && (
        <button type="button" className="rounded-md border px-3 py-1 text-foreground hover:bg-muted" data-hermes-viewer-external onClick={() => void agent.openExternal(path)}>
          {t("viewer.external")}
        </button>
      )}
    </div>
  )
}

/**
 * Окно просмотра файла агента (картинка, HTML-превью) поверх страницы чата: открывает его
 * «Файлы агента» правой панели. Esc, щелчок мимо и «×» закрывают, Tab не выходит из окна,
 * фокус возвращается туда, где был.
 */
export function MediaViewer({ ctx, agent }: { ctx: PluginContext; agent: Agent }) {
  const t = useT(ctx)
  const box = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const viewing = agent.viewing

  useEffect(() => {
    if (!viewing) return
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null
    close.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopPropagation()
      e.preventDefault()
      agent.closeViewer()
    }
    window.addEventListener("keydown", onKey, true)
    return () => {
      window.removeEventListener("keydown", onKey, true)
      back?.focus()
    }
  }, [agent, viewing])

  if (!viewing) return null
  const { path, id } = viewing
  const name = mediaName(path)

  const trap = (e: ReactKeyboardEvent) => {
    if (e.key !== "Tab" || !box.current) return
    const all = [...box.current.querySelectorAll<HTMLElement>("button, iframe, [tabindex]:not([tabindex='-1'])")]
    if (!all.length) return
    const first = all[0]!
    const last = all[all.length - 1]!
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const iconBtn = "rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/70 p-6" data-testid="hermes-viewer" data-file={path} onMouseDown={(e) => e.target === e.currentTarget && agent.closeViewer()}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-lg border bg-background shadow-lg"
        onKeyDown={trap}
      >
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-sm">
          <span className="min-w-0 flex-1 truncate font-medium" title={path}>
            {name}
          </span>
          {!agent.remote && (
            <button type="button" className={iconBtn} title={t("media.openFolder")} aria-label={t("media.openFolder")} onClick={() => void agent.openFolder(mediaFolder(path))}>
              <FolderOpenIcon className="size-4" />
            </button>
          )}
          <button type="button" className={iconBtn} title={t("project.copyPath")} aria-label={t("project.copyPath")} onClick={() => void copyText(ctx, path, "pathCopied")}>
            <CopyIcon className="size-4" />
          </button>
          <button ref={close} type="button" className={iconBtn} title={t("viewer.close")} aria-label={t("viewer.close")} data-hermes-viewer-close onClick={() => agent.closeViewer()}>
            <XIcon className="size-4" />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
          {mediaKind(path) === "html" ? (
            <div className="w-full self-start">
              <PreviewFrame ctx={ctx} scope={agent.scope} file={path} height={null} onSend={(prompt) => void agent.submit(id, prompt)} />
            </div>
          ) : (
            <ViewerImage ctx={ctx} agent={agent} path={path} />
          )}
        </div>
      </div>
    </div>
  )
}
