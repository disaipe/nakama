/**
 * Подсказки ссылок при наборе: `[[` — файлы библиотеки, `](` — путь от документа,
 * `#` после них — заголовки цели.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete"

import { relativePath } from "./attachments.ts"
import { formatUrl, inCode } from "./link-edit.ts"
import { fileKind, resolveRelative, stripUrl } from "./paths.ts"
import type { GlyphCompletion } from "./slash.ts"
import { resolveWiki } from "./wiki.ts"

export interface LinkSources {
  /** Путь документа от корня. */
  docPath: () => string
  /** Все файлы корня (пути от корня). */
  files: () => Promise<string[]>
  /** Заголовки файла (`null` — этого документа). */
  headings: (path: string | null) => Promise<string[]>
  /** Включены ли wiki-ссылки (настройка). */
  wiki: () => boolean
}

const MD_EXT = /\.(md|markdown)$/i
const nameOf = (path: string) => path.split("/").pop() ?? path
const dirOf = (path: string) => path.split("/").slice(0, -1).join("/")

export const glyphOf = (path: string) => {
  const kind = fileKind(path)
  return kind === "note" ? "≡" : kind === "image" ? "▣" : "◇"
}

/**
 * Как записать цель `[[…]]`: имя без `.md`, если оно в корне единственное, иначе — путь
 * от корня (как Obsidian).
 */
export function wikiTargets(files: string[]): { path: string; target: string }[] {
  const count = new Map<string, number>()
  const key = (p: string) => nameOf(p).replace(MD_EXT, "").toLowerCase()
  for (const f of files) count.set(key(f), (count.get(key(f)) ?? 0) + 1)
  return files.map((path) => {
    const bare = MD_EXT.test(path) ? path.replace(MD_EXT, "") : path
    return { path, target: count.get(key(path))! > 1 ? bare : nameOf(bare) }
  })
}

/** Заметки — первыми, потом остальные; внутри — по пути. */
const byKind = (a: string, b: string) => Number(fileKind(b) === "note") - Number(fileKind(a) === "note") || a.localeCompare(b)

export function wikiSource(src: LinkSources) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    if (!src.wiki() || inCode(context.state, context.pos)) return null
    const after = context.state.sliceDoc(context.pos, context.pos + 2)
    const close = after === "]]" ? "" : "]]"
    const heading = context.matchBefore(/\[\[([^\]\n|#]*)#([^\]\n|]*)$/)
    if (heading) {
      const m = /\[\[([^\]\n|#]*)#([^\]\n|]*)$/.exec(heading.text)!
      const files = await src.files()
      const target = m[1].trim()
      const path = target ? resolveWiki(target, src.docPath(), files) : null
      if (target && !path) return null
      const list = await src.headings(path)
      return {
        from: context.pos - m[2].length,
        options: list.map((h): GlyphCompletion => ({ label: h, glyph: "#", type: "heading", apply: h + close })),
        validFor: /^[^\]\n|]*$/,
      }
    }
    const word = context.matchBefore(/\[\[[^\]\n|#]*$/)
    if (!word) return null
    const files = (await src.files()).filter((f) => f !== src.docPath()).sort(byKind)
    return {
      from: word.from + 2,
      options: wikiTargets(files).map(
        ({ path, target }): GlyphCompletion => ({
          label: target,
          detail: dirOf(path) || undefined,
          glyph: glyphOf(path),
          type: "file",
          apply: target + close,
        }),
      ),
      validFor: /^[^\]\n|#]*$/,
    }
  }
}

export function pathSource(src: LinkSources) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    if (inCode(context.state, context.pos)) return null
    const doc = src.docPath()
    const heading = context.matchBefore(/\]\(([^()\s#]*)#([^()\s]*)$/)
    if (heading) {
      const m = /\]\(([^()\s#]*)#([^()\s]*)$/.exec(heading.text)!
      const path = m[1] ? resolveRelative(doc, stripUrl(m[1])) : null
      if (m[1] && !path) return null
      const list = await src.headings(path)
      return {
        from: context.pos - m[2].length,
        options: list.map((h): GlyphCompletion => ({ label: h, glyph: "#", type: "heading", apply: formatUrl(h) })),
        validFor: /^[^()\s]*$/,
      }
    }
    const word = context.matchBefore(/(!?)\[[^\]\n]*\]\(([^()\s#]*)$/)
    if (!word) return null
    const m = /(!?)\[[^\]\n]*\]\(([^()\s#]*)$/.exec(word.text)!
    const image = m[1] === "!"
    const files = (await src.files()).filter((f) => f !== doc)
    // В картинке — сначала картинки.
    const rank = (p: string) => (image ? Number(fileKind(p) === "image") : Number(fileKind(p) === "note"))
    files.sort((a, b) => rank(b) - rank(a) || a.localeCompare(b))
    return {
      from: context.pos - m[2].length,
      options: files.map((path): GlyphCompletion => {
        const rel = relativePath(doc, path)
        return { label: rel, glyph: glyphOf(path), type: "file", apply: formatUrl(rel) }
      }),
      validFor: /^[^()\s#]*$/,
    }
  }
}
