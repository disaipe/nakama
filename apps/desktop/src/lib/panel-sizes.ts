import { useSyncExternalStore } from "react"

import { persistedStore } from "./persisted"
import { useStore } from "./use-store"

/** Ширина боковой панели по умолчанию (16rem, как у shadcn sidebar). */
export const PANEL_DEFAULT = 256
/** Если уже, не помещаются заголовки секций. */
export const PANEL_MIN = 192
/** Доля окна, которую может занять одна панель. */
const PANEL_MAX_SHARE = 0.4
/** Место, которое всегда остаётся середине. */
const MAIN_MIN = 360

const isWidth = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0

/** Ширина, которую выбрал пользователь (px); на узком окне показывается меньше (см. `fitWidth`). */
export const leftWidth = persistedStore("nakama.left-width", PANEL_DEFAULT, isWidth)
export const rightWidth = persistedStore("nakama.right-width", PANEL_DEFAULT, isWidth)

/** Наибольшая ширина панели при этой ширине окна и ширине другой панели. */
export function maxWidth(windowWidth: number, other: number) {
  return Math.max(PANEL_MIN, Math.min(windowWidth * PANEL_MAX_SHARE, windowWidth - other - MAIN_MIN))
}

/** Ширина, в которой панель показывается: выбранная, но в пределах окна. */
export function fitWidth(wanted: number, windowWidth: number, other: number) {
  return Math.round(Math.min(Math.max(wanted, PANEL_MIN), maxWidth(windowWidth, other)))
}

const subscribeResize = (f: () => void) => {
  window.addEventListener("resize", f)
  return () => window.removeEventListener("resize", f)
}
export const useWindowWidth = () => useSyncExternalStore(subscribeResize, () => window.innerWidth)

/** Показываемые ширины обеих панелей (каждая учитывает другую). */
export function usePanelWidths() {
  const win = useWindowWidth()
  const left = useStore(leftWidth)
  const right = useStore(rightWidth)
  const l = fitWidth(left, win, Math.min(right, win * PANEL_MAX_SHARE))
  const r = fitWidth(right, win, l)
  return { left: l, right: r, maxLeft: maxWidth(win, r), maxRight: maxWidth(win, l) }
}
