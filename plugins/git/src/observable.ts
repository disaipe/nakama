import { useSyncExternalStore } from "react"

/** Объект, о смене состояния которого узнаёт React (через useSyncExternalStore). */
export class Observable {
  private listeners = new Set<() => void>()
  /** Меняется при каждом notify — снимок для React. */
  revision = 0

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  protected notify() {
    this.revision++
    this.listeners.forEach((fn) => fn())
  }
}

/** Перерисовать компонент при изменении объекта. */
export function useObservable(o: Observable) {
  useSyncExternalStore(o.subscribe, () => o.revision)
}
