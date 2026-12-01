/**
 * Правая панель чата: сведения о сессии (`/status` числами, `session.stats`) и файлы агента
 * (`MEDIA:` из загруженной истории). Только разбор и подсчёт без запросов и DOM.
 */

import { mediaPaths } from "./media.ts"
import type { Item } from "./model.ts"

/** Счётчики `session.stats` (`gateway/session_usage.py::usage_stats`); чего нет в ответе: `null`. */
export interface SessionStats {
  model: string
  provider: string
  fallbackModel: string
  reasoning: string
  contextTokens: number | null
  contextLength: number | null
  totalTokens: number | null
  promptTokens: number | null
  completionTokens: number | null
  cacheReadTokens: number | null
  reasoningTokens: number | null
  apiCalls: number | null
  tokensPerSecond: number | null
  avgLatency: number | null
  compressions: number | null
  startedAt: number | null
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)

export function parseStats(raw: unknown): SessionStats {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    model: str(r.model),
    provider: str(r.provider),
    fallbackModel: str(r.fallback_model),
    reasoning: str(r.reasoning_effort),
    // Без живого агента (выгружен после часа простоя, сжат, gateway перезапущен) Hermes отдаёт 0.
    // Настоящий контекст нулём не бывает (в нём хотя бы системный промпт): это «неизвестно до ответа модели».
    contextTokens: num(r.context_tokens) || null,
    contextLength: num(r.context_length) ?? num(r.config_context_length),
    totalTokens: num(r.total_tokens),
    promptTokens: num(r.prompt_tokens),
    completionTokens: num(r.completion_tokens),
    cacheReadTokens: num(r.cache_read_tokens),
    reasoningTokens: num(r.reasoning_tokens),
    apiCalls: num(r.api_calls),
    tokensPerSecond: num(r.tokens_per_s),
    avgLatency: num(r.avg_latency_s),
    compressions: num(r.compression_count),
    startedAt: num(r.started_at),
  }
}

export const sameStats = (a: SessionStats | null, b: SessionStats | null) => JSON.stringify(a) === JSON.stringify(b)

/** Что уже знает чат без `session.stats` (события `session.info`/`session.usage`): оно свежее. */
export interface LiveFacts {
  model: string | null
  provider: string | null
  reasoning: string | null
  usage: { contextTokens: number; contextLength: number | null } | null
}

/** Строка панели: ключ подписи (`info.<key>`), значение и подсказка (полное значение). */
export interface Fact {
  key: string
  value: string
  title?: string
}

export interface Facts {
  rows: Fact[]
  /** Заполнение контекста 0…1 (полоса) или `null`, если предел неизвестен. */
  context: number | null
}

/** `99856` → «99,9 тыс.» / «99.9K» (язык приложения). */
export const compact = (n: number, lang: string) => new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: 1 }).format(n)

const percent = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`

/** Цвет индикатора контекста: обычный, `warning` с 75%, `destructive` с 90% (пороги постоянные). */
export type ContextLevel = "normal" | "warning" | "critical"

/**
 * Индикатор контекста над чатом: процент 0…100 (`null`: предел неизвестен) и уровень цвета.
 * Уровень по тому же округлённому проценту, что виден рядом: «75%» всегда уже жёлтый.
 */
export function contextMeter(used: number, limit: number | null): { percent: number | null; level: ContextLevel } {
  if (!limit) return { percent: null, level: "normal" }
  const p = Math.min(100, Math.max(0, Math.round((used / limit) * 100)))
  return { percent: p, level: p >= 90 ? "critical" : p >= 75 ? "warning" : "normal" }
}

/**
 * Строки блока «Сессия» по порядку; пустые не показываются. Модель, уровень и контекст из живого
 * состояния чата, если оно есть (меняются `/model` и ходом раньше, чем перечитана статистика).
 */
export function sessionFacts(
  stats: SessionStats | null,
  live: LiveFacts,
  lang: string,
  fmt: { rate: (n: string) => string; seconds: (n: string) => string; /** Значение и подсказка строки «Контекст», пока размер неизвестен. */ unknown: { value: string; title: string } },
): Facts {
  const rows: Fact[] = []
  const add = (key: string, value: string | null | undefined, title?: string) => {
    if (value) rows.push({ key, value, ...(title ? { title } : {}) })
  }
  const n = (v: number) => compact(v, lang)
  add("model", live.model || stats?.model)
  add("provider", live.provider || stats?.provider)
  add("fallback", stats?.fallbackModel)
  add("reasoning", live.reasoning || stats?.reasoning)
  const used = live.usage?.contextTokens ?? stats?.contextTokens ?? null
  const limit = live.usage?.contextLength ?? stats?.contextLength ?? null
  let context: number | null = null
  if (used !== null) {
    if (limit) {
      context = Math.min(1, used / limit)
      add("context", `${n(used)} / ${n(limit)} · ${percent(used, limit)}`, `${used.toLocaleString(lang)} / ${limit.toLocaleString(lang)}`)
    } else add("context", n(used), used.toLocaleString(lang))
  } else if (stats) add("context", fmt.unknown.value, fmt.unknown.title)
  if (stats) {
    if (stats.totalTokens) add("total", n(stats.totalTokens), stats.totalTokens.toLocaleString(lang))
    if (stats.promptTokens && stats.cacheReadTokens !== null) add("cache", percent(stats.cacheReadTokens, stats.promptTokens))
    if (stats.promptTokens !== null && stats.completionTokens !== null && stats.totalTokens)
      add("io", `${n(stats.promptTokens)} / ${n(stats.completionTokens)}`)
    if (stats.reasoningTokens) add("thinking", n(stats.reasoningTokens))
    if (stats.apiCalls) add("calls", String(stats.apiCalls))
    const speed = [
      stats.tokensPerSecond ? fmt.rate(stats.tokensPerSecond.toLocaleString(lang, { maximumFractionDigits: 0 })) : "",
      stats.avgLatency ? fmt.seconds(stats.avgLatency.toLocaleString(lang, { maximumFractionDigits: 1, minimumFractionDigits: 1 })) : "",
    ].filter(Boolean)
    add("speed", speed.join(" · "))
    if (stats.compressions !== null) add("compressions", String(stats.compressions))
  }
  return { rows, context }
}

/** Файл агента в истории: путь и сообщение, где он впервые появился с конца. */
export interface AgentFile {
  path: string
  itemId: string
}

/** Разбор готового ответа не меняется: объект сообщения тот же, пока его не заменили. */
const pathsOf = new WeakMap<Item, string[]>()

/** Пути `MEDIA:` из ответов агента в загруженной истории: без повторов, свежие сверху. */
export function agentFiles(items: readonly Item[]): AgentFile[] {
  const seen = new Set<string>()
  const out: AgentFile[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== "assistant" || item.streaming) continue
    let paths = pathsOf.get(item)
    if (!paths) pathsOf.set(item, (paths = mediaPaths(item.text)))
    for (let j = paths.length - 1; j >= 0; j--) {
      const path = paths[j]!
      if (seen.has(path)) continue
      seen.add(path)
      out.push({ path, itemId: item.id })
    }
  }
  return out
}

export const sameFiles = (a: readonly AgentFile[], b: readonly AgentFile[]) => a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.itemId === b[i]!.itemId)
