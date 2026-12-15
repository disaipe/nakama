/** Строчная разметка markdown → HTML для ячеек таблицы живого просмотра (без внешних зависимостей). */
import { imageType, isExternal, stripUrl } from "./paths.ts"
import { embedSize, parseWiki } from "./wiki.ts"

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)

/** Картинка ячейки, которую показывает таблица (`data-ml-cell-image`, адрес получает она же). */
export interface CellImage {
  kind: "md" | "wiki"
  src: string
  alt: string
  width?: number
  height?: number
}

const MD_IMAGE = /!\[((?:\\.|[^\]\\])*)\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g
const WIKI_IMAGE = /!\[\[([^\]\n]+?)\]\]/g

/** Заготовка картинки: пустой элемент с её данными; `<img>` вставит таблица. */
function imageSlot(img: CellImage): string {
  const attrs = [`data-kind="${img.kind}"`, `data-src="${escapeHtml(img.src)}"`, `data-alt="${escapeHtml(img.alt)}"`]
  if (img.width) attrs.push(`data-width="${img.width}"`)
  if (img.height) attrs.push(`data-height="${img.height}"`)
  return `<span class="ml-cell-image" data-ml-cell-image ${attrs.join(" ")}></span>`
}

/**
 * Строчная разметка ячейки таблицы → HTML (текст экранирован заранее).
 * `images`: `![](путь)` (и `![[картинка.png]]` при `wiki`) становятся заготовками картинок,
 * иначе от картинки остаётся подпись.
 */
export function inlineHtml(text: string, opts: { images?: boolean; wiki?: boolean } = {}): string {
  const codes: string[] = []
  let s = text.replace(/`([^`]+)`/g, (_m, c: string) => {
    codes.push(c)
    return `\uE000${codes.length - 1}\uE001`
  })
  const slots: string[] = []
  const slot = (img: CellImage) => {
    slots.push(imageSlot(img))
    return `\uE002${slots.length - 1}\uE003`
  }
  if (opts.images) {
    s = s.replace(MD_IMAGE, (m, alt: string, url: string) => {
      const src = url.startsWith("<") ? url.slice(1, -1) : url
      return isExternal(src) || imageType(stripUrl(src)) ? slot({ kind: "md", src, alt: alt.replace(/\\(.)/g, "$1") }) : m
    })
    if (opts.wiki) {
      s = s.replace(WIKI_IMAGE, (m, inner: string) => {
        // `|` размера в таблице пишется как `\|`.
        const w = parseWiki(inner.replace(/\\\|/g, "|"))
        if (!imageType(w.target)) return m
        const size = embedSize(w.alias)
        return slot({ kind: "wiki", src: w.target, alt: size ? w.target : (w.alias ?? w.target), ...size })
      })
    }
  }
  s = escapeHtml(s)
    .replace(/\\([\\`*_[\]|~#])/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '<span class="ml-lp-link">$2</span>')
    .replace(/\[\[([^\]]+)\]\]/g, '<span class="ml-lp-link">$1</span>')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '<span class="ml-lp-link">$1</span>')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "<strong>$2</strong>")
    .replace(/(\*|_)(?=\S)(.+?)(?<=\S)\1/g, "<em>$2</em>")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<del>$1</del>")
    // Перенос строки в ячейке таблицы записывается как <br>.
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
  return s
    .replace(/\uE000(\d+)\uE001/g, (_m, i: string) => `<code class="ml-lp-inline-code">${escapeHtml(codes[Number(i)])}</code>`)
    .replace(/\uE002(\d+)\uE003/g, (_m, i: string) => slots[Number(i)])
}
