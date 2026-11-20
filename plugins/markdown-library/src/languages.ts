/**
 * Языки кода в ```-блоках — общие для редактора (подсветка при правке) и просмотра.
 * Набор подобран под реальные заметки: PHP и bash встречаются чаще всего.
 */
import { css } from "@codemirror/lang-css"
import { html } from "@codemirror/lang-html"
import { javascript } from "@codemirror/lang-javascript"
import { json } from "@codemirror/lang-json"
import { markdown } from "@codemirror/lang-markdown"
import { php } from "@codemirror/lang-php"
import { python } from "@codemirror/lang-python"
import { rust } from "@codemirror/lang-rust"
import { MySQL, PostgreSQL, sql, StandardSQL } from "@codemirror/lang-sql"
import { yaml } from "@codemirror/lang-yaml"
import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language"
import { diff } from "@codemirror/legacy-modes/mode/diff"
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile"
import { go } from "@codemirror/legacy-modes/mode/go"
import { nginx } from "@codemirror/legacy-modes/mode/nginx"
import { properties } from "@codemirror/legacy-modes/mode/properties"
import { pug } from "@codemirror/legacy-modes/mode/pug"
import { shell } from "@codemirror/legacy-modes/mode/shell"
import { toml } from "@codemirror/legacy-modes/mode/toml"

const legacy = (parser: StreamParser<unknown>) => new LanguageSupport(StreamLanguage.define(parser))

/** Остальные языки (mermaid, text, …) показываются без подсветки. */
export const codeLanguages: LanguageDescription[] = [
  LanguageDescription.of({ name: "PHP", alias: ["php", "phtml", "blade"], support: php() }),
  LanguageDescription.of({ name: "Shell", alias: ["bash", "sh", "shell", "zsh", "console", "shellscript"], support: legacy(shell) }),
  LanguageDescription.of({ name: "JavaScript", alias: ["js", "jsx", "mjs", "cjs"], support: javascript({ jsx: true }) }),
  LanguageDescription.of({ name: "TypeScript", alias: ["ts", "tsx"], support: javascript({ jsx: true, typescript: true }) }),
  LanguageDescription.of({ name: "JSON", alias: ["json5", "jsonc"], support: json() }),
  LanguageDescription.of({ name: "CSS", alias: ["scss", "less"], support: css() }),
  LanguageDescription.of({ name: "HTML", alias: ["xml", "svg", "vue"], support: html() }),
  LanguageDescription.of({ name: "SQL", alias: ["sql"], support: sql({ dialect: StandardSQL }) }),
  LanguageDescription.of({ name: "MySQL", alias: ["mysql", "mariadb"], support: sql({ dialect: MySQL }) }),
  LanguageDescription.of({ name: "PostgreSQL", alias: ["pgsql", "postgres", "postgresql", "psql"], support: sql({ dialect: PostgreSQL }) }),
  LanguageDescription.of({ name: "Python", alias: ["py"], support: python() }),
  LanguageDescription.of({ name: "Rust", alias: ["rs"], support: rust() }),
  LanguageDescription.of({ name: "Go", alias: ["golang"], support: legacy(go) }),
  LanguageDescription.of({ name: "YAML", alias: ["yml"], support: yaml() }),
  LanguageDescription.of({ name: "TOML", support: legacy(toml) }),
  LanguageDescription.of({ name: "INI", alias: ["ini", "env", "dotenv", "properties", "conf"], support: legacy(properties) }),
  LanguageDescription.of({ name: "Pug", alias: ["jade"], support: legacy(pug) }),
  LanguageDescription.of({ name: "Dockerfile", alias: ["docker"], support: legacy(dockerFile) }),
  LanguageDescription.of({ name: "Nginx", alias: ["nginxconf"], support: legacy(nginx) }),
  LanguageDescription.of({ name: "Diff", alias: ["patch"], support: legacy(diff) }),
  LanguageDescription.of({ name: "Markdown", alias: ["md"], support: markdown() }),
]

/** Язык по имени из ```-блока (`php`, `Bash`, `ts`) или `null`. */
/** Название языка для подписи (`ts` → `TypeScript`); неизвестный — как написан. */
export function languageName(info: string): string {
  const name = info.trim().split(/\s/)[0] ?? ""
  return LanguageDescription.matchLanguageName(codeLanguages, name, false)?.name ?? name
}

export function findLanguage(info: string): LanguageSupport | null {
  const name = info.trim().split(/\s/)[0]
  if (!name) return null
  return LanguageDescription.matchLanguageName(codeLanguages, name, false)?.support ?? null
}
