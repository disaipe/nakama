// `ctx` раздела «Агенты» телефона для общих компонентов `packages/agent-chat` (лента, карточки,
// дерево сессий): свои настройки (вид дерева, раскрытые группы) и строки пакета, меню
// `contextMenu` листом снизу (`menu.tsx`). Остальное как у `ctx` библиотеки (ctx.ts).
import type { MenuItem, PluginContext } from "@nakama/plugin-api"
import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { CHAT_STATE_KEYS } from "@nakama/agent-chat/session-tree.ts"
import { createI18n, createSettings, createState } from "../ctx"

/** Открытое меню (одно): список и подписка для `<MenuHost>`. */
export const menus = (() => {
  let open: { id: number; items: MenuItem[] } | null = null
  let next = 1
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())
  return {
    get: () => open,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    show(items: MenuItem[]) {
      open = { id: next++, items }
      emit()
    },
    close() {
      open = null
      emit()
    },
  }
})()

/** `ctx` для компонентов чата: на основе `ctx` приложения, настройки под ключом `agents`. */
export function createAgentsContext(base: PluginContext): PluginContext {
  const i18n = createI18n()
  i18n.addTranslations(agentChatTranslations)
  // Отметки прочтения, свёрнутые группы, черновики: состояние вида, а не настройки.
  const state = createState("nakama.settings.agents", "agents")
  state.moveFromSettings(CHAT_STATE_KEYS)
  return {
    ...base,
    id: "agents",
    settings: createSettings("nakama.settings.agents", "agents"),
    state,
    i18n,
    ui: {
      ...base.ui,
      // Долгое нажатие оставлено системе (меню строки на телефоне не нужно, решение по макету);
      // меню по кнопке («Вид»): лист снизу.
      contextMenu: (e: { currentTarget?: EventTarget | null }, items: MenuItem[]) => {
        if ((e as { type?: string }).type === "contextmenu") return
        menus.show(items)
      },
    },
  } as PluginContext
}
