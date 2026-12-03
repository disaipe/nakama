/**
 * Пути к файлам в тексте ответа агента: `` `.scratch/x/task.md` ``, `` `src/a.ts:43` ``,
 * `[план](docs/plan.md)`. Распознаются только код в строке и Markdown-ссылки (в простом тексте
 * слишком много ложных: «и/или», «origin/master»); блоки ``` не трогаются. Относительный путь
 * ядро отсчитывает от папки сессии (`ctx.hermes.resolvePath`).
 */

export interface PathRef {
  /** Как написал агент, без номера строки. */
  path: string
  /** Строки `:43` или `:43-55` (с 1); `:43:7`: строка и столбец. */
  line?: number
  endLine?: number
}

// Знаки, которых не бывает в пути из ответа (команды, выражения, шаблоны).
const NOT_PATH = /[\s*?$<>|"'`(){}[\]=,;!&^%#]/
// Последняя часть: имя с расширением (буква в нём обязательна: `1.2/3.4` не путь) или
// скрытый файл (`.env.example`).
const FILE_NAME = /^[^/]*[^/.]\.(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{1,16}$|^\.[A-Za-z0-9_][\w.-]*$/
const LINE = /:(\d+)(?:[-–](\d+)|:\d+)?$/

/** Путь в коде строки (`code`: содержимое `…`), иначе `null`. */
export function pathRef(code: string): PathRef | null {
  let t = code.trim()
  if (!t || t.length > 300 || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || t.startsWith("MEDIA:")) return null
  const m = LINE.exec(t)
  const line = m ? Number(m[1]) : 0
  const end = m?.[2] ? Number(m[2]) : 0
  if (m) t = t.slice(0, m.index)
  if (NOT_PATH.test(t) || !t.includes("/") || t.endsWith("/") || t.includes("//")) return null
  // Только POSIX-пути: от корня, от дома или относительные (`a/b`, `./a`, `../a`); `~user` нет.
  if (t.startsWith("~") && !t.startsWith("~/")) return null
  if (!FILE_NAME.test(t.slice(t.lastIndexOf("/") + 1))) return null
  return { path: t, ...(line > 0 ? { line } : {}), ...(line > 0 && end > line ? { endLine: end } : {}) }
}

/** Путь в адресе Markdown-ссылки (`[x](docs/a.md)`, `file:///…`), иначе `null`. */
export function pathFromHref(href: string | undefined): PathRef | null {
  if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href.replace(/^file:/i, ""))) return null
  let raw = href.replace(/^file:\/\//i, "").replace(/#.*$/, "")
  try {
    raw = decodeURI(raw)
  } catch {
    return null
  }
  // В ссылке имя может быть с пробелами (`[x](<a b.md>)`): правило то же, пробел временно другим знаком.
  const SPACE = "\u2063"
  const ref = pathRef(raw.replaceAll(" ", SPACE))
  return ref && { ...ref, path: ref.path.replaceAll(SPACE, " ") }
}

/** Как показать файл по пути из ответа: картинка/HTML: нынешнее окно, Markdown и текст: просмотр текста, двоичные: программой. */
export type ViewKind = "image" | "html" | "markdown" | "text" | "external"

/**
 * Файл в панели рядом с чатом: путь (абсолютный), вид, строки из ссылки, на всю ли область.
 * Только данные: тот же объект станет ресурсом вкладки «Файл», когда ядро разделит область.
 */
export interface OpenFile {
  path: string
  kind: Exclude<ViewKind, "external">
  line?: number
  endLine?: number
  full?: boolean
  /** Путь из ответа как есть: ядро ещё отсчитывает его от папки сессии, панель уже открыта. */
  pending?: boolean
  /** Номер открытия: другой файл: новая панель (свой режим и поиск), подстановка пути: та же. */
  rev: number
}

// Двоичные документы и архивы: читать их текстом бессмысленно, сразу программой по умолчанию.
const EXTERNAL = new Set([
  "pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "key", "epub", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z",
  "rar", "zst", "apk", "ipa", "deb", "rpm", "appimage", "jar", "so", "o", "a", "exe", "dll", "bin", "iso", "img", "db", "sqlite", "sqlite3",
  "bmp", "tiff", "ico", "svgz", "heic", "avif", "mp3", "wav", "ogg", "opus", "m4a", "flac", "mp4", "mov", "avi", "mkv", "webm", "3gp",
  "ttf", "otf", "woff", "woff2", "pyc", "class", "wasm", "kmz", "stl", "3mf", "blend",
])

const extOf = (path: string) => /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ""

export function viewKind(path: string): ViewKind {
  const ext = extOf(path)
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "image"
  if (ext === "html" || ext === "htm") return "html"
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown"
  if (EXTERNAL.has(ext)) return "external"
  return "text"
}

/** Язык подсветки по имени файла (`languageFor` в highlight.ts); неизвестный: пусто. */
export function languageOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase()
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) return "dockerfile"
  if (/^\.?(bashrc|zshrc|profile|bash_profile)$/.test(name) || name.startsWith(".env")) return "shell"
  const ext = extOf(name)
  const map: Record<string, string> = { cjs: "js", mts: "ts", cts: "ts", conf: "", lock: "", vue: "html", svg: "html", jsonl: "json" }
  return ext in map ? map[ext]! : ext
}

export interface Token {
  text: string
  cls?: string
}

/** Токены подсветки (или весь текст) → строки; токен через перевод строки делится. CRLF как LF. */
export function tokenLines(text: string, tokens: Token[] | null): Token[][] {
  const lines: Token[][] = [[]]
  for (const tok of tokens ?? [{ text }]) {
    const parts = tok.text.split(/\r?\n/)
    parts.forEach((part, i) => {
      if (i > 0) lines.push([])
      if (part) lines[lines.length - 1]!.push(tok.cls ? { text: part, cls: tok.cls } : { text: part })
    })
  }
  // Перевод строки в конце файла не даёт пустую последнюю строку.
  if (lines.length > 1 && lines[lines.length - 1]!.length === 0 && /\n$/.test(text)) lines.pop()
  return lines
}

/**
 * Путь из ответа агента → абсолютный: относительный от папки сессии, `.` и `..` сворачиваются по
 * тексту (ядро всё равно проверит настоящий путь). `~/…` и без папки сессии: `null` (ACP не
 * сообщает дом агента).
 */
export function resolveSessionPath(path: string, cwd: string | null): string | null {
  const p = path.trim()
  if (!p || p.length > 4096 || /[\n\r\0]/.test(p) || p.startsWith("~")) return null
  if (!p.startsWith("/") && !cwd?.startsWith("/")) return null
  const parts: string[] = []
  for (const part of (p.startsWith("/") ? p : `${cwd}/${p}`).split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}
