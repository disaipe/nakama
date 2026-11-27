import { useEffect, useState } from "react"
import { HermesError, useT, type HermesConnectionOptions, type PluginContext } from "@nakama/plugin-api"
import { ImageOffIcon, LoaderCircleIcon } from "lucide-react"

const baseName = (path: string) => path.split(/[\\/]/).pop() || path

/** Картинка вложения: путь читает ядро (`ctx.hermes.readImage`), `data:` — как есть. Щелчок — во весь экран. */
export function MessageImage({ ctx, src, scope, onError }: { ctx: PluginContext; src: string; scope: HermesConnectionOptions; onError?: (e: unknown) => void }) {
  const t = useT(ctx)
  const inline = src.startsWith("data:") || /^https?:\/\//.test(src)
  const [url, setUrl] = useState<string | null>(inline ? src : null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (inline) return
    let alive = true
    ctx.hermes.readImage(src, scope).then(
      (u) => {
        if (alive) setUrl(u)
      },
      (e) => {
        if (alive) onError?.(e)
        if (alive) setError(e instanceof HermesError && e.code === "not_found" ? t("image.missing") : e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      alive = false
    }
    // Подключение и профиль чата не меняются за время жизни сообщения.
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
      <span
        data-testid="hermes-image"
        data-state={error ? "missing" : "loading"}
        title={error ? `${src}\n${error}` : src}
        className="flex h-16 w-24 flex-col items-center justify-center gap-1 rounded-md border bg-background/40 px-1 text-[10px] text-muted-foreground"
      >
        {error ? <ImageOffIcon className="size-4" /> : <LoaderCircleIcon className="size-4 animate-spin" />}
        <span className="max-w-full truncate">{name}</span>
      </span>
    )
  }
  return (
    <>
      <button type="button" data-testid="hermes-image" data-state="ready" title={src.startsWith("data:") ? name : src} className="block cursor-zoom-in overflow-hidden rounded-md border" onClick={() => setOpen(true)}>
        <img src={url} alt={name} className="max-h-48 max-w-full object-contain" />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={name}
          data-testid="hermes-image-view"
          className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-overlay/70 p-6"
          onClick={() => setOpen(false)}
        >
          <img src={url} alt={name} className="max-h-full max-w-full rounded-md object-contain shadow-lg" />
        </div>
      )}
    </>
  )
}
