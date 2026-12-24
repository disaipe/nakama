/**
 * Страница «Файл» ядра: любой файл этого компьютера по абсолютному пути (ресурс вкладки).
 * Текст: редактор CodeMirror с подсветкой; Markdown и HTML: ещё и вид (готовый текст, превью);
 * картинки: просмотр. Правка сохраняется сама (через 0,8 с после ввода, Ctrl+S: сразу, при уходе
 * со страницы и закрытии окна), байты вне правки (BOM, переводы строк): как были. Файл изменили
 * снаружи: без своих правок перечитывается, со своими запись остановится с выбором.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { openUrl } from "@tauri-apps/plugin-opener"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { toast } from "sonner"
import { CodeIcon, CopyIcon, EllipsisIcon, ExternalLinkIcon, EyeIcon, FileWarningIcon, FolderOpenIcon } from "lucide-react"
import type { EditorView } from "@codemirror/view"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { contextMenu, onCoreBeforeClose } from "@/plugins/host"
import { createEditor, replaceText } from "./editor"
import { fileKind, fileName, folderOf, joinText, localLink, splitText, type TextFormat } from "./format"
import { openFile, peekReveal, revealRevision } from "./open"
import { RenderedFind } from "./rendered-find"
import { sandboxDocument } from "@nakama/plugin-api"
import { FileProperties } from "@nakama/plugin-api/properties"
import { splitProperties } from "@nakama/plugin-api/properties-model"
import { ImageZoom, Spinner } from "@nakama/plugin-api/ui"

type Mode = "view" | "source"
type Status = "saved" | "dirty" | "saving" | "conflict" | "error"

interface FileError {
  code: string
  message: string
}

const asError = (e: unknown): FileError =>
  typeof e === "object" && e !== null && "code" in e ? (e as FileError) : { code: "io", message: String(e) }

type Loaded = { text: string; format: TextFormat; version: string } | { image: string } | { error: FileError }

/** Прочитать файл для показа: картинка ссылкой на байты, остальное текстом. */
async function readFile(path: string, kind: ReturnType<typeof fileKind>): Promise<Loaded> {
  try {
    if (kind === "image") {
      const bytes = await invoke<ArrayBuffer>("file_page_read_bytes", { path })
      const type = path.toLowerCase().endsWith(".svg") ? "image/svg+xml" : ""
      return { image: URL.createObjectURL(new Blob([bytes], type ? { type } : {})) }
    }
    const r = await invoke<{ content: string; version: string }>("file_page_read_text", { path })
    return { ...splitText(r.content), version: r.version }
  } catch (e) {
    return { error: asError(e) }
  }
}

/** Вид Markdown/HTML-файла (вид или текст) на время запуска: вкладку переключили, вид тот же. */
const modes = new Map<string, Mode>()
/** Сохранение по закрытию окна: открытые страницы с несохранённым. */
const flushers = new Set<() => Promise<void>>()
let closeHooked = false

