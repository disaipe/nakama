/**
 * Vite-плагин: генерирует packages/plugin-api/theme.css из apps/desktop/src/index.css —
 * токены Tailwind (@theme inline) и dark-вариант, чтобы утилиты плагинов
 * (bg-primary, text-muted-foreground, dark:...) совпадали с приложением.
 * Значения переменных (--primary и т. д.) плагин во время работы берёт из :root приложения.
 *
 * Работает при любом запуске Vite (npm/bun, dev/build/tauri) и пересоздаёт файл
 * при изменении src/index.css в dev-режиме.
 */
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"

function extractTheme(src: string): string {
  const variants = src.match(/^@custom-variant[^;]+;/gm) ?? []
  const start = src.indexOf("@theme inline")
  if (start < 0) throw new Error("src/index.css: @theme inline block not found")
  let depth = 0
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++
    if (src[i] === "}" && --depth === 0) {
      return `/* СГЕНЕРИРОВАНО apps/desktop/scripts/plugin-theme.ts из apps/desktop/src/index.css — не редактировать вручную. */
${variants.join("\n")}

${src.slice(start, i + 1)}

/* Компоненты plugin-api (FindBar и др.) рисуются внутри плагина — их классы попадают в CSS плагина. */
@source "./src";
`
    }
  }
  throw new Error("src/index.css: unbalanced @theme inline block")
}

/** `input` — CSS приложения с блоком @theme inline, `output` — theme.css пакета plugin-api. */
export function pluginTheme(input: string, output: string): Plugin {

  const generate = () => {
    const css = extractTheme(readFileSync(input, "utf8"))
    let prev = ""
    try {
      prev = readFileSync(output, "utf8")
    } catch {
      // файла ещё нет
    }
    if (prev !== css) writeFileSync(output, css)
  }

  return {
    name: "nakama-plugin-theme",
    buildStart: generate,
    configureServer(server) {
      server.watcher.on("change", (file) => {
        if (path.resolve(file) === input) generate()
      })
    },
  }
}
