import { definePlugin, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { AlarmClockIcon, BotIcon, BotMessageSquareIcon, PlusIcon, RefreshCwIcon, SmartphoneIcon, WandSparklesIcon } from "lucide-react"
import { CRON_PAGE } from "@nakama/agent-chat/hermes/cron.ts"
import { CronPage } from "@nakama/agent-chat/hermes/cron-page.tsx"
import { cronBadge as cronBadgeOf } from "@nakama/agent-chat/hermes/cron-model.ts"

import "./style.css"
import { agentChatTranslations } from "@nakama/agent-chat/i18n.ts"
import { chatViewSettings, defaultCwdSetting, sessionTabsSetting } from "@nakama/agent-chat/chat-settings.ts"
import { RemoteFilePage } from "./remote-file-page.tsx"
import { REMOTE_FILE_PAGE } from "./remote-file.ts"
import { createAgentsPage, createChatPage, createSkillsPage } from "./chat-page.tsx"
import { translations } from "./i18n.ts"
import { activeSession, createFilesSection, createSessionInfo, createWorkSection, panelContent } from "./info-panel.tsx"
import { workMemory } from "@nakama/agent-chat/work.ts"
import { CHAT_STATE_KEYS } from "@nakama/agent-chat/session-tree.ts"
import { createSessionsSection } from "./sessions-section.tsx"
import { COMPANION_STATE_KEYS, PhoneLink } from "./companion.ts"
import { PhonePage } from "./phone-page.tsx"
import { cronHost, hermesAgents } from "./cron.ts"
import { AGENTS_PAGE, AGENTS_STATE_KEYS, AgentsStore, CHAT_PAGE, PHONE_PAGE, SKILLS_PAGE, SPACE, splitKey } from "./store.ts"
import { UNLOAD_AFTER_DEFAULT, UNLOAD_AFTER_KEY } from "./unload.ts"
import { SquareKanbanIcon, TargetIcon } from "lucide-react"
import { QueueHost, queueSettings } from "./queue/host.ts"
import { queueTranslations } from "./queue/i18n.ts"
import { TasksPage } from "./tasks-page.tsx"
import { GoalBar } from "./goal-bar.tsx"
import { QueueRolesPanel } from "./tasks-dialogs.tsx"

/** Страница «Задачи»: очередь задач агентов (docs/plans/agent-queue.md). */
const TASKS_PAGE = "tasks"

let store: AgentsStore | null = null
let phone: PhoneLink | null = null
let queue: QueueHost | null = null

/** Подключить цели к сессиям «Агентов»: полоса цели, «Сделать целью…», сессии задач под сессией цели. */
function hookGoalsToSessions(ctx: PluginContext, store: AgentsStore, host: QueueHost) {
  const t = (k: string) => ctx.i18n.t(k)
  store.sessionHooks = {
    bar: (key) => <GoalBar ctx={ctx} host={host} sid={key} />,
    menu: (key): MenuItem[] => {
      const hit = host.goalOfSession(key)
      if (hit) return [{ label: t("tasks.goal.board"), icon: SquareKanbanIcon, onSelect: () => host.showGoal(hit.project, hit.goal.id) }]
      const agent = splitKey(key)?.agent
      if (!agent || !host.available) return []
      const title = store.treeSessions(key).find((r) => r.id === key)?.title ?? ""
      return [{ label: t("tasks.goal.makeGoal"), icon: TargetIcon, onSelect: () => host.goalFrom({ key, agent, title, cwd: store.cwdOf(key) }) }]
    },
    parent: (key) => host.sessionParent(key),
  }
  return () => {
    store.sessionHooks = {}
  }
}

export default definePlugin({
  activate(ctx) {
    // Сначала строки общего чата, затем свои.
    ctx.i18n.addTranslations(agentChatTranslations)
    ctx.i18n.addTranslations(translations)
    ctx.i18n.addTranslations(queueTranslations)
    const t = (key: string) => () => ctx.i18n.t(key)
    // Состояние вида (свёрнутые группы, черновики, отметки прочтения, последняя папка, журнал
    // связи с телефоном) прежние версии хранили в настройках: переезжает в `ctx.state`.
    ctx.state.moveFromSettings([...CHAT_STATE_KEYS, ...AGENTS_STATE_KEYS, ...COMPANION_STATE_KEYS])
    const s = new AgentsStore(ctx)
    store = s
    s.init()

    // Агенты, их установка и файл окружения: на странице «Агенты»; здесь только общее.
    ctx.settings.define([
      defaultCwdSetting(ctx),
      sessionTabsSetting(ctx),
      {
        key: "monoAgentIcons",
        type: "toggle",
        label: t("settings.monoAgentIcons"),
        description: t("settings.monoAgentIconsHint"),
        default: false,
      },
      ...chatViewSettings(ctx),
      {
        key: "notify",
        type: "toggle",
        label: t("settings.notify"),
        description: t("settings.notifyHint"),
        default: true,
      },
      {
        key: UNLOAD_AFTER_KEY,
        type: "number",
        label: t("settings.unloadAfter"),
        description: t("settings.unloadAfterHint"),
        default: UNLOAD_AFTER_DEFAULT,
        min: 0,
        max: 1440,
        unit: ctx.i18n.t("settings.unloadAfterUnit"),
      },
      // Очередь задач (страница «Задачи»): лимиты и пауза; роли: свой компонент ниже (`registerPanel`).
      ...queueSettings(ctx),
    ])

    ctx.spaces.register({ id: SPACE, title: t("space"), icon: BotMessageSquareIcon, page: CHAT_PAGE })
    ctx.pages.register({
      id: CHAT_PAGE,
      title: t("pageTitle"),
      component: createChatPage(ctx, s),
      space: SPACE,
      // Каталог проекта сессии: терминал предлагает новый терминал в нём (Ctrl+`).
      folder: (key) => (key ? s.localCwdOf(key) : null),
    })
    ctx.pages.register({ id: REMOTE_FILE_PAGE, title: t("viewer.title"), component: () => <RemoteFilePage ctx={ctx} store={s} />, space: SPACE })
    ctx.pages.register({ id: AGENTS_PAGE, title: t("agents.title"), component: createAgentsPage(ctx, s), space: SPACE, section: true })
    // Нижнее меню левой панели: «Расписание» (пока есть подключение Hermes), «Агенты» (настройка агентов) и «Навыки».
    // Эти страницы и «Телефон», «Задачи»: самостоятельные разделы (`section`), не вкладки.
    const cron = cronHost(ctx, s)
    ctx.pages.register({ id: CRON_PAGE, title: t("cron.title"), component: () => <CronPage ctx={ctx} host={cron} />, space: SPACE, section: true })
    /** Отметка «Расписания»: число активных задач, точка при ошибке последнего запуска. */
    const cronBadge = () => cronBadgeOf(cron.targets().flatMap((x) => x.jobs.jobs), ctx.i18n.t)
    ctx.sidebar.addItem({
      id: "cron",
      title: t("cron.title"),
      icon: AlarmClockIcon,
      page: CRON_PAGE,
      space: SPACE,
      slot: "footer",
      order: 10,
      visible: () => hermesAgents(s).length > 0,
      badge: cronBadge,
    })
    ctx.sidebar.addItem({ id: "agents", title: t("agents.title"), icon: BotIcon, page: AGENTS_PAGE, space: SPACE, slot: "footer", order: 20 })
    // «Навыки»: опись навыков всех агентов компьютера (только просмотр).
    ctx.pages.register({ id: SKILLS_PAGE, title: t("skills.title"), component: createSkillsPage(ctx), space: SPACE, section: true })
    ctx.sidebar.addItem({ id: "skills", title: t("skills.title"), icon: WandSparklesIcon, page: SKILLS_PAGE, space: SPACE, slot: "footer", order: 30 })
    // «Телефон»: связь с телефоном через канал компаньона (docs/plans/agent-companion.md).
    const link = new PhoneLink(ctx, s)
    phone = link
    void link.init()
    ctx.pages.register({ id: PHONE_PAGE, title: t("phone.title"), component: () => <PhonePage ctx={ctx} store={s} link={link} />, space: SPACE, section: true })
    ctx.sidebar.addItem({ id: "phone", title: t("phone.title"), icon: SmartphoneIcon, page: PHONE_PAGE, space: SPACE, slot: "footer", order: 40 })
    // «Задачи»: доска очереди задач агентов; число: задачи, которые ждут вас (ответ и проверка).
    const q = new QueueHost(ctx, s)
    queue = q
    void q.init()
    ctx.pages.register({ id: TASKS_PAGE, title: t("tasks.title"), component: () => <TasksPage ctx={ctx} host={q} store={s} />, space: SPACE, section: true })
    ctx.settings.registerPanel(() => <QueueRolesPanel ctx={ctx} host={q} />, { group: t("tasks.settings.group") })
    // Цели в «Агентах»: полоса цели над чатом, «Сделать целью…» в меню сессии, сессии задач под сессией цели.
    ctx.onDispose(hookGoalsToSessions(ctx, s, q))
    ctx.sidebar.addItem({ id: "tasks", title: t("tasks.title"), icon: SquareKanbanIcon, page: TASKS_PAGE, space: SPACE, slot: "footer", order: 5, badge: () => (q.badge() ? { text: String(q.badge()) } : null) })
    let lastQueueBadge = 0
    ctx.onDispose(
      q.subscribe(() => {
        if (q.badge() === lastQueueBadge) return
        lastQueueBadge = q.badge()
        ctx.sidebar.refresh()
      }),
    )
    // Задачи перечитываются при каждом открытии страницы (событий об изменениях Hermes не шлёт).
    let lastPage = ctx.pages.current()
    ctx.onDispose(
      ctx.pages.subscribe(() => {
        const page = ctx.pages.current()
        if (page === CRON_PAGE && lastPage !== CRON_PAGE) for (const x of cron.targets()) void x.jobs.refresh()
        lastPage = page
      }),
    )
    ctx.sidebar.addSection({
      id: "sessions",
      title: t("sessions"),
      component: createSessionsSection(ctx, s, q),
      action: { title: t("new.title"), icon: PlusIcon, onSelect: () => s.openNewForm() },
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
      // Счётчики Hermes перечитать (у ACP ничего не делает: контекст приходит событиями).
      action: { title: t("info.refresh"), icon: RefreshCwIcon, onSelect: () => void s.refreshStats(activeSession(ctx) ?? "") },
    })
    // Фоновая работа и файлы агента (как у Hermes): секции видны, когда есть что показать.
    const shown = () => (ctx.pages.current() === CHAT_PAGE ? panelContent(ctx, s) : { work: false, files: false })
    ctx.sidebar.addSection({ id: "work", title: t("info.work"), component: createWorkSection(ctx, s), side: "right", pages: [CHAT_PAGE], collapsible: true, order: 20, visible: () => shown().work })
    ctx.sidebar.addSection({ id: "files", title: t("info.files"), component: createFilesSection(ctx, s), side: "right", pages: [CHAT_PAGE], collapsible: true, order: 30, visible: () => shown().files })
    // Записи появились или пропали без смены вкладки: ядро перечитывает `visible()` по просьбе.
    let lastShown = ""
    let frame = 0
    const syncPanel = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        // Задачи расписания читаются, только пока пространство открыто (иначе запросы к Hermes впустую).
        const open = ctx.spaces.isOpen(SPACE)
        if (open) watchJobs()
        const key = JSON.stringify([shown(), hermesAgents(s).length > 0, open && hermesAgents(s).length > 0 ? cronBadge() : null])
        if (key === lastShown) return
        lastShown = key
        ctx.sidebar.refresh()
      })
    }
    // Задачи подключений: отметка «Расписания» обновляется вместе с ними.
    const watched = new Map<string, () => void>()
    const watchJobs = () => {
      for (const target of cron.targets()) if (!watched.has(target.key)) watched.set(target.key, target.jobs.subscribe(syncPanel))
    }
    ctx.onDispose(() => watched.forEach((off) => off()))
    ctx.onDispose(ctx.spaces.subscribe(syncPanel))
    ctx.onDispose(s.subscribe(syncPanel))
    ctx.onDispose(workMemory.subscribe(syncPanel))
    ctx.onDispose(ctx.tabs.subscribe(syncPanel))
    ctx.onDispose(() => cancelAnimationFrame(frame))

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
    queue?.dispose()
    queue = null
    phone?.dispose()
    phone = null
    store?.dispose()
    store = null
  },
})
