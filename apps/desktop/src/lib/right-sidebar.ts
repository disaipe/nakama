import { persistedStore } from "./persisted"

/** Развёрнут ли правый сайдбар. */
export const rightSidebarOpen = persistedStore("nakama.right-sidebar", true, (v): v is boolean => typeof v === "boolean")
export const toggleRightSidebar = () => rightSidebarOpen.update((open) => !open)
