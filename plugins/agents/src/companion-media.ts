// Картинки ленты для телефона (docs/plans/agent-companion.md, «Картинки»): уменьшенная копия
// каждой картинки зеркальных сессий в `media/<id>.json`, оригинал по команде телефона в
// `media/<id>.orig.json`. id: первые 32 знака sha256 источника (`data:`-адрес или путь картинки).
import type { PluginContext } from "@nakama/plugin-api"
import type { Item } from "@nakama/agent-chat/chat-model.ts"
import type { AgentFiles } from "@nakama/agent-chat/files.ts"
import {
  MEDIA_PREFIX,
  ORIGINAL_LIMIT,
  ORIGINAL_TTL_MS,
  PREVIEW_EDGE,
  PROTOCOL,
  mediaPath,
  originalPath,
  type MediaFile,
  type MediaRef,
  type OriginalFile,
} from "@nakama/agent-chat/companion-model.ts"

type Entry = { id: string; src: string; session: string; error?: string }

const remote = (src: string) => /^https:\/\//.test(src)

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32)
}

function base64(bytes: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** `data:`-адрес → байты и тип. */
function decodeDataUrl(url: string): { mime: string; bytes: Uint8Array } {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(url)
  if (!m) throw new Error("not a data URL")
  const mime = m[1] || "application/octet-stream"
  if (!m[2]) return { mime, bytes: new TextEncoder().encode(decodeURIComponent(m[3])) }
  const bin = atob(m[3])
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return { mime, bytes }
}

const nameOf = (src: string, mime: string) => (src.startsWith("data:") ? `image.${mime.split("/")[1]?.split("+")[0] || "png"}` : src.split(/[\\/]/).pop() || "image")

/** Уменьшенная копия картинки: тип и байты копии (base64), её размер и размер оригинала. */
export interface Preview {
  mime: string
  data: string
  width: number
  height: number
  ow: number
  oh: number
}

/**
 * Кто делает копию: в окне canvas (`canvasPreview`), в `nakama-host` без окна ядро Rust
 * (метод моста `media_preview`, apps/host/src/preview.rs).
 */
export type PreviewMaker = (bytes: Uint8Array, mime: string) => Promise<Preview>

/** Уменьшенная копия canvas: длинная сторона до `PREVIEW_EDGE`, WebP (нет кодировщика: JPEG на белом). */
export async function canvasPreview(bytes: Uint8Array, mime: string): Promise<Preview> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }))
  const ow = bitmap.width,
    oh = bitmap.height
  const k = Math.min(1, PREVIEW_EDGE / Math.max(ow, oh))
  const width = Math.max(1, Math.round(ow * k)),
    height = Math.max(1, Math.round(oh * k))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const g = canvas.getContext("2d")!
  let blob = await new Promise<Blob | null>((res) => {
    g.drawImage(bitmap, 0, 0, width, height)
    canvas.toBlob(res, "image/webp", 0.82)
  })
  if (!blob || blob.type !== "image/webp") {
    // theme-colors: data (фон JPEG-копии прозрачной картинки, как у копии хоста в Rust)
    g.fillStyle = "#fff"
    g.fillRect(0, 0, width, height)
    g.drawImage(bitmap, 0, 0, width, height)
    blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85))
  }
  bitmap.close()
  if (!blob) throw new Error("encoder failed")
  return { mime: blob.type, data: base64(new Uint8Array(await blob.arrayBuffer())), width, height, ow, oh }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200)

export class CompanionMedia {
  /** Источник → запись (id, ошибка). */
  private bySrc = new Map<string, Entry>()
  private byId = new Map<string, Entry>()
  /** id, у которых копия есть в канале (прочитано из списка или записано). */
  private present = new Set<string>()
  private listed = false
  /** Когда записан оригинал (уборка по сроку без чтения файлов). */
  private origAt = new Map<string, number>()

  private ctx: PluginContext
  private filesOf: (session: string) => AgentFiles
  /** Папка хоста в канале (`hosts/<id>/`): пути `media/…` от неё. */
  private base: () => string
  /** Копии картинок: canvas окна или ядро хоста. */
  private makePreview: PreviewMaker

  // Поля без сокращённой записи в параметрах: модуль грузят модульные тесты Node (только снятие типов).
  constructor(ctx: PluginContext, filesOf: (session: string) => AgentFiles, base: () => string, makePreview: PreviewMaker = canvasPreview) {
    this.ctx = ctx
    this.filesOf = filesOf
    this.base = base
    this.makePreview = makePreview
  }

