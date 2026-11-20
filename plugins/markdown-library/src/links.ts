/**
 * Обновление ссылок после переименования файла или папки.
 *
 * Ссылки ищутся синтаксическим разбором (тот же парсер, что у подсветки), поэтому код
 * в блоках и `обратных кавычках` не трогается. В ссылке меняется только сегмент пути,
 * который указывает на переименованный элемент, — остальное остаётся как написано
 * (`./`, `../`, якорь `#раздел`, подпись, стиль кодирования).
 *
 * Поддерживаются: `[текст](путь)`, `![картинка](путь)`, определения `[id]: путь`,
 * wiki-ссылки `[[имя]]`, `[[папка/имя|подпись]]`, `![[имя#раздел]]` (как в Obsidian).
 */
import { markdownLanguage } from "@codemirror/lang-markdown"

export interface Edit {
  from: number
  to: number
  insert: string
}

export interface Rename {
  /** Старый и новый пути от корня. */
  from: string
  to: string
  kind: "file" | "dir"
}

const MD_EXT = /\.(md|markdown)$/i
const dirOf = (path: string) => path.split("/").slice(0, -1)
const lastOf = (path: string) => path.split("/").pop() ?? path

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** Новое имя в стиле исходного сегмента: `<…>` — как есть, %-кодирование — сохраняем. */
const pct = (c: string) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`

function encodeSegment(name: string, rawOld: string, angle: boolean): string {
  if (angle) return name
  // encodeURIComponent не трогает скобки — а непарная скобка обрывает ссылку.
  if (/%[89a-f][0-9a-f]/i.test(rawOld)) return encodeURIComponent(name).replace(/[()]/g, pct)
  // CommonMark допускает Unicode как есть; экранировать нужно пробел, скобки и %.
  return name.replace(/[% ()<>]/g, pct)
}

/**
 * Пройти сегменты ссылки от базовой папки; если какой-то сегмент сам приводит
 * к переименованному элементу — вернуть его индекс.
 */
function renamedSegment(base: string[], segs: string[], from: string): number {
  const cur = [...base]
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (cur.length === 0) return -1
      cur.pop()
      continue
    }
    cur.push(seg)
    if (cur.join("/") === from) return i
  }
  return -1
}

/** Ссылка-путь (`[..](X)`, `![..](X)`, `[id]: X`). */
function rewritePathLink(raw: string, docPath: string, r: Rename): string | null {
  const angle = raw.startsWith("<") && raw.endsWith(">")
  const inner = angle ? raw.slice(1, -1) : raw
  if (!inner || inner.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(inner)) return null
  const cut = inner.search(/[?#]/)
  const target = cut < 0 ? inner : inner.slice(0, cut)
  const suffix = cut < 0 ? "" : inner.slice(cut)
  const rawSegs = target.split("/")
  const base = target.startsWith("/") ? [] : dirOf(docPath)
  const i = renamedSegment(base, rawSegs.map(safeDecode), r.from)
  if (i < 0) return null
  rawSegs[i] = encodeSegment(lastOf(r.to), rawSegs[i], angle)
  const out = rawSegs.join("/") + suffix
  return angle ? `<${out}>` : out
}

/** Индекс файлов по имени без расширения — для `[[имя]]` без пути. */
export type NameIndex = Map<string, string[]>

export function buildNameIndex(files: string[]): NameIndex {
  const index: NameIndex = new Map()
  for (const f of files) {
    const key = lastOf(f).replace(MD_EXT, "").toLowerCase()
    index.set(key, [...(index.get(key) ?? []), f])
  }
  return index
}

/** Куда ведёт `[[имя]]` (как в Obsidian): единственный файл с таким именем, иначе — в той же папке, иначе — самый короткий путь. */
function resolveWikiName(name: string, docPath: string, index: NameIndex): string | null {
  const candidates = index.get(name.toLowerCase()) ?? []
  if (candidates.length <= 1) return candidates[0] ?? null
  const dir = dirOf(docPath).join("/")
  const same = candidates.find((c) => dirOf(c).join("/") === dir)
  if (same) return same
  return [...candidates].sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0]
}

/** Цель wiki-ссылки (без `|подписи` и `#раздела`). */
function rewriteWikiTarget(target: string, docPath: string, r: Rename, index: NameIndex): string | null {
  const hasExt = MD_EXT.test(target)
  const segs = target.split("/")
  if (segs.length === 1 && r.kind === "file") {
    // [[имя]] — по имени файла в любой папке.
    const name = target.replace(MD_EXT, "")
    if (resolveWikiName(name, docPath, index) !== r.from) return null
    const newName = lastOf(r.to)
    return hasExt ? newName : newName.replace(MD_EXT, "")
  }
  if (segs.length === 1) return null
  // [[папка/имя]]: от корня (так пишет Obsidian) или от папки документа.
  const withExt = (p: string) => (r.kind === "file" && !MD_EXT.test(p) ? `${p}${r.from.match(MD_EXT)?.[0] ?? ""}` : p)
  const fromRoot = withExt(target)
  let i = renamedSegment([], fromRoot.split("/"), r.from)
  if (i < 0) i = renamedSegment(dirOf(docPath), fromRoot.split("/"), r.from)
  if (i < 0) return null
  const newName = lastOf(r.to)
  segs[i] = i === segs.length - 1 && r.kind === "file" && !hasExt ? newName.replace(MD_EXT, "") : newName
  return segs.join("/")
}

