/**
 * Файлы агента `MEDIA:<путь>` в ответе (как Hermes desktop, `apps/desktop/src/lib/chat-messages/parts.ts`):
 * директива доставки файла строкой или внутри текста. В Markdown она становится ссылкой
 * `#media:<путь>`, которую рисует `MediaChip` (картинка: сама картинка, HTML: карточка с превью рядом с чатом, остальное:
 * карточка файла). Внутри кода (``` и `…`) директива остаётся текстом: так агент её описывает.
 */

/** Расширения доставки как `MEDIA_DELIVERY_EXTS` Hermes (`gateway/platforms/base.py`). */
const EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg", "mp4", "mov", "avi", "mkv", "webm", "3gp", "mp3", "m2a", "wav", "ogg", "opus",
  "m4a", "flac", "pdf", "docx", "doc", "odt", "rtf", "txt", "md", "epub", "xlsx", "xls", "ods", "csv", "tsv", "json", "xml", "yaml", "yml",
  "kmz", "kml", "geojson", "gpx", "pptx", "ppt", "odp", "key", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "apk", "ipa", "html", "htm",
]
const ALT = [...EXTS].sort((a, b) => b.length - a.length).join("|")
// Путь без кавычек: от `/`, `~/` или `X:\`, пробелы внутри можно, конец на известном расширении.
const ANCHORED = `(?:~/|/|[A-Za-z]:[/\\\\])\\S+?(?:[^\\S\\n]+\\S+?)*?\\.(?:${ALT})(?=[\\s\`"'*_,;:)\\]}]|MEDIA:|$)`
const BARE = '[^\\s`"]+'
const TAG = new RegExp(`MEDIA:\\s*(\`[^\`\\n]+\`|"[^"\\n]+"|'[^'\\n]+'|${ANCHORED}|${BARE})`, "g")
const PUNCT = ".,;:!?"

const plausible = (v: string) => v.includes("/") || v.includes("\\") || /\.[^.]/.test(v)

/** Значение директивы → путь и знаки препинания предложения после него (`MEDIA:/a.pdf.`). */
function splitValue(raw: string): { path: string; tail: string } | null {
  const q = raw[0]
  if (q && raw.length > 1 && q === raw.at(-1) && ["'", '"', "`"].includes(q)) {
    const path = raw.slice(1, -1).trim()
    return plausible(path) ? { path, tail: "" } : null
  }
  let end = raw.length
  while (end > 0 && PUNCT.includes(raw[end - 1]!) && plausible(raw.slice(0, end - 1))) end -= 1
  const path = raw.slice(0, end)
  return plausible(path) ? { path, tail: raw.slice(end) } : null
}

export const MEDIA_HREF = "#media:"

export const mediaName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path

export type MediaKind = "image" | "html" | "file"

export function mediaKind(path: string): MediaKind {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? ""
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "image"
  if (ext === "html" || ext === "htm") return "html"
  return "file"
}

/** Папка файла (для «Открыть каталог»). */
export const mediaFolder = (path: string) => path.replace(/[\\/][^\\/]*$/, "") || "/"

/** Пункт меню карточки файла агента. */
export type MediaAction = "view" | "openExternal" | "openFolder" | "copyPath"

/**
 * Что умеет карточка файла агента. `view`: показать рядом с чатом (markdown, текст, код, HTML,
 * картинка); `external`: двоичный файл (pdf, docx, архив), его открывает программа по умолчанию.
 * «Открыть программой» и «Открыть папку» есть только у этого компьютера (`local`): у удалённого
 * подключения файла здесь нет.
 */
export function mediaActions(external: boolean, local: boolean): { click: MediaAction | null; menu: MediaAction[] } {
  const menu: MediaAction[] = [
    ...(external ? [] : (["view"] as const)),
    ...(local ? (["openExternal", "openFolder"] as const) : []),
    "copyPath",
  ]
  // Двоичный файл у удалённого подключения открыть нечем: щелчок показывает меню.
  return { click: external ? (local ? "openExternal" : null) : "view", menu }
}

/** Пути директив `MEDIA:` в тексте (вне кода), по порядку. */
export function mediaPaths(text: string): string[] {
  const out: string[] = []
  outsideCode(text, (chunk) => {
    for (const m of chunk.matchAll(TAG)) {
      const v = splitValue(m[1]!)
      if (v) out.push(v.path)
    }
    return chunk
  })
  return out
}

/** Директивы `MEDIA:` вне кода → ссылки Markdown `[имя](#media:<путь>)`. */
export function renderMediaTags(text: string): string {
  if (!text.includes("MEDIA:")) return text
  return outsideCode(text, (chunk) =>
    chunk.replace(TAG, (match, raw: string) => {
      const v = splitValue(raw)
      if (!v) return match
      const label = mediaName(v.path).replace(/[[\]\\]/g, "\\$&")
      return `[${label}](${MEDIA_HREF}${encodeURIComponent(v.path)})${v.tail}`
    }),
  )
}

/** Путь из ссылки `#media:…` (иначе `null`). */
export function mediaFromHref(href: string | undefined): string | null {
  if (!href?.startsWith(MEDIA_HREF)) return null
  try {
    return decodeURIComponent(href.slice(MEDIA_HREF.length))
  } catch {
    return null
  }
}

/**
 * Строка: одна директива (`MEDIA:/путь`, можно пунктом списка): её путь, иначе `null`.
 * Такие строки ответ рисует карточкой отдельно от текста (картинка, превью, файл).
 */
export function lineMedia(line: string): string | null {
  const t = line.trim().replace(/^[-*]\s+/, "")
  if (!t.startsWith("MEDIA:")) return null
  const paths = mediaPaths(t)
  return paths.length === 1 && /^\[[^\n]*\]\(#media:[^)\s]*\)$/.test(renderMediaTags(t)) ? paths[0]! : null
}

/** Применить `fn` к кускам текста вне блоков ``` и вне `кода в строке`. */
function outsideCode(text: string, fn: (chunk: string) => string): string {
  const parts = text.split(/(^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*(?:```|~~~)[ \t]*$|(?![\s\S])))/m)
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part
      return part
        .split(/(`[^`\n]*`)/)
        .map((s, j) => (j % 2 === 1 ? s : fn(s)))
        .join("")
    })
    .join("")
}
