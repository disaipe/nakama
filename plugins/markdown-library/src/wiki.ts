/**
 * Wiki-ссылки и вставки в стиле Obsidian: `[[заметка]]`, `[[папка/заметка#раздел|подпись]]`,
 * `![[картинка.png]]`, `![[картинка.png|300]]`, `![[картинка.png|300x200]]`.
 *
 * Только чистые функции: разбор, поиск файла по имени и картинки документа для редактора.
 */
import { markdownLanguage } from "@codemirror/lang-markdown"

import { imageType, isExternal, resolveRelative, stripUrl } from "./paths.ts"

const MD_EXT = /\.(md|markdown)$/i
const dirOf = (path: string) => path.split("/").slice(0, -1).join("/")
const lastOf = (path: string) => path.split("/").pop() ?? path

/** `[[…]]` и `![[…]]` в строке; группа 1: `!`, группа 2: содержимое скобок. */
export const WIKI_RE = /(!?)\[\[([^\]\n]+?)\]\]/g

export interface Wiki {
  /** Путь или имя файла без `#раздела` и `|подписи`. */
  target: string
  /** `#раздел` / `#^блок` без решётки; пустая строка: нет. */
  heading: string
  /** Текст после `|`; `null`: подписи нет. */
  alias: string | null
}

export function parseWiki(inner: string): Wiki {
  const bar = inner.indexOf("|")
  const head = bar < 0 ? inner : inner.slice(0, bar)
  const alias = bar < 0 ? null : inner.slice(bar + 1).trim()
  const hash = head.indexOf("#")
  return {
    target: (hash < 0 ? head : head.slice(0, hash)).trim(),
    heading: hash < 0 ? "" : head.slice(hash + 1).trim(),
    alias,
  }
}

/** Размер картинки из подписи: `300`: ширина, `300x200`: ширина и высота. Иначе подпись это alt. */
export function embedSize(alias: string | null): { width?: number; height?: number } | null {
  const m = alias === null ? null : /^(\d+)(?:x(\d+))?$/.exec(alias)
  if (!m) return null
  return { width: Number(m[1]), ...(m[2] ? { height: Number(m[2]) } : {}) }
}

/**
 * Файл, на который указывает `[[target]]` из документа `docPath` (как в Obsidian).
 * `files`: все файлы корня (пути от корня). Имя без расширения означает заметку `.md`.
 * - с `/`: путь от корня, затем от папки документа, затем любой файл, путь которого кончается на `target`;
 * - без `/`: файл с таким именем где угодно; из нескольких ближайший к документу (больше общих
 *   папок в начале пути), при равенстве ближайший к корню;
 * - `/путь`: только от корня.
 * Регистр букв не важен.
 */
export function resolveWiki(target: string, docPath: string, files: readonly string[]): string | null {
  const absolute = target.startsWith("/")
  const t = target.replace(/^\/+/, "")
  if (!t) return null
  const byLower = new Map<string, string>()
  for (const f of files) if (!byLower.has(f.toLowerCase())) byLower.set(f.toLowerCase(), f)
  const variants = (p: string) => (/\.[^/.]+$/.test(p) && !/\.\d+$/.test(p) ? [p, `${p}.md`] : [`${p}.md`, p])
  const exact = (p: string | null) => {
    if (!p) return null
    for (const v of variants(p)) {
      const hit = byLower.get(v.toLowerCase())
      if (hit) return hit
    }
    return null
  }
  const names = variants(t).map((v) => v.toLowerCase())
  const docDirs = dirOf(docPath).split("/").filter(Boolean)
  const common = (p: string) => {
    const dirs = dirOf(p).split("/").filter(Boolean)
    let n = 0
    while (n < dirs.length && n < docDirs.length && dirs[n] === docDirs[n]) n++
    return n
  }
  const pick = (candidates: string[]) => {
    if (candidates.length <= 1) return candidates[0] ?? null
    return [...candidates].sort(
      (a, b) => common(b) - common(a) || a.split("/").length - b.split("/").length || a.length - b.length,
    )[0]
  }
  if (absolute) return exact(t)
  if (t.includes("/")) {
    const found = exact(t) ?? exact(resolveRelative(docPath, t))
    if (found) return found
    for (const name of names) {
      const hit = pick(files.filter((f) => f.toLowerCase().endsWith(`/${name}`)))
      if (hit) return hit
    }
    return null
  }
  for (const name of names) {
    const hit = pick(files.filter((f) => lastOf(f).toLowerCase() === name))
    if (hit) return hit
  }
  return null
}

/** Подпись ссылки `[[…]]` в тексте: подпись, иначе имя без `.md` (и раздел, как в Obsidian, через «›»). */
export function wikiLabel(w: Wiki): string {
  if (w.alias) return w.alias
  const name = w.target.replace(MD_EXT, "")
  return w.heading ? (name ? `${name} › ${w.heading}` : w.heading) : name
}

// ---------- картинки документа (для редактора) ----------

export interface ImageRef {
  /** Конец строки, под которой показать картинку. */
  lineEnd: number
  kind: "wiki" | "md"
  /** Для `wiki`: цель `[[…]]`, для `md`: адрес из `![](…)`. */
  src: string
  alt: string
  width?: number
  height?: number
}

const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "HTMLBlock", "CommentBlock", "Comment"])

/** Дерево разбора markdown (lezer). */
export type MarkdownTree = ReturnType<typeof markdownLanguage.parser.parse>

