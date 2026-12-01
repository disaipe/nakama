import { useState, type MouseEvent, type ReactNode } from "react"
import { HermesError, useT, type HermesConnectionOptions, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon, ExternalLinkIcon, EyeIcon, FileIcon, FolderOpenIcon } from "lucide-react"

import { copyText } from "./clipboard.ts"
import { mediaFolder, mediaKind, mediaName } from "./media.ts"
import { MessageImage } from "./message-image.tsx"
import type { PathRef } from "./path-links.ts"
import { PreviewFrame } from "./preview-frame.tsx"
import { Tip } from "./tip.tsx"

/** Файл агента (`MEDIA:`): где он доступен и как открыть его папку. */
export interface MediaHost {
  scope: HermesConnectionOptions
  /** Папка в файловом менеджере; у удалённого подключения нет. */
  openFolder?: (path: string) => void
  /** Путь из текста ответа → абсолютный (от папки сессии); без него пути остаются кодом. */
  resolvePath?: (path: string) => Promise<string | null>
  /** Показать путь из текста ответа (просмотр, картинка, программа). */
  viewPath?: (ref: PathRef) => void
  /** Файл программой по умолчанию; у удалённого подключения нет. */
  openFile?: (path: string) => void
}

/**
 * Путь в тексте ответа (`` `docs/a.md` ``, `[план](docs/plan.md)`): ссылка со значком файла.
 * Щелчок: просмотр (`viewPath`), правый щелчок: меню («Просмотр», «Открыть программой»,
 * «Открыть папку файла», «Копировать путь») с путём, который ядро отсчитало от папки сессии.
 */
export function PathLink({ ctx, host, pathRef, children }: { ctx: PluginContext; host: MediaHost; pathRef: PathRef; children: ReactNode }) {
  const menu = async (e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    // После `await` у события нет `currentTarget`: место меню запомнить сразу.
    const at = { clientX: e.clientX, clientY: e.clientY, currentTarget: e.currentTarget }
    const full = await host.resolvePath!(pathRef.path)
    if (!full) return
    const t = ctx.i18n.t
    ctx.ui.contextMenu(at, [
      ...(host.viewPath ? [{ label: t("path.view"), icon: EyeIcon, onSelect: () => host.viewPath!(pathRef) }] : []),
      ...(host.openFile ? [{ label: t("path.openExternal"), icon: ExternalLinkIcon, onSelect: () => host.openFile!(full) }] : []),
      ...mediaMenu(ctx, host, full),
    ])
  }
  return (
    <Tip content={ctx.i18n.t("path.hint", { path: pathRef.path })}>
      <button
        type="button"
        data-hermes-path={pathRef.path}
        data-hermes-path-line={pathRef.line}
        onClick={(e) => {
          e.stopPropagation()
          if (host.viewPath) host.viewPath(pathRef)
          else void menu(e)
        }}
        onContextMenu={(e) => void menu(e)}
        className="inline-flex max-w-full items-baseline gap-1 align-baseline text-left underline decoration-dotted underline-offset-[3px] hover:decoration-solid"
      >
        <FileIcon className="size-3 shrink-0 self-center opacity-70" />
        <span className="min-w-0 break-all">{children}</span>
      </button>
    </Tip>
  )
}

function mediaMenu(ctx: PluginContext, host: MediaHost, path: string): MenuItem[] {
  const t = ctx.i18n.t
  return [
    ...(host.openFolder ? [{ label: t("media.openFolder"), icon: FolderOpenIcon, onSelect: () => host.openFolder!(mediaFolder(path)) }] : []),
    { label: t("project.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, path, "pathCopied") },
  ]
}

/** Карточка файла: имя и папка; щелчок и правый щелчок: меню («Открыть папку», «Скопировать путь»). */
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
    <Tip content={`${path}\n${t("media.hint")}`}>
      <button
        type="button"
        data-hermes-media={path}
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
    </Tip>
  )
}

/** Файл агента строкой ответа: картинка картинкой, HTML превью, остальное карточкой. */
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
