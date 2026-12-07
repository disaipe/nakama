/** Профили Hermes (`profiles.list`): общий разбор для плагина hermes и «Агентов». */
export interface ProfileInfo {
  /** `null`: профиль по умолчанию. */
  name: string | null
  title: string
  model: string
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

export function toProfiles(raw: unknown): ProfileInfo[] {
  const rows = Array.isArray((raw as { profiles?: unknown })?.profiles) ? (raw as { profiles: unknown[] }).profiles : []
  const out: ProfileInfo[] = []
  for (const r of rows) {
    const row = (r && typeof r === "object" ? r : {}) as Record<string, unknown>
    const name = str(row.name)
    if (!name) continue
    const isDefault = row.is_default === true || name === "default"
    out.push({ name: isDefault ? null : name, title: str(row.display_name) || name, model: str(row.model) })
  }
  // Профиль по умолчанию первым, остальные по имени.
  return out.sort((a, b) => Number(b.name === null) - Number(a.name === null) || a.title.localeCompare(b.title))
}

/** Название профиля для показа: заголовок из списка, иначе имя; профиль по умолчанию до списка: «Профиль по умолчанию». */
export function profileTitle(list: readonly ProfileInfo[], name: string | null, t: (key: string) => string): string {
  return list.find((p) => p.name === name)?.title ?? name ?? t("profile.default")
}
