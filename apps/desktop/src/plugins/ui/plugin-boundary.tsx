import { Component, type ReactNode } from "react"
import { PluginScopeContext } from "@nakama/plugin-api/ui"
import i18n from "@/i18n"
import { reportPluginError } from "../host"
import { SCOPE_ATTR } from "../scope-css"

/** Ошибка рендера компонента плагина не роняет приложение. */
export class PluginBoundary extends Component<
  { pluginId: string; children: ReactNode; fallback?: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error) {
    reportPluginError(this.props.pluginId, error)
  }

  render() {
    if (this.state.error) {
      return (
        this.props.fallback ?? (
          <div className="rounded-lg border border-destructive/40 p-3 text-sm text-destructive">
            {i18n.t("plugins.crashed", { id: this.props.pluginId, error: this.state.error.message })}
          </div>
        )
      )
    }
    // Область стилей плагина: его main.css действует только внутри (см. plugins/scope-css.ts).
    // `contents`: обёртка не создаёт своего блока и не влияет на раскладку. Контекст: та же область
    // для порталов общих компонентов (подсказки), которые рисуются в `body`.
    return (
      <div className="contents" {...{ [SCOPE_ATTR]: this.props.pluginId }}>
        <PluginScopeContext value={this.props.pluginId}>{this.props.children}</PluginScopeContext>
      </div>
    )
  }
}
