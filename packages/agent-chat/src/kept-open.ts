import { createContext, useContext, useState } from "react"

/** Раскрытые карточки ленты (ключи): общие на чат, чтобы раскрытое не сворачивалось при прокрутке. */
export const KeptOpen = createContext<Set<string> | null>(null)

/** Раскрыта ли карточка `key`; состояние помнит чат, а не сама карточка (её размонтирует лента). */
export function useKeptOpen(key: string): [boolean, () => void] {
  const kept = useContext(KeptOpen)
  const [open, setOpen] = useState(() => kept?.has(key) ?? false)
  const toggle = () => {
    const next = !open
    if (next) kept?.add(key)
    else kept?.delete(key)
    setOpen(next)
  }
  return [open, toggle]
}
