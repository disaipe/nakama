import { definePlugin } from "@nakama/plugin-api"
import { BotIcon, PlusIcon, RefreshCwIcon } from "lucide-react"

import "./style.css"
import { CHAT_PAGE, SPACE } from "./agent.ts"
import { CRON_PAGE } from "@nakama/agent-chat/hermes/cron.ts"
import { CronPage, CronRow } from "@nakama/agent-chat/hermes/cron-page.tsx"
import { cronHost, cronOf } from "./cron.ts"
import { CHAT_FONT_SIZE_DEFAULT, CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN, CHAT_FONTS } from "@nakama/agent-chat/chat-font.ts"
import { TIME_FORMATS } from "@nakama/agent-chat/time-stamp.ts"
import { createChatPage } from "./chat-page.tsx"
import { createConnectionsPanel } from "./connections-panel.tsx"
import { FolderAsk } from "./folder-ask.ts"
import { activeSession, createInfoSections, panelContent } from "./info-panel.tsx"
import { workMemory } from "@nakama/agent-chat/work.ts"
import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { translations } from "./i18n.ts"
import { Profiles } from "./profiles.ts"
import { createSessionsSection } from "./sessions-section.tsx"

let profiles: Profiles | null = null

export default definePlugin({
  activate(ctx) {
    // Сначала строки общего чата, затем свои: плагин уточняет их под Hermes.
    ctx.i18n.addTranslations(agentChatTranslations)
    ctx.i18n.addTranslations(translations)
    // Прежний список «запомненных» сессий: теперь их даёт `projects.tree` (`tree-sessions.ts`).
    if (ctx.settings.get<unknown>("keptSessions", undefined) !== undefined) ctx.settings.set("keptSessions", undefined)
    const t = (key: string) => () => ctx.i18n.t(key)
    const store = new Profiles(ctx)
    profiles = store
    const folders = new FolderAsk()
    store.remoteFolderPicker = (agent, title) => folders.ask(ctx, agent, title, store.connectionTitle(agent.connection))

    ctx.spaces.register({ id: SPACE, title: t("space"), icon: BotIcon, page: CHAT_PAGE })
    ctx.pages.register({ id: CHAT_PAGE, title: t("pageTitle"), component: createChatPage(ctx, store, folders), space: SPACE })
    // «Расписание»: строка над «Сессиями» (секция без заголовка) и своя страница.
    const cron = cronHost(ctx, store)
    ctx.pages.register({ id: CRON_PAGE, title: t("cron.title"), component: () => <CronPage ctx={ctx} host={cron} />, space: SPACE })
    ctx.sidebar.addSection({ id: "cron", title: "", component: () => <CronRow ctx={ctx} host={cron} />, space: SPACE, order: 5 })
    // Задачи перечитываются при каждом открытии страницы (событий об изменениях Hermes не шлёт).
    let lastPage = ctx.pages.current()
    ctx.onDispose(
      ctx.pages.subscribe(() => {
        const page = ctx.pages.current()
        if (page === CRON_PAGE && lastPage !== CRON_PAGE) for (const a of store.shown()) void cronOf(ctx, a).refresh()
        lastPage = page
      }),
    )
    ctx.sidebar.addSection({
      id: "sessions",
      title: t("sessions"),
      component: createSessionsSection(ctx, store),
      action: { title: t("new.title"), icon: PlusIcon, onSelect: () => store.current.newDraft() },
      space: SPACE,
      order: 10,
    })

    // Правая панель чата: сессия (`/status`), фоновая работа, файлы агента.
    const info = createInfoSections(ctx, store)
    const shown = () => (ctx.pages.current() === CHAT_PAGE ? panelContent(ctx, store) : { session: false, work: false, files: false })
    ctx.sidebar.addSection({
      id: "info",
      title: t("info.title"),
      component: info.SessionInfo,
      side: "right",
      pages: [CHAT_PAGE],
      collapsible: true,
      order: 10,
      visible: () => shown().session,
      action: {
        title: t("info.refresh"),
        icon: RefreshCwIcon,
        onSelect: () => {
          const s = activeSession(ctx, store)
          if (s) void s.agent.refreshStats(s.id)
        },
      },
    })
    ctx.sidebar.addSection({ id: "work", title: t("info.work"), component: info.Work, side: "right", pages: [CHAT_PAGE], collapsible: true, order: 20, visible: () => shown().work })
    ctx.sidebar.addSection({ id: "files", title: t("info.files"), component: info.Files, side: "right", pages: [CHAT_PAGE], collapsible: true, order: 30, visible: () => shown().files })
    // Появились или пропали записи без смены вкладки: ядро перечитывает `visible()` по просьбе.
    let lastShown = ""
    let frame = 0
    const syncPanel = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const key = JSON.stringify(shown())
        if (key === lastShown) return
        lastShown = key
        ctx.sidebar.refresh()
      })
    }
    store.onAgentChange = syncPanel
    ctx.onDispose(workMemory.subscribe(syncPanel))
    ctx.onDispose(() => cancelAnimationFrame(frame))

    // Другие плагины: ctx.commands.execute("hermes.new", { cwd: "/путь", text?: "…" }).
    ctx.commands.register("new", (options) => {
      const o = (options ?? {}) as { cwd?: unknown; text?: unknown }
      const cwd = typeof o.cwd === "string" ? o.cwd : undefined
      if (typeof o.text === "string" && o.text.trim()) return store.current.create({ cwd, text: o.text })
      store.current.newDraft(cwd)
      return null
    })

    ctx.settings.define([
      {
        key: "defaultCwd",
        group: t("settings.group.sessions"),
        type: "text",
        label: t("settings.defaultCwd"),
        description: t("settings.defaultCwdHint"),
        default: "",
        placeholder: t("new.cwdHint"),
      },
      {
        key: "sessionTabs",
        group: t("settings.group.sessions"),
        type: "toggle",
        label: t("settings.sessionTabs"),
        description: t("settings.sessionTabsHint"),
        default: true,
      },
      {
        key: "wide",
        group: t("settings.group.interface"),
        type: "toggle",
        label: t("settings.wide"),
        description: t("settings.wideHint"),
        default: false,
      },
      {
        key: "chatFontSize",
        group: t("settings.group.interface"),
        type: "number",
        label: t("settings.chatFontSize"),
        description: () => ctx.i18n.t("settings.chatFontSizeHint", { size: ctx.app.fontSize() }),
        placeholder: () => String(ctx.app.fontSize()),
        default: CHAT_FONT_SIZE_DEFAULT,
        min: CHAT_FONT_SIZE_MIN,
        max: CHAT_FONT_SIZE_MAX,
        step: 1,
        unit: "px",
      },
      {
        key: "chatFont",
        group: t("settings.group.interface"),
        type: "select",
        label: t("settings.chatFont"),
        description: t("settings.chatFontHint"),
        default: "app",
        options: CHAT_FONTS.map((value) => ({ value, label: t(`settings.chatFont.${value}`) })),
      },
      {
        key: "timeFormat",
        group: t("settings.group.interface"),
        type: "select",
        label: t("settings.timeFormat"),
        description: t("settings.timeFormatHint"),
        default: "24h",
        options: TIME_FORMATS.map((value) => ({ value, label: t(`settings.timeFormat.${value}`) })),
      },
      {
        key: "showTools",
        group: t("settings.group.interface"),
        type: "toggle",
        label: t("settings.showTools"),
        description: t("settings.showToolsHint"),
        default: true,
      },
      {
        key: "showReasoning",
        group: t("settings.group.interface"),
        type: "toggle",
        label: t("settings.showReasoning"),
        description: t("settings.showReasoningHint"),
        default: false,
      },
      {
        key: "notify",
        group: t("settings.group.sessions"),
        type: "toggle",
        label: t("settings.notify"),
        description: t("settings.notifyHint"),
        default: true,
      },
      {
        key: "program",
        group: t("settings.group.connection"),
        type: "text",
        label: t("settings.program"),
        description: t("settings.programHint"),
        default: "",
        placeholder: "hermes",
      },
    ])

    // Подключения к Hermes хранит ядро; панель в «Настройках» их показывает и меняет.
    ctx.onDispose(ctx.settings.registerPanel(createConnectionsPanel(ctx, store), { group: t("settings.group.connection") }))

    // Программа хранится в ядре (одобрение по пути): поле настроек только передаёт её туда.
    let program = ctx.settings.get("program", "")
    let reasoning = ctx.settings.get("showReasoning", false)
    ctx.onDispose(
      ctx.settings.subscribe(() => {
        const nextReasoning = ctx.settings.get("showReasoning", false)
        if (nextReasoning !== reasoning) {
          reasoning = nextReasoning
          for (const a of store.all()) a.syncReasoning(nextReasoning)
        }
        const next = ctx.settings.get("program", "")
        if (next === program) return
        program = next
        void ctx.hermes
          .setProgram(next)
          .then(() => store.reconnect("local"))
          .catch((e) => ctx.ui.toast(ctx.i18n.t("errors.program"), { kind: "error", description: e instanceof Error ? e.message : String(e) }))
      }),
    )

    store.init()
  },
  deactivate() {
    // Сессии живут в Hermes; соединение ядро закрывает само при выключении плагина.
    profiles?.dispose()
    profiles = null
  },
})
