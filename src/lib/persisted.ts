import { Store } from "./store"

/** Store, значение которого сохраняется в localStorage. */
export function persistedStore<T>(key: string, fallback: T, valid: (v: unknown) => v is T): Store<T> {
  let initial = fallback
  try {
    const raw = localStorage.getItem(key)
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw)
      if (valid(parsed)) initial = parsed
    }
  } catch {
    // повреждённое значение — берём значение по умолчанию
  }
  const store = new Store<T>(initial)
  store.subscribe(() => localStorage.setItem(key, JSON.stringify(store.get())))
  return store
}
