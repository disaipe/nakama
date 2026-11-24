/**
 * Ссылки в редакторе: какая ссылка под курсором, новая ссылка, правка текста и адреса,
 * «Убрать ссылку». Чистые функции над состоянием CodeMirror; меняется только та часть
 * ссылки, которую правят (заголовок `"…"` и прочее остаются байт в байт).
 */
import { syntaxTree } from "@codemirror/language"
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state"

import { isExternal } from "./paths.ts"
import { WIKI_RE } from "./wiki.ts"

export type LinkKind = "link" | "image" | "wiki" | "autolink" | "url"

export interface LinkInfo {
  kind: LinkKind
  from: number
  to: number
  /** Подпись: текст в `[…]`, alt картинки, `|подпись` wiki; у адреса без подписи — сам адрес. */
  text: string
  textFrom: number
  textTo: number
  /** Адрес как записан (с `%20`); у wiki — цель с `#разделом`. */
  url: string
  urlFrom: number
  urlTo: number
}

const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "HTMLBlock", "CommentBlock", "Comment"])

/** Позиция внутри кода (там нет ссылок). */
export function inCode(state: EditorState, pos: number): boolean {
  for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (CODE.has(n.name)) return true
  }
  return false
}

/** `[[…]]` в строке, внутри которого `pos`. */
function wikiAt(state: EditorState, pos: number): LinkInfo | null {
  const line = state.doc.lineAt(pos)
  for (const m of line.text.matchAll(WIKI_RE)) {
    const from = line.from + m.index
    const to = from + m[0].length
    if (pos < from || pos > to || m[1] === "!") continue
    if (inCode(state, from + 1)) return null
    const inner = m[2]
    const innerFrom = from + 2
    const bar = inner.indexOf("|")
    const url = (bar < 0 ? inner : inner.slice(0, bar)).trim()
    const urlFrom = innerFrom + inner.indexOf(url)
    const textFrom = bar < 0 ? urlFrom : innerFrom + bar + 1
    const text = bar < 0 ? url : inner.slice(bar + 1)
    return { kind: "wiki", from, to, text, textFrom, textTo: textFrom + text.length, url, urlFrom, urlTo: urlFrom + url.length }
  }
  return null
}

/** Ссылка под позицией `pos` (на её краях — тоже). */
export function linkAt(state: EditorState, pos: number): LinkInfo | null {
  const wiki = wikiAt(state, pos)
  if (wiki) return wiki
  for (const side of [-1, 1] as const) {
    for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) {
      if (n.name === "Link" || n.name === "Image") {
        const marks: { from: number; to: number }[] = []
        let url: { from: number; to: number } | null = null
        for (let c = n.firstChild; c; c = c.nextSibling) {
          if (c.name === "LinkMark") marks.push({ from: c.from, to: c.to })
          if (c.name === "URL") url = { from: c.from, to: c.to }
        }
        // `[текст]` без `(адреса)` (ссылка-сноска, `[!note]` выноски) — не правим.
        const paren = marks.find((m) => state.sliceDoc(m.from, m.to) === "(")
        if (marks.length < 2 || !paren) return null
        const textFrom = marks[0].to
        const textTo = marks[1].from
        // `[текст]()` — адреса нет: правка вставит его сразу после `(`.
        const u = url ?? { from: paren.to, to: paren.to }
        let uf = u.from
        let ut = u.to
        // `<адрес с пробелами>` — угловые скобки не часть адреса.
        if (state.sliceDoc(uf, uf + 1) === "<" && state.sliceDoc(ut - 1, ut) === ">") {
          uf++
          ut--
        }
        return {
          kind: n.name === "Image" ? "image" : "link",
          from: n.from,
          to: n.to,
          text: state.sliceDoc(textFrom, textTo),
          textFrom,
          textTo,
          url: state.sliceDoc(uf, ut),
          urlFrom: uf,
          urlTo: ut,
        }
      }
      if (n.name === "Autolink") {
        const u = n.getChild("URL")
        if (!u) return null
        const url = state.sliceDoc(u.from, u.to)
        return { kind: "autolink", from: n.from, to: n.to, text: url, textFrom: u.from, textTo: u.to, url, urlFrom: u.from, urlTo: u.to }
      }
      if (n.name === "URL" && n.parent && !["Link", "Image", "LinkReference", "Autolink"].includes(n.parent.name)) {
        const url = state.sliceDoc(n.from, n.to)
        return { kind: "url", from: n.from, to: n.to, text: url, textFrom: n.from, textTo: n.to, url, urlFrom: n.from, urlTo: n.to }
      }
    }
  }
  return null
}

/** Подпись ссылки: `[`, `]` и `\` экранируются. */
export const escapeLabel = (text: string) => text.replace(/([[\]\\])/g, "\\$1")
/** Подпись из записанного вида: `\[` → `[`. */
export const unescapeLabel = (text: string) => text.replace(/\\([[\]\\])/g, "$1")

/**
 * Адрес для `(…)`: внешний — как есть (с пробелами — в `<…>`), путь в библиотеке —
 * пробелы и скобки кодируются, как у вложений (`%20`).
 */
export function formatUrl(url: string): string {
  const u = url.trim()
  if (isExternal(u)) return /[\s<>]/.test(u) || !balanced(u) ? `<${u}>` : u
  // Уже закодированное (`%20`) не кодируется второй раз.
  return u.replace(/%(?![0-9A-Fa-f]{2})/g, "%25").replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
}

