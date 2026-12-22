/**
 * Разбор unified diff (`git diff`) и раскладка для просмотра: строки, пары строк
 * в две колонки, изменённая часть строки. Чистая логика без React, для тестов.
 */

export type LineKind = "ctx" | "add" | "del"

export interface DiffLine {
  kind: LineKind
  /** Текст без знака в начале и без `\r` в конце. */
  text: string
  /** Номер строки в старой версии (`ctx`, `del`). */
  old?: number
  /** Номер строки в новой версии (`ctx`, `add`). */
  new?: number
  /** За строкой `\ No newline at end of file`. */
  noEol?: boolean
  /** В исходной строке был `\r` (CRLF), он нужен, чтобы собрать патч байт в байт. */
  cr?: boolean
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Текст после `@@ … @@` (обычно функция или раздел). */
  section: string
  lines: DiffLine[]
}

export type FileStatus = "added" | "deleted" | "modified" | "renamed" | "copied"

export interface FileDiff {
  /** `null`: файл новый. */
  oldPath: string | null
  /** `null`: файл удалён. */
  newPath: string | null
  status: FileStatus
  oldMode?: string
  newMode?: string
  /** Сходство переименованного или скопированного файла, %. */
  similarity?: number
  binary: boolean
  /** Diff конфликта (`diff --cc`): строки показываются как есть, без пар. */
  combined: boolean
  hunks: Hunk[]
}

/** Путь из заголовка: `a/x`, `"a/\321\204"` (git экранирует особые символы), `/dev/null`. */
export function headerPath(raw: string): string | null {
  let s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"')) s = unquote(s.slice(1, -1))
  if (s === "/dev/null") return null
  return s.replace(/^[ab]\//, "")
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

/** Строка в C-кавычках git: `\t`, `\"`, `\\` и байты UTF-8 восьмеричными `\321\204`. */
export function unquote(s: string): string {
  const bytes: number[] = []
  const enc = new TextEncoder()
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch !== "\\" || i + 1 >= s.length) {
      bytes.push(...enc.encode(ch))
      continue
    }
    const next = s[i + 1]
    const oct = /^[0-7]{3}/.exec(s.slice(i + 1))
    if (oct) {
      bytes.push(parseInt(oct[0], 8))
      i += 3
    } else if (next in ESCAPES) {
      bytes.push(ESCAPES[next])
      i += 1
    } else {
      bytes.push(...enc.encode(ch))
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/
const COMBINED_HUNK = /^@@@+ .* @@@+ ?(.*)$/

function newFile(): FileDiff {
  return { oldPath: null, newPath: null, status: "modified", binary: false, combined: false, hunks: [] }
}

/** `diff --git a/x b/y` → пути (если имена без пробелов или в кавычках, то точно, иначе пополам). */
function gitHeaderPaths(rest: string): [string | null, string | null] {
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest)
  if (quoted) return [headerPath(quoted[1]), headerPath(quoted[2])]
  // `a/имя с пробелами b/имя с пробелами`: половины равны, если файл не переименован.
  const half = (rest.length - 1) / 2
  if (Number.isInteger(half) && rest[half] === " ") return [headerPath(rest.slice(0, half)), headerPath(rest.slice(half + 1))]
  return [null, null]
}

const stripCr = (s: string) => (s.endsWith("\r") ? s.slice(0, -1) : s)
/** Текст строки и флаг CRLF. */
const body = (s: string) => (s.endsWith("\r") ? { text: s.slice(0, -1), cr: true as const } : { text: s })

/** Разобрать вывод `git diff` (одного или нескольких файлов). */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = []
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  let file: FileDiff | null = null
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      file = newFile()
      files.push(file)
      if (line.startsWith("diff --git ")) {
        const [a, b] = gitHeaderPaths(line.slice("diff --git ".length))
        file.oldPath = a
        file.newPath = b
      } else {
        file.combined = true
        file.oldPath = file.newPath = headerPath(line.replace(/^diff --(cc|combined) /, ""))
      }
      i++
      continue
    }
    if (!file) {
      i++
      continue
    }
    const hunk = file.combined ? null : HUNK.exec(line)
    const combinedHunk = file.combined ? COMBINED_HUNK.exec(line) : null
    if (hunk) {
      const h: Hunk = {
        oldStart: +hunk[1],
        oldLines: hunk[2] === undefined ? 1 : +hunk[2],
        newStart: +hunk[3],
        newLines: hunk[4] === undefined ? 1 : +hunk[4],
        section: hunk[5],
        lines: [],
      }
      file.hunks.push(h)
      i = readHunk(lines, i + 1, h)
      continue
    }
    if (combinedHunk) {
      const h: Hunk = { oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, section: combinedHunk[1], lines: [] }
      file.hunks.push(h)
      i++
      // Строки конфликта: по знаку в любой из колонок родителей.
      while (i < lines.length && !lines[i].startsWith("@@") && !lines[i].startsWith("diff --")) {
        const l = lines[i]
        const prefix = l.slice(0, 2)
        const kind: LineKind = prefix.includes("+") ? "add" : prefix.includes("-") ? "del" : "ctx"
        if (!l.startsWith("\\")) h.lines.push({ kind, text: stripCr(l.slice(2)) })
        i++
      }
      continue
    }
    applyHeader(file, line)
    i++
  }
  for (const f of files) {
    if (f.status === "modified" && f.oldPath === null) f.status = "added"
    if (f.status === "modified" && f.newPath === null) f.status = "deleted"
  }
  return files
}

