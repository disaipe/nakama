/**
 * Подсветка блоков кода в ответах разборщиками CodeMirror 6 (без редактора): язык по строке
 * после ``` (`ts`, `python`, `bash`…). Неизвестный язык: простой текст.
 */
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { markdown } from "@codemirror/lang-markdown"
import { php } from "@codemirror/lang-php"
import { python } from "@codemirror/lang-python"
import { rust } from "@codemirror/lang-rust"
import { PostgreSQL, sql } from "@codemirror/lang-sql"
import { yaml } from "@codemirror/lang-yaml"
import { LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language"
import { c, cpp, csharp, java, kotlin } from "@codemirror/legacy-modes/mode/clike"
import { diff } from "@codemirror/legacy-modes/mode/diff"
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile"
import { go } from "@codemirror/legacy-modes/mode/go"
import { shell } from "@codemirror/legacy-modes/mode/shell"
import { toml } from "@codemirror/legacy-modes/mode/toml"
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight"

const legacy = (parser: StreamParser<unknown>) => () => new LanguageSupport(StreamLanguage.define(parser))

/** Имя языка в Markdown → разборщик (создаётся при первом использовании). */
const factories: Record<string, () => LanguageSupport> = {
  ts: () => javascript({ jsx: true, typescript: true }),
  js: () => javascript({ jsx: true }),
  json: () => json(),
  css: () => css(),
  html: () => html(),
  python: () => python(),
  rust: () => rust(),
  sql: () => sql({ dialect: PostgreSQL }),
  yaml: () => yaml(),
  markdown: () => markdown(),
  // Файлы `.php` начинаются с `<?php`: разбор с HTML вокруг, как в редакторе.
  php: () => php(),
  c: legacy(c),
  cpp: legacy(cpp),
  java: legacy(java),
  kotlin: legacy(kotlin),
  csharp: legacy(csharp),
  go: legacy(go),
  shell: legacy(shell),
  toml: legacy(toml),
  diff: legacy(diff),
  dockerfile: legacy(dockerFile),
}

const aliases: Record<string, string> = {
  typescript: "ts",
  tsx: "ts",
  javascript: "js",
  jsx: "js",
  mjs: "js",
  jsonc: "json",
  json5: "json",
  scss: "css",
  xml: "html",
  svg: "html",
  vue: "html",
  py: "python",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  golang: "go",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  console: "shell",
  patch: "diff",
  docker: "dockerfile",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
}

const cache = new Map<string, LanguageSupport>()

export function languageFor(info: string): LanguageSupport | null {
  const name = info.trim().toLowerCase().split(/\s/)[0] ?? ""
  const key = aliases[name] ?? name
  const make = factories[key]
  if (!make) return null
  let lang = cache.get(key)
  if (!lang) cache.set(key, (lang = make()))
  return lang
}

/** Классы токенов; цвета: токены темы `--syntax-*` (style.css). */
const highlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword], class: "hm-tok-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "hm-tok-string" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "hm-tok-number" },
  { tag: [t.comment, t.meta, t.processingInstruction], class: "hm-tok-comment" },
  { tag: [t.typeName, t.className, t.tagName], class: "hm-tok-type" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.attributeName], class: "hm-tok-function" },
  { tag: [t.inserted], class: "hm-tok-inserted" },
  { tag: [t.deleted], class: "hm-tok-deleted" },
])

export interface Token {
  text: string
  cls?: string
}

/** Больше: без подсветки: разбор огромного блока задержит показ ответа. */
const MAX_CHARS = 200_000

export function highlight(code: string, info: string): Token[] | null {
  const lang = languageFor(info)
  if (!lang || code.length > MAX_CHARS) return null
  const tree = lang.language.parser.parse(code)
  const out: Token[] = []
  let pos = 0
  highlightTree(tree, highlighter, (from, to, cls) => {
    if (from > pos) out.push({ text: code.slice(pos, from) })
    out.push({ text: code.slice(from, to), cls })
    pos = to
  })
  if (pos < code.length) out.push({ text: code.slice(pos) })
  return out
}
