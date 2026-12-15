import { useEffect, useMemo, useState, type AnchorHTMLAttributes, type ImgHTMLAttributes } from "react"
import { openUrl } from "@tauri-apps/plugin-opener"
import { ArrowLeftIcon, Settings2Icon } from "lucide-react"
import { useTranslation } from "react-i18next"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { Button } from "@/components/ui/button"
import { useStore } from "@/lib/use-store"
import {
  openSettings,
  pluginFilesRevision,
  plugins,
  readPluginAsset,
  readPluginReadme,
  settingsFields,
  settingsPanels,
} from "../host"

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
}

const isExternal = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")

/** `./docs/a%20b.png?x#y` → `docs/a b.png`; выход за папку плагина даёт `null`. */
function assetPath(src: string): string | null {
  let path = src.split(/[?#]/)[0]
  try {
    path = decodeURI(path)
  } catch {
    return null
  }
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") return null
    parts.push(part)
  }
  return parts.length ? parts.join("/") : null
}

/** Картинка описания: из папки плагина (через Rust) или по https. */
function PluginImage({ pluginId, revision, src, alt, title }: ImgHTMLAttributes<HTMLImageElement> & { pluginId: string; revision: number }) {
  const raw = typeof src === "string" ? src : ""
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const path = !raw || isExternal(raw) ? null : assetPath(raw)
    const type = path && IMAGE_TYPES[path.split(".").pop()!.toLowerCase()]
    if (!path || !type) return
    let objectUrl: string | null = null
    let cancelled = false
    readPluginAsset(pluginId, path)
      .then((bytes) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
        setUrl(objectUrl)
      })
      .catch((e) => console.warn(`[plugin:${pluginId}] readme image ${path}`, e))
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [pluginId, raw, revision])
  const shown = /^https:/i.test(raw) ? raw : url
  return shown ? (
    <img src={shown} alt={alt} title={title} className="rounded-lg border" />
  ) : (
    <span className="text-muted-foreground">[{alt || raw}]</span>
  )
}

/** Ссылки не уводят окно приложения: внешние открываются в браузере, якоря прокручивают страницу. */
function ReadmeLink({ href, children, title }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const onClick = (e: React.MouseEvent) => {
    if (href?.startsWith("#")) return
    e.preventDefault()
    if (href && /^(https?|mailto):/i.test(href)) void openUrl(href)
  }
  return (
    <a href={href} title={title ?? href} onClick={onClick}>
      {children}
    </a>
  )
}

/** Подробное описание плагина из его README.md (раздел «Плагины» окна «Настройки»); `onBack`: к списку. */
export function PluginInfo({ pluginId, onBack }: { pluginId: string; onBack: () => void }) {
  const { t, i18n } = useTranslation()
  const entry = useStore(plugins).find((p) => p.id === pluginId)
  const revision = useStore(pluginFilesRevision)
  const fields = useStore(settingsFields)
  const panels = useStore(settingsPanels)
  const hasSettings = fields.some((f) => f.pluginId === pluginId) || panels.some((p) => p.pluginId === pluginId)
  const [readme, setReadme] = useState<{ text: string | null; error?: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    readPluginReadme(pluginId)
      .then((text) => !cancelled && setReadme({ text }))
      .catch((e) => !cancelled && setReadme({ text: null, error: String(e) }))
    return () => {
      cancelled = true
    }
  }, [pluginId, revision, i18n.language])

  const components = useMemo<Components>(
    () => ({
      img: (props) => <PluginImage {...props} pluginId={pluginId} revision={revision} />,
      a: (props) => <ReadmeLink {...props} />,
    }),
    [pluginId, revision],
  )

  const m = entry?.manifest
  return (
    <div className="flex flex-col gap-4" data-testid="plugin-info" data-plugin-info={pluginId}>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" data-testid="plugin-info-back" onClick={onBack}>
          <ArrowLeftIcon />
          {t("plugins.backToList")}
        </Button>
        <div className="flex-1" />
        {hasSettings && entry?.status === "active" && (
          <Button variant="outline" size="sm" onClick={() => openSettings(pluginId)}>
            <Settings2Icon />
            {t("plugins.settings")}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
        {m && <span>v{m.version}</span>}
        {m?.author && <span>{t("plugins.author", { author: m.author })}</span>}
        <code className="rounded bg-muted px-1 py-0.5 text-xs">{pluginId}</code>
      </div>
      {readme?.error && <p className="text-sm text-destructive">{readme.error}</p>}
      {readme && !readme.error && readme.text === null && (
        <p className="text-sm text-muted-foreground">{m?.description ?? t("plugins.noReadme")}</p>
      )}
      {readme?.text && (
        <article className="prose prose-neutral dark:prose-invert max-w-none" data-testid="plugin-readme">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
            {readme.text}
          </ReactMarkdown>
        </article>
      )}
    </div>
  )
}
