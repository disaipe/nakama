/**
 * Свойства документа (frontmatter): точечные правки. Чистые функции; разбор: общий с просмотром
 * файлов приложения (`@nakama/plugin-api/properties-model`).
 *
 * Меняется только место этого свойства в тексте: порядок, кавычки, комментарии и соседние строки
 * остаются. Позиции: в тексте с переводами строк `\n` (как в CodeMirror).
 */
import { isMap, isScalar, isSeq, parseDocument } from "yaml"
import type { Prop, Properties } from "@nakama/plugin-api/properties-model"

import type { LinkInfo } from "./link-edit.ts"
import type { Edit } from "./links.ts"

export { parseProperties, segmentsOf, type Prop, type Properties, type Segment } from "@nakama/plugin-api/properties-model"

const lineStart = (text: string, pos: number) => text.lastIndexOf("\n", pos - 1) + 1
const lineEnd = (text: string, pos: number) => {
  const i = text.indexOf("\n", pos)
  return i < 0 ? text.length : i
}

export type Quote = "" | '"' | "'"

/** Кавычки, в которых записано значение. */
export function quoteOf(text: string, prop: Prop): Quote {
  const c = text[prop.valueFrom]
  return prop.valueTo > prop.valueFrom && (c === '"' || c === "'") ? c : ""
}

/** Без кавычек текст прочитается обратно тем же. */
function plainOk(text: string, flow: boolean): boolean {
  const doc = parseDocument(flow ? `k: [${text}]` : `k: ${text}`, { schema: "core" })
  if (doc.errors.length || !isMap(doc.contents) || doc.contents.items.length !== 1) return false
  let v = doc.contents.items[0].value
  if (flow) {
    if (!isSeq(v) || v.items.length !== 1) return false
    v = v.items[0]
  }
  return isScalar(v) && v.type === "PLAIN" && v.source === text && !v.comment && !v.anchor && !v.tag?.startsWith("!")
}

/** Значение для YAML: в прежних кавычках, без них: если текст не испортится. */
export function formatValue(text: string, quote: Quote = "", flow = false): string {
  if (quote === "'") return `'${text.replace(/'/g, "''")}'`
  return quote === "" && plainOk(text, flow) ? text : JSON.stringify(text)
}

const formatKey = (key: string) => (/^[^\s"'#:?[\]{},&*!|>%@`-][^:#"'[\]{}]*$/.test(key) ? key : JSON.stringify(key))

/** Новое значение; пустое: остаётся `ключ:`. */
export function setText(prop: Prop, value: string, quote: Quote): Edit[] {
  return setRaw(prop, value === "" ? "" : formatValue(value, quote))
}

/** Заменить запись значения (`raw` как в файле; отмена правки возвращает исходную). */
export function setRaw(prop: Prop, raw: string): Edit[] {
  if (raw === "") return prop.valueTo > prop.colon ? [{ from: prop.colon, to: prop.valueTo, insert: "" }] : []
  if (prop.valueFrom === prop.valueTo) return [{ from: prop.colon, to: prop.colon, insert: ` ${raw}` }]
  return [{ from: prop.valueFrom, to: prop.valueTo, insert: raw }]
}

/** Добавить элементы списка (уже имеющиеся пропускаются). */
export function addItems(text: string, prop: Prop, names: string[]): Edit[] {
  const list = prop.list
  const have = new Set(prop.items)
  const add = names.filter((n) => n && !have.has(n) && have.add(n))
  if (!list || !add.length) return []
  if (list.style === "block" && list.items.length) {
    const last = list.items[list.items.length - 1]
    const lead = text.slice(lineStart(text, last.from), last.from)
    const at = lineEnd(text, last.to)
    return [{ from: at, to: at, insert: add.map((n) => `\n${lead}${formatValue(n)}`).join("") }]
  }
  const flow = add.map((n) => formatValue(n, "", true)).join(", ")
  if (list.style === "flow" && list.items.length) {
    const at = list.items[list.items.length - 1].to
    return [{ from: at, to: at, insert: `, ${flow}` }]
  }
  const old = list.style === "scalar" ? prop.items.map((n) => `${formatValue(n, "", true)}, `).join("") : ""
  return setRaw(prop, `[${old}${flow}]`)
}

/** Убрать элемент списка `index`. */
export function removeItem(text: string, prop: Prop, index: number): Edit[] {
  const list = prop.list
  const item = list?.items[index]
  if (!list || !item) return []
  if (list.style === "scalar") {
    const rest = prop.items.filter((_, i) => i !== index)
    return setRaw(prop, rest.length ? `[${rest.map((n) => formatValue(n, "", true)).join(", ")}]` : "")
  }
  if (list.style === "flow") {
    const next = list.items[index + 1]
    if (next) return [{ from: item.from, to: next.from, insert: "" }]
    const prev = list.items[index - 1]
    return [{ from: prev ? prev.to : item.from, to: item.to, insert: "" }]
  }
  const cut = { from: lineStart(text, item.from) - 1, to: lineEnd(text, item.to), insert: "" }
  return list.items.length > 1 ? [cut] : cut.from === prop.colon ? [{ ...cut, insert: " []" }] : [{ from: prop.colon, to: prop.colon, insert: " []" }, cut]
}

/** Имя уже занято другим свойством. */
export const hasKey = (p: Properties, key: string, except?: Prop) => p.props.some((x) => x !== except && x.key === key)

export function renameKey(prop: Prop, key: string): Edit[] {
  return key === prop.key ? [] : [{ from: prop.keyFrom, to: prop.keyTo, insert: formatKey(key) }]
}

/** Удалить свойство со всеми его строками; последнее (и ничего больше нет): вместе с `---`. */
export function removeProp(text: string, p: Properties, prop: Prop): Edit[] {
  if (!p.block) return []
  const from = lineStart(text, prop.keyFrom)
  const to = Math.min(prop.end + 1, p.block.bodyTo)
  const rest = text.slice(p.block.bodyFrom, from) + text.slice(to, p.block.bodyTo)
  if (rest.trim() === "") return [{ from: p.block.from, to: Math.min(p.block.to + 1, text.length), insert: "" }]
  return [{ from, to, insert: "" }]
}

/** Новое пустое свойство в конец; документ без frontmatter его получает. */
export function addProp(text: string, p: Properties, key: string): Edit[] {
  if (!p.block) {
    const at = text.startsWith("\uFEFF") ? 1 : 0
    return [{ from: at, to: at, insert: `---\n${formatKey(key)}:\n---\n` }]
  }
  const first = p.props[0]
  const indent = first ? text.slice(lineStart(text, first.keyFrom), first.keyFrom) : ""
  return [{ from: p.block.bodyTo, to: p.block.bodyTo, insert: `${indent}${formatKey(key)}:\n` }]
}

/** Ссылка из значения для открытия в библиотеке. */
export const linkInfo = (link: { kind: "url" | "wiki"; url: string }): LinkInfo => ({
  ...link,
  text: link.url,
  from: 0,
  to: 0,
  textFrom: 0,
  textTo: 0,
  urlFrom: 0,
  urlTo: 0,
})

/** Теги документов со счётчиком документов: одинаковые без учёта регистра вместе, частые первыми. */
export function countTags(docs: string[][]): { tag: string; count: number }[] {
  const out = new Map<string, { tag: string; count: number }>()
  for (const tags of docs) {
    for (const key of new Set(tags.map((x) => x.toLocaleLowerCase()))) {
      const had = out.get(key)
      if (had) had.count++
      else out.set(key, { tag: tags.find((x) => x.toLocaleLowerCase() === key) ?? key, count: 1 })
    }
  }
  return [...out.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}
