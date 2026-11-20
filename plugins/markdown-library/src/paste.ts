/**
 * Вставка как в Obsidian: если в буфере есть HTML с разметкой (таблица, списки, ссылки,
 * жирный текст), он превращается в markdown. Простой текст и HTML без разметки
 * (редакторы кода копируют `<div><span style>`) вставляются как есть.
 * Ctrl+Shift+V — всегда простой текст.
 */
import { gfm } from "@joplin/turndown-plugin-gfm"
import TurndownService from "turndown"

/** Есть ли в HTML что-то, ради чего стоит конвертировать. */
const RICH = /<(table|ul|ol|h[1-6]|blockquote|pre|img|hr|del|s|strike)\b|<a\s[^>]*href|<(strong|b|em|i)\b(?![^>]*font-weight:\s*normal)/i

let service: TurndownService | null = null

function turndown() {
  if (service) return service
  service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
    hr: "---",
  })
  service.use(gfm)
  service.remove(["style", "script", "meta", "title", "head"])
  // Пункты списков как в Obsidian: «- текст», «1. текст» (turndown выравнивает маркер до 4 символов).
  service.addRule("list-item", {
    filter: "li",
    replacement: (content, node, options) => {
      const parent = node.parentNode as HTMLElement | null
      let prefix = `${options.bulletListMarker} `
      if (parent?.nodeName === "OL") {
        const start = Number(parent.getAttribute("start") ?? 1)
        prefix = `${start + Array.prototype.indexOf.call(parent.children, node)}. `
      }
      const body = content
        .replace(/^\n+/, "")
        .replace(/\n+$/, "\n")
        .replace(/\n/gm, `\n${" ".repeat(prefix.length)}`)
      return prefix + body + (node.nextSibling && !/\n$/.test(body) ? "\n" : "")
    },
  })
  // Google Docs оборачивает весь фрагмент в <b style="font-weight:normal"> — это не жирный.
  service.addRule("not-bold", {
    filter: (node) => node.nodeName === "B" && /font-weight:\s*normal/i.test(node.getAttribute("style") ?? ""),
    replacement: (content) => content,
  })
  return service
}

/** Markdown из HTML буфера обмена или `null`, если вставлять простой текст. */
export function htmlToMarkdown(html: string): string | null {
  if (!RICH.test(html)) return null
  // Браузеры кладут фрагмент между <!--StartFragment--> и <!--EndFragment-->.
  const fragment = html.match(/<!--StartFragment-->([\s\S]*)<!--EndFragment-->/)?.[1] ?? html
  const md = turndown().turndown(fragment).trim()
  return md || null
}
