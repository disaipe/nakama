import { useAppFontSize, useSetting, type PluginContext } from "@nakama/plugin-api"
import type { CSSProperties } from "react"

/** Шрифт текста документа (редактор и просмотр). Код в блоках остаётся моноширинным. */
const FONTS: Record<string, string> = {
  app: "inherit",
  sans: "ui-sans-serif, system-ui, sans-serif",
  serif: "ui-serif, 'PT Serif', Georgia, 'Times New Roman', serif",
  mono: "ui-monospace, 'JetBrains Mono', 'Cascadia Code', Menlo, monospace",
}

/** `fontSize: null`: размер шрифта приложения (`ctx.app.fontSize()`). */
export const DEFAULTS = { font: "app", customFont: "", fontSize: null, layout: "column" } as const
export type Layout = "column" | "full"

/** Режим документа: текст (исходный markdown), умный редактор (живой просмотр), просмотр. */
export type DocMode = "source" | "live" | "preview"
export type EditorMode = Exclude<DocMode, "preview">

/** Режим из настройки `mode`; прежнее `edit`: умный редактор, если не была выключена настройка «Живой просмотр». */
export function docMode(ctx: PluginContext, value: unknown = ctx.settings.get<string>("mode", "live")): DocMode {
  if (value === "source" || value === "live" || value === "preview") return value
  return ctx.settings.get<boolean>("livePreview", true) ? "live" : "source"
}

/**
 * Состояние вида (`ctx.state`), которое прежние версии хранили в настройках: раскрытые папки и
 * свёрнутые корни дерева, «Избранное» открыто, последний режим редактора.
 */
export const LIBRARY_STATE_KEYS = ["expanded", "collapsedRoots", "favoritesOpen", "editorMode"] as const

/** Последний режим редактора (куда возвращает Ctrl+E из просмотра). */
export function editorMode(ctx: PluginContext): EditorMode {
  const v = ctx.state.get<string>("editorMode", "")
  return v === "source" || v === "live" ? v : docMode(ctx, "edit") === "source" ? "source" : "live"
}

/** Ключ состояния «свойства документа свёрнуты»: общий для всех документов, редактора и просмотра. */
export const PROPS_COLLAPSED = "propsCollapsed"

export const collapsedProps = (ctx: PluginContext) => ({
  get: () => ctx.state.get<boolean>(PROPS_COLLAPSED, false),
  set: (v: boolean) => ctx.state.set(PROPS_COLLAPSED, v),
  subscribe: (fn: () => void) => ctx.state.subscribe(fn),
})

/** Поля раздела плагина в экране «Настройки» приложения. */
export function defineSettings(ctx: PluginContext) {
  const t = (key: string) => () => ctx.i18n.t(key)
  ctx.settings.define([
    {
      type: "select",
      key: "font",
      label: t("settings.font"),
      description: t("settings.fontHint"),
      default: DEFAULTS.font,
      options: [
        { value: "app", label: t("settings.font.app") },
        { value: "sans", label: t("settings.font.sans") },
        { value: "serif", label: t("settings.font.serif") },
        { value: "mono", label: t("settings.font.mono") },
        { value: "custom", label: t("settings.font.custom") },
      ],
    },
    {
      type: "text",
      key: "customFont",
      label: t("settings.customFont"),
      description: t("settings.customFontHint"),
      placeholder: t("settings.customFontPlaceholder"),
      default: DEFAULTS.customFont,
      visible: () => ctx.settings.get<string>("font", DEFAULTS.font) === "custom",
    },
    {
      type: "number",
      key: "fontSize",
      label: t("settings.fontSize"),
      description: () => ctx.i18n.t("settings.fontSizeHint", { size: ctx.app.fontSize() }),
      placeholder: () => String(ctx.app.fontSize()),
      default: DEFAULTS.fontSize,
      min: 10,
      max: 32,
      unit: "px",
    },
    {
      type: "select",
      key: "layout",
      label: t("settings.layout"),
      description: t("settings.layoutHint"),
      default: DEFAULTS.layout,
      options: [
        { value: "column", label: t("settings.layout.column") },
        { value: "full", label: t("settings.layout.full") },
      ],
    },
    { type: "toggle", key: "showAllFiles", label: t("settings.showAllFiles"), description: t("settings.showAllFilesHint"), default: false },
    { type: "toggle", key: "wikiLinks", label: t("settings.wikiLinks"), description: t("settings.wikiLinksHint"), default: true },
    { type: "toggle", key: "codeLineNumbers", label: t("settings.codeLineNumbers"), description: t("settings.codeLineNumbersHint"), default: false },
  ])
}

/** CSS-значение font-family: своё имя шрифта с запасным шрифтом приложения. */
export function fontFamily(font: string, custom: string): string {
  if (font === "custom") {
    const name = custom.trim()
    if (!name) return FONTS.app
    // Одно имя без кавычек и запятых в кавычки («PT Serif»); список шрифтов как есть.
    const value = /[,'"]/.test(name) ? name : `"${name}"`
    return `${value}, var(--font-sans, sans-serif)`
  }
  return FONTS[font] ?? FONTS.app
}

/** Вид документа по настройкам: CSS-переменные для редактора и просмотра и ширина колонки. */
export function useDocumentLook(ctx: PluginContext) {
  const [font] = useSetting<string>(ctx, "font", DEFAULTS.font)
  const [custom] = useSetting<string>(ctx, "customFont", DEFAULTS.customFont)
  const [size] = useSetting<number | null>(ctx, "fontSize", DEFAULTS.fontSize)
  const appSize = useAppFontSize(ctx)
  const [layout] = useSetting<Layout>(ctx, "layout", DEFAULTS.layout)
  const family = fontFamily(font, custom)
  const px = typeof size === "number" && Number.isFinite(size) ? Math.min(32, Math.max(10, size)) : appSize
  const style = { "--ml-font": family, "--ml-font-size": `${px}px` } as CSSProperties
  return { style, layout: layout === "full" ? "full" : ("column" as Layout), key: `${family}|${px}` }
}
