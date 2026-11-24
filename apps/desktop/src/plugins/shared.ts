/**
 * Модули, которые приложение отдаёт плагинам через `require()`.
 * Плагин обязан не включать их в свой бандл: иначе в окне окажутся две копии React,
 * и хуки внутри компонентов плагина перестанут работать.
 */
import * as React from "react"
import * as ReactDOM from "react-dom"
import * as JsxRuntime from "react/jsx-runtime"
import * as PluginApi from "@nakama/plugin-api"
import * as PluginUi from "@nakama/plugin-api/ui"

export const sharedModules: Readonly<Record<string, unknown>> = {
  react: React,
  "react-dom": ReactDOM,
  "react/jsx-runtime": JsxRuntime,
  "@nakama/plugin-api": PluginApi,
  "@nakama/plugin-api/ui": PluginUi,
}
