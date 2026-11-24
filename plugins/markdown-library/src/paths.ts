/** Пути внутри библиотеки: относительные, разделитель `/`. */

/** Путь `target` относительно файла `from` → путь от корня или `null`, если выходит за корень. */
export function resolveRelative(from: string, target: string): string | null {
  const parts = from.split("/").slice(0, -1)
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(seg)
  }
  return parts.length ? parts.join("/") : null
}

/** Ссылка во внешний мир (http:, mailto: и т. п.), а не на файл библиотеки. */
export const isExternal = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url)

/** Адрес без #якоря и ?query, с декодированными %20 и т. п. */
export function stripUrl(url: string): string {
  const clean = url.split("#")[0].split("?")[0]
  try {
    return decodeURI(clean)
  } catch {
    return clean
  }
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
}

export const IMAGE_EXTENSIONS = Object.keys(IMAGE_TYPES)

/** Расширение файла в нижнем регистре без точки; `""` — нет. */
export const extOf = (path: string) => {
  const name = path.split("/").pop() ?? path
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

export type FileKind = "note" | "image" | "pdf" | "other"

/** Что за файл: заметка открывается в редакторе, картинка и PDF — в просмотре, остальное — программой системы. */
export function fileKind(path: string): FileKind {
  const ext = extOf(path)
  if (ext === "md" || ext === "markdown") return "note"
  if (IMAGE_TYPES[ext]) return "image"
  return ext === "pdf" ? "pdf" : "other"
}

/**
 * Новое имя файла из введённого: расширение сохраняется, если пользователь не ввёл его сам
 * (для заметок `.md` и `.markdown` равноценны). Пустой ввод — пустая строка.
 */
export function renamedFileName(oldName: string, typed: string): string {
  const dot = oldName.lastIndexOf(".")
  const ext = dot > 0 ? oldName.slice(dot) : ""
  if (!typed || !ext) return typed
  const md = /\.(md|markdown)$/i
  const has = md.test(ext) ? md.test(typed) : typed.toLowerCase().endsWith(ext.toLowerCase())
  return has ? typed : `${typed}${ext}`
}

/** Файлы, которые библиотека показывает без настройки «Показывать все файлы» (как Obsidian). */
export const SUPPORTED_EXTENSIONS = ["md", "markdown", ...IMAGE_EXTENSIONS, "pdf"]

export const imageType = (path: string) => IMAGE_TYPES[path.split(".").pop()?.toLowerCase() ?? ""]
