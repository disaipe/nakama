import { definePlugin } from "@nakama/plugin-api"
import { BotMessageSquareIcon, PlusIcon } from "lucide-react"

import "./style.css"
import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { TIME_FORMATS } from "@nakama/agent-chat/time-stamp.ts"
import { createChatPage } from "./chat-page.tsx"
import { translations } from "./i18n.ts"
import { createSessionsSection } from "./sessions-section.tsx"
import { AgentsStore, CHAT_PAGE, NEW_RESOURCE, SPACE } from "./store.ts"

/** Настройки запуска агента: их смена перезапускает агента (ядро попросит одобрить заново). */
const LAUNCH_KEYS = ["agentName", "command", "args", "envFile"] as const

let store: AgentsStore | null = null

export default definePlugin({
  activate(ctx) {
    // Сначала строки общего чата, затем свои.
    ctx.i18n.addTranslations(agentChatTranslations)
    ctx.i18n.addTranslations(translations)
    const t = (key: string) => () => ctx.i18n.t(key)
    const s = new AgentsStore(ctx)
    store = s

    ctx.settings.define([
      { key: "agentName", type: "text", label: t("settings.agentName"), default: "pi" },
      { key: "command", type: "text", label: t("settings.command"), description: t("settings.commandHint"), default: "node" },
      { key: "args", type: "text", label: t("settings.args"), description: t("settings.argsHint"), default: "", placeholder: "~/…/pi-acp/dist/index.js" },
      { key: "envFile", type: "text", label: t("settings.envFile"), description: t("settings.envFileHint"), default: "", placeholder: "~/.config/…/env" },
      {
        key: "timeFormat",
        type: "select",
        label: t("settings.timeFormat"),
        default: "24h",
        options: TIME_FORMATS.map((f) => ({ value: f, label: t(f === "12h" ? "settings.time12" : "settings.time24") })),
      },
    ])

    ctx.spaces.register({ id: SPACE, title: t("space"), icon: BotMessageSquareIcon, page: CHAT_PAGE })
    ctx.pages.register({ id: CHAT_PAGE, title: t("pageTitle"), component: createChatPage(ctx, s), space: SPACE })
    ctx.sidebar.addSection({
      id: "sessions",
      title: t("sessions"),
      component: createSessionsSection(ctx, s),
      action: { title: t("new.title"), icon: PlusIcon, onSelect: () => ctx.tabs.open({ page: CHAT_PAGE, resource: NEW_RESOURCE, title: ctx.i18n.t("untitled") }) },
      space: SPACE,
      order: 10,
    })

    // Изменили запуск агента: прежний процесс закрывается, запуск заново (с одобрением).
    let launch = LAUNCH_KEYS.map((k) => ctx.settings.get(k, "")).join("\0")
    ctx.onDispose(
      ctx.settings.subscribe(() => {
        const next = LAUNCH_KEYS.map((k) => ctx.settings.get(k, "")).join("\0")
        if (next === launch) return
        launch = next
        if (s.connected || s.connectError || s.status) void s.reconnect()
      }),
    )

    // Агент запускается при входе в пространство (процесс в ядре; первый запуск: одобрение).
    const start = () => {
      if (ctx.spaces.isOpen(SPACE) && !s.connected && !s.connecting && !s.connectError && s.status?.state !== "failed" && ctx.settings.get("args", "").trim()) void s.connect()
    }
    ctx.onDispose(ctx.spaces.subscribe(start))
    start()
  },
  deactivate() {
    store?.dispose()
    store = null
  },
})
