#!/usr/bin/env node
/**
 * Проверка «цвета только из темы» (часть `npm run lint`): в коде ядра, plugin-api, плагинов и
 * шаблона нет цветов мимо токенов: палитры Tailwind (`bg-amber-500`), `black`/`white`,
 * произвольных значений (`bg-[#fff]`) и записанных цветов (`#fff`, `rgb(…)`, `oklch(…)`).
 * Значения цветов задаёт только тема: apps/desktop/src/themes/*.css (см. docs/plugins/design.md).
 *
 * Не проверяются: темы, компоненты shadcn (`components/ui/`), тесты. Строка с цветом-данными
 * (например, цвет проекта, который хранит внешний сервис) помечается комментарием `theme-colors: data`
 * на той же или предыдущей строке.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const DIRS = ["apps/desktop/src", "packages/plugin-api/src", "packages/agent-chat", "templates/plugin/src"]
for (const name of readdirSync(path.join(ROOT, "plugins"))) DIRS.push(`plugins/${name}/src`)

const SKIP_DIRS = new Set(["node_modules", "dist", "tests", "themes"])
const EXT = /\.(ts|tsx|css)$/
const MARK = "theme-colors: data"

const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose"
const PROPS = "bg|text|border|border-[trblxy]|ring|ring-offset|fill|stroke|outline|from|via|to|decoration|divide|shadow|caret|accent|placeholder"
const RULES = [
  { name: "палитра Tailwind", re: new RegExp(`(?<![\\w-])(?:${PROPS})-(?:${PALETTE})-\\d{2,3}\\b`, "g") },
  { name: "black/white Tailwind", re: new RegExp(`(?<![\\w-])(?:${PROPS})-(?:black|white)\\b`, "g") },
  { name: "произвольный цвет", re: /-\[(?:#|rgba?\(|hsla?\(|oklch\(|oklab\(|lab\(|lch\()/g },
  { name: "записанный цвет", re: /(?<![\w&-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/g },
]

function* files(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.has(name) && !p.endsWith(`components${path.sep}ui`)) yield* files(p)
    } else if (EXT.test(name) && !name.endsWith(".d.ts") && p !== path.join(ROOT, "apps/desktop/src/index.css")) {
      yield p
    }
  }
}

const problems = []
for (const dir of DIRS) {
  for (const file of files(path.join(ROOT, dir))) {
    const lines = readFileSync(file, "utf8").split("\n")
    lines.forEach((line, i) => {
      if (line.includes(MARK) || lines[i - 1]?.includes(MARK)) return
      for (const { name, re } of RULES) {
        for (const m of line.matchAll(re)) problems.push(`${path.relative(ROOT, file)}:${i + 1}:${m.index + 1}  ${name}: ${m[0]}`)
      }
    })
  }
}

if (problems.length) {
  console.error(problems.join("\n"))
  console.error(`\n${problems.length} цвет(ов) мимо токенов темы. Нужен токен из apps/desktop/src/themes/default.css (docs/plugins/design.md, «Цвета и темы»).`)
  process.exit(1)
}
