import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"

import { Input } from "@/components/ui/input"

export function createSettingsPanel(ctx: PluginContext) {
  return function SettingsPanel() {
    const t = useT(ctx)
    const [greeting, setGreeting] = useSetting(ctx, "greeting", t("defaultGreeting"))
    return (
      <label className="flex items-center gap-3 text-sm">
        <span className="shrink-0 text-muted-foreground">{t("greetingLabel")}</span>
        <Input data-testid="hello-setting" value={greeting} onChange={(e) => setGreeting(e.target.value)} />
      </label>
    )
  }
}
