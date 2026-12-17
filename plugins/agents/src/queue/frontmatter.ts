/**
 * Frontmatter задачи (`.nakama/tasks/T*.md`): разбор узкого подмножества YAML и точечная правка
 * полей. Файл пишет и человек, поэтому правка меняет только строки изменённых полей, остальное
 * (BOM, CRLF/LF, порядок, комментарии, пустые строки, текст после frontmatter) остаётся байт в байт.
 *
 * Подмножество: ключи верхнего уровня; скаляры (строка, число, `true`/`false`, `null`/`~`/пусто,
 * строки в кавычках); список в строке `[a, b]`; блок-список скаляров или словарей (`- n: 1` и
 * строки словаря с отступом); блок-словарь скаляров. Комментарий `# …` после значения сохраняется,
 * если поле остаётся скаляром.
 */

export type Scalar = string | number | boolean | null
export type Value = Scalar | Scalar[] | Record<string, Scalar>[] | Record<string, Scalar>

interface Line {
  text: string
  eol: string
}

interface Entry {
  key: string
  /** Индексы строк в `lines` (полуинтервал). */
  start: number
  end: number
}

export interface FrontmatterDoc {
  bom: string
  lines: Line[]
  /** Строка открывающей и закрывающей `---`; `-1`: frontmatter нет. */
  open: number
  close: number
  entries: Entry[]
  eol: string
}

const KEY_LINE = /^([A-Za-z_][\w-]*):(?:\s|$)/

function splitLines(s: string): Line[] {
  const out: Line[] = []
  const re = /\r\n|\n/g
  let at = 0
  for (let m = re.exec(s); m; m = re.exec(s)) {
    out.push({ text: s.slice(at, m.index), eol: m[0] })
    at = m.index + m[0].length
  }
  out.push({ text: s.slice(at), eol: "" })
  return out
}

export function parseDoc(text: string): FrontmatterDoc {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : ""
  const lines = splitLines(text.slice(bom.length))
  const eol = lines.find((l) => l.eol)?.eol ?? "\n"
  let open = -1
  let close = -1
  if (lines[0]?.text === "---" && lines[0].eol) {
    open = 0
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].text === "---" || lines[i].text === "...") {
        close = i
        break
      }
    }
    if (close < 0) open = -1
  }
  const entries: Entry[] = []
  if (open >= 0) {
    for (let i = open + 1; i < close; i++) {
      const m = KEY_LINE.exec(lines[i].text)
      if (m) {
        entries.push({ key: m[1], start: i, end: i + 1 })
        continue
      }
      // Продолжение значения: строка с отступом или элемент списка без отступа.
      const last = entries[entries.length - 1]
      const t = lines[i].text
      if (last && last.end === i && (/^\s+\S/.test(t) || /^-(\s|$)/.test(t))) last.end = i + 1
    }
  }
  return { bom, lines, open, close, entries, eol }
}

export function renderDoc(doc: FrontmatterDoc): string {
  return doc.bom + doc.lines.map((l) => l.text + l.eol).join("")
}

/** Текст после frontmatter (весь текст, если его нет), без BOM. */
export function bodyOf(doc: FrontmatterDoc): string {
  const from = doc.open >= 0 ? doc.close + 1 : 0
  return doc.lines.slice(from).map((l) => l.text + l.eol).join("")
}

/** Строка без комментария `# …` (комментарий начинается после пробела и не внутри кавычек). */
function splitComment(s: string): { value: string; comment: string } {
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      if (!s.slice(0, i).trim()) quote = c
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      let j = i
      while (j > 0 && /\s/.test(s[j - 1])) j--
      return { value: s.slice(0, j), comment: s.slice(j) }
    }
  }
  return { value: s.replace(/\s+$/, ""), comment: "" }
}

export function parseScalar(raw: string): Scalar {
  const s = raw.trim()
  if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null
  if (s === "true" || s === "True") return true
  if (s === "false" || s === "False") return false
  if (/^-?\d+$/.test(s)) return Number(s)
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'")
  return s
}

function splitFlow(inner: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: string | null = null
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (quote) {
      cur += c
      if (c === "\\" && quote === '"' && i + 1 < inner.length) cur += inner[++i]
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === ",") {
      out.push(cur)
      cur = ""
    } else cur += c
  }
  if (cur.trim() || out.length) out.push(cur)
  return out
}

function parseInline(raw: string): Scalar | Scalar[] {
  const s = raw.trim()
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map(parseScalar)
  return parseScalar(s)
}

