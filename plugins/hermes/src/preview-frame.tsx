import { useEffect, useMemo, useRef, useState } from "react"
import { HermesError, useT, type HermesConnectionOptions, type PluginContext } from "@nakama/plugin-api"
import { FileCodeIcon } from "lucide-react"

import { ackMessage, clampHeight, PREVIEW_DEFAULT_HEIGHT, previewDocument, readFrameMessage, type PreviewTheme } from "./preview.ts"
import { Spinner } from "@nakama/plugin-api/ui"

/** Наибольшая ширина рамки: дальше она не растёт вместе с колонкой. */
const MAX_WIDTH = 960
const THEME_VARS = ["--foreground", "--muted-foreground", "--accent", "--border", "--card"]

/** Текущая тема приложения: значения токенов, шрифт, тёмная ли. Меняется, и документ рамки пересобирается. */
function useTheme(): PreviewTheme {
  const read = (): PreviewTheme => {
    const root = getComputedStyle(document.documentElement)
    return {
      vars: Object.fromEntries(THEME_VARS.map((k) => [k, root.getPropertyValue(k)])),
      font: getComputedStyle(document.body).fontFamily,
      dark: document.documentElement.classList.contains("dark"),
    }
  }
  const [theme, setTheme] = useState(read)
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] })
    return () => observer.disconnect()
  }, [])
  return theme
}

/**
 * Высота, которую превью сообщило о себе, хранится по файлу. Лента чата виртуальная: превью, ушедшее
 * за край, размонтируется; при возврате рамка сразу нужной высоты, и лента не прыгает.
 */
const frameHeights = new Map<string, number>()

/**
 * `::preview{file="…"}` из ответа агента: HTML-файл живым виджетом в песочнице. Файл читает ядро
 * (`ctx.hermes.readPreview`), высота по содержимому, `hermes.send` из виджета становится сообщением агенту.
 * `fill`: страница целиком на всё место родителя (панель файла), со своей прокруткой, без предела ширины.
 */
export function PreviewFrame({
  ctx,
  scope,
  file,
  height,
  onSend,
  fill = false,
}: {
  ctx: PluginContext
  scope: HermesConnectionOptions
  file: string
  height: number | null
  onSend?: (prompt: string) => void
  fill?: boolean
}) {
  const t = useT(ctx)
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [frameHeight, setFrameHeight] = useState(() => clampHeight(frameHeights.get(file) ?? height ?? PREVIEW_DEFAULT_HEIGHT))
  const frame = useRef<HTMLIFrameElement>(null)
  const [token] = useState(() => crypto.randomUUID())
  const lastIntent = useRef(0)
  const theme = useTheme()

  useEffect(() => {
    let alive = true
    ctx.hermes.readPreview(file, scope).then(
      (text) => {
        if (!alive) return
        setHtml(text)
        setError(null)
      },
      (e) => {
        if (alive) setError(e instanceof HermesError && e.code === "not_found" ? t("preview.missing") : e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      alive = false
    }
    // Подключение и профиль чата не меняются за время жизни сообщения.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, file, t])

  const doc = useMemo(() => (html == null ? null : previewDocument(html, token, theme)), [html, token, theme])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow
      if (!win || e.source !== win) return
      const now = Date.now()
      const msg = readFrameMessage(e.data, token, now, lastIntent.current)
      if (!msg) return
      if (msg.kind === "size") {
        if (fill) return
        frameHeights.set(file, msg.height)
        setFrameHeight(msg.height)
      } else if (msg.kind === "reject") {
        if (msg.id != null) win.postMessage(ackMessage(token, msg.id, msg.ack), "*")
      } else {
        lastIntent.current = now
        const ok = !!onSend
        onSend?.(msg.prompt)
        if (msg.id != null) win.postMessage(ackMessage(token, msg.id, ok ? { ok: true } : { ok: false, error: "undelivered" }), "*")
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [token, onSend, file, fill])

  const name = file.split("/").pop() || file
  return (
    <div
      className={fill ? "flex min-h-0 min-w-0 flex-1 flex-col" : "my-2 flex min-w-0 flex-col gap-1"}
      data-testid="hermes-preview"
      data-file={file}
      data-fill={fill || undefined}
      data-state={doc ? "ready" : error ? "error" : "loading"}
      style={fill ? undefined : { maxWidth: MAX_WIDTH }}
    >
      {doc ? (
        <iframe
          ref={frame}
          title={name}
          sandbox="allow-scripts"
          srcDoc={doc}
          className={fill ? "min-h-0 w-full flex-1 border-0 bg-transparent" : "w-full rounded-md border-0 bg-transparent"}
          style={fill ? undefined : { height: frameHeight }}
        />
      ) : (
        <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-xs text-muted-foreground">
          {error ? <FileCodeIcon className="size-4 shrink-0" /> : <Spinner className="size-4 shrink-0" />}
          <span className="min-w-0 truncate font-mono" title={file}>
            {name}
          </span>
          {error && <span className="min-w-0 flex-1 truncate text-destructive">{error}</span>}
        </div>
      )}
    </div>
  )
}
