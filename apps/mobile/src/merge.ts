// Пошаговое слияние конфликта на телефоне (docs/plans/mobile.md, этап 4Б): файл на диске
// («моё») и версия сервера делятся на одинаковые куски и блоки различий; по каждому блоку
// пользователь выбирает «моё», «с сервера» или «оба», итог собирается байт в байт (переводы
// строк, BOM и frontmatter остаются как в выбранных строках).

/** Кусок текста: одинаковые строки или блок различий. Строки хранятся с переводом строки. */
export type Segment = { kind: "same"; lines: string[] } | { kind: "change"; local: string[]; remote: string[] }

export type Choice = "local" | "remote" | "both"

/** Строки вместе с их переводом строки (`\n` или `\r\n`); последняя может быть без него. */
export function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Больше этого числа пар строк LCS не считается: всё различающееся одним блоком. */
const MAX_CELLS = 4_000_000

/** Разбить два текста на одинаковые куски и блоки различий (по строкам). */
export function diffSegments(local: string, remote: string): Segment[] {
  const a = splitLines(local)
  const b = splitLines(remote)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const out: Segment[] = []
  const same = (lines: string[]) => {
    if (!lines.length) return
    const last = out[out.length - 1]
    if (last?.kind === "same") last.lines.push(...lines)
    else out.push({ kind: "same", lines: [...lines] })
  }
  const change = (l: string[], r: string[]) => {
    if (!l.length && !r.length) return
    const last = out[out.length - 1]
    if (last?.kind === "change") {
      last.local.push(...l)
      last.remote.push(...r)
    } else out.push({ kind: "change", local: [...l], remote: [...r] })
  }
  same(a.slice(0, start))
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (midA.length * midB.length > MAX_CELLS) change(midA, midB)
  else {
    // LCS по строкам: длины общих хвостов, затем проход сверху.
    const n = midA.length
    const m = midB.length
    const w = m + 1
    const len = new Uint32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] = midA[i] === midB[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1])
      }
    }
    let i = 0
    let j = 0
    let l: string[] = []
    let r: string[] = []
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        change(l, r)
        l = []
        r = []
        same([midA[i]])
        i++
        j++
      } else if (j >= m || (i < n && len[(i + 1) * w + j] >= len[i * w + j + 1])) l.push(midA[i++])
      else r.push(midB[j++])
    }
    change(l, r)
  }
  same(a.slice(endA))
  return out
}

/** Блоки различий по порядку. */
export const changes = (segments: Segment[]) => segments.filter((s): s is Extract<Segment, { kind: "change" }> => s.kind === "change")

/** Перевод строки текста: `\r\n`, если первая строка с переводом им кончается. */
export function eolOf(segments: Segment[]): string {
  for (const s of segments) {
    const lines = s.kind === "same" ? s.lines : [...s.local, ...s.remote]
    const l = lines.find((x) => x.endsWith("\n"))
    if (l) return l.endsWith("\r\n") ? "\r\n" : "\n"
  }
  return "\n"
}

/** Строки выбора: «оба»: сначала моё, затем с сервера (своё без перевода строки в конце получает `eol`). */
export function chosenLines(seg: Extract<Segment, { kind: "change" }>, choice: Choice, eol = "\n"): string[] {
  if (choice === "local") return seg.local
  if (choice === "remote") return seg.remote
  const local = [...seg.local]
  const last = local[local.length - 1]
  if (last !== undefined && !last.endsWith("\n") && seg.remote.length) local[local.length - 1] = last + eol
  return [...local, ...seg.remote]
}

/** Итоговый текст по выбору для каждого блока различий (`choices[i]`: i-й блок). */
export function mergeText(segments: Segment[], choices: Choice[]): string {
  const eol = eolOf(segments)
  let k = 0
  let out = ""
  for (const s of segments) {
    if (s.kind === "same") out += s.lines.join("")
    else out += chosenLines(s, choices[k++] ?? "local", eol).join("")
  }
  return out
}

/** Строки контекста вокруг блока: до `n` одинаковых строк перед ним и после. */
export function contextOf(segments: Segment[], block: number, n = 3): { before: string[]; after: string[] } {
  let k = -1
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].kind !== "change" || ++k !== block) continue
    const prev = segments[i - 1]
    const next = segments[i + 1]
    return {
      before: prev?.kind === "same" ? prev.lines.slice(-n) : [],
      after: next?.kind === "same" ? next.lines.slice(0, n) : [],
    }
  }
  return { before: [], after: [] }
}
