/**
 * Настройки вида чата и открытия сессий, общие у плагина hermes и «Агентов»: ширина, шрифт и его
 * размер, вызовы инструментов, рассуждения, вкладка на сессию. Ключи настроек одинаковые.
 */
import type { PluginContext, SettingField } from "@nakama/plugin-api"

import { CHAT_FONT_SIZE_DEFAULT, CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN, CHAT_FONTS } from "./chat-font.ts"

type Label = () => string

/** «Папка новых сессий» (`defaultCwd`): форма новой сессии берёт её, если последней папки нет. */
export function defaultCwdSetting(ctx: PluginContext, group?: Label): SettingField {
  const t = (key: string) => () => ctx.i18n.t(key)
  return {
    key: "defaultCwd",
    group,
    type: "text",
    label: t("settings.defaultCwd"),
    description: t("settings.defaultCwdHint"),
    default: "",
    placeholder: t("settings.defaultCwdPlaceholder"),
  }
}

/** «Открывать вкладки для сессий» (`sessionTabs`). */
export function sessionTabsSetting(ctx: PluginContext, group?: Label): SettingField {
  const t = (key: string) => () => ctx.i18n.t(key)
  return { key: "sessionTabs", group, type: "toggle", label: t("settings.sessionTabs"), description: t("settings.sessionTabsHint"), default: true }
}

/** Вид чата: ширина, размер и начертание шрифта, инструменты, рассуждения. */
export function chatViewSettings(ctx: PluginContext, group?: Label): SettingField[] {
  const t = (key: string) => () => ctx.i18n.t(key)
  return [
    { key: "wide", group, type: "toggle", label: t("settings.wide"), description: t("settings.wideHint"), default: false },
    {
      key: "chatFontSize",
      group,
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
      group,
      type: "select",
      label: t("settings.chatFont"),
      description: t("settings.chatFontHint"),
      default: "app",
      options: CHAT_FONTS.map((value) => ({ value, label: t(`settings.chatFont.${value}`) })),
    },
    { key: "showTools", group, type: "toggle", label: t("settings.showTools"), description: t("settings.showToolsHint"), default: true },
    { key: "showReasoning", group, type: "toggle", label: t("settings.showReasoning"), description: t("settings.showReasoningHint"), default: false },
  ]
}
