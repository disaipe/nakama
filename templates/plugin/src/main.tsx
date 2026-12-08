import { definePlugin } from "@nakama/plugin-api"
import { HandIcon } from "lucide-react"

import "./style.css"
import { createHelloPage } from "./hello-page"
import { translations } from "./i18n"
import { createSettingsPanel } from "./settings-panel"

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    // Счётчик прежние версии шаблона хранили в настройках: он переезжает в состояние вида.
    ctx.state.moveFromSettings(["count"])
    const t = (key: string) => () => ctx.i18n.t(key) // подпись, которая следует за языком

    ctx.pages.register({ id: "main", title: t("pageTitle"), component: createHelloPage(ctx) })
    ctx.sidebar.addItem({ id: "open", title: t("sidebar"), icon: HandIcon, page: "main" })

    // Команду могут вызвать другие плагины: ctx.commands.execute("hello.greet", "Alice")
    ctx.commands.register("greet", (name) => {
      const greeting = ctx.settings.get("greeting", ctx.i18n.t("defaultGreeting"))
      return `${greeting}, ${String(name ?? "world")}!`
    })

    ctx.settings.registerPanel(createSettingsPanel(ctx))
    ctx.log.info("activated")
  },
  deactivate() {
    // Регистрации через ctx ядро отменяет само; здесь только своё (таймеры, соединения).
  },
})
