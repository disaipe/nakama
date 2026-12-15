import { useContext, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { ImageOffIcon, XIcon } from "lucide-react"
import { ImageZoom, PluginScopeContext, Spinner, Tip } from "@nakama/plugin-api/ui"

import { errorCode, type AgentFiles } from "./files.ts"

const baseName = (path: string) => path.split(/[\\/]/).pop() || path

/**
 * Прочитанные картинки (`data:`-адреса) по агенту (подключение, профиль) и пути. Лента чата виртуальная:
 * сообщение, ушедшее за край, размонтируется, и без кэша картинка при возврате читалась бы заново
 * (и прыгала по высоте, пока грузится).
 */
const IMAGE_CACHE_MAX = 64
const imageCache = new Map<string, string>()
const cacheKey = (files: AgentFiles, src: string) => `${files.key}\0${src}`
function remember(key: string, url: string) {
  imageCache.delete(key)
  imageCache.set(key, url)
  if (imageCache.size > IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value!)
}

/** Картинка вложения: путь читает ядро (`files.readImage`), `data:` как есть. Щелчок: во весь экран, с масштабом. */
export function MessageImage({ ctx, src, files, onError }: { ctx: PluginContext; src: string; files: AgentFiles; onError?: (e: unknown) => void }) {
  const t = useT(ctx)
  const inline = src.startsWith("data:") || /^https?:\/\//.test(src)
  const [url, setUrl] = useState<string | null>(() => (inline ? src : (imageCache.get(cacheKey(files, src)) ?? null)))
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const scope = useContext(PluginScopeContext)

  useEffect(() => {
    if (inline || imageCache.has(cacheKey(files, src))) return
    let alive = true
    files.readImage(src).then(
      (u) => {
        remember(cacheKey(files, src), u)
        if (alive) setUrl(u)
      },
      (e) => {
        if (alive) onError?.(e)
        if (alive) setError(errorCode(e) === "not_found" ? t("image.missing") : e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      alive = false
    }
    // Агент чата (подключение, профиль) не меняется за время жизни сообщения.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, src, inline, t])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [open])

  const name = baseName(src.startsWith("data:") ? t("image.pasted") : src)
  if (!url) {
    return (
      <Tip content={error ? `${src}\n${error}` : src}>
        <span
          data-testid="hermes-image"
          data-state={error ? "missing" : "loading"}
          className="flex h-16 w-24 flex-col items-center justify-center gap-1 rounded-md border bg-background/40 px-1 text-[10px] text-muted-foreground"
        >
          {error ? <ImageOffIcon className="size-4" /> : <Spinner className="size-4" />}
          <span className="max-w-full truncate">{name}</span>
        </span>
      </Tip>
    )
  }
  return (
    <>
      <button type="button" data-testid="hermes-image" data-state="ready" title={src.startsWith("data:") ? name : src} className="block cursor-zoom-in overflow-hidden rounded-md border" onClick={() => setOpen(true)}>
        <img src={url} alt={name} className="max-h-48 max-w-full object-contain" />
      </button>
      {/* Во весь экран порталом в `body`: строки виртуальной ленты сдвинуты `transform`, и
          `position: fixed` внутри них считался бы от строки (картинка оставалась маленькой).
          Обёртка с областью плагина: иначе его стили к порталу не применяются. */}
      {open &&
        createPortal(
          <div className="contents" data-plugin-scope={scope ?? undefined}>
            <div role="dialog" aria-label={name} data-testid="hermes-image-view" className="fixed inset-0 z-50 flex bg-overlay/70 p-2">
              <ImageZoom src={url} alt={name} language={ctx.i18n.language} className="flex-1" autoFocus onBackgroundClick={() => setOpen(false)} />
              <button
                type="button"
                className="absolute top-3 right-3 inline-flex size-8 items-center justify-center rounded-md border bg-background/90 text-muted-foreground shadow-sm hover:text-foreground"
                aria-label={t("image.close")}
                title={t("image.close")}
                data-testid="hermes-image-close"
                onClick={() => setOpen(false)}
              >
                <XIcon className="size-4" />
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
