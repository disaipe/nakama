/**
 * Варианты окна выбора модели (`model-picker.tsx`): группы по провайдеру, поиск, подсветка.
 * Драйвер переводит свои данные в группы: Hermes: провайдеры gateway, ACP: настройка сессии
 * категории `model` (`acpModelGroups`).
 */
import type { AcpConfigOption } from "./acp-chat.ts"

/** Модель в окне: значение для агента и подпись. */
export interface PickerModel {
  value: string
  label: string
}

export interface PickerGroup {
  /** Ключ группы (провайдер). */
  slug: string
  name: string
  models: PickerModel[]
  /** Группа текущей модели: первой в списке. */
  current: boolean
}

/** Группа после поиска: найденные модели и сколько всего. */
export interface FoundGroup extends PickerGroup {
  total: number
}

/**
 * Варианты модели ACP-агента (`configOptions` категории `model`): значения вида
 * `провайдер/модель` (pi) группами по провайдеру, иначе одной группой с именем настройки.
 */
export function acpModelGroups(option: AcpConfigOption): PickerGroup[] {
  const groups = new Map<string, PickerGroup>()
  for (const o of option.options) {
    const slash = o.value.indexOf("/")
    const slug = slash > 0 ? o.value.slice(0, slash) : ""
    let g = groups.get(slug)
    if (!g) {
      g = { slug, name: slug || option.name, models: [], current: false }
      groups.set(slug, g)
    }
    // pi-acp пишет провайдера и в подписи («anthropic/Claude Opus 4.5»): в группе он лишний.
    const label = o.name || o.value
    g.models.push({ value: o.value, label: slug && label.startsWith(`${slug}/`) ? label.slice(slug.length + 1) : label })
    if (o.value === option.currentValue) g.current = true
  }
  return [...groups.values()]
}

/**
 * Поиск: по подписи и значению модели; совпало имя группы: вся группа. Группа текущей модели
 * первой; при поиске пустые группы убираются.
 */
export function filterPickerGroups(groups: readonly PickerGroup[], query: string): FoundGroup[] {
  const q = query.trim().toLowerCase()
  const found = groups.map((g) => {
    const byGroup = !!q && (g.name.toLowerCase().includes(q) || g.slug.toLowerCase().includes(q))
    const models = !q || byGroup ? g.models : g.models.filter((m) => m.label.toLowerCase().includes(q) || m.value.toLowerCase().includes(q))
    return { ...g, models, total: g.models.length }
  })
  const ordered = [...found.filter((g) => g.current), ...found.filter((g) => !g.current)]
  return q ? ordered.filter((g) => g.models.length > 0) : ordered
}