export function FilePage({ path, focused }: { path: string; focused: boolean }) {
  const { t, i18n } = useTranslation()
  const kind = fileKind(path)
  const reveal = peekReveal(path)
  const [mode, setModeState] = useState<Mode>(() => (reveal ? "source" : (modes.get(path) ?? "view")))
  const setMode = useCallback(
    (m: Mode) => {
      modes.set(path, m)
      setModeState(m)
    },
    [path],
  )
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [text, setText] = useState("")
  const [status, setStatus] = useState<Status>("saved")
  const [line, setLine] = useState(reveal)
  // Новое открытие этой же вкладки со строкой: перейти к ней.
  useEffect(
    () =>
      revealRevision.subscribe(() => {
        const r = peekReveal(path)
        if (!r) return
        setLine(r)
        setMode("source")
      }),
    [path, setMode],
  )

  // Документ вне React: версия на диске, формат, несохранённое, таймер записи.
  const doc = useRef({ text: "", format: { bom: false, eol: "\n" } as TextFormat, version: "", dirty: false, saving: false, timer: 0 as number | undefined })
  const view = useRef<EditorView | null>(null)

  const apply = useCallback((r: Loaded) => {
    if ("text" in r) {
      Object.assign(doc.current, { text: r.text, format: r.format, version: r.version, dirty: false })
      setText(r.text)
      setStatus("saved")
    }
    setLoaded(r)
  }, [])
  useEffect(() => {
    let alive = true
    void readFile(path, kind).then((r) => alive && apply(r))
    return () => {
      alive = false
    }
  }, [path, kind, apply])
  useEffect(() => () => {
    if (loaded && "image" in loaded) URL.revokeObjectURL(loaded.image)
  }, [loaded])

  // Повтор записи из самой записи (пока писали, текст снова изменили): через ссылку.
  const saveRef = useRef<(force?: boolean) => Promise<void>>(async () => {})
  const save = useCallback(
    async (force = false) => {
      const d = doc.current
      clearTimeout(d.timer)
      if (!d.dirty || d.saving) return
      d.saving = true
      setStatus("saving")
      const content = d.text
      try {
        const r = await invoke<{ version: string }>("file_page_write_text", { path, content: joinText(d.format, content), expectedVersion: force ? null : d.version })
        d.version = r.version
        d.dirty = d.text !== content
        setStatus(d.dirty ? "dirty" : "saved")
        if (d.dirty) d.timer = window.setTimeout(() => void saveRef.current(), 800)
      } catch (e) {
        const err = asError(e)
        setStatus(err.code === "conflict" ? "conflict" : "error")
        if (err.code !== "conflict") toast.error(t("file.saveFailed"), { description: err.message })
      } finally {
        d.saving = false
      }
    },
    [path, t],
  )
  useEffect(() => {
    saveRef.current = save
  }, [save])

  const onChange = useCallback(
    (next: string) => {
      const d = doc.current
      d.text = next
      d.dirty = true
      setText(next)
      setStatus((s) => (s === "conflict" ? s : "dirty"))
      clearTimeout(d.timer)
      d.timer = window.setTimeout(() => void save(), 800)
    },
    [save],
  )

  // Уход со страницы (другая вкладка, закрытие) и закрытие окна: дописать несохранённое.
  useEffect(() => {
    const flush = () => save()
    flushers.add(flush)
    if (!closeHooked) {
      closeHooked = true
      onCoreBeforeClose(() => Promise.all([...flushers].map((f) => f())).then(() => undefined))
    }
    return () => {
      flushers.delete(flush)
      void save()
    }
  }, [save])

  // Файл изменили снаружи: без своих правок перечитать (раз в 2 с, пока страница открыта).
  useEffect(() => {
    if (!loaded || !("text" in loaded)) return
    const timer = window.setInterval(async () => {
      const d = doc.current
      if (d.dirty || d.saving || document.hidden) return
      const version = await invoke<string>("file_page_version", { path }).catch(() => null)
      if (!version || version === d.version || d.dirty) return
      const r = await invoke<{ content: string; version: string }>("file_page_read_text", { path }).catch(() => null)
      if (!r || d.dirty) return
      const next = splitText(r.content)
      Object.assign(d, { text: next.text, format: next.format, version: r.version })
      setText(next.text)
      if (view.current) replaceText(view.current, next.text)
    }, 2000)
    return () => clearInterval(timer)
  }, [loaded, path])

  // Редактор: создаётся при показе текста, живёт, пока открыт этот режим.
  const host = useRef<HTMLDivElement>(null)
  const editing = !!loaded && "text" in loaded && (kind === "text" || mode === "source")
  useEffect(() => {
    if (!editing || !host.current) return
    const v = createEditor(host.current, {
      text: doc.current.text,
      eol: doc.current.format.eol,
      path,
      wrap: kind === "markdown",
      line: line?.line,
      endLine: line?.endLine,
      onChange,
    })
    view.current = v
    if (focused) v.focus()
    return () => {
      view.current = null
      v.destroy()
    }
    // Вид пересоздаётся при смене файла, режима и строки из ссылки; фокус группы его не трогает.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, path, line, onChange])

  const takeDisk = async () => {
    doc.current.dirty = false
    const r = await readFile(path, kind)
    apply(r)
    if ("text" in r && view.current) replaceText(view.current, r.text)
  }

  const menu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    contextMenu.set({
      pluginId: "core",
      x: r.right,
      y: r.bottom,
      returnFocus: e.currentTarget,
      items: [
        { label: t("file.openExternal"), icon: ExternalLinkIcon, onSelect: () => void invoke("file_page_open_external", { path }).catch((err) => toast.error(t("file.openFailed"), { description: asError(err).message })) },
        { label: t("file.reveal"), icon: FolderOpenIcon, onSelect: () => void invoke("file_page_reveal", { path }).catch(() => {}) },
        {
          label: t("file.copyPath"),
          icon: CopyIcon,
          onSelect: () =>
            void navigator.clipboard.writeText(path).then(
              () => toast.success(t("file.pathCopied")),
              (err) => toast.error(t("file.copyFailed"), { description: String(err) }),
            ),
        },
      ],
    })
  }

  const toggle = kind === "markdown" || kind === "html"
  const lineLabel = line ? (line.endLine ? t("file.lines", { n: `${line.line}–${line.endLine}` }) : t("file.line", { n: line.line })) : ""
  return (
    <div
      className="flex h-[calc(100svh-var(--app-header)-2rem)] min-h-0 flex-col"
      data-testid="file-page"
      data-file={path}
      data-kind={kind}
      data-mode={toggle ? mode : undefined}
      data-status={status}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyS") {
          e.preventDefault()
          void save()
        }
      }}
    >
      <div className="flex shrink-0 items-center gap-2 pb-2 text-sm">
        <span className="flex min-w-0 flex-1 items-baseline gap-2" title={path}>
          <span className="max-w-full shrink-0 truncate font-medium">{fileName(path)}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{[folderOf(path), lineLabel].filter(Boolean).join(" · ")}</span>
        </span>
        {status !== "saved" && (
          <span className={cn("shrink-0 text-xs", status === "error" || status === "conflict" ? "text-destructive" : "text-muted-foreground")} data-testid="file-status">
            {t(`file.status.${status}`)}
          </span>
        )}
        {toggle && !!loaded && "text" in loaded && (
          <div className="flex shrink-0 rounded-lg border p-0.5" role="group" aria-label={t("file.mode")}>
            <Button size="xs" variant={mode === "view" ? "secondary" : "ghost"} aria-pressed={mode === "view"} data-file-mode="view" onClick={() => setMode("view")}>
              <EyeIcon /> {t("file.view")}
            </Button>
            <Button size="xs" variant={mode === "source" ? "secondary" : "ghost"} aria-pressed={mode === "source"} data-file-mode="source" onClick={() => setMode("source")}>
              <CodeIcon /> {t("file.source")}
            </Button>
          </div>
        )}
        <Button size="icon-xs" variant="ghost" title={t("file.more")} aria-label={t("file.more")} aria-haspopup="menu" data-file-more onClick={menu}>
          <EllipsisIcon />
        </Button>
      </div>
      {status === "conflict" && (
        <div className="mb-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm" data-testid="file-conflict">
          <div className="min-w-0 flex-1">
            <strong>{t("file.conflict.title")}</strong> {t("file.conflict.body")}
          </div>
          <Button size="sm" variant="outline" data-file-action="take-disk" onClick={() => void takeDisk()}>
            {t("file.conflict.takeDisk")}
          </Button>
          <Button size="sm" data-file-action="keep-mine" onClick={() => void save(true)}>
            {t("file.conflict.keepMine")}
          </Button>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border">
        {!loaded ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <Spinner className="size-4" />
          </div>
        ) : "error" in loaded ? (
          <Problem path={path} error={loaded.error} />
        ) : "image" in loaded ? (
          <ImageZoom src={loaded.image} alt={fileName(path)} language={i18n.language} className="h-full" imgProps={{ "data-testid": "file-image" }} />
        ) : editing ? (
          <div ref={host} className="h-full [&_.cm-editor]:h-full" data-testid="file-editor" />
        ) : kind === "html" ? (
          <iframe title={fileName(path)} srcDoc={sandboxDocument(text)} sandbox="allow-scripts" className="h-full w-full bg-canvas" data-testid="file-html" />
        ) : (
          <Rendered path={path} text={text} focused={focused} />
        )}
      </div>
    </div>
  )
}