/** Строки заголовка файла между `diff --git` и первым ханком. */
function applyHeader(file: FileDiff, line: string) {
  const value = (prefix: string) => (line.startsWith(prefix) ? line.slice(prefix.length) : null)
  let v: string | null
  if ((v = value("new file mode ")) !== null) {
    file.status = "added"
    file.newMode = v
    file.oldPath = null
  } else if ((v = value("deleted file mode ")) !== null) {
    file.status = "deleted"
    file.oldMode = v
    file.newPath = null
  } else if ((v = value("old mode ")) !== null) file.oldMode = v
  else if ((v = value("new mode ")) !== null) file.newMode = v
  else if ((v = value("similarity index ")) !== null) file.similarity = parseInt(v, 10)
  else if ((v = value("rename from ")) !== null) {
    file.status = "renamed"
    file.oldPath = headerPath(v)
  } else if ((v = value("rename to ")) !== null) file.newPath = headerPath(v)
  else if ((v = value("copy from ")) !== null) {
    file.status = "copied"
    file.oldPath = headerPath(v)
  } else if ((v = value("copy to ")) !== null) file.newPath = headerPath(v)
  else if ((v = value("--- ")) !== null) {
    const p = headerPath(v)
    if (p === null) file.oldPath = null
  } else if ((v = value("+++ ")) !== null) {
    const p = headerPath(v)
    if (p === null) file.newPath = null
  } else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true
}

/** Строки ханка: ровно столько, сколько указано в заголовке. */
function readHunk(lines: string[], i: number, h: Hunk): number {
  let oldNo = h.oldStart
  let newNo = h.newStart
  let oldLeft = h.oldLines
  let newLeft = h.newLines
  while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i].startsWith("\\"))) {
    const l = lines[i]
    const sign = l[0]
    if (sign === "\\") {
      const last = h.lines.at(-1)
      if (last) last.noEol = true
    } else if (sign === "+") {
      h.lines.push({ kind: "add", ...body(l.slice(1)), new: newNo++ })
      newLeft--
    } else if (sign === "-") {
      h.lines.push({ kind: "del", ...body(l.slice(1)), old: oldNo++ })
      oldLeft--
    } else if (sign === " " || l === "") {
      // Пустая строка контекста иногда приходит без пробела (редакторы обрезают его в .patch).
      h.lines.push({ kind: "ctx", ...body(l.slice(1)), old: oldNo++, new: newNo++ })
      oldLeft--
      newLeft--
    } else break
    i++
  }
  return i
}

/** Строка в две колонки: слева старая версия, справа новая; пустая сторона: `undefined`. */
export interface SplitRow {
  left?: DiffLine
  right?: DiffLine
}

/** Пары строк ханка: подряд идущие удаления и добавления стоят друг напротив друга. */
export function splitRows(hunk: Hunk): SplitRow[] {
  const rows: SplitRow[] = []
  const lines = hunk.lines
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (l.kind === "ctx") {
      rows.push({ left: l, right: l })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++])
    while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++])
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ left: dels[k], right: adds[k] })
  }
  return rows
}

/** Пары «удалено → добавлено» в ханке (для подсветки изменённой части строки). */
export function pairedLines(hunk: Hunk): Map<DiffLine, DiffLine> {
  const pairs = new Map<DiffLine, DiffLine>()
  for (const row of splitRows(hunk)) {
    if (row.left && row.right && row.left !== row.right) {
      pairs.set(row.left, row.right)
      pairs.set(row.right, row.left)
    }
  }
  return pairs
}

/**
 * Изменённая часть строки по сравнению с парной: `[from, to)` в `text`, по общему началу и концу.
 * `null`: строки совсем разные (подсвечивать нечего) или одинаковые.
 */
export function changedRange(text: string, other: string): [number, number] | null {
  if (text === other) return null
  let start = 0
  const max = Math.min(text.length, other.length)
  while (start < max && text[start] === other[start]) start++
  let end = 0
  while (end < max - start && text[text.length - 1 - end] === other[other.length - 1 - end]) end++
  // Общего меньше половины короткой строки: строка переписана, выделять часть бессмысленно.
  if (start + end < Math.max(Math.min(3, max), max / 2)) return null
  return [start, text.length - end]
}

/** Сколько строк добавлено и удалено. */
export function countLines(file: FileDiff): { added: number; deleted: number } {
  let added = 0
  let deleted = 0
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") added++
      else if (l.kind === "del") deleted++
    }
  }
  return { added, deleted }
}

/**
 * Колонки номеров строк: число цифр самого большого номера в старой и новой версии, 0: номеров
 * нет (новый файл без старой версии, удалённый без новой, конфликт), колонка не нужна.
 */
export function lineNumberDigits(file: FileDiff): { old: number; new: number } {
  let old = 0
  let neu = 0
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (l.old !== undefined && l.old > old) old = l.old
      if (l.new !== undefined && l.new > neu) neu = l.new
    }
  }
  const digits = (n: number) => (n > 0 ? String(n).length : 0)
  return { old: digits(old), new: digits(neu) }
}

/** Заголовок файла в тексте diff: всё до первого ханка (`diff --git`, `index`, `---`, `+++`). */
export function fileHeader(text: string): string | null {
  const i = text.search(/^@@ /m)
  if (i <= 0 || !text.startsWith("diff --git ")) return null
  return text.slice(0, i)
}
