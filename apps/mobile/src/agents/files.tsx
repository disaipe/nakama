// Файлы из ответов на телефоне (макет phone-files-v1): пути в ответе агента ссылками, лист
// «Открыть файл» / «Копировать путь», просмотр текста с ПК (код с номерами строк и подсветкой строки
// из ссылки, markdown разметкой или текстом), «Обновить» берёт свежую версию.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Copy, FileText, LoaderCircle, RefreshCw, X } from "lucide-react"
import type { PluginContext } from "@nakama/plugin-api"
import { Markdown } from "@nakama/agent-chat/markdown.tsx"
import { resolveSessionPath, type PathRef } from "@nakama/agent-chat/path-links.ts"
import { fileId, inside, settled, type FileSnapshot } from "@nakama/agent-chat/companion-model.ts"
import { errText } from "../api"
import { t } from "../i18n"
import { Sheet, SheetItem } from "../sheet"
import { useBackLayer } from "../ui"
import { stateText } from "./command-text"
import { hostKey, type PhoneLink } from "./link"

const copy = (ctx: PluginContext, text: string) =>
  void navigator.clipboard.writeText(text).then(
    () => ctx.ui.toast(t("agents.file.copied")),
    (e: unknown) => ctx.ui.toast(errText(e), { kind: "error" }),
  )

/** Лист «Открыть файл» / «Копировать путь» и просмотр файла (состояние держит `usePathLinks`). */
export function PathLayer({
  ctx,
  link,
  session,
  cwd,
  online,
  picked,
  viewing,
  setPicked,
  setViewing,
}: {
  ctx: PluginContext
  link: PhoneLink
  session: string
  cwd: string | null
  online: boolean
  picked: PathRef | null
  viewing: PathRef | null
  setPicked: (ref: PathRef | null) => void
  setViewing: (ref: PathRef | null) => void
}) {
  // Вне папки сессии ПК файл не отдаст: только «Копировать путь».
  const full = picked ? resolveSessionPath(picked.path, cwd) : null
  const openable = !!full && !!cwd && inside(full, cwd)
  return (
    <>
      {picked && (
        <Sheet title={picked.line ? `${picked.path}:${picked.line}` : picked.path} onClose={() => setPicked(null)} testid="phone-path-sheet">
          {openable && <SheetItem
            icon={<FileText className="size-5" />}
            label={online ? t("agents.file.open") : `${t("agents.file.open")} · ${t("agents.media.pcOffline")}`}
            testid="open-file"
            onClick={() => {
              setViewing(picked)
              setPicked(null)
            }}
          />}
          <SheetItem
            icon={<Copy className="size-5" />}
            label={t("agents.file.copyPath")}
            testid="copy-path"
            onClick={() => {
              copy(ctx, full ?? picked.path)
              setPicked(null)
            }}
          />
        </Sheet>
      )}
      {viewing && <FileViewer ctx={ctx} link={link} session={session} pathRef={viewing} online={online} onClose={() => setViewing(null)} />}
    </>
  )
}

const LINE_PX = 18

