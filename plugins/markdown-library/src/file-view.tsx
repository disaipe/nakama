/**
 * Просмотр файлов, которые не заметки: картинка, PDF (встроенный просмотрщик WebKit на PDF.js),
 * остальное — кнопка «Открыть в программе по умолчанию».
 */
import { useEffect, useState } from "react"
import { FileError, useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ExternalLinkIcon, FileIcon, FolderSearchIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { FileRef } from "./document"
import type { Library } from "./library"
import { useObservable } from "./observable"
import { extOf, fileKind } from "./paths"

/** Размер файла по-человечески: «512 байт», «1,2 МБ» (единицы — из Intl, на языке приложения). */
export function formatBytes(bytes: number, language: string): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"] as const
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return new Intl.NumberFormat(language, { style: "unit", unit: units[i], unitDisplay: "short", maximumFractionDigits: i ? 1 : 0 }).format(value)
}

/** Текст ошибки чтения: удалённый файл — понятной фразой, остальное — как есть. */
const readError = (ctx: PluginContext, e: unknown) =>
  e instanceof FileError && e.code === "not_found" ? ctx.i18n.t("file.missing") : e instanceof Error ? e.message : String(e)

export function createFileView(
  ctx: PluginContext,
  library: Library,
  FavoriteButton: React.ComponentType<{ file: FileRef }>,
  PageMenuButton: React.ComponentType<{ file: FileRef }>,
) {
  /** Действия с файлом в шапке и на пустом экране. */
  function Actions({ file, primary }: { file: FileRef; primary?: boolean }) {
    const t = useT(ctx)
    const run = (op: () => Promise<void>) =>
      void op().catch((e) =>
        ctx.ui.toast(t("error.action"), { kind: "error", description: e instanceof Error ? e.message : String(e) }),
      )
    return (
      <>
        <Button
          size={primary ? "sm" : "xs"}
          variant={primary ? "default" : "ghost"}
          data-ml-open-external
          onClick={() => run(() => ctx.files.openExternal(file.root, file.path))}
        >
          <ExternalLinkIcon /> {t("file.openExternal")}
        </Button>
        <Button
          size={primary ? "sm" : "xs"}
          variant="ghost"
          data-ml-reveal
          onClick={() => run(() => ctx.files.reveal(file.root, file.path))}
        >
          <FolderSearchIcon /> {t("menu.reveal")}
        </Button>
      </>
    )
  }

  /** Картинка: вписана в окно; клик — исходный размер (и обратно). Внизу — размеры. */
  function ImageView({ file }: { file: FileRef }) {
    const t = useT(ctx)
    useObservable(library.assets)
    const revision = library.assets.revision
    const [state, setState] = useState<{ path: string; url: string | null; error?: string } | null>(null)
    const [actual, setActual] = useState(false)
    const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
    useEffect(() => {
      let cancelled = false
      library.assets.image(file.root, file.path).then(
        (url) => !cancelled && setState({ path: file.path, url }),
        (e) => !cancelled && setState({ path: file.path, url: null, error: readError(ctx, e) }),
      )
      return () => {
        cancelled = true
      }
    }, [file.root, file.path, revision])
    const current = state?.path === file.path ? state : null
    if (!current) return <p className="text-sm text-muted-foreground">{t("status.loading")}</p>
    if (!current.url) return <Unsupported file={file} error={current.error} />
    const size = library.assets.size(file.root, file.path)
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div className={cn("flex min-h-0 flex-1 justify-center rounded-lg bg-muted/40 p-2", actual ? "overflow-auto" : "overflow-hidden")}>
          <img
            src={current.url}
            alt={file.path}
            draggable={false}
            data-ml-file-image={file.path}
            data-actual={actual || undefined}
            title={t(actual ? "file.fit" : "file.actualSize")}
            onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            onClick={() => setActual(!actual)}
            className={cn("self-start", actual ? "max-w-none cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in object-contain")}
          />
        </div>
        <p className="text-xs text-muted-foreground tabular-nums" data-ml-file-info>
          {[natural && `${natural.w} × ${natural.h} px`, size !== undefined && formatBytes(size, ctx.i18n.language)].filter(Boolean).join(" · ")}
        </p>
      </div>
    )
  }

  /** PDF: байты из библиотеки → blob → iframe; панель (страницы, масштаб, поиск) — у просмотрщика WebKit. */
  function PdfView({ file }: { file: FileRef }) {
    const t = useT(ctx)
    const [reload, setReload] = useState(0)
    const [state, setState] = useState<{ key: string; url: string | null; error?: string } | null>(null)
    const key = `${file.root}\0${file.path}\0${reload}`
    // Файл изменили на диске — показать новую версию.
    useEffect(
      () =>
        ctx.files.onChange((c) => {
          if (c.root === file.root && c.paths.some((p) => p === file.path || file.path.startsWith(`${p}/`))) setReload((n) => n + 1)
        }),
      [file.root, file.path],
    )
    useEffect(() => {
      let url: string | null = null
      let cancelled = false
      ctx.files.readBytes(file.root, file.path).then(
        (bytes) => {
          if (cancelled) return
          url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }))
          setState({ key, url })
        },
        (e) => !cancelled && setState({ key, url: null, error: readError(ctx, e) }),
      )
      return () => {
        cancelled = true
        if (url) URL.revokeObjectURL(url)
      }
    }, [file.root, file.path, key])
    const current = state?.key === key ? state : null
    if (!current) return <p className="text-sm text-muted-foreground">{t("status.loading")}</p>
    if (!current.url) return <Unsupported file={file} error={current.error} />
    return (
      <iframe
        key={current.url}
        src={current.url}
        title={file.path}
        data-ml-file-pdf={file.path}
        className="min-h-0 w-full flex-1 rounded-lg border"
      />
    )
  }

  /** Просмотра нет (или файл не прочитался): имя, причина и «Открыть в программе по умолчанию». */
  function Unsupported({ file, error }: { file: FileRef; error?: string }) {
    const t = useT(ctx)
    const name = file.path.split("/").pop() ?? file.path
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center" data-ml-file-unsupported={file.path}>
        <FileIcon className="size-10 text-muted-foreground" />
        <div>
          <p className="font-medium">{name}</p>
          <p className="text-sm text-muted-foreground">{error ?? t("file.noPreview", { ext: extOf(name).toUpperCase() || "—" })}</p>
        </div>
        <div className="flex gap-2">
          <Actions file={file} primary />
        </div>
      </div>
    )
  }

  return function FileView({ file }: { file: FileRef }) {
    const kind = fileKind(file.path)
    const rootName = library.roots.find((r) => r.info.path === file.root)?.info.name ?? ""
    const crumbs = [rootName, ...file.path.split("/")]
    return (
      // Высота — до низа окна: PDF и большая картинка прокручиваются внутри себя.
      <div className="flex h-[calc(100svh-var(--app-header)-2rem)] w-full flex-col" data-testid="ml-file" data-kind={kind}>
        <div className="mb-2 flex items-center gap-3 text-sm">
          <div className="min-w-0 flex-1 truncate text-muted-foreground" title={file.path}>
            {crumbs.join(" / ")}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <FavoriteButton file={file} />
            {kind !== "other" && <Actions file={file} />}
            <PageMenuButton file={file} />
          </div>
        </div>
        {kind === "image" ? <ImageView file={file} /> : kind === "pdf" ? <PdfView file={file} /> : <Unsupported file={file} />}
      </div>
    )
  }
}
