/** Вложения из буфера: имя файла, ссылка в документ. Чистые функции. */
import { fileKind } from "./paths.ts"

/** Путь `to` относительно папки документа `docPath` (оба от корня). */
export function relativePath(docPath: string, to: string): string {
  const from = docPath.split("/").slice(0, -1)
  const target = to.split("/")
  let i = 0
  while (i < from.length && i < target.length - 1 && from[i] === target[i]) i++
  return [...from.slice(i).map(() => ".."), ...target.slice(i)].join("/")
}

/** Путь для `(…)` ссылки markdown: пробелы и скобки кодируются (как пишет Obsidian), кириллица как есть. */
export const encodeLinkPath = (path: string) =>
  path.replace(/[%\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)

/** Текст подписи ссылки: квадратные скобки экранируются. */
const escapeLabel = (text: string) => text.replace(/([[\]\\])/g, "\\$1")

/** Ссылка markdown на вложение `filePath` из документа `docPath`: картинка: `![](…)`, остальное: `[имя](…)`. */
export function attachmentLink(docPath: string, filePath: string): string {
  const url = encodeLinkPath(relativePath(docPath, filePath))
  const name = filePath.split("/").pop() ?? filePath
  return fileKind(filePath) === "image" ? `![](${url})` : `[${escapeLabel(name)}](${url})`
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "application/pdf": "pdf",
}

/**
 * Имя для данных из буфера. Своё имя у файла есть: оно (`File.name`); у скриншота нет:
 * «pasted-20261120153012.png» (как в плагине hermes). Недопустимые символы заменяются.
 */
export function pastedName(name: string, type: string, now: Date): string {
  const clean = name.replace(/[/\\\0]/g, "_").trim()
  // WebKit называет данные картинки «image.png»: это не имя файла пользователя.
  if (clean && !/^image\.\w+$/i.test(clean)) return clean
  const p = (n: number) => String(n).padStart(2, "0")
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  const ext = EXT_BY_TYPE[type] ?? (clean.split(".").pop() || "bin")
  return `pasted-${stamp}.${ext}`
}

/** Свободное имя: `имя.ext`, `имя 1.ext`, … */
export function numberedName(name: string, n: number): string {
  if (n === 0) return name
  const dot = name.lastIndexOf(".")
  return dot > 0 ? `${name.slice(0, dot)} ${n}${name.slice(dot)}` : `${name} ${n}`
}

/** Есть ли в буфере файл из файлового менеджера: список адресов `file://`. */
export const hasFileUris = (uriList: string) =>
  uriList.split(/\r?\n/).some((l) => l.trim().startsWith("file://"))

/** Текст из буфера: только адреса `file://` по строке (так WebKitGTK отдаёт файлы из Dolphin). */
export const hasOnlyFileUris = (text: string) => {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return lines.length > 0 && lines.every((l) => l.startsWith("file://"))
}

/**
 * Что вставляют из буфера: файлы (`files`), файлы из файлового менеджера (`fileUris`: их список
 * читает ядро) или картинку без данных (`image`: так WebKitGTK вставляет снимок экрана, её прочитает
 * ядро). `null`: обычная вставка текста или HTML. Читать буфер можно только в обработчике, до `await`.
 */
export function readClip(data: DataTransfer): { files: File[]; fileUris: boolean; image: boolean; plain: string } | null {
  const files = [...data.items].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter((f): f is File => !!f)
  const uriList = data.types.includes("text/uri-list") ? data.getData("text/uri-list") : ""
  const plain = data.getData("text/plain")
  const types = [...data.types]
  // Файл из файлового менеджера. WebKitGTK сообщает тип text/uri-list, но адреса file:// не
  // отдаёт (getData: пустая строка), поэтому список файлов читает ядро (pasteFiles).
  // Ссылка из браузера тоже text/uri-list, но с адресом и HTML, её вставляем как раньше.
  const hiddenUris = types.includes("text/uri-list") && !uriList.trim() && !types.includes("text/html")
  const fileUris = hasFileUris(uriList) || hasOnlyFileUris(plain) || hiddenUris
  const image = files.length === 0 && !fileUris && !plain && !types.includes("text/html")
  return files.length === 0 && !fileUris && !image ? null : { files, fileUris, image, plain }
}

/** Ключи «документ → значение» (ширина текста) после переименования или удаления. */
export function movedKeys<T>(map: Record<string, T>, from: string, to: string | null): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(map)) {
    const rest = k === from ? "" : k.startsWith(`${from}/`) ? k.slice(from.length) : null
    if (rest === null) out[k] = v
    else if (to !== null) out[to + rest] = v
  }
  return out
}
