/** Сведения о тексте: размер в UTF-8, символы, слова. */
import { bodyStart } from "./frontmatter.ts"

export interface TextStats {
  /** Размер в байтах UTF-8, совпадает с файлом на диске после сохранения. */
  bytes: number
  /** Символы (кодовые точки Unicode) без переводов строк и BOM. */
  chars: number
  /** То же без пробельных символов. */
  charsNoSpaces: number
  words: number
}

const isSpace = (c: number) =>
  c === 0x20 || c === 0x09 || c === 0x0b || c === 0x0c || c === 0xa0 || c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000

const segmenters = new Map<string, Intl.Segmenter>()
const segmenterFor = (lang: string) => {
  let s = segmenters.get(lang)
  if (!s) segmenters.set(lang, (s = new Intl.Segmenter(lang, { granularity: "word" })))
  return s
}

const HYPHENS = new Set(["-", "\u2010", "\u2011"])

/**
 * Слова по правилам языка (Intl.Segmenter), как считает Word: «из-за» и «don't» считаются одним словом,
 * эмодзи, числа с точкой и знаки препинания словами не считаются (кроме чисел).
 * Segmenter делит слово по дефису, склеиваем «слово-дефис-слово» без пробелов обратно.
 */
export function countWords(text: string, lang: string): number {
  let n = 0
  let prevWord = false
  let hyphenAfterWord = false
  for (const seg of segmenterFor(lang).segment(text)) {
    if (seg.isWordLike) {
      if (!hyphenAfterWord) n++
      prevWord = true
      hyphenAfterWord = false
    } else {
      hyphenAfterWord = prevWord && HYPHENS.has(seg.segment)
      prevWord = false
    }
  }
  return n
}

/** Один проход по строке: байты UTF-8 и символы. */
export function textStats(text: string, lang: string): TextStats {
  let bytes = 0
  let chars = 0
  let charsNoSpaces = 0
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00)
        i++
      }
    }
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
    if (c === 0x0a || c === 0x0d || c === 0xfeff) continue
    chars++
    if (!isSpace(c)) charsNoSpaces++
  }
  return { bytes, chars, charsNoSpaces, words: countWords(text, lang) }
}

/** Сведения о документе: размер всего файла, символы и слова без frontmatter. */
export function documentStats(text: string, lang: string): TextStats {
  const all = textStats(text, lang)
  const from = bodyStart(text)
  return from ? { ...textStats(text.slice(from), lang), bytes: all.bytes } : all
}

/** 980 Б, 12,4 КБ, 3,1 МБ: по правилам языка. */
export function formatSize(bytes: number, lang: string, units: [string, string, string]): string {
  const [b, kb, mb] = units
  const num = (n: number, digits: number) => new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(n)
  if (bytes < 1024) return `${num(bytes, 0)} ${b}`
  if (bytes < 1024 * 1024) return `${num(bytes / 1024, 1)} ${kb}`
  return `${num(bytes / 1024 / 1024, 1)} ${mb}`
}
