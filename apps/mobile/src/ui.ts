// Классы кнопок и полей экранов телефона (токены темы десктопа) и слои, которые закрывает
// системная «Назад» раньше экрана (листы, подтверждения).

import { useEffect, useRef, useState } from "react"

export const button = "inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium disabled:opacity-50"
export const primary = `${button} bg-primary text-primary-foreground`
export const outline = `${button} border bg-background`
export const ghost = `${button} hover:bg-accent`
export const danger = `${button} bg-destructive/10 text-destructive dark:bg-destructive/20`
export const input = "w-full rounded-md border bg-background px-3 py-2 text-base outline-none focus:ring-2 focus:ring-ring/50"

/**
 * Открытые слои поверх экрана: «Назад» закрывает верхний (root.tsx), а не уводит с экрана.
 * Снимок для useSyncExternalStore: новый массив при каждом изменении.
 */
export const backLayers = (() => {
  let list: (() => void)[] = []
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())
  return {
    get: () => list,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    /** Слой открыт; `close` вызовется по «Назад». Возвращает снятие слоя. */
    push(close: () => void) {
      list = [...list, close]
      emit()
      return () => {
        list = list.filter((x) => x !== close)
        emit()
      }
    },
    top: () => list[list.length - 1],
  }
})()

/** Системная «Назад» вызывает `close`, пока компонент на экране (последний переданный `close`). */
export function useBackLayer(close: () => void) {
  // Слой ставится один раз: обработчик, переданный стрелкой при каждой отрисовке, иначе
  // переставлял бы слой на каждой отрисовке (а это снова отрисовка корня).
  const latest = useRef(close)
  useEffect(() => {
    latest.current = close
  })
  useEffect(() => backLayers.push(() => latest.current()), [])
}

/**
 * Открыта экранная клавиатура: поле ввода в фокусе и окно заметно ниже своей полной высоты
 * (MainActivity сжимает окно на высоту клавиатуры). Полная высота: наибольшая при этой ширине
 * (поворот экрана начинает отсчёт заново).
 */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let width = window.innerWidth
    let full = window.innerHeight
    const check = () => {
      if (window.innerWidth !== width) {
        width = window.innerWidth
        full = window.innerHeight
      }
      full = Math.max(full, window.innerHeight)
      const el = document.activeElement
      const editing = el instanceof HTMLElement && (el.isContentEditable || el.matches("textarea, input:not([type=checkbox], [type=radio], [type=file], [type=button])"))
      setOpen(editing && window.innerHeight < full * 0.8)
    }
    // Фокус уходит раньше, чем закрывается клавиатура: проверить после.
    const later = () => setTimeout(check, 0)
    window.addEventListener("resize", check)
    document.addEventListener("focusin", check)
    document.addEventListener("focusout", later)
    return () => {
      window.removeEventListener("resize", check)
      document.removeEventListener("focusin", check)
      document.removeEventListener("focusout", later)
    }
  }, [])
  return open
}
