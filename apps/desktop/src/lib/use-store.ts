import { useSyncExternalStore } from "react"
import type { Store } from "@/lib/store"

export const useStore = <T,>(store: Store<T>): T => useSyncExternalStore(store.subscribe, store.get)
