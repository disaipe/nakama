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

/** Число токенов кратко: 950, 12k, 1.5M. */
export const kilo = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