  /** Канал переподключён или выключен: что в нём лежит, прочитать заново. */
  reset() {
    this.present.clear()
    this.origAt.clear()
    this.listed = false
  }

  /**
   * Копии всех картинок ленты сессии `session` (новые создаются, готовые пропускаются). Ответ:
   * появилась хотя бы одна новая копия (живой канал мог уже уйти без неё).
   */
  async ensure(session: string, items: readonly Item[]): Promise<boolean> {
    let added = false
    if (!this.listed) {
      const base = this.base()
      for (const p of await this.ctx.companion.list(base + "media")) {
        const m = /^media\/([0-9a-f]{32})\.json$/.exec(p.slice(base.length))
        if (m) this.present.add(m[1])
      }
      this.listed = true
    }
    for (const it of items) {
      if (!("images" in it) || !it.images?.length) continue
      for (const src of it.images) {
        if (remote(src) || this.bySrc.has(src)) continue
        const id = await sha(src)
        const e: Entry = { id, src, session }
        this.bySrc.set(src, e)
        this.byId.set(id, e)
        if (this.present.has(id)) continue
        try {
          await this.writePreview(e)
          this.present.add(id)
          added = true
        } catch (err) {
          e.error = errText(err)
          this.ctx.log.warn("phone media:", e.error)
        }
      }
    }
    return added
  }

  /** Ссылка для зеркала (`trimItem`). */
  ref: MediaRef = (src) => {
    const e = this.bySrc.get(src)
    if (!e) return undefined
    if (e.error) return { error: e.error }
    return this.present.has(e.id) ? `${MEDIA_PREFIX}${e.id}` : undefined
  }

  private async read(e: Entry): Promise<{ mime: string; bytes: Uint8Array }> {
    const url = e.src.startsWith("data:") ? e.src : await this.filesOf(e.session).readImage(e.src)
    return decodeDataUrl(url)
  }

  private async writePreview(e: Entry) {
    const { mime, bytes } = await this.read(e)
    const p = await this.makePreview(bytes, mime)
    const file: MediaFile = {
      protocol: PROTOCOL,
      id: e.id,
      name: nameOf(e.src, mime),
      mime: p.mime,
      width: p.width,
      height: p.height,
      data: p.data,
      original: { mime, width: p.ow, height: p.oh, size: bytes.length },
    }
    await this.ctx.companion.write(this.base() + mediaPath(e.id), file)
  }

  /** Оригинал по команде телефона: `null` (записан) или причина отказа. */
  async original(id: string): Promise<"media" | "large" | null> {
    const e = this.byId.get(id)
    if (!e || e.error) return "media"
    const { mime, bytes } = await this.read(e)
    if (bytes.length > ORIGINAL_LIMIT) return "large"
    const file: OriginalFile = { protocol: PROTOCOL, id, name: nameOf(e.src, mime), mime, size: bytes.length, data: base64(bytes), at: Date.now() }
    await this.ctx.companion.write(this.base() + originalPath(id), file)
    this.origAt.set(id, file.at)
    return null
  }

  /**
   * Уборка: копии картинок, которых нет в зеркальных лентах (`used`: id из `ref`), и оригиналы
   * старше `ORIGINAL_TTL_MS` или без копии.
   */
  async collect(used: ReadonlySet<string>): Promise<void> {
    const now = Date.now()
    const base = this.base()
    for (const p of await this.ctx.companion.list(base + "media")) {
      const m = /^media\/([0-9a-f]{32})(\.orig)?\.json$/.exec(p.slice(base.length))
      if (!m) continue
      const [, id, orig] = m
      let keep = used.has(id)
      if (keep && orig) {
        // Оригинал, записанный до перезапуска: время из файла, один раз.
        if (!this.origAt.has(id)) this.origAt.set(id, (await this.ctx.companion.read<OriginalFile>(p).catch(() => null))?.at ?? 0)
        keep = now - (this.origAt.get(id) ?? 0) < ORIGINAL_TTL_MS
      }
      if (keep) continue
      await this.ctx.companion.remove(p)
      if (orig) this.origAt.delete(id)
      else this.present.delete(id)
    }
  }
}

/** id копий в зеркальной ленте (`nakama-media:<id>` в `images`). */
export function usedMedia(items: readonly Item[], ref: MediaRef, into: Set<string>) {
  for (const it of items) {
    if (!("images" in it) || !it.images) continue
    for (const src of it.images) {
      const r = ref(src)
      if (typeof r === "string" && r.startsWith(MEDIA_PREFIX)) into.add(r.slice(MEDIA_PREFIX.length))
    }
  }
}
