import { definePlugin } from "@nakama/plugin-api"
import { BotMessageSquareIcon, BlocksIcon, PlusIcon } from "lucide-react"

import "./style.css"
import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { TIME_FORMATS } from "@nakama/agent-chat/time-stamp.ts"
import { createAgentsPage, createChatPage } from "./chat-page.tsx"
import { translations } from "./i18n.ts"
import { activeSession, createSessionInfo } from "./info-panel.tsx"
import { createSessionsSection } from "./sessions-section.tsx"
import { AGENTS_PAGE, AgentsStore, CHAT_PAGE, NEW_RESOURCE, SPACE } from "./store.ts"

let store: AgentsStore | null = null

export default definePlugin({
  activate(ctx) {
    // Сначала строки общего чата, затем свои.
    ctx.i18n.addTranslations(agentChatTranslations)
    ctx.i18n.addTranslations(translations)
    const t = (key: string) => () => ctx.i18n.t(key)
    const s = new AgentsStore(ctx)
    store = s
    s.init()

    // Агенты, их установка и файл окружения: на странице «Агенты»; здесь только общее.
    ctx.settings.define([
      {
        key: "timeFormat",
        type: "select",
        label: t("settings.timeFormat"),
        default: "24h",
        options: TIME_FORMATS.map((f) => ({ value: f, label: t(f === "12h" ? "settings.time12" : "settings.time24") })),
      },
      {
        key: "notify",
        type: "toggle",
        label: t("settings.notify"),
        description: t("settings.notifyHint"),
        default: true,
      },
    ])

    ctx.spaces.register({ id: SPACE, title: t("space"), icon: BotMessageSquareIcon, page: CHAT_PAGE })
    ctx.pages.register({ id: CHAT_PAGE, title: t("pageTitle"), component: createChatPage(ctx, s), space: SPACE })
    ctx.pages.register({ id: AGENTS_PAGE, title: t("agents.title"), component: createAgentsPage(ctx, s), space: SPACE })
    ctx.sidebar.addItem({ id: "agents", title: t("agents.title"), icon: BlocksIcon, page: AGENTS_PAGE, space: SPACE })
    ctx.sidebar.addSection({
      id: "sessions",
      title: t("sessions"),
      component: createSessionsSection(ctx, s),
      action: { title: t("new.title"), icon: PlusIcon, onSelect: () => ctx.tabs.open({ page: CHAT_PAGE, resource: NEW_RESOURCE, title: ctx.i18n.t("untitled") }) },
      space: SPACE,
      order: 10,
    })

    // Правая панель чата: сведения о сессии активной вкладки (как «Сессия» у Hermes).
    ctx.sidebar.addSection({
      id: "info",
      title: t("info.title"),
      component: createSessionInfo(ctx, s),
      side: "right",
      pages: [CHAT_PAGE],
      collapsible: true,
      order: 10,
      visible: () => !!activeSession(ctx),
    })

    // При входе в пространство: запускаются все агенты страницы «Агенты» (процессы в ядре; первый
    // запуск: одобрение), каталог проверяет обновления (ядро ходит в сеть не чаще раза в 6 часов).
    const start = () => {
      if (!ctx.spaces.isOpen(SPACE)) return
      void s.loadCatalog()
      void s.connectAll()
    }
    ctx.onDispose(ctx.spaces.subscribe(start))
    start()
  },
  deactivate() {
    store?.dispose()
    store = null
  },
})