/**
 * Картинки документа по порядку: `![alt](путь)` и (если `wiki`) `![[картинка.ext]]`.
 * Код в блоках и `обратных кавычках` пропускается. Вставки не-картинок (`![[заметка]]`) не картинки.
 * `tree`: уже готовое дерево разбора `text` (редактор передаёт своё, разобранное по частям):
 * полный разбор большого документа на каждое нажатие клавиши занимает десятки миллисекунд.
 */
export function imageRefs(text: string, wiki: boolean, tree: MarkdownTree = markdownLanguage.parser.parse(text)): ImageRef[] {
  const out: ImageRef[] = []
  const code: [number, number][] = []
  const lineEnd = (pos: number) => {
    const i = text.indexOf("\n", pos)
    return i < 0 ? text.length : text[i - 1] === "\r" ? i - 1 : i
  }
  tree.iterate({
    enter(node) {
      if (CODE.has(node.name)) {
        code.push([node.from, node.to])
        return false
      }
      if (node.name !== "Image") return
      const url = node.node.getChild("URL")
      if (!url) return false
      let src = text.slice(url.from, url.to)
      if (src.startsWith("<") && src.endsWith(">")) src = src.slice(1, -1)
      const marks = node.node.getChildren("LinkMark")
      const alt = marks.length >= 2 ? text.slice(marks[0].to, marks[1].from) : ""
      if (isExternal(src) || imageType(stripUrl(src))) out.push({ lineEnd: lineEnd(node.to), kind: "md", src, alt })
      return false
    },
  })
  if (wiki) {
    const inCode = (pos: number) => code.some(([a, b]) => pos >= a && pos < b)
    for (const m of text.matchAll(WIKI_RE)) {
      if (m[1] !== "!" || inCode(m.index)) continue
      const w = parseWiki(m[2])
      if (!imageType(w.target)) continue
      const size = embedSize(w.alias)
      out.push({ lineEnd: lineEnd(m.index), kind: "wiki", src: w.target, alt: size ? w.target : (w.alias ?? w.target), ...size })
    }
  }
  return out.sort((a, b) => a.lineEnd - b.lineEnd)
}

// ---------- просмотр (remark) ----------

/** Узел mdast: ровно то, что нужно плагину (без зависимости от @types/mdast). */
interface MdNode {
  type: string
  value?: string
  url?: string
  alt?: string
  children?: MdNode[]
  data?: { hProperties?: Record<string, string | number> }
}

/**
 * Плагин remark: `[[…]]` в тексте → ссылка, `![[картинка]]` → картинка. Найденный файл
 * в свойстве `data-ml-path` (путь от корня; пустой: не найден), адрес URL не используется.
 * Внутри ссылок и кода не трогается (в коде текст не в узлах `text`).
 */
export function remarkWiki(options: { resolve: (target: string) => string | null }) {
  const convert = (value: string): MdNode[] | null => {
    const out: MdNode[] = []
    let pos = 0
    for (const m of value.matchAll(WIKI_RE)) {
      if (m.index > pos) out.push({ type: "text", value: value.slice(pos, m.index) })
      pos = m.index + m[0].length
      const w = parseWiki(m[2])
      const path = w.target ? options.resolve(w.target) : null
      const size = embedSize(w.alias)
      if (m[1] === "!" && imageType(w.target)) {
        const props: Record<string, string | number> = { "data-ml-path": path ?? "", "data-ml-wiki": "" }
        if (size?.width) props.width = size.width
        if (size?.height) props.height = size.height
        out.push({ type: "image", url: "", alt: size ? w.target : (w.alias ?? w.target), data: { hProperties: props } })
      } else {
        const props = { "data-ml-path": path ?? "", "data-ml-wiki": w.heading ? `#${w.heading}` : "" }
        out.push({ type: "link", url: "", children: [{ type: "text", value: wikiLabel(w) }], data: { hProperties: props } })
      }
    }
    if (pos === 0) return null
    if (pos < value.length) out.push({ type: "text", value: value.slice(pos) })
    return out
  }
  const walk = (node: MdNode) => {
    if (!node.children || node.type === "link" || node.type === "linkReference") return
    node.children = node.children.flatMap((child) => {
      if (child.type === "text" && child.value?.includes("[[")) return convert(child.value) ?? [child]
      walk(child)
      return [child]
    })
  }
  return () => (tree: MdNode) => walk(tree)
}

/**
 * Длина начала строки до её текста: отступ, `>` цитат, маркер списка и флажок задачи.
 * Картинки под строкой начинаются там же, где текст строки.
 */
export function indentPrefix(text: string): number {
  return /^(?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?[ \t]+)?/.exec(text)![0].length
}

/**
 * Позиция, с которой начинаются картинки под строкой, начинающейся с `lineFrom`: начало её текста,
 * а для продолжения пункта списка (строка пункта без своего маркера): начало текста пункта.
 */
export function imagesAnchor(text: string, lineFrom: number, tree: MarkdownTree = markdownLanguage.parser.parse(text)): number {
  const lineText = (from: number) => text.slice(from, (text.indexOf("\n", from) + 1 || text.length + 1) - 1)
  const own = lineFrom + indentPrefix(lineText(lineFrom))
  for (let n: ReturnType<MarkdownTree["resolveInner"]> | null = tree.resolveInner(own, 1); n; n = n.parent) {
    if (n.name !== "ListItem") continue
    const first = text.lastIndexOf("\n", n.from - 1) + 1
    return first === lineFrom ? own : first + indentPrefix(lineText(first))
  }
  return own
}