const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "HTMLBlock", "CommentBlock", "Comment"])
const LINKISH = new Set(["Link", "Image", "LinkReference"])

/**
 * Правки текста `text` документа `docPath` (путь документа ДО переименования).
 * Пустой список — ссылок на переименованный элемент нет.
 */
export function linkEdits(text: string, docPath: string, r: Rename, index: NameIndex): Edit[] {
  const edits: Edit[] = []
  const code: [number, number][] = []
  markdownLanguage.parser.parse(text).iterate({
    enter(node) {
      if (CODE.has(node.name)) {
        code.push([node.from, node.to])
        return false
      }
      if (node.name === "URL" && node.node.parent && LINKISH.has(node.node.parent.name)) {
        const raw = text.slice(node.from, node.to)
        const next = rewritePathLink(raw, docPath, r)
        if (next !== null && next !== raw) edits.push({ from: node.from, to: node.to, insert: next })
      }
    },
  })
  // Wiki-ссылки парсер markdown не знает — ищем их в тексте вне кода.
  const inCode = (pos: number) => code.some(([a, b]) => pos >= a && pos < b)
  for (const m of text.matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) {
    const start = m.index + m[0].indexOf("[[") + 2
    if (inCode(start)) continue
    const inner = m[1]
    const end = inner.search(/[|#^]/)
    const target = (end < 0 ? inner : inner.slice(0, end)).trim()
    if (!target) continue
    const lead = inner.indexOf(target)
    const next = rewriteWikiTarget(target, docPath, r, index)
    if (next !== null && next !== target) edits.push({ from: start + lead, to: start + lead + target.length, insert: next })
  }
  return edits.sort((a, b) => a.from - b.from)
}

export function applyEdits(text: string, edits: Edit[]): string {
  let out = ""
  let pos = 0
  for (const e of edits) {
    out += text.slice(pos, e.from) + e.insert
    pos = e.to
  }
  return out + text.slice(pos)
}

/** Путь документа до переименования (документы внутри переименованной папки тоже «переехали»). */
export function oldPathOf(path: string, r: Rename): string {
  if (path === r.to) return r.from
  return path.startsWith(`${r.to}/`) ? r.from + path.slice(r.to.length) : path
}

/** Быстрая проверка до разбора: упоминается ли старое имя вообще. */
export function mayLink(text: string, r: Rename): boolean {
  const name = lastOf(r.from)
  const bare = name.replace(MD_EXT, "")
  return [name, bare, encodeURIComponent(name), name.replace(/ /g, "%20")].some((n) => text.includes(n))
}
