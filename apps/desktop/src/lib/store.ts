/** Простое наблюдаемое значение для useSyncExternalStore. */
export class Store<T> {
  private listeners = new Set<() => void>()
  constructor(private value: T) {}

  get = (): T => this.value

  set(value: T) {
    this.value = value
    this.listeners.forEach((fn) => fn())
  }

  update(fn: (value: T) => T) {
    this.set(fn(this.value))
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
}

/** Точка расширения: список вкладов с уникальным ключом. */
export class Registry<T extends { key: string }> extends Store<readonly T[]> {
  constructor() {
    super([])
  }

  add(item: T): () => void {
    if (this.get().some((i) => i.key === item.key)) {
      throw new Error(`"${item.key}" is already registered`)
    }
    this.update((items) => [...items, item])
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.update((items) => items.filter((i) => i !== item))
    }
  }
}
