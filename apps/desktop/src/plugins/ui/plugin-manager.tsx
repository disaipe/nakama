import { useState } from "react"
import { BookOpenIcon, RefreshCwIcon, Settings2Icon, ShieldAlertIcon, TriangleAlertIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { settingStore } from "@/lib/settings"
import {
  disable,
  enable,
  hostState,
  openSettings,
  plugins,
  pluginsDir,
  refresh,
  settingsFields,
  settingsPanels,
  trust,
  type PluginEntry,
  type PluginStatus,
} from "../host"
import { useStore } from "@/lib/use-store"

/** Фильтр «Только включённые» запоминается между запусками. */
const enabledOnly = settingStore<boolean>("plugins-enabled-only", false, (v): v is boolean => typeof v === "boolean")

const isOn = (p: PluginEntry) => p.enabled && p.status !== "invalid"

const statusVariant: Record<PluginStatus, "default" | "secondary" | "destructive" | "outline"> = {
  active: "default",
  loading: "secondary",
  disabled: "outline",
  error: "destructive",
  invalid: "destructive",
}

/** Менеджер плагинов: раздел «Плагины» окна «Настройки». `onInfo`: открыть описание (README) плагина. */
export function PluginManager({ onInfo }: { onInfo: (pluginId: string) => void }) {
  const { t } = useTranslation()
  const host = useStore(hostState)
  const list = useStore(plugins)
  const dir = useStore(pluginsDir)
  const panels = useStore(settingsPanels)
  const fields = useStore(settingsFields)
  const [pendingTrust, setPendingTrust] = useState<PluginEntry | null>(null)
  const [scanning, setScanning] = useState(false)
  const onlyEnabled = useStore(enabledOnly)
  const shown = onlyEnabled ? list.filter(isOn) : list

  const toggle = (p: PluginEntry, on: boolean) => {
    if (!on) return void disable(p.id)
    if (!p.trusted) return setPendingTrust(p)
    void enable(p.id)
  }

  return (
    <div className="flex flex-col gap-4" data-testid="plugin-manager">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          {dir && (
            <p className="text-sm break-all text-muted-foreground">
              {t("plugins.folder")} <code className="rounded bg-muted px-1 py-0.5 text-xs">{dir}</code>
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-4">
          <div className="flex items-center gap-2">
            <Switch id="plugins-enabled-only" checked={onlyEnabled} onCheckedChange={(on) => enabledOnly.set(on)} data-testid="plugins-enabled-only" />
            <Label htmlFor="plugins-enabled-only" className="text-sm font-normal">
              {t("plugins.enabledOnly")}
            </Label>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={scanning || host.kind !== "ready"}
            onClick={async () => {
              setScanning(true)
              try {
                await refresh()
              } finally {
                setScanning(false)
              }
            }}
          >
            <RefreshCwIcon />
            {t("plugins.rescan")}
          </Button>
        </div>
      </div>

      {(host.kind === "not-in-app" || host.kind === "failed") && (
        <div
          role="alert"
          data-testid="plugin-host-problem"
          className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
        >
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <p>{host.kind === "not-in-app" ? t("plugins.notInApp") : t("plugins.hostFailed", { error: host.error })}</p>
        </div>
      )}

      {host.kind === "ready" && list.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("plugins.empty")}</p>
      )}
      {host.kind === "ready" && list.length > 0 && shown.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="plugins-none-enabled">
          {t("plugins.noneEnabled")}
        </p>
      )}

      {shown.map((p) => {
        const hasSettings =
          p.status === "active" && (panels.some((s) => s.pluginId === p.id) || fields.some((f) => f.pluginId === p.id))
        return (
          <Card key={p.id} data-plugin-card={p.id}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {p.manifest?.name ?? p.id}
                {p.manifest && <span className="text-xs font-normal text-muted-foreground">v{p.manifest.version}</span>}
                <Badge variant={statusVariant[p.status]} data-plugin-status={p.status}>
                  {t(`plugins.status.${p.status}`)}
                </Badge>
              </CardTitle>
              <CardDescription>
                {p.manifest?.description ?? p.id}
                {p.manifest?.author && ` · ${p.manifest.author}`}
              </CardDescription>
              <CardAction>
                <Switch
                  aria-label={t("plugins.enable", { id: p.id })}
                  data-plugin-toggle={p.id}
                  checked={p.enabled && p.status !== "invalid"}
                  disabled={p.status === "invalid" || p.status === "loading"}
                  onCheckedChange={(on) => toggle(p, on)}
                />
              </CardAction>
            </CardHeader>
            {(p.error || p.hasReadme || hasSettings) && (
              <CardContent className="flex flex-col gap-3">
                {p.error && (
                  <p className="text-sm text-destructive" data-plugin-error={p.id}>
                    {p.error}
                  </p>
                )}
                {(p.hasReadme || hasSettings) && (
                  <div className="flex gap-2">
                    {p.hasReadme && (
                      <Button variant="outline" size="sm" data-plugin-info-open={p.id} onClick={() => onInfo(p.id)}>
                        <BookOpenIcon />
                        {t("plugins.details")}
                      </Button>
                    )}
                    {hasSettings && (
                      <Button variant="outline" size="sm" data-plugin-settings-open={p.id} onClick={() => openSettings(p.id)}>
                        <Settings2Icon />
                        {t("plugins.settings")}
                      </Button>
                    )}
                  </div>
                )}
              </CardContent>
            )}
          </Card>
        )
      })}

      <AlertDialog open={!!pendingTrust} onOpenChange={(open) => !open && setPendingTrust(null)}>
        <AlertDialogContent data-testid="trust-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <ShieldAlertIcon className="size-5 text-destructive" />
              {t("plugins.trust.title", { name: pendingTrust?.manifest?.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("plugins.trust.body")}
              {pendingTrust?.manifest?.author && (
                <>
                  <br />
                  {t("plugins.trust.author", { author: pendingTrust.manifest.author })}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("plugins.trust.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="trust-confirm"
              onClick={() => {
                if (!pendingTrust) return
                trust(pendingTrust.id)
                void enable(pendingTrust.id)
                setPendingTrust(null)
              }}
            >
              {t("plugins.trust.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
