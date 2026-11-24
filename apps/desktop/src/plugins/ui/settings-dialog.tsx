import { useState, useSyncExternalStore } from "react"
import type { SettingField } from "@nakama/plugin-api"
import { PuzzleIcon, SlidersHorizontalIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@/components/ui/sidebar"
import { Switch } from "@/components/ui/switch"
import { PINNED_TABS_SCOPES, pinnedTabsScope, TAB_OPEN_STYLES, tabOpenStyle, type PinnedTabsScope, type TabOpenStyle } from "@/lib/app-settings"
import { useStore } from "@/lib/use-store"
import { windowFrame } from "@/lib/window-frame"
import { isTauri } from "@tauri-apps/api/core"
import {
  plugins,
  reportPluginError,
  resolveLabel,
  SETTINGS_APP,
  settingsDialog,
  settingsFields,
  settingsOf,
  settingsPanels,
} from "../host"
import { PluginBoundary } from "./plugin-boundary"

type Store = ReturnType<typeof settingsOf>

function isVisible(pluginId: string, field: SettingField) {
  if (!field.visible) return true
  try {
    return Boolean(field.visible())
  } catch (e) {
    reportPluginError(pluginId, e)
    return false
  }
}

/** Число вводится свободно; в настройки попадает только допустимое, при уходе с поля — приводится к нему. */
function NumberControl({ id, field, store }: { id: string; field: Extract<SettingField, { type: "number" }>; store: Store }) {
  const value = useSyncExternalStore(store.subscribe, () => store.get(field.key, field.default))
  const [draft, setDraft] = useState<string | null>(null)
  const clamp = (n: number) => Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, n))
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        type="number"
        className="w-24"
        min={field.min}
        max={field.max}
        step={field.step ?? 1}
        value={draft ?? String(value)}
        data-setting={field.key}
        onChange={(e) => {
          setDraft(e.target.value)
          const n = e.target.valueAsNumber
          if (Number.isFinite(n) && clamp(n) === n) store.set(field.key, n)
        }}
        onBlur={() => {
          const n = Number(draft)
          if (draft !== null && draft !== "" && Number.isFinite(n)) store.set(field.key, clamp(n))
          setDraft(null)
        }}
      />
      {field.unit && <span className="text-sm text-muted-foreground">{field.unit}</span>}
    </div>
  )
}

