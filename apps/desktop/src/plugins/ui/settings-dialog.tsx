import { useState, useSyncExternalStore, type ReactNode } from "react"
import type { SettingField } from "@nakama/plugin-api"
import { BlocksIcon, PuzzleIcon, SlidersHorizontalIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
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
import {
  contentFontSize,
  dateFormat,
  dateTimePrefs,
  FONT_SIZE,
  MOTIONS,
  motion,
  PINNED_TABS_SCOPES,
  pinnedTabsScope,
  SIDEBAR_FONT_SIZE,
  sidebarFontSize,
  TAB_OPEN_STYLES,
  tabOpenStyle,
  timeFormat,
  type Motion,
  type PinnedTabsScope,
  type TabOpenStyle,
} from "@/lib/app-settings"
import { DATE_FORMATS, formatDateTime, TIME_FORMATS, type DateFormat, type DateTimePrefs, type TimeFormat } from "@nakama/plugin-api/date-format"
import { useStore } from "@/lib/use-store"
import { gpuRendering, setGpuRendering } from "@/lib/rendering"
import { windowFrame } from "@/lib/window-frame"
import { isTauri } from "@tauri-apps/api/core"
import {
  plugins,
  reportPluginError,
  resolveLabel,
  SETTINGS_APP,
  SETTINGS_PLUGINS,
  settingsDialog,
  settingsFields,
  settingsOf,
  settingsPanels,
  spaces,
} from "../host"
import { PluginBoundary } from "./plugin-boundary"
import { PluginInfo } from "./plugin-info"
import { PluginManager } from "./plugin-manager"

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

interface NumberProps {
  id: string
  settingKey: string
  value: number | null
  set: (value: number | null) => void
  min?: number
  max?: number
  step?: number
  unit?: string
  placeholder?: string
  /** Поле может быть пустым (`null`). */
  nullable: boolean
}

/**
 * Число вводится свободно; в настройки попадает только допустимое, при уходе с поля приводится к нему.
 * Пустое поле у `nullable` даёт `null` (значение берётся из другого места), иначе возвращается прежнее.
 */
function NumberInput({ id, settingKey, value, set, min, max, step, unit, placeholder, nullable }: NumberProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const clamp = (n: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n))
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        type="number"
        className="w-24"
        min={min}
        max={max}
        step={step ?? 1}
        value={draft ?? (value === null ? "" : String(value))}
        placeholder={placeholder}
        data-setting={settingKey}
        onChange={(e) => {
          setDraft(e.target.value)
          const n = e.target.valueAsNumber
          if (Number.isFinite(n) && clamp(n) === n) set(n)
          else if (nullable && e.target.value === "") set(null)
        }}
        onBlur={() => {
          const n = Number(draft)
          if (draft === "" && nullable) set(null)
          else if (draft !== null && draft !== "" && Number.isFinite(n)) set(clamp(n))
          setDraft(null)
        }}
      />
      {unit && <span className="text-sm text-muted-foreground">{unit}</span>}
    </div>
  )
}

