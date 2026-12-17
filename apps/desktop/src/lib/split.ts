/** Деление области контента на две группы вкладок: граница для полосы вкладок и ширина левой группы. */
import { Store } from "./store"

/** Левый край правой группы в окне (px) или `null`, пока область не разделена: по нему делится полоса вкладок. */
export const splitEdge = new Store<number | null>(null)

/** Наименьшая ширина группы, px. */
export const GROUP_MIN = 320

/** Ручку между группами довели до края ближе этого (px): группа у края прячется. */
export const COLLAPSE_EDGE = 120

/** Ширина левой группы по доле и ширине области: обе группы не уже `GROUP_MIN` (узкое окно: пополам). */
export function leftWidth(area: number, ratio: number): number {
  if (area < GROUP_MIN * 2) return Math.round(area / 2)
  return Math.round(Math.min(Math.max(area * ratio, GROUP_MIN), area - GROUP_MIN))
}
