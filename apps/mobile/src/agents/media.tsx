// Картинки ленты на телефоне (макет phone-media-composer-v1): миниатюра уменьшенной копии,
// просмотр на весь экран со щипком, оригинал по запросу у ПК и «Сохранить» в «Загрузки».
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react"
import { invoke } from "@tauri-apps/api/core"
import { Download, ImageOff, LoaderCircle, X } from "lucide-react"
import type { PluginContext } from "@nakama/plugin-api"
import { MEDIA_PREFIX, ORIGINAL_LIMIT, settled, type MediaFile, type OriginalFile } from "@nakama/agent-chat/companion-model.ts"
import { errText } from "../api"
import { t } from "../i18n"
import { useBackLayer } from "../ui"
import { sizeText } from "./attach"
import { stateText } from "./command-text"
import type { PhoneLink } from "./link"

const dataUrl = (mime: string, data: string) => `data:${mime};base64,${data}`

/** Копия картинки из канала; пока не дошла, перечитывать по событиям синхронизации. */
function useMedia(link: PhoneLink, session: string, id: string | null): MediaFile | null | undefined {
  const [file, setFile] = useState<MediaFile | null | undefined>(undefined)
  // Перечитывать при каждом изменении состояния связи (новые файлы канала).
  const rev = useSyncExternalStore(link.subscribe, () => link.get().index)
  useEffect(() => {
    if (!id || file) return
    let alive = true
    void link.media(session, id).then((f) => alive && setFile(f))
    return () => {
      alive = false
    }
  }, [link, session, id, file, rev])
  return file
}

/** Картинки элемента ленты и заглушки для того, что не дошло. */
export function MediaImages({ ctx, link, session, online, images, failed, omitted }: { ctx: PluginContext; link: PhoneLink; session: string; online: boolean; images?: string[]; failed?: string[]; omitted?: number }) {
  if (!images?.length && !failed?.length && !omitted) return null
  return (
    <div className="flex flex-wrap gap-2" data-phone-media>
      {images?.map((src) => (src.startsWith(MEDIA_PREFIX) ? <Thumb key={src} ctx={ctx} link={link} session={session} online={online} id={src.slice(MEDIA_PREFIX.length)} /> : <RemoteThumb key={src} src={src} />))}
      {failed?.map((reason, i) => <Missing key={`f${i}`} text={t("agents.media.failed", { reason })} />)}
      {!!omitted && <Missing text={t("agents.media.omitted", { n: omitted })} />}
    </div>
  )
}

function Missing({ text }: { text: string }) {
  return (
    <div className="flex max-w-[16rem] items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground" data-phone-media-missing>
      <ImageOff className="size-4 shrink-0" />
      <span className="min-w-0">{text}</span>
    </div>
  )
}

function RemoteThumb({ src }: { src: string }) {
  return <img src={src} alt="" className="max-h-48 max-w-full rounded-lg border object-contain" />
}

function Thumb({ ctx, link, session, online, id }: { ctx: PluginContext; link: PhoneLink; session: string; online: boolean; id: string }) {
  const file = useMedia(link, session, id)
  const [open, setOpen] = useState(false)
  if (!file)
    return (
      <div className="grid h-24 w-36 place-items-center rounded-lg border bg-muted/40" data-phone-thumb={id} data-state="loading">
        <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
      </div>
    )
  return (
    <>
      <button type="button" className="relative overflow-hidden rounded-lg border" data-phone-thumb={id} data-state="ready" onClick={() => setOpen(true)}>
        <img src={dataUrl(file.mime, file.data)} alt={file.name} className="max-h-48 max-w-[16rem] object-contain" />
        <span className="absolute right-1 bottom-1 rounded bg-black/55 px-1 text-[10px] text-white">
          {file.original.width}×{file.original.height}
        </span>
      </button>
      {open && <Viewer ctx={ctx} link={link} session={session} online={online} file={file} onClose={() => setOpen(false)} />}
    </>
  )
}

