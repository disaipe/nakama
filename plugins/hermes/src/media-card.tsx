import { useState, type MouseEvent } from "react"
import { HermesError, useT, type HermesConnectionOptions, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, FileIcon, FolderOpenIcon } from "lucide-react"

import { copyText } from "./clipboard.ts"
import { mediaFolder, mediaKind, mediaName } from "./media.ts"
import { MessageImage } from "./message-image.tsx"
import { PreviewFrame } from "./preview-frame.tsx"

/** Файл агента (`MEDIA:`): где он доступен и как открыть его папку. */
export interface MediaHost {
  scope: HermesConnectionOptions
  /** Папка в файловом менеджере; у удалённого подключения — нет. */
  openFolder?: (path: string) => void
}

function mediaMenu(ctx: PluginContext, host: MediaHost, path: string): MenuItem[] {
  const t = ctx.i18n.t
  return [
    ...(host.openFolder ? [{ label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => host.openFolder!(mediaFolder(path)) }] : []),
    { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, path, "pathCopied") },
  ]
}

/** Карточка файла: имя и папка; щелчок и правый щелчок — меню («Открыть папку», «Скопировать путь»). */
export function MediaFile({ ctx, host, path, inline = false }: { ctx: PluginContext; host: MediaHost; path: string; inline?: boolean }) {
  const t = useT(ctx)
  const menu = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.left, clientY: r.bottom, currentTarget: e.currentTarget }, mediaMenu(ctx, host, path))
  }
  if (inline) {
    return (
      <button type="button" data-hermes-media={path} title={path} onClick={menu} onContextMenu={menu} className="inline-flex max-w-full items-baseline gap-1 align-baseline text-primary underline underline-offset-2">
        <FileIcon className="size-3.5 shrink-0 self-center" />
        <span className="truncate">{mediaName(path)}</span>
      </button>
    )
  }
  return (
    <button
      type="button"
      data-hermes-media={path}
      title={`${path}\n${t("media.hint")}`}
      onClick={menu}
      onContextMenu={menu}
      className="my-1.5 flex w-full max-w-md min-w-0 items-center gap-2.5 rounded-md border bg-background/40 px-3 py-2 text-left hover:bg-muted/60"
    >
      <FileIcon className="size-5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium">{mediaName(path)}</span>
        <span className="truncate text-xs text-muted-foreground">{mediaFolder(path)}</span>
      </span>
    </button>
  )
}

/** Файл агента строкой ответа: картинка — картинкой, HTML — превью, остальное — карточкой. */
export function MediaCard({ ctx, host, path, onSend }: { ctx: PluginContext; host: MediaHost; path: string; onSend?: (prompt: string) => void }) {
  const [failed, setFailed] = useState(false)
  const kind = mediaKind(path)
  if (kind === "html") return <PreviewFrame ctx={ctx} scope={host.scope} file={path} height={null} onSend={onSend} />
  if (kind === "image" && !failed) {
    return (
      <div className="my-1.5" data-hermes-media-image={path}>
        <MessageImage ctx={ctx} src={path} scope={host.scope} onError={(e) => !(e instanceof HermesError && e.code === "not_found") && setFailed(true)} />
      </div>
    )
  }
  return <MediaFile ctx={ctx} host={host} path={path} />
}