function parseEntry(doc: FrontmatterDoc, e: Entry): Value {
  const first = doc.lines[e.start].text
  const rest = splitComment(first.slice(e.key.length + 1)).value
  const more = doc.lines.slice(e.start + 1, e.end).map((l) => l.text)
  if (rest.trim() || !more.some((t) => t.trim())) return parseInline(rest)
  const items = more.filter((t) => t.trim() && !t.trim().startsWith("#"))
  if (/^\s*-(\s|$)/.test(items[0] ?? "")) {
    // Блок-список: скаляры или словари.
    const list: (Scalar | Record<string, Scalar>)[] = []
    let cur: Record<string, Scalar> | null = null
    for (const t of items) {
      const item = /^(\s*)-(?:\s+(.*))?$/.exec(t)
      const body = item ? (item[2] ?? "") : t.trim()
      const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(splitComment(body).value.trim())
      if (item) {
        if (kv) {
          cur = { [kv[1]]: parseScalar(kv[2] ?? "") }
          list.push(cur)
        } else {
          cur = null
          list.push(parseScalar(splitComment(body).value))
        }
      } else if (kv && cur) cur[kv[1]] = parseScalar(kv[2] ?? "")
    }
    return list as Value
  }
  const map: Record<string, Scalar> = {}
  for (const t of items) {
    const kv = /^\s+([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(splitComment(t).value)
    if (kv) map[kv[1]] = parseScalar(kv[2] ?? "")
  }
  return map
}

/** Все поля frontmatter. */
export function readFields(doc: FrontmatterDoc): Record<string, Value> {
  const out: Record<string, Value> = {}
  for (const e of doc.entries) out[e.key] = parseEntry(doc, e)
  return out
}

const PLAIN = /^[^\s\-?:,[\]{}#&*!|>'"%@`][^#]*$/

export function formatScalar(v: Scalar): string {
  if (v === null) return "null"
  if (typeof v !== "string") return String(v)
  const plain =
    PLAIN.test(v) &&
    !/\s$/.test(v) &&
    !/:(\s|$)/.test(v) &&
    !/\s#/.test(v) &&
    parseScalar(v) === v &&
    !/^-?\d+(\.\d+)?$/.test(v)
  return plain ? v : JSON.stringify(v)
}

function formatFlowItem(v: Scalar): string {
  const s = formatScalar(v)
  return typeof v === "string" && /[,[\]]/.test(s) && !s.startsWith('"') ? JSON.stringify(v) : s
}

/** Строки поля без перевода строки. */
export function formatField(key: string, v: Value): string[] {
  if (!Array.isArray(v)) {
    if (v !== null && typeof v === "object") {
      const keys = Object.keys(v)
      if (!keys.length) return [`${key}: {}`]
      return [`${key}:`, ...keys.map((k) => `  ${k}: ${formatScalar(v[k])}`)]
    }
    return [`${key}: ${formatScalar(v)}`]
  }
  if (v.every((x) => x === null || typeof x !== "object")) return [`${key}: [${(v as Scalar[]).map(formatFlowItem).join(", ")}]`]
  const out = [`${key}:`]
  for (const item of v) {
    if (item === null || typeof item !== "object") {
      out.push(`  - ${formatScalar(item)}`)
      continue
    }
    const keys = Object.keys(item)
    keys.forEach((k, i) => out.push(`${i ? "    " : "  - "}${k}: ${formatScalar(item[k])}`))
  }
  return out
}

/**
 * Поля `patch` в документ: `undefined` удаляет поле, новое поле встаёт перед закрывающей `---`.
 * Поле, значение которого не изменилось, не трогается (строки и комментарии остаются как были).
 * Документ без frontmatter его получает (с переводом строки файла).
 */
export function setFields(text: string, patch: Record<string, Value | undefined>): string {
  let doc = parseDoc(text)
  if (doc.open < 0) {
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined)
    if (!keys.length) return text
    const eol = doc.eol
    const body = doc.lines.map((l) => l.text + l.eol).join("")
    doc = parseDoc(`${doc.bom}---${eol}---${eol}${body}`)
  }
  const lines = [...doc.lines]
  const eol = doc.eol
  // С конца, чтобы индексы прежних записей оставались верными.
  const edits: { start: number; end: number; lines: string[] }[] = []
  const adds: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    const entry = doc.entries.find((e) => e.key === key)
    if (!entry) {
      if (value !== undefined) adds.push(...formatField(key, value))
      continue
    }
    if (value === undefined) {
      edits.push({ start: entry.start, end: entry.end, lines: [] })
      continue
    }
    const old = parseEntry(doc, entry)
    if (JSON.stringify(formatField(key, old)) === JSON.stringify(formatField(key, value))) continue
    const next = formatField(key, value)
    // Скаляр остаётся скаляром: комментарий строки сохраняется.
    if (next.length === 1 && entry.end - entry.start === 1) {
      const { comment } = splitComment(doc.lines[entry.start].text.slice(key.length + 1))
      if (comment) next[0] += comment
    }
    edits.push({ start: entry.start, end: entry.end, lines: next })
  }
  edits.sort((a, b) => b.start - a.start)
  if (adds.length) lines.splice(doc.close, 0, ...adds.map((t) => ({ text: t, eol })))
  for (const e of edits) {
    // Последняя строка записи сохраняет свой перевод строки (он всегда есть: дальше `---`).
    lines.splice(e.start, e.end - e.start, ...e.lines.map((t) => ({ text: t, eol: eol })))
  }
  return renderDoc({ ...doc, lines })
}