/** Просмотр на весь экран: щипок и перетаскивание, двойное касание: вписать или вдвое. */
function Viewer({ ctx, link, session, online, file, onClose }: { ctx: PluginContext; link: PhoneLink; session: string; online: boolean; file: MediaFile; onClose: () => void }) {
  useBackLayer(onClose)
  const [orig, setOrig] = useState<OriginalFile | null>(null)
  const [cmdId, setCmdId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const sent = useSyncExternalStore(link.subscribe, () => link.get().sent)
  const cmd = cmdId ? sent.find((c) => c.id === cmdId) : undefined

  // Оригинал уже в канале (запрашивали раньше): сразу.
  useEffect(() => {
    let alive = true
    void link.original(session, file.id).then((f) => alive && f && setOrig(f))
    return () => {
      alive = false
    }
  }, [link, session, file.id])

  // ПК выполнил команду: файл приходит той же синхронизацией, иногда чуть позже итога.
  useEffect(() => {
    if (orig || cmd?.state !== "done") return
    let alive = true
    let n = 0
    const tick = async () => {
      const f = await link.original(session, file.id)
      if (!alive) return
      if (f) setOrig(f)
      else if (++n < 30) setTimeout(() => void tick(), 1000)
    }
    void tick()
    return () => {
      alive = false
    }
  }, [link, session, file.id, cmd?.state, orig])

  const request = async () => {
    try {
      const c = await link.send({ kind: "media", session, media: file.id })
      setCmdId(c.id)
    } catch (e) {
      ctx.ui.toast(errText(e), { kind: "error" })
    }
  }

  const save = async () => {
    if (!orig) return
    setSaving(true)
    try {
      const r = await invoke<{ path: string }>("media_save", { file: { name: orig.name, mime: orig.mime, data: orig.data } })
      ctx.ui.toast(t("agents.media.saved", { path: r.path }))
    } catch (e) {
      ctx.ui.toast(t("agents.media.saveFailed", { error: errText(e) }), { kind: "error" })
    } finally {
      setSaving(false)
    }
  }

  const loading = !!cmd && !settled(cmd.state)
  const failed = !!cmd && settled(cmd.state) && cmd.state !== "done"
  const big = file.original.size > ORIGINAL_LIMIT
  const src = orig ? dataUrl(orig.mime, orig.data) : dataUrl(file.mime, file.data)
  return (
    <div className="safe-top safe-bottom-overlay fixed inset-0 z-50 flex flex-col bg-black text-white" data-testid="phone-viewer" data-original={orig ? "yes" : "no"}>
      <div className="flex h-14 shrink-0 items-center gap-2 px-2">
        <button className="grid size-10 place-items-center rounded-md" aria-label={t("agents.media.close")} data-testid="phone-viewer-close" onClick={onClose}>
          <X className="size-5" />
        </button>
        <span className="min-w-0 flex-1 truncate text-sm">{file.name}</span>
      </div>
      <Zoom src={src} alt={file.name} />
      <div className="flex shrink-0 items-center gap-2 border-t border-white/20 px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 text-white/70" data-testid="phone-viewer-info">
          {orig
            ? t("agents.media.original", { w: file.original.width, h: file.original.height, size: sizeText(orig.size) })
            : t("agents.media.copy", { w: file.width, h: file.height, size: sizeText(Math.round((file.data.length * 3) / 4)) })}
          {failed && cmd && <span className="block text-red-300">{stateText(cmd)}</span>}
        </span>
        {orig ? (
          <button className="inline-flex items-center gap-1.5 rounded-md border border-white/40 px-3 py-1.5" disabled={saving} data-testid="phone-viewer-save" onClick={() => void save()}>
            {saving ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
            {t("agents.media.save")}
          </button>
        ) : (
          <button className="inline-flex items-center gap-1.5 rounded-md border border-white/40 px-3 py-1.5 disabled:opacity-50" disabled={!online || loading || big} data-testid="phone-viewer-original" onClick={() => void request()}>
            {loading && <LoaderCircle className="size-4 animate-spin" />}
            {big ? t("agents.media.tooBig", { size: sizeText(file.original.size) }) : !online ? t("agents.media.pcOffline") : loading ? t("agents.media.loading") : t("agents.media.getOriginal", { size: sizeText(file.original.size) })}
          </button>
        )}
      </div>
    </div>
  )
}

/** Картинка со щипком (два пальца), сдвигом (один палец при увеличении) и двойным касанием. */
function Zoom({ src, alt }: { src: string; alt: string }) {
  const [view, setView] = useState({ k: 1, x: 0, y: 0 })
  const pts = useRef(new Map<number, { x: number; y: number }>())
  const start = useRef<{ dist: number; k: number; x: number; y: number; cx: number; cy: number } | null>(null)
  const lastTap = useRef(0)
  const dist = () => {
    const [a, b] = [...pts.current.values()]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }
  const down = (e: ReactPointerEvent) => {
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pts.current.size === 2) start.current = { dist: dist(), k: view.k, x: view.x, y: view.y, cx: 0, cy: 0 }
    else if (pts.current.size === 1) {
      const now = Date.now()
      if (now - lastTap.current < 300) setView((v) => (v.k > 1 ? { k: 1, x: 0, y: 0 } : { k: 2, x: 0, y: 0 }))
      lastTap.current = now
      start.current = { dist: 0, k: view.k, x: view.x, y: view.y, cx: e.clientX, cy: e.clientY }
    }
  }
  const move = (e: ReactPointerEvent) => {
    if (!pts.current.has(e.pointerId) || !start.current) return
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const s = start.current
    if (pts.current.size === 2 && s.dist > 0) {
      const k = Math.min(8, Math.max(1, (s.k * dist()) / s.dist))
      setView((v) => (k === 1 ? { k, x: 0, y: 0 } : { ...v, k }))
    } else if (pts.current.size === 1 && view.k > 1) {
      setView((v) => ({ ...v, x: s.x + e.clientX - s.cx, y: s.y + e.clientY - s.cy }))
    }
  }
  const up = (e: ReactPointerEvent) => {
    pts.current.delete(e.pointerId)
    const [p] = [...pts.current.values()]
    start.current = p ? { dist: 0, k: view.k, x: view.x, y: view.y, cx: p.x, cy: p.y } : null
  }
  return (
    <div className="relative min-h-0 flex-1 touch-none overflow-hidden" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <img
        src={src}
        alt={alt}
        draggable={false}
        className="absolute inset-0 m-auto max-h-full max-w-full object-contain select-none"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
        data-testid="phone-viewer-img"
      />
    </div>
  )
}
