/** Frontmatter документа (`---` … `---` в начале файла): границы и теги. Чистые функции. */

/** Начало текста после frontmatter; 0: его нет. BOM и CRLF допускаются. */
export function bodyStart(text: string): number {
  const m = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/.exec(text)
  return m ? m[0].length : 0
}

/** Тег и его место: номер строки файла с 0 и смещение имени в строке. */
export interface TagRef {
  tag: string
  line: number
  col: number
}

/** Имена в куске строки: через запятую, в кавычках или без, `#` в начале не считается, комментарий отброшен. */
function namesIn(s: string, at: number, line: number, out: TagRef[]) {
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|(\s#.*$)|([^,"'\s](?:[^,\s]|[^\S\n]+(?![#\s]))*)/g)) {
    if (m[3] !== undefined) return
    const raw = m[1] ?? m[2] ?? m[4]
    const lead = (m[4] === undefined ? 1 : 0) + (raw.startsWith("#") ? 1 : 0)
    const tag = raw.replace(/^#/, "").trim()
    if (tag) out.push({ tag, line, col: at + m.index + lead })
  }
}

/** Теги из поля `tags` (или `tag`): `[a, b]`, `a, b` и список строками `- a`. */
export function tagsOf(text: string): TagRef[] {
  const end = bodyStart(text)
  if (!end) return []
  const lines = text.slice(0, end).split(/\r?\n/)
  const out: TagRef[] = []
  let inside = false
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^---[ \t]*$/.test(line)) break
    const key = /^(["']?)tags?\1[ \t]*:(?=\s|$)/i.exec(line)
    if (key) inside = true
    else if (/^[^\s#\-\]]/.test(line)) inside = false
    if (!inside || /^\s*#/.test(line)) continue
    const from = key ? key[0].length : (/^\s*-\s+/.exec(line)?.[0].length ?? 0)
    // Скобки списка пробелами: позиции имён остаются прежними.
    const part = line.slice(from).replace(/^\s*\[/, (s) => " ".repeat(s.length)).replace(/\](?=\s*(?:#.*)?$)/, " ")
    if (/^\s*(?:-\s*)?$/.test(part)) continue
    namesIn(part, from, i, out)
  }
  return out
}

/** Тег подходит под искомый: тот же без учёта регистра или вложенный (`работа` находит `работа/план`). */
export function tagMatches(tag: string, want: string): boolean {
  const a = tag.toLocaleLowerCase()
  const b = want.toLocaleLowerCase()
  return a === b || a.startsWith(`${b}/`)
}
