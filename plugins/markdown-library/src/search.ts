/** Поиск текста в документах и ссылок на файл. Чистые функции. */
import { markdownLanguage } from "@codemirror/lang-markdown"

import { resolveRelative, stripUrl } from "./paths.ts"
import { parseWiki, resolveWiki, WIKI_RE } from "./wiki.ts"

export interface Match {
  /** Номер строки с 0. */
  line: number
  /** Смещение совпадения в строке и его длина. */
  col: number
  length: number
  /** Текст строки (без перевода строки). */
  text: string
}

/** Все вхождения `query` без учёта регистра, по строкам; не больше `limit`. */
export function findInText(text: string, query: string, limit = 200): Match[] {
  const q = query.toLocaleLowerCase()
  if (!q) return []
  const out: Match[] = []
  const lines = text.split(/\r?\n/)
  for (let line = 0; line < lines.length && out.length < limit; line++) {
    const lower = lines[line].toLocaleLowerCase()
    // toLocaleLowerCase может менять длину строки (редко) — тогда позиции по исходной строке неточны,
    // но совпадение в строке всё равно найдено.
    for (let at = lower.indexOf(q); at >= 0 && out.length < limit; at = lower.indexOf(q, at + q.length)) {
      out.push({ line, col: at, length: query.length, text: lines[line] })
    }
  }
  return out
}

/** Кусок строки вокруг совпадения: не длиннее `width`, с «…» по обрезанным краям. */
export function snippet(m: Match, width = 90): { before: string; hit: string; after: string } {
  const hit = m.text.slice(m.col, m.col + m.length)
  const room = Math.max(10, width - hit.length)
  let start = Math.max(0, m.col - Math.floor(room / 3))
  const end = Math.min(m.text.length, start + hit.length + room)
  start = Math.max(0, Math.min(start, end - hit.length - room))
  const before = (start > 0 ? "…" : "") + m.text.slice(start, m.col).trimStart()
  const after = m.text.slice(m.col + m.length, end).trimEnd() + (end < m.text.length ? "…" : "")
  return { before, hit, after }
}

const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "HTMLBlock", "CommentBlock", "Comment"])
const LINKISH = new Set(["Link", "Image", "LinkReference"])

/**
 * Ссылки документа `docPath` на файл `target` (пути от корня): `[..](путь)`, `![..](путь)`,
 * `[id]: путь`, `[[имя]]`, `![[имя]]` — как их понимают просмотр и Obsidian. Код не считается.
 */
export function linksTo(text: string, docPath: string, target: string, files: readonly string[]): Match[] {
  const hits: { from: number; to: number }[] = []
  const code: [number, number][] = []
  markdownLanguage.parser.parse(text).iterate({
    enter(node) {
      if (CODE.has(node.name)) {
        code.push([node.from, node.to])
        return false
      }
      if (node.name === "URL" && node.node.parent && LINKISH.has(node.node.parent.name)) {
        let raw = text.slice(node.from, node.to)
        if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1)
        if (!raw || raw.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return
        const clean = stripUrl(raw)
        const path = clean.startsWith("/") ? clean.replace(/^\/+/, "") : resolveRelative(docPath, clean)
        if (path === target) hits.push({ from: node.node.parent.from, to: node.node.parent.to })
      }
    },
  })
  const inCode = (pos: number) => code.some(([a, b]) => pos >= a && pos < b)
  for (const m of text.matchAll(WIKI_RE)) {
    if (inCode(m.index)) continue
    const w = parseWiki(m[2])
    if (w.target && resolveWiki(w.target, docPath, files) === target) hits.push({ from: m.index, to: m.index + m[0].length })
  }
  // Позиции → строки.
  const starts = [0]
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1)
  const lineOf = (pos: number) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  return hits
    .sort((a, b) => a.from - b.from)
    .map((h) => {
      const line = lineOf(h.from)
      const lineText = text.slice(starts[line], (starts[line + 1] ?? text.length + 1) - 1).replace(/\r$/, "")
      const col = h.from - starts[line]
      return { line, col, length: Math.min(h.to - h.from, lineText.length - col), text: lineText }
    })
}
