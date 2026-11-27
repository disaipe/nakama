/**
 * Подсветка синтаксиса в diff разборщиками CodeMirror 6 (без редактора): язык — по имени файла.
 * Каждая сторона diff подсвечивается целиком, затем делится на строки — многострочные
 * комментарии и строки внутри ханка окрашены верно.
 */
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { markdown } from "@codemirror/lang-markdown"
import { php } from "@codemirror/lang-php"
import { python } from "@codemirror/lang-python"
import { rust } from "@codemirror/lang-rust"
import { MySQL, sql } from "@codemirror/lang-sql"
import { yaml } from "@codemirror/lang-yaml"
import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language"
import { diff } from "@codemirror/legacy-modes/mode/diff"
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile"
import { go } from "@codemirror/legacy-modes/mode/go"
import { nginx } from "@codemirror/legacy-modes/mode/nginx"
import { properties } from "@codemirror/legacy-modes/mode/properties"
import { shell } from "@codemirror/legacy-modes/mode/shell"
import { toml } from "@codemirror/legacy-modes/mode/toml"
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight"

const legacy = (parser: StreamParser<unknown>) => new LanguageSupport(StreamLanguage.define(parser))
const lang = (name: string, extensions: string[], support: LanguageSupport, filename?: RegExp) =>
  LanguageDescription.of({ name, extensions, filename, support })

/** Языки по расширению или имени файла; остальные файлы — без подсветки. */
const languages: LanguageDescription[] = [
  lang("TypeScript", ["ts", "tsx", "mts", "cts"], javascript({ jsx: true, typescript: true })),
  lang("JavaScript", ["js", "jsx", "mjs", "cjs"], javascript({ jsx: true })),
  lang("JSON", ["json", "json5", "jsonc"], json(), /^\.?(babelrc|eslintrc|prettierrc)$/),
  lang("CSS", ["css", "scss", "less"], css()),
  lang("HTML", ["html", "htm", "xml", "svg", "vue", "xhtml"], html()),
  lang("PHP", ["php", "phtml"], php()),
  lang("Python", ["py", "pyi", "pyw"], python()),
  lang("Rust", ["rs"], rust()),
  lang("Go", ["go"], legacy(go)),
  lang("SQL", ["sql"], sql({ dialect: MySQL })),
  lang("YAML", ["yml", "yaml"], yaml()),
  lang("TOML", ["toml"], legacy(toml), /^Cargo\.lock$/),
  lang("INI", ["ini", "properties", "conf", "cfg", "env"], legacy(properties), /^\.(env(\..*)?|editorconfig|gitconfig|npmrc)$/),
  lang("Shell", ["sh", "bash", "zsh"], legacy(shell), /^(\.(bashrc|zshrc|profile)|PKGBUILD)$/),
  lang("Dockerfile", ["dockerfile"], legacy(dockerFile), /^(Dockerfile|Containerfile)(\..*)?$/),
  lang("Nginx", ["nginx"], legacy(nginx), /^nginx\.conf$/),
  lang("Diff", ["diff", "patch"], legacy(diff)),
  lang("Markdown", ["md", "markdown", "mdx"], markdown()),
]

/** Язык файла по пути (`src/a.ts`, `Dockerfile`) или `null`. */
export function languageFor(path: string): LanguageSupport | null {
  const name = path.slice(path.lastIndexOf("/") + 1)
  return LanguageDescription.matchFilename(languages, name)?.support ?? null
}

/** Классы токенов; цвета — токены темы `--syntax-*` (style.css). */
export const highlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword], class: "git-tok-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "git-tok-string" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "git-tok-number" },
  { tag: [t.comment, t.meta, t.processingInstruction], class: "git-tok-comment" },
  { tag: [t.typeName, t.className, t.tagName], class: "git-tok-type" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName, t.special(t.variableName), t.standard(t.variableName)],
    class: "git-tok-function",
  },
  { tag: [t.heading, t.strong], class: "git-tok-strong" },
  { tag: t.emphasis, class: "git-tok-em" },
  { tag: [t.link, t.url], class: "git-tok-link" },
])

export interface Token {
  text: string
  /** Классы `git-tok-*`; нет — простой текст. */
  cls?: string
}

/** Больше — без подсветки: разбор огромного файла заметно задержит показ. */
const MAX_HIGHLIGHT_CHARS = 2_000_000

/**
 * Подсветить строки одного файла (подряд, как в файле) и разбить токены по строкам.
 * `null` — язык неизвестен или текст слишком большой.
 */
export function highlightLines(lines: string[], language: LanguageSupport | null): Token[][] | null {
  if (!language) return null
  const code = lines.join("\n")
  if (code.length > MAX_HIGHLIGHT_CHARS) return null
  const tree = language.language.parser.parse(code)
  const out: Token[][] = lines.map(() => [])
  // Начало каждой строки в `code` — для поиска строки токена.
  const starts: number[] = []
  let p = 0
  for (const l of lines) {
    starts.push(p)
    p += l.length + 1
  }
  let row = 0
  let pos = 0
  const emit = (from: number, to: number, cls?: string) => {
    while (from < to) {
      while (row + 1 < starts.length && starts[row + 1] <= from) row++
      const lineEnd = starts[row] + lines[row].length
      const end = Math.min(to, lineEnd)
      if (end > from) out[row].push({ text: code.slice(from, end), cls })
      // Перевод строки в токены не входит.
      from = end === lineEnd ? lineEnd + 1 : end
    }
  }
  highlightTree(tree, highlighter, (from, to, cls) => {
    if (from > pos) emit(pos, from)
    emit(from, to, cls)
    pos = to
  })
  if (pos < code.length) emit(pos, code.length)
  return out
}

/** Кусок строки: токен подсветки, возможно — в изменённой части (`mark`). */
export interface Segment extends Token {
  mark?: boolean
}

/** Токены строки, разрезанные по изменённой части `[from, to)`. */
export function markRange(tokens: Token[], range: [number, number] | null): Segment[] {
  if (!range || range[0] >= range[1]) return tokens
  const [from, to] = range
  const out: Segment[] = []
  let pos = 0
  for (const tok of tokens) {
    const end = pos + tok.text.length
    const cuts = [pos, Math.min(Math.max(from, pos), end), Math.min(Math.max(to, pos), end), end]
    for (let k = 0; k < 3; k++) {
      if (cuts[k + 1] > cuts[k]) {
        out.push({ text: tok.text.slice(cuts[k] - pos, cuts[k + 1] - pos), cls: tok.cls, mark: k === 1 || undefined })
      }
    }
    pos = end
  }
  return out
}