function FieldControl({ id, pluginId, field, store }: { id: string; pluginId: string; field: SettingField; store: Store }) {
  const value = useSyncExternalStore(store.subscribe, () => store.get<unknown>(field.key, field.default))
  switch (field.type) {
    case "select":
      return (
        <Select value={String(value)} onValueChange={(v) => store.set(field.key, v)}>
          <SelectTrigger id={id} className="w-56" data-setting={field.key}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {field.options.map((o) => (
              <SelectItem key={o.value} value={o.value} data-setting-option={o.value}>
                {resolveLabel(pluginId, o.label)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )
    case "number":
      return <NumberControl id={id} field={field} store={store} />
    case "text":
      return (
        <Input
          id={id}
          className="w-56"
          value={String(value ?? "")}
          placeholder={field.placeholder && resolveLabel(pluginId, field.placeholder)}
          data-setting={field.key}
          onChange={(e) => store.set(field.key, e.target.value)}
        />
      )
    case "toggle":
      return <Switch id={id} checked={Boolean(value)} data-setting={field.key} onCheckedChange={(on) => store.set(field.key, on)} />
  }
}

/** Поля и свой компонент плагина. */
function PluginSection({ pluginId }: { pluginId: string }) {
  const store = settingsOf(pluginId)
  useSyncExternalStore(store.subscribe, store.snapshot) // поля с visible() зависят от других значений
  const fields = useStore(settingsFields).find((f) => f.pluginId === pluginId)?.fields ?? []
  const Panel = useStore(settingsPanels).find((p) => p.pluginId === pluginId)?.component
  return (
    <div className="flex flex-col gap-5" data-settings-section={pluginId}>
      <PluginBoundary pluginId={pluginId}>
        {fields
          .filter((f) => isVisible(pluginId, f))
          .map((field) => {
            const id = `setting-${pluginId}-${field.key}`
            const description = field.description && resolveLabel(pluginId, field.description)
            return (
              <div key={field.key} className="flex items-center justify-between gap-6" data-setting-row={field.key}>
                <div className="flex min-w-0 flex-col gap-1">
                  <Label htmlFor={id}>{resolveLabel(pluginId, field.label)}</Label>
                  {description && <p className="text-sm text-muted-foreground">{description}</p>}
                </div>
                <FieldControl id={id} pluginId={pluginId} field={field} store={store} />
              </div>
            )
          })}
        {Panel && <Panel />}
      </PluginBoundary>
    </div>
  )
}

/** Настройки самого приложения — в том же виде, что поля плагинов. */
function AppSection() {
  const { t } = useTranslation()
  const style = useStore(tabOpenStyle)
  const frame = useStore(windowFrame)
  const scope = useStore(pinnedTabsScope)
  const id = "setting-app-tabOpenStyle"
  const scopeId = "setting-app-pinnedTabsScope"
  const frameId = "setting-app-systemFrame"
  return (
    <div className="flex flex-col gap-5" data-settings-section={SETTINGS_APP}>
      <div className="flex items-center justify-between gap-6" data-setting-row="tabOpenStyle">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={id}>{t("settings.tabOpenStyle")}</Label>
          <p className="text-sm text-muted-foreground">{t(`settings.tabOpenStyleHint.${style}`)}</p>
        </div>
        <Select value={style} onValueChange={(v) => tabOpenStyle.set(v as TabOpenStyle)}>
          <SelectTrigger id={id} className="w-56" data-setting="tabOpenStyle">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TAB_OPEN_STYLES.map((s) => (
              <SelectItem key={s} value={s} data-setting-option={s}>
                {t(`settings.tabOpenStyleOption.${s}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center justify-between gap-6" data-setting-row="pinnedTabsScope">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={scopeId}>{t("settings.pinnedTabsScope")}</Label>
          <p className="text-sm text-muted-foreground">{t(`settings.pinnedTabsScopeHint.${scope}`)}</p>
        </div>
        <Select value={scope} onValueChange={(v) => pinnedTabsScope.set(v as PinnedTabsScope)}>
          <SelectTrigger id={scopeId} className="w-56" data-setting="pinnedTabsScope">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PINNED_TABS_SCOPES.map((s) => (
              <SelectItem key={s} value={s} data-setting-option={s}>
                {t(`settings.pinnedTabsScopeOption.${s}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {isTauri() && (
        <div className="flex items-center justify-between gap-6" data-setting-row="systemFrame">
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={frameId}>{t("settings.systemFrame")}</Label>
            <p className="text-sm text-muted-foreground">{t("settings.systemFrameHint")}</p>
          </div>
          <Switch
            id={frameId}
            checked={frame === "system"}
            onCheckedChange={(on) => windowFrame.set(on ? "system" : "custom")}
            data-setting="systemFrame"
          />
        </div>
      )}
    </div>
  )
}

/**
 * Диалог «Настройки» (shadcn sidebar-13): слева разделы — «Приложение» и включённые
 * плагины с настройками, справа — выбранный раздел.
 */
export function SettingsDialog() {
  const { t } = useTranslation()
  const { open, section } = useStore(settingsDialog)
  const list = useStore(plugins)
  const fields = useStore(settingsFields)
  const panels = useStore(settingsPanels)
  const sections = list
    .filter((p) => p.status === "active" && (fields.some((f) => f.pluginId === p.id) || panels.some((s) => s.pluginId === p.id)))
    .map((p) => ({ id: p.id, name: p.manifest?.name ?? p.id }))
    .sort((a, b) => a.name.localeCompare(b.name))
  // Плагин выключили, пока его раздел открыт, — показываем раздел приложения.
  const current = sections.find((s) => s.id === section) ?? null
  const title = current ? current.name : t("settings.app")
  const select = (id: string) => settingsDialog.set({ open: true, section: id })

  return (
    <Dialog open={open} onOpenChange={(o) => settingsDialog.set({ open: o, section })}>
      <DialogContent
        className="overflow-hidden p-0 md:max-h-[560px] md:max-w-[760px] lg:max-w-[860px]"
        data-testid="settings-dialog"
      >
        <DialogTitle className="sr-only">{t("settings.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("settings.description")}</DialogDescription>
        <SidebarProvider className="min-h-0 items-start" keyboardShortcut={false}>
          <Sidebar collapsible="none" className="w-52 shrink-0 self-stretch">
            <SidebarContent>
              <SidebarGroup>
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        isActive={!current}
                        data-settings-nav={SETTINGS_APP}
                        onClick={() => select(SETTINGS_APP)}
                      >
                        <SlidersHorizontalIcon />
                        <span>{t("settings.app")}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
              {sections.length > 0 && (
                <SidebarGroup>
                  <SidebarGroupLabel>{t("settings.plugins")}</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {sections.map((s) => (
                        <SidebarMenuItem key={s.id}>
                          <SidebarMenuButton isActive={current?.id === s.id} data-settings-nav={s.id} onClick={() => select(s.id)}>
                            <PuzzleIcon />
                            <span>{s.name}</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              )}
            </SidebarContent>
          </Sidebar>
          <main className="flex h-[540px] max-h-[calc(100svh-2rem)] min-w-0 flex-1 flex-col overflow-hidden">
            <header className="flex h-16 shrink-0 items-center gap-2 px-4 pr-12">
              <Breadcrumb>
                <BreadcrumbList>
                  <BreadcrumbItem className="hidden md:block">{t("settings.title")}</BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden md:block" />
                  <BreadcrumbItem>
                    <BreadcrumbPage data-testid="settings-crumb">{title}</BreadcrumbPage>
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            </header>
            <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 pt-0">
              {current ? (
                <PluginSection key={current.id} pluginId={current.id} />
              ) : (
                <AppSection />
              )}
            </div>
          </main>
        </SidebarProvider>
      </DialogContent>
    </Dialog>
  )
}
