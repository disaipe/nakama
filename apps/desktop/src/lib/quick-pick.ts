/** Отбор строк `ctx.ui.quickPick` по строке поиска: все слова есть в названии или описании, порядок плагина. */
export function filterPick<T extends { label: string; description?: string }>(items: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...items]
  return items.filter((item) => {
    const text = `${item.label} ${item.description ?? ""}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
}