function Problem({ path, error }: { path: string; error: FileError }) {
  const { t } = useTranslation()
  const known = (["not_found", "too_large", "binary", "denied"] as const).find((c) => c === error.code)
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm" data-testid="file-problem" data-code={error.code}>
      <FileWarningIcon className="size-6 text-muted-foreground" />
      <p>{known ? t(`file.problem.${known}`) : error.message}</p>
      {(error.code === "binary" || error.code === "too_large") && (
        <Button size="sm" variant="outline" onClick={() => void invoke("file_page_open_external", { path }).catch((e) => toast.error(t("file.openFailed"), { description: asError(e).message }))}>
          <ExternalLinkIcon /> {t("file.openExternal")}
        </Button>
      )}
    </div>
  )
}

/** Markdown готовым текстом: ссылки на файлы рядом открываются на этой же странице, внешние в браузере; Ctrl+F: поиск. */
function Rendered({ path, text, focused }: { path: string; text: string; focused: boolean }) {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null)
  const { model, yaml, body } = useMemo(() => splitProperties(text), [text])
  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => (
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault()
            if (!href) return
            const local = localLink(href, path)
            if (local) openFile(local)
            else if (/^(https?|mailto):/i.test(href)) void openUrl(href)
          }}
        >
          {children}
        </a>
      ),
    }),
    [path],
  )
  return (
    <div className="h-full overflow-auto" data-testid="file-rendered">
      <div ref={root} className="prose prose-sm relative mx-auto max-w-3xl p-4 dark:prose-invert prose-code:before:content-none prose-code:after:content-none">
        {model && (
          <FileProperties
            model={model}
            yaml={yaml}
            title={t("file.properties")}
            link={(link, label) => (
              <button type="button" className="ml-props-link" title={link.url} onClick={() => void openUrl(link.url)}>
                {label}
              </button>
            )}
          />
        )}
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {body}
        </ReactMarkdown>
      </div>
      <RenderedFind root={root} content={text} focused={focused} />
    </div>
  )
}
