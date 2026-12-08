import { definePlugin } from "@nakama/plugin-api"
import { PlusIcon, ServerCogIcon, Settings2Icon, SquareTerminalIcon } from "lucide-react"
import "@xterm/xterm/css/xterm.css"

import "./style.css"
import { translations } from "./i18n.ts"
import { createHostsPage, EDIT_HOST_KEY } from "./hosts-page.tsx"
import { createProfilesPage, EDIT_KEY } from "./profiles-page.tsx"
import { createSshSection } from "./ssh-section.tsx"
import { createProfilesSection, createSessionsSection } from "./sidebar.tsx"
import { createTerminalPage } from "./terminal-page.tsx"
import { bindKeys, launcherMenu, pickTarget } from "./switcher.ts"
import { HOSTS_PAGE, PROFILES_PAGE, SPACE_ID, TERM_PAGE, Terminals } from "./terminals.ts"

let terms: Terminals | null = null

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    // Какой профиль или хост открыт на правку: состояние вида (прежде в настройках).
    ctx.state.moveFromSettings([EDIT_KEY, EDIT_HOST_KEY])
    const t = (key: string) => () => ctx.i18n.t(key)
    terms = new Terminals(ctx)
    const store = terms
    const edit = (id: string | null) => {
      ctx.state.set(EDIT_KEY, id ?? "new")
      ctx.pages.open(PROFILES_PAGE)
    }
    const editHost = (id: string | null) => {
      ctx.state.set(EDIT_HOST_KEY, id ?? "new")
      ctx.pages.open(HOSTS_PAGE)
    }

    ctx.spaces.register({ id: SPACE_ID, title: t("space"), icon: SquareTerminalIcon, page: TERM_PAGE, menu: () => launcherMenu(ctx, store) })
    ctx.pages.register({ id: TERM_PAGE, title: t("pageTitle"), component: createTerminalPage(ctx, store), space: "terminal" })
    ctx.pages.register({ id: PROFILES_PAGE, title: t("profilesTitle"), component: createProfilesPage(ctx, store), space: "terminal" })
    ctx.pages.register({ id: HOSTS_PAGE, title: t("hostsTitle"), component: createHostsPage(ctx, store), space: "terminal" })
    ctx.sidebar.addSection({
      id: "sessions",
      title: t("sessions"),
      component: createSessionsSection(ctx, store),
      action: { title: t("newTerminal"), icon: PlusIcon, onSelect: () => void store.create() },
      space: "terminal",
      order: 10,
    })
    ctx.sidebar.addSection({
      id: "profiles",
      title: t("profiles"),
      component: createProfilesSection(ctx, store, edit),
      action: { title: t("editProfiles"), icon: Settings2Icon, onSelect: () => ctx.pages.open(PROFILES_PAGE) },
      space: "terminal",
      order: 20,
    })
    ctx.sidebar.addSection({
      id: "ssh",
      title: t("ssh.title"),
      component: createSshSection(ctx, store, editHost),
      action: { title: t("ssh.manage"), icon: ServerCogIcon, onSelect: () => ctx.pages.open(HOSTS_PAGE) },
      space: "terminal",
      order: 30,
    })

    // Другие плагины: ctx.commands.execute("terminal.open", { cwd: "/путь", profile?: "<id>" }).
    ctx.commands.register("open", (options) => {
      const o = (options ?? {}) as { cwd?: unknown; profile?: unknown }
      return store.create({
        cwd: typeof o.cwd === "string" ? o.cwd : undefined,
        profile: typeof o.profile === "string" ? o.profile : undefined,
      })
    })
    // Другие плагины: ctx.commands.execute("terminal.insert", "make test", { run?, cwd?, choose? }) → boolean.
    // Текст в строку ввода терминала на экране (не занятого командой), иначе нового в `cwd` рядом;
    // `run`: и Enter, `choose`: сначала спросить, в какой сеанс.
    ctx.commands.register("insert", async (text, options) => {
      if (typeof text !== "string" || !text) return false
      const o = (options ?? {}) as { run?: unknown; cwd?: unknown; choose?: unknown }
      const cwd = typeof o.cwd === "string" && o.cwd ? o.cwd : undefined
      let target: { id?: string; cwd?: string } = { cwd }
      if (o.choose === true) {
        const picked = await pickTarget(ctx, store, cwd)
        if (!picked) return false
        target = picked
      }
      return store.insert(text, { ...target, run: o.run === true })
    })
    bindKeys(ctx, store)

    ctx.settings.define([
      { key: "fontSize", group: t("settings.group.look"), type: "number", label: t("settings.fontSize"), default: 13, min: 8, max: 32, unit: "px" },
      { key: "fontFamily", group: t("settings.group.look"), type: "text", label: t("settings.fontFamily"), default: "", placeholder: t("settings.fontFamilyHint") },
      {
        key: "cursorStyle",
        group: t("settings.group.look"),
        type: "select",
        label: t("settings.cursorStyle"),
        default: "block",
        options: [
          { value: "block", label: t("settings.cursorBlock") },
          { value: "bar", label: t("settings.cursorBar") },
          { value: "underline", label: t("settings.cursorUnderline") },
        ],
      },
      { key: "cursorBlink", group: t("settings.group.look"), type: "toggle", label: t("settings.cursorBlink"), default: true },
      { key: "scrollback", group: t("settings.group.sessions"), type: "number", label: t("settings.scrollback"), default: 10000, min: 100, max: 100000, step: 1000, unit: t("settings.scrollbackUnit")() },
      { key: "closeOnExit", group: t("settings.group.sessions"), type: "toggle", label: t("settings.closeOnExit"), default: true },
      {
        key: "notifyDone",
        group: t("settings.group.sessions"),
        type: "toggle",
        label: t("settings.notifyDone"),
        description: t("settings.notifyDoneHint"),
        default: true,
      },
      {
        key: "sshTmux",
        group: t("settings.group.ssh"),
        type: "toggle",
        label: t("settings.sshTmux"),
        description: t("settings.sshTmuxHint"),
        default: false,
        visible: () => !!store.tmuxVersion,
      },
    ])

    void store.init()
  },
  deactivate() {
    // Процессы живут в ядре: после перезагрузки плагин подключится к ним снова.
    terms?.dispose()
    terms = null
  },
})