function NumberControl({ id, pluginId, field, store }: { id: string; pluginId: string; field: Extract<SettingField, { type: "number" }>; store: Store }) {
  const value = useSyncExternalStore(store.subscribe, () => store.get<number | null>(field.key, field.default))
  return (
    <NumberInput
      id={id}
      settingKey={field.key}
      value={typeof value === "number" && Number.isFinite(value) ? value : field.default}
      set={(v) => store.set(field.key, v)}
      min={field.min}
      max={field.max}
      step={field.step}
      unit={field.unit}
      placeholder={field.placeholder && resolveLabel(pluginId, field.placeholder)}
      nullable={field.default === null}
    />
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
            <SelectGroup>
              {field.options.map((o) => (
                <SelectItem key={o.value} value={o.value} data-setting-option={o.value}>
                  {resolveLabel(pluginId, o.label)}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      )
    case "number":
      return <NumberControl id={id} pluginId={pluginId} field={field} store={store} />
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

/** Заголовок группы настроек раздела. */
function GroupTitle({ children }: { children: ReactNode }) {
  return <h3 className="-mb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">{children}</h3>
}

/** Поля и свой компонент плагина. */
function PluginSection({ pluginId }: { pluginId: string }) {
  const store = settingsOf(pluginId)
  useSyncExternalStore(store.subscribe, store.snapshot) // поля с visible() зависят от других значений
  const fields = useStore(settingsFields).find((f) => f.pluginId === pluginId)?.fields ?? []
  const panel = useStore(settingsPanels).find((p) => p.pluginId === pluginId)
  // Группы идут по подписи, в порядке первого поля; без группы идут первыми; свой компонент в своей группе.
  const groups = new Map<string, { fields: SettingField[]; panel: boolean }>([["", { fields: [], panel: false }]])
  const groupOf = (label: SettingField["group"]) => {
    const name = label ? resolveLabel(pluginId, label) : ""
    if (!groups.has(name)) groups.set(name, { fields: [], panel: false })
    return groups.get(name)!
  }
  for (const f of fields) if (isVisible(pluginId, f)) groupOf(f.group).fields.push(f)
  if (panel) groupOf(panel.group).panel = true
  const Panel = panel?.component
  return (
    <div className="flex flex-col gap-7" data-settings-section={pluginId}>
      <PluginBoundary pluginId={pluginId}>
        {[...groups].map(([name, g]) =>
          !g.fields.length && !g.panel ? null : (
            <section key={name} className="flex flex-col gap-5" data-settings-group={name || undefined}>
              {name && <GroupTitle>{name}</GroupTitle>}
              {g.fields.map((field) => {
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
              {g.panel && Panel && <Panel />}
            </section>
          ),
        )}
      </PluginBoundary>
    </div>
  )
}

/** «Дата и время»: часы и вид даты; у вариантов пример на сегодняшней дате в 14:30. */
function DateTimeSection() {
  const { t, i18n } = useTranslation()
  const prefs = useStore(dateTimePrefs)
  const sample = new Date()
  sample.setHours(14, 30, 0, 0)
  const example = (p: DateTimePrefs, style: "time" | "date") => formatDateTime(sample, style, i18n.language, p)
  const timeId = "setting-app-timeFormat"
  const dateId = "setting-app-dateFormat"
  return (
    <section className="flex flex-col gap-5" data-settings-group={t("settings.groupDateTime")}>
      <GroupTitle>{t("settings.groupDateTime")}</GroupTitle>
      <div className="flex items-center justify-between gap-6" data-setting-row="timeFormat">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={timeId}>{t("settings.timeFormat")}</Label>
          <p className="text-sm text-muted-foreground">{t("settings.dateTimeHint", { example: formatDateTime(sample, "datetime", i18n.language, prefs) })}</p>
        </div>
        <Select value={prefs.time} onValueChange={(v) => timeFormat.set(v as TimeFormat)}>
          <SelectTrigger id={timeId} className="w-56" data-setting="timeFormat">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {TIME_FORMATS.map((f) => (
                <SelectItem key={f} value={f} data-setting-option={f}>
                  {t(`settings.timeFormatOption.${f}`)}
                  <span className="text-muted-foreground tabular-nums">{example({ ...prefs, time: f }, "time")}</span>
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center justify-between gap-6" data-setting-row="dateFormat">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={dateId}>{t("settings.dateFormat")}</Label>
          <p className="text-sm text-muted-foreground">{t("settings.dateFormatHint")}</p>
        </div>
        <Select value={prefs.date} onValueChange={(v) => dateFormat.set(v as DateFormat)}>
          <SelectTrigger id={dateId} className="w-56" data-setting="dateFormat">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {DATE_FORMATS.map((f) => (
                <SelectItem key={f} value={f} data-setting-option={f}>
                  {t(`settings.dateFormatOption.${f}`)}
                  <span className="text-muted-foreground tabular-nums">{example({ ...prefs, date: f }, "date")}</span>
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
    </section>
  )
}

/** Настройки самого приложения в том же виде, что поля плагинов. */
function AppSection() {
  const { t } = useTranslation()
  const style = useStore(tabOpenStyle)
  const frame = useStore(windowFrame)
  const scope = useStore(pinnedTabsScope)
  const fontSize = useStore(contentFontSize)
  const sidebarSize = useStore(sidebarFontSize)
  const motionLevel = useStore(motion)
  const motionId = "setting-app-motion"
  const gpu = useStore(gpuRendering)
  const gpuId = "setting-app-gpuRendering"
  const id = "setting-app-tabOpenStyle"
  const scopeId = "setting-app-pinnedTabsScope"
  const frameId = "setting-app-systemFrame"
  const fontSizeId = "setting-app-contentFontSize"
  const sidebarSizeId = "setting-app-sidebarFontSize"
  return (
    <div className="flex flex-col gap-7" data-settings-section={SETTINGS_APP}>
      <section className="flex flex-col gap-5" data-settings-group={t("settings.groupFont")}>
        <GroupTitle>{t("settings.groupFont")}</GroupTitle>
        <div className="flex items-center justify-between gap-6" data-setting-row="contentFontSize">
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={fontSizeId}>{t("settings.contentFontSize")}</Label>
            <p className="text-sm text-muted-foreground">{t("settings.contentFontSizeHint")}</p>
          </div>
          <NumberInput
            id={fontSizeId}
            settingKey="contentFontSize"
            value={fontSize}
            set={(v) => contentFontSize.set(Math.round(v ?? FONT_SIZE.default))}
            min={FONT_SIZE.min}
            max={FONT_SIZE.max}
            unit="px"
            nullable={false}
          />
        </div>
        <div className="flex items-center justify-between gap-6" data-setting-row="sidebarFontSize">
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={sidebarSizeId}>{t("settings.sidebarFontSize")}</Label>
            <p className="text-sm text-muted-foreground">{t("settings.sidebarFontSizeHint")}</p>
          </div>
          <NumberInput
            id={sidebarSizeId}
            settingKey="sidebarFontSize"
            value={sidebarSize}
            set={(v) => sidebarFontSize.set(Math.round(v ?? SIDEBAR_FONT_SIZE.default))}
            min={SIDEBAR_FONT_SIZE.min}
            max={SIDEBAR_FONT_SIZE.max}
            unit="px"
            nullable={false}
          />
        </div>
      </section>
      <DateTimeSection />
      <section className="flex flex-col gap-5" data-settings-group={t("settings.groupTabs")}>
        <GroupTitle>{t("settings.groupTabs")}</GroupTitle>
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
              <SelectGroup>
                {TAB_OPEN_STYLES.map((s) => (
                  <SelectItem key={s} value={s} data-setting-option={s}>
                    {t(`settings.tabOpenStyleOption.${s}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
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
              <SelectGroup>
                {PINNED_TABS_SCOPES.map((s) => (
                  <SelectItem key={s} value={s} data-setting-option={s}>
                    {t(`settings.pinnedTabsScopeOption.${s}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
      </section>
      {isTauri() && (
        <section className="flex flex-col gap-5" data-settings-group={t("settings.groupWindow")}>
          <GroupTitle>{t("settings.groupWindow")}</GroupTitle>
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
        </section>
      )}
      <section className="flex flex-col gap-5" data-settings-group={t("settings.groupPerformance")}>
        <GroupTitle>{t("settings.groupPerformance")}</GroupTitle>
        <div className="flex items-center justify-between gap-6" data-setting-row="motion">
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={motionId}>{t("settings.motion")}</Label>
            <p className="text-sm text-muted-foreground">{t(`settings.motionHint.${motionLevel}`)}</p>
          </div>
          <Select value={motionLevel} onValueChange={(v) => motion.set(v as Motion)}>
            <SelectTrigger id={motionId} className="w-56" data-setting="motion">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {MOTIONS.map((m) => (
                  <SelectItem key={m} value={m} data-setting-option={m}>
                    {t(`settings.motionOption.${m}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        {isTauri() && gpu && (
          <div className="flex items-center justify-between gap-6" data-setting-row="gpuRendering">
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={gpuId}>{t("settings.gpuRendering")}</Label>
              <p className="text-sm text-muted-foreground">{t("settings.gpuRenderingHint")}</p>
              {gpu.saved !== gpu.active && (
                <p className="text-sm text-muted-foreground" data-setting-restart="gpuRendering">
                  {t("settings.restartRequired")}
                </p>
              )}
            </div>
            <Switch id={gpuId} checked={gpu.saved} onCheckedChange={setGpuRendering} data-setting="gpuRendering" />
          </div>
        )}
      </section>
    </div>
  )
}

/** Слои ядра поверх окна настроек: меню и списки (popper), диалоги, их затемнение, уведомления. */
const OVERLAY_SELECTOR =
  "[data-radix-popper-content-wrapper], [role=menu], [role=alertdialog], [data-slot=alert-dialog-overlay], [data-sonner-toaster]"

/**
 * Диалог «Настройки» (shadcn sidebar-13): слева разделы: «Приложение», «Плагины» (менеджер
 * плагинов и их описания) и включённые плагины с настройками, справа выбранный раздел.
 */
export function SettingsDialog() {
  const { t } = useTranslation()
  const { open, section, info } = useStore(settingsDialog)
  const list = useStore(plugins)
  const fields = useStore(settingsFields)
  const panels = useStore(settingsPanels)
  const spaceList = useStore(spaces)
  // Значок раздела: значок пространства плагина (первого по порядку); без пространства: общий.
  const iconOf = (pluginId: string) => spaceList.filter((s) => s.pluginId === pluginId).sort((a, b) => a.order - b.order)[0]?.icon ?? PuzzleIcon
  const sections = list
    .filter((p) => p.status === "active" && (fields.some((f) => f.pluginId === p.id) || panels.some((s) => s.pluginId === p.id)))
    .map((p) => ({ id: p.id, name: p.manifest?.name ?? p.id, icon: iconOf(p.id) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  // Плагин выключили, пока его раздел открыт, показываем раздел приложения.
  const current = sections.find((s) => s.id === section) ?? null
  const onPlugins = section === SETTINGS_PLUGINS
  // Описание плагина, которого больше нет в папке: снова список.
  const infoId = onPlugins && info && list.some((p) => p.id === info) ? info : null
  const infoName = infoId ? (list.find((p) => p.id === infoId)?.manifest?.name ?? infoId) : null
  const title = current ? current.name : onPlugins ? t("settings.plugins") : t("settings.app")
  const select = (id: string) => settingsDialog.set({ open: true, section: id })
  const showInfo = (id: string | null) => settingsDialog.set({ open: true, section: SETTINGS_PLUGINS, info: id })

  return (
    <Dialog open={open} onOpenChange={(o) => settingsDialog.set({ open: o, section, info })}>
      <DialogContent
        className="overflow-hidden p-0 md:max-h-[560px] md:max-w-[760px] lg:max-w-[860px]"
        data-testid="settings-dialog"
        onInteractOutside={(e) => {
          // Меню, подтверждения и уведомления, открытые из панели настроек, рисуются ядром вне
          // окна (портал): щелчок по ним не щелчок мимо окна, закрывать его нельзя.
          if (e.target instanceof Element && e.target.closest(OVERLAY_SELECTOR)) e.preventDefault()
        }}
      >
        <DialogTitle className="sr-only">{t("settings.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("settings.description")}</DialogDescription>
        {/* min-w-0: окно это grid, иначе широкое содержимое (код в README) распирает его за край. */}
        <SidebarProvider className="min-h-0 min-w-0 items-start" keyboardShortcut={false}>
          <Sidebar collapsible="none" className="w-52 shrink-0 self-stretch">
            <SidebarContent>
              <SidebarGroup>
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        isActive={!current && !onPlugins}
                        data-settings-nav={SETTINGS_APP}
                        onClick={() => select(SETTINGS_APP)}
                      >
                        <SlidersHorizontalIcon />
                        <span>{t("settings.app")}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={onPlugins} data-settings-nav={SETTINGS_PLUGINS} onClick={() => select(SETTINGS_PLUGINS)}>
                        <BlocksIcon />
                        <span>{t("settings.plugins")}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
              {sections.length > 0 && (
                <SidebarGroup>
                  <SidebarGroupLabel>{t("settings.pluginSettings")}</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {sections.map((s) => (
                        <SidebarMenuItem key={s.id}>
                          <SidebarMenuButton isActive={current?.id === s.id} data-settings-nav={s.id} onClick={() => select(s.id)}>
                            <s.icon />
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
                  {infoName ? (
                    <>
                      <BreadcrumbItem className="hidden md:block">
                        <BreadcrumbLink asChild>
                          <button type="button" data-settings-crumb-plugins onClick={() => showInfo(null)}>
                            {title}
                          </button>
                        </BreadcrumbLink>
                      </BreadcrumbItem>
                      <BreadcrumbSeparator className="hidden md:block" />
                      <BreadcrumbItem>
                        <BreadcrumbPage data-testid="settings-crumb">{infoName}</BreadcrumbPage>
                      </BreadcrumbItem>
                    </>
                  ) : (
                    <BreadcrumbItem>
                      <BreadcrumbPage data-testid="settings-crumb">{title}</BreadcrumbPage>
                    </BreadcrumbItem>
                  )}
                </BreadcrumbList>
              </Breadcrumb>
            </header>
            {/* Ключ: при смене раздела или открытии описания прокрутка начинается сверху. */}
            <div key={`${section}:${infoId ?? ""}`} className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 pt-0">
              {current ? (
                <PluginSection key={current.id} pluginId={current.id} />
              ) : infoId ? (
                <PluginInfo key={infoId} pluginId={infoId} onBack={() => showInfo(null)} />
              ) : onPlugins ? (
                <PluginManager onInfo={showInfo} />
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
