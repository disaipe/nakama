/**
 * Свойства документа (YAML-frontmatter): разбор для показа таблицей (`properties-table.tsx`).
 * Общий код приложения и плагинов: каждый собирает его в свой бандл. Чистые функции.
 *
 * Позиции: в тексте с переводами строк `\n` (как в CodeMirror): по ним markdown-library правит файл.
 */
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Scalar } from "yaml"

/** Границы frontmatter: `from`: открывающая `---`, `bodyFrom..bodyTo`: YAML, `to`: конец закрывающей `---`. */
export interface Block {
  from: number
  bodyFrom: number
  bodyTo: number
  to: number
}

interface Item {
  text: string
  from: number
  to: number
}

export interface Prop {
  key: string
  /** `complex`: вложенное значение, показывается одной строкой, правится разметкой. */
  kind: "text" | "list" | "complex"
  /** Поле тегов (`tags`, `tag`). */
  tags: boolean
  text: string
  items: string[]
  keyFrom: number
  keyTo: number
  /** Место после двоеточия. */
  colon: number
  /** Значение как записано; у пустого `valueFrom === valueTo === colon`. */
  valueFrom: number
  valueTo: number
  /** Конец последней строки свойства. */
  end: number
  /** Запись списка: `[a, b]`, строками `- a` или одним значением (`tags: a, b`). */
  list: { style: "flow" | "block" | "scalar"; items: Item[] } | null
}

export type ParseError = { code: string; line: number }

export interface Properties {
  /** `null`: у документа нет frontmatter. */
  block: Block | null
  props: Prop[]
  /** YAML не разобран: таблицы нет. */
  error: ParseError | null
}

/** Код ошибки YAML, для которого есть своя фраза (`props.error.<код>`). */
const KNOWN = new Set(["DUPLICATE_KEY", "MISSING_CHAR", "BAD_INDENT", "TAB_AS_INDENT", "BLOCK_AS_IMPLICIT_KEY", "UNEXPECTED_TOKEN"])

export function blockOf(text: string): Block | null {
  const m = /^(\uFEFF?)(---[ \t]*\n)((?:[^\n]*\n)*?)---[ \t]*(?=\n|$)/.exec(text)
  if (!m) return null
  const from = m[1].length
  const bodyFrom = from + m[2].length
  return { from, bodyFrom, bodyTo: bodyFrom + m[3].length, to: m[0].length }
}

const isTagsKey = (key: string) => /^tags?$/i.test(key)
const lineAt = (text: string, pos: number) => text.slice(0, pos).split("\n").length
const lineStart = (text: string, pos: number) => text.lastIndexOf("\n", pos - 1) + 1
const lineEnd = (text: string, pos: number) => {
  const i = text.indexOf("\n", pos)
  return i < 0 ? text.length : i
}

/** Простое однострочное значение, которое можно править текстом. */
function simple(node: unknown, raw: string): node is Scalar {
  if (!isScalar(node) || node.anchor || node.tag?.startsWith("!") || raw.includes("\n") || raw.startsWith("!")) return false
  if (node.type !== "PLAIN" && node.type !== "QUOTE_DOUBLE" && node.type !== "QUOTE_SINGLE") return false
  return !/\n/.test(String(node.source ?? ""))
}