function FileViewer({ ctx, link, session, pathRef, online, onClose }: { ctx: PluginContext; link: PhoneLink; session: string; pathRef: PathRef; online: boolean; onClose: () => void }) {
  useBackLayer(onClose)
  const [id, setId] = useState<string | null>(null)
  const [snap, setSnap] = useState<FileSnapshot | null>(null)
  const [cmdId, setCmdId] = useState<string | null>(null)
  /** Версия, которую «Обновить» заменяет (`at`), чтобы не принять её за свежую. */
  const [stale, setStale] = useState<number | null>(null)
  const [raw, setRaw] = useState(false)
  const sent = useSyncExternalStore(link.subscribe, () => link.get().sent)
  const cmd = cmdId ? sent.find((c) => c.id === cmdId) : undefined
  const failed = !!cmd && settled(cmd.state) && cmd.state !== "done"
  const loading = !!cmd && !failed && (!snap || snap.at === stale)

  const request = async (replace: number | null) => {
    setStale(replace)
    try {
      const c = await link.send({ kind: "file", session, path: pathRef.path })
      setCmdId(c.id)
    } catch (e) {
      ctx.ui.toast(errText(e), { kind: "error" })
    }
  }

  // Уже в канале (открывали раньше): сразу; нет: попросить ПК.
  useEffect(() => {
    let alive = true
    // id файла считает хост от своего ключа сессии (без хоста телефона).
    void fileId(hostKey(session), pathRef.path).then(async (fid) => {
      if (!alive) return
      setId(fid)
      const have = await link.file(session, fid)
      if (!alive) return
      if (have) setSnap(have)
      else if (online) {
        setStale(null)
        void link.send({ kind: "file", session, path: pathRef.path }).then(
          (c) => alive && setCmdId(c.id),
          (e: unknown) => ctx.ui.toast(errText(e), { kind: "error" }),
        )
      }
    })
    return () => {
      alive = false
    }
    // Один раз на открытие.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ПК выполнил: файл приходит той же синхронизацией, иногда чуть позже итога.
  useEffect(() => {
    if (!id || cmd?.state !== "done") return
    let alive = true
    let n = 0
    const tick = async () => {
      const f = await link.file(session, id)
      if (!alive) return
      if (f && f.at !== stale) setSnap(f)
      else if (++n < 30) setTimeout(() => void tick(), 1000)
    }
    void tick()
    return () => {
      alive = false
    }
  }, [link, session, id, cmd?.state, stale])

  const name = pathRef.path.split("/").pop() || pathRef.path
  const md = /\.(md|markdown)$/i.test(name)
  return (
    <div className="safe-top safe-bottom-overlay fixed inset-0 z-50 flex flex-col bg-background text-foreground" data-testid="phone-file" data-state={snap ? "ready" : failed ? "failed" : "loading"}>
      <div className="flex h-14 shrink-0 items-center gap-1 border-b px-2">
        <button className="grid size-10 place-items-center rounded-md active:bg-accent" aria-label={t("agents.media.close")} data-testid="phone-file-close" onClick={onClose}>
          <X className="size-5" />
        </button>
        <span className="min-w-0 flex-1 truncate text-base font-semibold">{name}</span>
        {md && snap && (
          <button className="rounded-md border px-2 py-1 text-xs" data-testid="phone-file-raw" onClick={() => setRaw((v) => !v)}>
            {raw ? t("agents.file.markup") : t("agents.file.text")}
          </button>
        )}
        {snap && (
          <button className="grid size-10 place-items-center rounded-md active:bg-accent" aria-label={t("agents.file.copy")} data-testid="phone-file-copy" onClick={() => copy(ctx, snap.text)}>
            <Copy className="size-4" />
          </button>
        )}
      </div>
      {snap && (
        <div className="shrink-0 truncate border-b px-3 py-1 text-xs text-muted-foreground" data-testid="phone-file-path">
          {snap.full} · {sizeLabel(snap.size)}
        </div>
      )}
      {snap ? (
        md && !raw ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            <div className="prose prose-sm max-w-none dark:prose-invert">
              <Markdown ctx={ctx} text={snap.text} file />
            </div>
          </div>
        ) : (
          <CodeView text={snap.text} line={pathRef.line} />
        )
      ) : (
        <div className="grid min-h-0 flex-1 place-items-center p-6 text-center text-sm text-muted-foreground">
          {failed && cmd ? (
            <span className="text-destructive" data-testid="phone-file-error">
              {stateText(cmd)}
            </span>
          ) : !online && !cmd ? (
            t("agents.media.pcOffline")
          ) : (
            <LoaderCircle className="size-5 animate-spin" />
          )}
        </div>
      )}
      <div className="flex shrink-0 items-center gap-2 border-t px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 text-muted-foreground" data-testid="phone-file-info">
          {snap ? t("agents.file.snapshot", { time: new Date(snap.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }) : ""}
          {snap && pathRef.line ? ` · ${t("agents.file.line", { n: pathRef.line })}` : ""}
          {snap && failed && cmd && <span className="block text-destructive">{stateText(cmd)}</span>}
        </span>
        {snap && (
          <button className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 disabled:opacity-50" disabled={!online || loading} data-testid="phone-file-refresh" onClick={() => void request(snap.at)}>
            {loading ? <LoaderCircle className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {t("agents.file.refresh")}
          </button>
        )}
      </div>
    </div>
  )
}

function sizeLabel(bytes: number): string {
  return bytes < 1024 * 1024 ? t("agents.media.kb", { n: Math.max(1, Math.round(bytes / 1024)) }) : t("agents.media.mb", { n: (bytes / 1024 / 1024).toFixed(1).replace(".", ",") })
}

/** Код: номера строк и текст двумя блоками (быстро и для тысяч строк), подсветка строки из ссылки. */
function CodeView({ text, line }: { text: string; line?: number }) {
  const box = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => text.split(/\r?\n/), [text])
  const numbers = useMemo(() => lines.map((_, i) => i + 1).join("\n"), [lines])
  useEffect(() => {
    if (line && box.current) box.current.scrollTop = Math.max(0, (line - 4) * LINE_PX)
  }, [line, text])
  return (
    <div ref={box} className="min-h-0 flex-1 overflow-auto font-mono text-xs" data-testid="phone-file-code" style={{ lineHeight: `${LINE_PX}px` }}>
      <div className="relative flex min-w-max py-2">
        {line && line <= lines.length && <div className="pointer-events-none absolute inset-x-0 bg-primary/15" style={{ top: 8 + (line - 1) * LINE_PX, height: LINE_PX }} data-testid="phone-file-mark" />}
        <pre className="sticky left-0 shrink-0 bg-background pr-3 pl-2 text-right text-muted-foreground select-none">{numbers}</pre>
        <pre className="pr-4">{text}</pre>
      </div>
    </div>
  )
}
