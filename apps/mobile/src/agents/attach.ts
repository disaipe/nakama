// Вложения сообщений телефона (docs/plans/agent-companion.md, «Вложения»): выбранные файлы до
// отправки (проверка числа и размера сразу при выборе), чтение байтов base64 для команды.
// Компоненты: attach-bar.tsx.
import { useEffect, useRef, useState } from "react"
import type { PluginContext } from "@nakama/plugin-api"
import { ATTACH_COUNT, ATTACH_LIMIT, attachmentProblem } from "@nakama/agent-chat/companion-model.ts"
import { t } from "../i18n"

/** Размер в КБ/МБ. */
export function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return t("agents.media.kb", { n: Math.max(1, Math.round(bytes / 1024)) })
  return t("agents.media.mb", { n: (bytes / 1024 / 1024).toFixed(1).replace(".", ",") })
}

/** Выбранный файл до отправки: миниатюра картинки адресом `blob:`. */
export interface PendingFile {
  id: string
  name: string
  mime: string
  size: number
  file: Blob
  preview?: string
}

/** Файл для команды: имя, тип и байты base64. */
export interface OutgoingFile {
  name: string
  mime: string
  data: string
}

/** Байты файла base64 (без префикса `data:`). */
export async function readBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let bin = ""
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** Выбранные файлы → вложения команды. */
export const readFiles = (files: readonly PendingFile[]): Promise<OutgoingFile[]> => Promise.all(files.map(async (f) => ({ name: f.name, mime: f.mime, data: await readBase64(f.file) })))

/**
 * Список вложений поля ввода: `add` принимает выбор пользователя, сверх числа или размера
 * показывает ошибку и такие файлы не берёт; `clear` после отправки.
 */
export function useAttachments(ctx: PluginContext) {
  const [files, setFiles] = useState<PendingFile[]>([])
  const urls = useRef(new Set<string>())
  useEffect(() => {
    const all = urls.current
    return () => all.forEach((u) => URL.revokeObjectURL(u))
  }, [])
  const drop = (list: readonly PendingFile[]) => {
    for (const f of list) {
      if (!f.preview) continue
      URL.revokeObjectURL(f.preview)
      urls.current.delete(f.preview)
    }
  }
  const add = (picked: readonly File[]) => {
    const fits: File[] = []
    for (const f of picked) {
      const problem = attachmentProblem([{ name: f.name, size: f.size }])
      if (problem?.kind === "large") ctx.ui.toast(t("agents.attach.tooLarge", { name: f.name, limit: sizeText(ATTACH_LIMIT) }), { kind: "error" })
      else fits.push(f)
    }
    if (files.length + fits.length > ATTACH_COUNT) {
      ctx.ui.toast(t("agents.attach.tooMany", { n: ATTACH_COUNT }), { kind: "error" })
      fits.splice(Math.max(0, ATTACH_COUNT - files.length))
    }
    if (!fits.length) return
    const added = fits.map((f): PendingFile => {
      const mime = f.type || "application/octet-stream"
      const item: PendingFile = { id: crypto.randomUUID(), name: f.name || "file", mime, size: f.size, file: f }
      if (mime.startsWith("image/")) {
        item.preview = URL.createObjectURL(f)
        urls.current.add(item.preview)
      }
      return item
    })
    setFiles((list) => [...list, ...added])
  }
  const remove = (id: string) =>
    setFiles((list) => {
      drop(list.filter((f) => f.id === id))
      return list.filter((f) => f.id !== id)
    })
  const clear = () =>
    setFiles((list) => {
      drop(list)
      return []
    })
  return { files, add, remove, clear }
}
