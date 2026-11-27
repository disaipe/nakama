/**
 * Источники сессий Hermes (`source` строки сессии): откуда пришла сессия — сам Hermes (окно,
 * терминал), мессенджер, расписание. Чистые функции — без `ctx`, проверяются модульными тестами.
 */

/** Ключ источника «Hermes»: сессии, начатые в самом Hermes на машине подключения. */
export const HERMES_SOURCE = "hermes"

/**
 * Источники, которые считаются самим Hermes (как `LOCAL_SESSION_SOURCE_IDS` Hermes Desktop,
 * плюс `gui` — окно Hermes и nakama); пустой источник — тоже Hermes.
 */
const HERMES_SOURCES = new Set(["", "gui", "desktop", "local", "cli", "tui", "acp", "codex", "gateway", "kanban", "oneshot"])

/** Подписи источников (как `SOURCE_LABELS` Hermes Desktop). */
const LABELS: Record<string, string> = {
  api_server: "API",
  bluebubbles: "iMessage",
  cron: "Cron",
  discord: "Discord",
  email: "Email",
  homeassistant: "Home Assistant",
  matrix: "Matrix",
  mattermost: "Mattermost",
  qqbot: "QQ",
  signal: "Signal",
  slack: "Slack",
  sms: "SMS",
  telegram: "Telegram",
  webhook: "Webhook",
  weixin: "WeChat",
  whatsapp: "WhatsApp",
}

/** Ключ источника строки сессии: `hermes` или имя источника в нижнем регистре. */
export function sourceKey(source: string | null | undefined): string {
  const id = (source ?? "").trim().toLowerCase()
  return HERMES_SOURCES.has(id) ? HERMES_SOURCE : id
}

/** Подпись источника; неизвестный — имя с заглавной буквы (`respeaker` → «Respeaker»). */
export function sourceLabel(key: string): string {
  if (key === HERMES_SOURCE) return "Hermes"
  return LABELS[key] ?? key.replace(/[_-]+/g, " ").replace(/(^|\s)\S/g, (c) => c.toUpperCase())
}

/**
 * Видимые сессии: без скрытых источников. `keep` — сессия текущей вкладки: видна всегда, чтобы
 * открытый разговор не пропадал из списка.
 */
export function visibleSessions<S extends { id: string; source: string }>(sessions: S[], hidden: readonly string[], keep: string | null): S[] {
  if (!hidden.length) return sessions
  const off = new Set(hidden)
  return sessions.filter((s) => s.id === keep || !off.has(sourceKey(s.source)))
}

/**
 * Пункты подменю «Источники»: встреченные в сессиях и скрытые (чтобы их можно было вернуть);
 * «Hermes» первым, остальные по подписи.
 */
export function knownSources(sessions: { source: string }[], hidden: readonly string[]): string[] {
  const keys = new Set([...sessions.map((s) => sourceKey(s.source)), ...hidden])
  return [...keys].sort((a, b) => Number(b === HERMES_SOURCE) - Number(a === HERMES_SOURCE) || sourceLabel(a).localeCompare(sourceLabel(b)))
}

/** Скрыть или показать источник: новый список скрытых. */
export function toggleSource(hidden: readonly string[], key: string): string[] {
  return hidden.includes(key) ? hidden.filter((x) => x !== key) : [...hidden, key]
}
