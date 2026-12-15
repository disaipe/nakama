/**
 * Файл с хоста удалённого подключения Hermes: страница «Файл» ядра читает только этот компьютер,
 * поэтому пути и `MEDIA:` удалённой сессии открываются здесь (соседней вкладкой, как файл ядра).
 * Читает ядро через Hermes подключения (`AgentFiles` сессии): текст и Markdown, HTML-превью, картинка.
 */
import { useEffect, useState } from "react"
import { useFind, usePagePlace, useT, type PluginContext } from "@nakama/plugin-api"
import { ImageZoom, Spinner } from "@nakama/plugin-api/ui"
import { CopyIcon, ImageOffIcon } from "lucide-react"

import { copyText } from "@nakama/agent-chat/clipboard.ts"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import { mediaFolder, mediaName } from "@nakama/agent-chat/media.ts"
import { viewKind } from "@nakama/agent-chat/path-links.ts"
import { PreviewFrame } from "@nakama/agent-chat/preview-frame.tsx"
import { TextFileView, type TextMode } from "@nakama/agent-chat/text-viewer.tsx"

import { parseRef } from "./remote-file.ts"
import type { AgentsStore } from "./store.ts"

function RemoteImage({ ctx, files, path }: { ctx: PluginContext; files: AgentFiles; path: string }) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    files.readImage(path).then(
      (u) => alive && setUrl(u),
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      alive = false
    }
  }, [files, path])
  if (url) return <ImageZoom src={url} alt={mediaName(path)} language={ctx.i18n.language} className="h-full w-full" imgProps={{ "data-agents-remote-image": true }} />
  return (
    <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground" data-agents-remote-state={error ? "error" : "loading"}>
      {error ? <ImageOffIcon className="size-4 shrink-0" /> : <Spinner className="size-4" />}
      {error && <span>{error || ctx.i18n.t("errors.openFile")}</span>}
    </div>
  )
}

export function RemoteFilePage({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  const { resource } = usePagePlace()
  const ref = parseRef(resource)
  const find = useFind()
  const [mode, setMode] = useState<TextMode>(ref?.line ? "source" : "rendered")
  if (!ref) return null
  const files = store.filesOf(ref.key)
  const kind = viewKind(ref.path)
  const text = kind === "markdown" || kind === "text"
  const lineLabel = ref.line ? (ref.endLine && ref.endLine !== ref.line ? `${ref.line}–${ref.endLine}` : String(ref.line)) : ""
  const seg = (m: TextMode, label: string) => (
    <button type="button" className={m === mode ? "bg-muted px-2 py-0.5" : "px-2 py-0.5 text-muted-foreground hover:bg-muted/60"} aria-pressed={m === mode} onClick={() => setMode(m)}>
      {label}
    </button>
  )
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="agents-remote-file" data-path={ref.path}>
      <div className="flex items-center gap-2 border-b px-3 py-1.5 text-sm">
        <span className="flex min-w-0 flex-1 items-baseline gap-2" title={ref.path}>
          <span className="max-w-full shrink-0 truncate font-medium">{mediaName(ref.path)}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{[mediaFolder(ref.path), lineLabel].filter(Boolean).join(" · ")}</span>
        </span>
        {kind === "markdown" && (
          <span className="inline-flex shrink-0 overflow-hidden rounded-md border text-xs" role="group">
            {seg("rendered", t("viewer.rendered"))}
            {seg("source", t("viewer.source"))}
          </span>
        )}
        <button
          type="button"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={t("tree.copyPath")}
          title={t("tree.copyPath")}
          onClick={() => void copyText(ctx, ref.path, "pathCopied")}
        >
          <CopyIcon className="size-4" />
        </button>
      </div>
      {text ? (
        <TextFileView ctx={ctx} files={files} id={ref.key} path={ref.path} markdown={kind === "markdown"} mode={mode} line={ref.line} endLine={ref.endLine} find={find} />
      ) : kind === "html" ? (
        <PreviewFrame ctx={ctx} files={files} file={ref.path} height={null} fill />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <RemoteImage ctx={ctx} files={files} path={ref.path} />
        </div>
      )}
    </div>
  )
}
