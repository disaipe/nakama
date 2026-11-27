/** Шрифт чата из настроек: CSS-переменные для `.hm-chat` (см. style.css). */

export const CHAT_FONTS = ["app", "serif", "mono"] as const
export type ChatFont = (typeof CHAT_FONTS)[number]

/** Своего размера нет — размер шрифта приложения (`--content-font-size`). */
export const CHAT_FONT_SIZE_DEFAULT = null
export const CHAT_FONT_SIZE_MIN = 11
export const CHAT_FONT_SIZE_MAX = 24

const FAMILY: Record<ChatFont, string | null> = {
  app: null,
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  mono: 'ui-monospace, "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace',
}

/** Свой размер чата: вне пределов — ближайший допустимый; не число (пусто) — `null`, размер приложения. */
export function chatFontSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  return Math.min(CHAT_FONT_SIZE_MAX, Math.max(CHAT_FONT_SIZE_MIN, Math.round(value)))
}

/**
 * Переменные для `style` контейнера чата: без своего размера — без `--hm-chat-size` (CSS берёт
 * `--content-font-size` приложения), шрифт приложения — без `--hm-chat-font`.
 */
export function chatFontVars(size: unknown, font: unknown): Record<string, string> {
  const vars: Record<string, string> = {}
  const px = chatFontSize(size)
  if (px !== null) vars["--hm-chat-size"] = `${px}px`
  const family = CHAT_FONTS.includes(font as ChatFont) ? FAMILY[font as ChatFont] : null
  if (family) vars["--hm-chat-font"] = family
  return vars
}
