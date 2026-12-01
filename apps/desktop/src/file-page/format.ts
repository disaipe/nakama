/**
 * Страница «Файл»: чистые правила, вид файла по имени, байты, которые правка не трогает
 * (BOM, переводы строк), имя и папка для шапки.
 */

export type FileKind = "image" | "html" | "markdown" | "text"

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"])

const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

/** Как показывать файл; что не текст, выяснится при чтении (ядро ответит `binary`). */
export function fileKind(path: string): FileKind {
  const ext = extOf(path)
  if (IMAGE.has(ext)) return "image"
  if (ext === "html" || ext === "htm") return "html"
  if (ext === "md" || ext === "markdown") return "markdown"
  return "text"
}

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path
export const folderOf = (path: string) => path.slice(0, Math.max(1, path.lastIndexOf("/")))

/** Байты файла, которые правка сохраняет как были: BOM в начале и перевод строки. */
export interface TextFormat {
  bom: boolean
  /** `\r\n`, если он есть в файле: редактор делит строки только по нему: смешанные переводы не трогаются. */
  eol: "\r\n" | "\n"
}

/** Текст файла → текст для редактора (без BOM) и его формат. */
export function splitText(raw: string): { format: TextFormat; text: string } {
  const bom = raw.startsWith("\uFEFF")
  const text = bom ? raw.slice(1) : raw
  return { format: { bom, eol: text.includes("\r\n") ? "\r\n" : "\n" }, text }
}

/** Текст редактора (строки уже соединены `format.eol`) → байты файла. */
export function joinText(format: TextFormat, text: string): string {
  return (format.bom ? "\uFEFF" : "") + text
}

/**
 * Ссылка из Markdown-файла: `null`: внешняя (`http:`, `mailto:`) или якорь; иначе абсолютный путь
 * файла рядом (без `#якоря` и `?запроса`).
 */
export function localLink(href: string, from: string): string | null {
  if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null
  const clean = decodeURIComponent(href.replace(/[#?].*$/, ""))
  if (!clean) return null
  const parts = (clean.startsWith("/") ? clean : `${folderOf(from)}/${clean}`).split("/")
  const out: string[] = []
  for (const p of parts) {
    if (p === "" || p === ".") continue
    if (p === "..") out.pop()
    else out.push(p)
  }
  return `/${out.join("/")}`
}
