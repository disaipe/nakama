import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { HermesError, useFind, usePagePlace, useSetting, useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { ResizeHandle, Spinner, Tip } from "@nakama/plugin-api/ui"
import { BookOpenIcon, CopyIcon, EllipsisIcon, ExternalLinkIcon, FolderOpenIcon, ImageOffIcon, Maximize2Icon, Minimize2Icon, XIcon } from "lucide-react"
import { cn } from "cn"

import type { Agent } from "./agent.ts"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { mediaFolder, mediaName } from "@nakama/agent-chat/media.ts"
import { PANE_DEFAULT, paneLimits, paneRatio, paneWidth } from "@nakama/agent-chat/file-pane.ts"
import type { OpenFile } from "@nakama/agent-chat/path-links.ts"
import { PreviewFrame } from "@nakama/agent-chat/preview-frame.tsx"
import { TextFileView, type TextMode } from "@nakama/agent-chat/text-viewer.tsx"

/** Картинка файла агента целиком (как увеличение картинки в сообщении). */
function ViewerImage({ ctx, agent, path }: { ctx: PluginContext; agent: Agent; path: string }) {
  const t = useT(ctx)
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Картинки ядро показывает только из папки Hermes и выбранные пользователем; остальные программой.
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
        {error ? <ImageOffIcon className="size-4 shrink-0" /> : <Spinner className="size-4" />}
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
 * Панель файла рядом с чатом (справа, ширина: доля области, общая для всех сессий): картинка,
 * HTML-превью, Markdown (вид/текст) и текст с подсветкой (`text-viewer.tsx`). Ctrl+F: поиск,
 * Esc: закрыть поиск, затем панель (когда фокус в панели); «Развернуть»: на всю область, чат скрыт.
 */
export function FilePane({ ctx, agent, id, file, area }: { ctx: PluginContext; agent: Agent; id: string; file: OpenFile; area: number }) {
  const t = useT(ctx)
  const [ratio, setRatio] = useSetting(ctx, "filePaneRatio", PANE_DEFAULT)
  const box = useRef<HTMLDivElement>(null)
  const find = useFind()
  const { path, kind, line, endLine, full, pending } = file
  const text = kind === "markdown" || kind === "text"
  // Строка из ссылки видна только в исходнике, с ней Markdown открывается текстом.
  const [mode, setMode] = useState<TextMode>(line ? "source" : "rendered")

  // Открыли файл: фокус в панель: сразу работают Ctrl+F и Esc. Закрыли: фокус возвращается.
  useLayoutEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const pane = box.current
    pane?.focus({ preventScroll: true })
    return () => {
      if (pane?.contains(document.activeElement) && back?.isConnected) back.focus({ preventScroll: true })
    }
  }, [])

  // Ctrl+F и Esc: когда фокус в панели или ни на чём (щелчок по тексту, закрытый поиск);
  // в поле ввода чата они остаются чату.
  const showFind = find.show
  const closeFind = find.close
  const findOpen = useRef(false)
  useEffect(() => {
    findOpen.current = find.open
  }, [find.open])
  // Фокус ни на чём: клавиши панели группы в фокусе (две копии страницы, две панели).
  const { focused } = usePagePlace()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement
      const inside = !!box.current && !!active && box.current.contains(active)
      if (!box.current || !(inside || ((active === document.body || active === null) && focused))) return
      if (text && (e.ctrlKey || e.metaKey) && !e.altKey && e.code === "KeyF") {
        e.preventDefault()
        showFind(window.getSelection()?.toString() || undefined)
        return
      }
      // Фокус ни на чём: Esc мог уже забрать другой слой (меню, окно); в панели её Esc.
      if (e.key !== "Escape" || (!inside && e.defaultPrevented)) return
      e.preventDefault()
      if (findOpen.current) closeFind()
      else agent.closeFile(id)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [agent, id, text, showFind, closeFind, focused])

  const name = mediaName(path)
  const lineLabel = line ? (endLine ? t("viewer.lines", { n: `${line}–${endLine}` }) : t("viewer.line", { n: line })) : ""
  const { min, max } = paneLimits(area)
  const width = paneWidth(area, ratio)

  const menu: MenuItem[] = [
    ...(agent.remote
      ? []
      : [
          { label: t("viewer.external"), icon: ExternalLinkIcon, onSelect: () => void agent.openExternal(path) },
          { label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => void agent.openFolder(mediaFolder(path)) },
        ]),
    { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, path, "pathCopied") },
  ]
  const iconBtn = "shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
  const segBtn = (m: TextMode, label: string) => (
    <button
      type="button"
      aria-pressed={mode === m}
      data-hermes-viewer-mode={m}
      className={cn("px-2 py-0.5", mode === m ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground")}
      onClick={() => setMode(m)}
    >
      {label}
    </button>
  )
  return (
    <div
      ref={box}
      tabIndex={-1}
      role="region"
      aria-label={name}
      className={cn("relative flex min-h-0 min-w-0 shrink-0 flex-col rounded-lg border bg-background outline-none", full ? "flex-1" : "ml-3")}
      style={full ? undefined : { width }}
      data-testid="hermes-viewer"
      data-file={path}
      data-text={text ? (kind === "markdown" ? "markdown" : "code") : undefined}
      data-full={full || undefined}
    >
      {!full && (
        <ResizeHandle
          edge="left"
          value={width}
          min={min}
          max={max}
          defaultValue={paneWidth(area, PANE_DEFAULT)}
          onChange={(px) => setRatio(paneRatio(area, px))}
          label={t("viewer.resize")}
          data-testid="hermes-viewer-resize"
        />
      )}
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-1.5 text-sm">
        {/* Имя файла сжимается последним: папка в подсказке и уходит первой. */}
        <span className="flex min-w-0 flex-1 items-baseline gap-2" title={path}>
          <span className="max-w-full shrink-0 truncate font-medium" data-hermes-viewer-name>{name}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{[mediaFolder(path), lineLabel].filter(Boolean).join(" · ")}</span>
        </span>
        {kind === "markdown" && (
          <span className="mr-1 inline-flex shrink-0 overflow-hidden rounded-md border text-xs" role="group">
            {segBtn("rendered", t("viewer.rendered"))}
            {segBtn("source", t("viewer.source"))}
          </span>
        )}
        {kind === "markdown" && !agent.remote && !pending && (
          <Tip content={t("viewer.library")}>
            <button type="button" className={iconBtn} aria-label={t("viewer.library")} data-hermes-viewer-library onClick={() => void agent.openInLibrary(path)}>
              <BookOpenIcon className="size-4" />
            </button>
          </Tip>
        )}
        <Tip content={t("viewer.more")}>
          <button
            type="button"
            className={iconBtn}
            disabled={pending}
            aria-label={t("viewer.more")}
            aria-haspopup="menu"
            data-hermes-viewer-more
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              ctx.ui.contextMenu({ clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, menu)
            }}
          >
            <EllipsisIcon className="size-4" />
          </button>
        </Tip>
        <Tip content={full ? t("viewer.restore") : t("viewer.maximize")}>
          <button
            type="button"
            className={iconBtn}
            aria-label={full ? t("viewer.restore") : t("viewer.maximize")}
            aria-pressed={!!full}
            data-hermes-viewer-full
            onClick={() => agent.setFileFull(id, !full)}
          >
            {full ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
          </button>
        </Tip>
        <Tip content={t("viewer.close")}>
          <button type="button" className={iconBtn} aria-label={t("viewer.close")} data-hermes-viewer-close onClick={() => agent.closeFile(id)}>
            <XIcon className="size-4" />
          </button>
        </Tip>
      </div>
      {pending ? (
        <div className="flex flex-1 items-start justify-center p-6 text-muted-foreground" data-hermes-viewer-state="resolving">
          <Spinner className="size-4" />
        </div>
      ) : text ? (
        <TextFileView ctx={ctx} files={agent.files} id={id} path={path} markdown={kind === "markdown"} mode={mode} line={line} endLine={endLine} find={find} />
      ) : kind === "html" ? (
        // Страница целиком на всё место панели, со своей прокруткой (макет шире панели прокручивается).
        <PreviewFrame ctx={ctx} files={agent.files} file={path} height={null} fill onSend={(prompt) => void agent.submit(id, prompt)} />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
          <ViewerImage ctx={ctx} agent={agent} path={path} />
        </div>
      )}
    </div>
  )
}