/** Скобки адреса уравновешены — иначе `)` закроет ссылку раньше времени. */
function balanced(s: string): boolean {
  let depth = 0
  for (const c of s) {
    if (c === "(") depth++
    else if (c === ")" && --depth < 0) return false
  }
  return depth === 0
}

/** Новая ссылка markdown: `[текст](адрес)`, картинка — `![alt](адрес)`. */
export function linkMarkdown(text: string, url: string, image = false): string {
  return `${image ? "!" : ""}[${escapeLabel(text)}](${formatUrl(url)})`
}

export interface LinkEdit {
  text: string
  url: string
}

/**
 * Записать ссылку. `info` — правка существующей (меняются только изменившиеся текст и адрес),
 * `null` — новая ссылка на месте выделения `from..to`.
 */
export function linkEditSpec(
  state: EditorState,
  info: LinkInfo | null,
  range: { from: number; to: number },
  edit: LinkEdit,
  image = false,
): TransactionSpec | null {
  const text = edit.text
  const url = edit.url.trim()
  if (!url && !info) return null
  if (!info) {
    const insert = linkMarkdown(text || url, url, image)
    return {
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.cursor(range.from + insert.length),
      scrollIntoView: true,
      userEvent: "input.link",
    }
  }
  let insert: string
  let from = info.from
  let to = info.to
  if (info.kind === "link" || info.kind === "image") {
    const changes: { from: number; to: number; insert: string }[] = []
    if (unescapeLabel(info.text) !== text) changes.push({ from: info.textFrom, to: info.textTo, insert: escapeLabel(text) })
    if (info.url !== url) {
      const dest = formatUrl(url)
      // Был адрес в `<…>` — менять вместе со скобками.
      const angled = state.sliceDoc(info.urlFrom - 1, info.urlFrom) === "<" && state.sliceDoc(info.urlTo, info.urlTo + 1) === ">"
      changes.push(angled ? { from: info.urlFrom - 1, to: info.urlTo + 1, insert: dest } : { from: info.urlFrom, to: info.urlTo, insert: dest })
    }
    if (!changes.length) return null
    const delta = changes.reduce((d, c) => d + c.insert.length - (c.to - c.from), 0)
    return { changes, selection: EditorSelection.cursor(info.to + delta), scrollIntoView: true, userEvent: "input.link" }
  } else if (info.kind === "wiki") {
    if (text === info.text && url === info.url) return null
    insert = text && text !== url ? `[[${url}|${text}]]` : `[[${url}]]`
  } else {
    // <адрес> и голый адрес: подпись другая — становится `[подпись](адрес)`.
    if (text === info.text && url === info.url) return null
    insert = text && text !== url ? linkMarkdown(text, url) : info.kind === "autolink" ? `<${url}>` : url
    from = info.from
    to = info.to
  }
  return {
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true,
    userEvent: "input.link",
  }
}

/** «Убрать ссылку»: остаётся подпись. */
export function unlinkSpec(info: LinkInfo): TransactionSpec {
  const insert = info.kind === "link" ? unescapeLabel(info.text) : info.text
  return {
    changes: { from: info.from, to: info.to, insert },
    selection: EditorSelection.cursor(info.from + insert.length),
    userEvent: "input.link",
  }
}

const URL_RE = /^(https?:\/\/|mailto:)\S+$/i

/** Вставили адрес поверх выделенного текста (одна строка) — сделать из выделения ссылку. */
export function pasteUrlSpec(state: EditorState, pasted: string): TransactionSpec | null {
  const url = pasted.trim()
  const { main } = state.selection
  if (state.selection.ranges.length > 1 || main.empty || !URL_RE.test(url)) return null
  const selected = state.sliceDoc(main.from, main.to)
  if (selected.includes("\n") || URL_RE.test(selected.trim()) || linkAt(state, main.from) || inCode(state, main.from)) return null
  return linkEditSpec(state, null, main, { text: selected, url })
}

/** Раздел цели: `файл.md#Раздел%20один` → путь и раздел (без `%20`). */
export function splitAnchor(url: string): { path: string; anchor: string } {
  const hash = url.indexOf("#")
  if (hash < 0) return { path: url, anchor: "" }
  let anchor = url.slice(hash + 1)
  try {
    anchor = decodeURIComponent(anchor)
  } catch {
    // как есть
  }
  return { path: url.slice(0, hash), anchor }
}

/** Как GitHub делает якорь заголовка: `Раздел один!` → `раздел-один`. */
export const slugOf = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")

/** Заголовки текста markdown (вне блоков кода): номер строки и текст. */
export function headingsInText(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = []
  const lines = text.split(/\r?\n/)
  let fence = false
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence
    if (fence) continue
    const m = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(lines[i])
    if (m && m[1]) out.push({ line: i, text: m[1] })
  }
  return out
}

/** Номер строки заголовка, на который ведёт `#якорь` (текст заголовка или его slug), или -1. */
export function headingLine(text: string, anchor: string): number {
  const want = anchor.trim().toLowerCase()
  const hit = headingsInText(text).find((h) => h.text.toLowerCase() === want || slugOf(h.text) === want)
  return hit ? hit.line : -1
}

/** Адрес для поля ввода: `%20` и прочее — читаемыми символами (внешние — как есть). */
export function displayUrl(url: string): string {
  if (isExternal(url)) return url
  try {
    return decodeURI(url)
  } catch {
    return url
  }
}
