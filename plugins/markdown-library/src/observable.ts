import { useEffect, useState, useSyncExternalStore } from "react"

import type { DocSession } from "./document"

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
export function useObservable(o: Observable | null | undefined) {
  useSyncExternalStore(
    o?.subscribe ?? noopSubscribe,
    () => o?.revision ?? 0,
  )
}

const noopSubscribe = () => () => {}

/** Ревизия документа, не чаще раза в 150 мс: разбор не мешает набору текста. */
export function useDocRevision(session: DocSession | null) {
  const [rev, setRev] = useState(0)
  useEffect(() => {
    if (!session) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = session.onDocChange(() => {
      clearTimeout(timer)
      timer = setTimeout(() => setRev(session.docRevision), 150)
    })
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [session])
  return rev
}