export function parseProperties(text: string): Properties {
  const block = blockOf(text)
  if (!block) return { block, props: [], error: null }
  const base = block.bodyFrom
  const src = text.slice(base, block.bodyTo)
  const fail = (code: string, pos: number): Properties => ({ block, props: [], error: { code, line: lineAt(text, base + pos) } })
  let doc: ReturnType<typeof parseDocument>
  try {
    doc = parseDocument(src, { schema: "core" })
  } catch {
    return fail("OTHER", 0)
  }
  const err = doc.errors[0]
  if (err) return fail(KNOWN.has(err.code) ? err.code : "OTHER", err.pos[0])
  const map = doc.contents
  if (map === null || (isScalar(map) && map.value === null)) return { block, props: [], error: null }
  if (!isMap(map) || map.flow || map.anchor || map.tag?.startsWith("!")) return fail("NOT_MAP", 0)
  const props: Prop[] = []
  for (const pair of map.items) {
    const k = pair.key
    if (!isScalar(k) || !k.range || k.anchor) return fail("NOT_MAP", 0)
    const colonAt = /^[ \t]*:/.exec(src.slice(k.range[1]))
    // `? ключ` и другие редкие записи: только разметкой.
    if (!colonAt || src.slice(lineStart(src, k.range[0]), k.range[0]).trim()) return fail("NOT_MAP", k.range[0])
    const colon = k.range[1] + colonAt[0].length
    const key = String(k.source ?? k.value ?? "")
    const v = pair.value
    const range = isAlias(v) || isScalar(v) || isSeq(v) || isMap(v) ? v.range : null
    const empty = !range || range[1] <= range[0]
    const from = empty ? colon : range[0]
    const to = empty ? colon : range[0] + src.slice(range[0], range[1]).trimEnd().length
    const raw = src.slice(from, to)
    const prop: Prop = {
      key,
      kind: "complex",
      tags: isTagsKey(key),
      text: raw.replace(/\s+/g, " "),
      items: [],
      keyFrom: base + k.range[0],
      keyTo: base + k.range[1],
      colon: base + colon,
      valueFrom: base + from,
      valueTo: base + to,
      end: base + lineEnd(src, to),
      list: null,
    }
    props.push(prop)
    // Якорь и тег стоят до значения (`&a x`, `!!str x`): такое правится разметкой.
    if (/\S/.test(src.slice(colon, from).replace(/#.*$/gm, ""))) prop.text = src.slice(colon, to).trim().replace(/\s+/g, " ")
    else if (isSeq(v)) {
      const items: Item[] = []
      for (const it of v.items) {
        const r = isScalar(it) ? it.range : null
        if (!r || r[1] <= r[0] || !simple(it, src.slice(r[0], r[1])) || !/^[\s,[-]$/.test(src[r[0] - 1] ?? " ")) break
        items.push({ text: String(it.source), from: base + r[0], to: base + r[1] })
      }
      if (items.length === v.items.length && !v.anchor && !v.tag?.startsWith("!")) {
        prop.kind = "list"
        prop.list = { style: v.flow ? "flow" : "block", items }
      }
    } else if (empty || simple(v, raw)) {
      const value = empty ? "" : String((v as Scalar).source)
      if (prop.tags) {
        prop.kind = "list"
        const names = value === "~" || value === "null" ? [] : value.split(",").map((s) => s.trim()).filter(Boolean)
        prop.list = { style: "scalar", items: names.map((s) => ({ text: s, from: prop.valueFrom, to: prop.valueTo })) }
      } else {
        prop.kind = "text"
        prop.text = value
      }
    }
    if (prop.list) prop.items = prop.list.items.map((i) => (prop.tags ? i.text.replace(/^#/, "") : i.text))
  }
  return { block, props, error: null }
}

/** Кусок значения: текст или ссылка (адрес, `[[заметка]]`: `url`: содержимое до `|`). */
export interface Segment {
  text: string
  link: { kind: "url" | "wiki"; url: string } | null
}

/** `Имя.md#Раздел` → `Имя › Раздел`, как в Obsidian. */
const wikiName = (url: string) =>
  url
    .replace(/\.(md|markdown)(?=#|$)/i, "")
    .replace(/^#/, "")
    .replace("#", " › ")

/** Адреса и, если `wiki`, ссылки `[[…]]` внутри значения. */
export function segmentsOf(text: string, wiki: boolean): Segment[] {
  const out: Segment[] = []
  let at = 0
  for (const m of text.matchAll(/\[\[([^\]\n]+)\]\]|\b(?:https?:\/\/|mailto:)[^\s<>"]*[^\s<>",.;:!?)\]]/gi)) {
    if (m[1] !== undefined && !wiki) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index), link: null })
    if (m[1] === undefined) out.push({ text: m[0], link: { kind: "url", url: m[0] } })
    else {
      const bar = m[1].indexOf("|")
      const url = (bar < 0 ? m[1] : m[1].slice(0, bar)).trim()
      out.push({ text: (bar < 0 ? "" : m[1].slice(bar + 1).trim()) || wikiName(url), link: { kind: "wiki", url } })
    }
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at), link: null })
  return out
}

/** Документ для просмотра: свойства отдельно от текста. */
export interface SplitDocument {
  /** `null`: свойств нет (или файл просто начинается с черты `---`). */
  model: Properties | null
  /** YAML как в файле (показать, если он с ошибкой). */
  yaml: string
  body: string
}

export function splitProperties(text: string): SplitDocument {
  const lf = text.replace(/\r\n/g, "\n")
  const model = parseProperties(lf)
  if (!model.block || model.error?.code === "NOT_MAP") return { model: null, yaml: "", body: text }
  return { model, yaml: lf.slice(model.block.bodyFrom, model.block.bodyTo).trimEnd(), body: lf.slice(model.block.to + 1) }
}
