/** Ширина панели файла рядом с чатом: доля области страницы с пределами для панели и чата. */

/** Доля по умолчанию: половина области. */
export const PANE_DEFAULT = 0.5
/** Наименьшая ширина панели и чата, px. */
export const PANE_MIN = 280
export const CHAT_MIN = 360

/** Пределы ширины панели в области `area` px; узкая область: чат уступает, панель не меньше `PANE_MIN`. */
export function paneLimits(area: number): { min: number; max: number } {
  const max = Math.max(PANE_MIN, area - CHAT_MIN)
  return { min: Math.min(PANE_MIN, max), max }
}

/** Ширина панели (px) по сохранённой доле; неверная доля: по умолчанию. */
export function paneWidth(area: number, ratio: unknown): number {
  const r = typeof ratio === "number" && ratio > 0 && ratio < 1 ? ratio : PANE_DEFAULT
  const { min, max } = paneLimits(area)
  return Math.round(Math.min(Math.max(area * r, min), max))
}

/** Доля для сохранения: ширина панели, выставленная ручкой, к ширине области. */
export function paneRatio(area: number, width: number): number {
  if (area <= 0) return PANE_DEFAULT
  return Math.round(Math.min(Math.max(width / area, 0.05), 0.95) * 1000) / 1000
}
