// Классы кнопок и полей экранов телефона (токены темы десктопа) и слои, которые закрывает
// системная «Назад» раньше экрана (листы, подтверждения).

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
