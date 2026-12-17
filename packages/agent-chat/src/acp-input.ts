/**
 * Поле ввода для ACP-агента: дополнение `/команда` (по `available_commands_update`) и `@путь`
 * (по папке сессии, записи читает ядро), содержимое `session/prompt` из текста и вложений,
 * строка идущего хода. Чистые функции без React и `ctx` (тесты: `tests/acp-input.test.ts`).
 */
import type { AcpChat, AcpCommand } from "./acp-chat.ts"
import type { CompletionItem, CompletionToken, Item } from "./chat-model.ts"

/** Сколько вариантов дополнения показывать. */
const LIMIT = 50

/** Команды агента, начинающиеся с набранного (`/co` → `compact`, `copy`); после пробела: нет. */
export function slashCompletions(commands: readonly AcpCommand[], token: CompletionToken): { items: CompletionItem[]; replaceFrom: number | null } {
  if (token.kind !== "slash" || /\s/.test(token.query)) return { items: [], replaceFrom: null }
  const typed = token.query.slice(1).toLowerCase()
  const items = commands
    .filter((c) => c.name.toLowerCase().startsWith(typed))
    .slice(0, LIMIT)
    .map((c) => ({ text: c.name, display: `/${c.name}`, meta: [c.hint, c.description].filter(Boolean).join(" · ") }))
  return { items, replaceFrom: 1 }
}

/** `@src/co` → папка `src/` и начало имени `co`; не `@…` или с `:` (`@file:`): `null`. */
export function pathQuery(token: CompletionToken): { dir: string; prefix: string } | null {
  if (token.kind !== "path" || !token.query.startsWith("@") || token.query.includes(":")) return null
  const rel = token.query.slice(1)
  if (rel.startsWith("/") || rel.split("/").includes("..")) return null
  const cut = rel.lastIndexOf("/") + 1
  return { dir: rel.slice(0, cut), prefix: rel.slice(cut) }
}

/** Папка для `listDir`: папка сессии и относительная часть (`src/`). */
export const joinDir = (cwd: string, dir: string) => (dir ? `${cwd.replace(/\/+$/, "")}/${dir.replace(/\/+$/, "")}` : cwd)

/**
 * Записи папки → варианты `@путь`: подходящие по началу имени (без учёта регистра), скрытые
 * только если набрана точка; папки первыми и со `/` на конце (следующий уровень сразу).
 */
export function pathCompletions(
  entries: readonly { name: string; dir: boolean }[],
  q: { dir: string; prefix: string },
  labels: { file: string; folder: string },
): CompletionItem[] {
  const p = q.prefix.toLowerCase()
  return entries
    .filter((e) => e.name.toLowerCase().startsWith(p) && (p.startsWith(".") || !e.name.startsWith(".")))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    .slice(0, LIMIT)
    .map((e) => {
      const name = e.dir ? `${e.name}/` : e.name
      return { text: `@${q.dir}${name}`, display: name, meta: e.dir ? labels.folder : labels.file }
    })
}

/** `file://`-адрес пути (части кодируются, `/` остаются). */
export const fileUri = (path: string) => `file://${path.split("/").map(encodeURIComponent).join("/")}`

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }

/** MIME картинки по имени файла (`image/png` по умолчанию). */
export const imageMime = (name: string) => MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "image/png"

/** Вложение, готовое к отправке: картинка `data:`-адресом или файл путём. */
export type PromptPart = { kind: "image"; dataUrl: string } | { kind: "file"; path: string; name: string }

/**
 * Содержимое `session/prompt`: текст, затем картинки (`image`; агент без `promptCapabilities.image`
 * их не получает) и файлы ссылками (`resource_link` с `file://`: базовая возможность ACP, агент
 * читает файл сам).
 */
export function promptBlocks(text: string, parts: readonly PromptPart[], caps: { image: boolean }): object[] {
  const blocks: object[] = []
  if (text) blocks.push({ type: "text", text })
  for (const p of parts) {
    if (p.kind === "file") {
      blocks.push({ type: "resource_link", uri: fileUri(p.path), name: p.name })
      continue
    }
    const m = /^data:([^;,]+);base64,(.*)$/.exec(p.dataUrl)
    if (m && caps.image) blocks.push({ type: "image", mimeType: m[1], data: m[2] })
  }
  return blocks
}

/** `promptCapabilities` из ответа `initialize` (по умолчанию ACP: только текст и ссылки). */
export function promptCaps(capabilities: Record<string, unknown> | null | undefined): { image: boolean; embeddedContext: boolean } {
  const p = capabilities?.promptCapabilities
  const o = p && typeof p === "object" ? (p as Record<string, unknown>) : {}
  return { image: o.image === true, embeddedContext: o.embeddedContext === true }
}

/** Агент меняет имя сессии (`session/set_title`): `sessionCapabilities.title`. */
export function canSetTitle(capabilities: Record<string, unknown> | null | undefined): boolean {
  const s = capabilities?.sessionCapabilities
  return !!s && typeof s === "object" && !!(s as Record<string, unknown>).title
}

/** Строка идущего хода: работающий инструмент (`→ bash`), иначе пусто (просто «Работает…»). */
export function turnStatus(s: AcpChat): string | null {
  if (!s.running) return null
  const last = s.items[s.items.length - 1]
  return last?.kind === "tool" && last.state === "running" ? `→ ${last.name}` : null
}

/**
 * Ответы с кнопками: последний ответ с текстом в каждом ходе (до следующего сообщения
 * пользователя) и последний ответ сессии (у него «Ветка»: ACP ветвит сессию целиком).
 */
export function turnEnds(items: readonly Item[]): { answers: Set<string>; last: string | null } {
  const answers = new Set<string>()
  let current: string | null = null
  let last: string | null = null
  for (const it of items) {
    if (it.kind === "user") {
      if (current) answers.add(current)
      current = null
    } else if (it.kind === "assistant" && it.text) {
      current = it.id
      last = it.id
    }
  }
  if (current) answers.add(current)
  return { answers, last }
}
