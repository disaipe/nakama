// Вкладка «Настройки» (макет phone-settings-v1): общая для всех разделов. Сверху подключение к
// серверу, ниже разделы со своим состоянием («Заметки»: экран синхронизации заметок, «Агенты:
// хосты»: agents/screen.tsx, макет phone-hosts-v1) и общие экраны («Устройства», «Фоновая синхронизация»). Место вкладки
// временное: пользователь решит, куда её перенести.
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import type { PluginContext, SyncAccount, SyncStatus } from "@nakama/plugin-api"
import { getVersion } from "@tauri-apps/api/app"
import { useObservable } from "../../../plugins/markdown-library/src/observable"
import type { SyncModel } from "../../../plugins/markdown-library/src/sync"
import { onlineText } from "./agents/hosts"
import type { PhoneLink } from "./agents/link"
import { Header } from "./app"
import { t, type Key } from "./i18n"
import { Sheet } from "./sheet"
import { SIDEBAR_SIZES, setSidebarSize, useSidebarSize, type SidebarSize } from "./sidebar-size"
import type { createSyncScreens } from "./sync-screen"

export type SettingsPage = "sync" | "agents" | "devices" | "background"

/** Названия размеров бокового меню. */
const SIZE_LABEL: Record<SidebarSize, Key> = { 12: "settings.sizeSmall", 14: "settings.sizeNormal", 16: "settings.sizeLarge", 18: "settings.sizeXLarge" }

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

/** Состояние раздела одной строкой: имя хранилища и синхронизация. */
function stateLine(status: SyncStatus | null | undefined, extra?: string): string {
  if (!status) return t("settings.notConnected")
  const state = status.error ? status.error : status.lastSync ? t("settings.syncedAt", { time: clock(status.lastSync) }) : status.state
  return [status.vaultName, extra, state].filter(Boolean).join(" · ")
}

export function createSettings(ctx: PluginContext, sync: SyncModel, root: string, link: PhoneLink, screens: ReturnType<typeof createSyncScreens>) {
  const { ServerCard } = screens

  function Dot({ tone }: { tone: "ok" | "warn" | "off" }) {
    const color = tone === "ok" ? "bg-success" : tone === "warn" ? "bg-warning" : "bg-muted-foreground"
    return <span className={`size-2 shrink-0 rounded-full ${color}`} />
  }

  function Item({ title, line, dot, testid, onClick }: { title: string; line?: string; dot?: ReactNode; testid: string; onClick: () => void }) {
    return (
      <button className="flex w-full items-center gap-3 border-t px-3 py-2.5 text-left first:border-t-0 active:bg-accent" data-testid={testid} onClick={onClick}>
        {dot}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{title}</span>
          {line && <span className="block truncate text-xs text-muted-foreground">{line}</span>}
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
    )
  }

  function Group({ title, children }: { title: string; children: ReactNode }) {
    return (
      <div className="flex flex-col gap-1">
        <div className="px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</div>
        <div className="flex flex-col overflow-hidden rounded-lg border">{children}</div>
      </div>
    )
  }


  /** Подключение к серверу (первое, как у синхронизации заметок и канала агентов). */
  function useAccount() {
    const [account, setAccount] = useState<SyncAccount | null | undefined>(undefined)
    const reload = useCallback(async () => {
      const list = await ctx.sync.accounts()
      setAccount(list[0] ?? null)
      await sync.load()
    }, [])
    useEffect(() => {
      ctx.sync.accounts().then(
        (list) => setAccount(list[0] ?? null),
        () => setAccount(null),
      )
    }, [])
    return { account, reload }
  }

  function SettingsHome({ onOpen }: { onOpen: (page: SettingsPage) => void }) {
    useObservable(sync)
    const { account, reload } = useAccount()
    const notes = sync.statusOf(root)
    const agents = useSyncExternalStore(link.subscribe, link.get)
    const [version, setVersion] = useState("")
    const size = useSidebarSize()
    const [sizeSheet, setSizeSheet] = useState(false)
    // «ПК в сети»: метка моложе 2 минут; время раз в 15 с, без новых событий тоже.
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
      const id = setInterval(() => setNow(Date.now()), 15_000)
      return () => clearInterval(id)
    }, [])
    useEffect(() => {
      getVersion().then(setVersion, () => setVersion(""))
    }, [])
    const tone = (s: SyncStatus | null | undefined) => (!s ? "off" : s.error || s.conflicts ? "warn" : "ok")
    // Хосты канала одной строкой: имя и «в сети» или «не в сети с …».
    const agentsExtra = agents.status && agents.hosts.length ? agents.hosts.map((h) => `${h.file.name} ${onlineText(h.file, now)}`).join(", ") : undefined
    return (
      <>
        <Header title={t("settings")} />
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4" data-testid="settings-screen">
          <div className="flex flex-col gap-1">
            <div className="px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("settings.server")}</div>
            {account === undefined ? <p className="text-sm text-muted-foreground">{t("loading")}</p> : <ServerCard account={account} onChange={reload} />}
          </div>
          {account && (
            <>
              <Group title={t("settings.sections")}>
                <Item title={t("notes")} line={stateLine(notes)} dot={<Dot tone={tone(notes)} />} testid="settings-notes" onClick={() => onOpen("sync")} />
                <Item title={t("settings.agentsLink")} line={stateLine(agents.status, agentsExtra)} dot={<Dot tone={tone(agents.status)} />} testid="settings-agents" onClick={() => onOpen("agents")} />
              </Group>
              <Group title={t("settings.general")}>
                <Item title={t("settings.devices")} line={t("settings.devicesHint")} testid="settings-devices-open" onClick={() => onOpen("devices")} />
                <Item title={t("background")} testid="settings-background-open" onClick={() => onOpen("background")} />
              </Group>
            </>
          )}
          {/* «Вид»: общие для всех разделов, видны и без подключения к серверу. */}
          <Group title={t("settings.view")}>
            <Item title={t("settings.sidebarSize")} line={t(SIZE_LABEL[size])} testid="settings-sidebar-size" onClick={() => setSizeSheet(true)} />
          </Group>
          {version && <p className="mt-auto text-xs text-muted-foreground">{t("settings.version", { version })}</p>}
        </div>
        {sizeSheet && (
          <Sheet title={t("settings.sidebarSize")} onClose={() => setSizeSheet(false)} testid="sidebar-size-sheet">
            <div role="radiogroup" aria-label={t("settings.sidebarSize")} className="flex flex-col">
              {SIDEBAR_SIZES.map((s) => (
                <button
                  key={s}
                  role="radio"
                  aria-checked={s === size}
                  className="flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-base active:bg-accent"
                  data-sidebar-size={s}
                  onClick={() => {
                    setSidebarSize(s)
                    setSizeSheet(false)
                  }}
                >
                  <span className={`grid size-5 shrink-0 place-items-center rounded-full border-2 ${s === size ? "border-primary" : "border-muted-foreground"}`}>
                    {s === size && <span className="size-2.5 rounded-full bg-primary" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{t(SIZE_LABEL[s])}</span>
                  <span className="shrink-0 text-sm text-muted-foreground">{t("settings.sizePx", { px: s })}</span>
                </button>
              ))}
            </div>
          </Sheet>
        )}
      </>
    )
  }

  /** «Устройства» без подключения не открываются: подключение читается здесь же. */
  function DevicesPage({ onBack }: { onBack: () => void }) {
    const { account, reload } = useAccount()
    if (!account) return <Header title={t("settings.devices")} onBack={onBack} />
    return <screens.DevicesScreen account={account} onBack={onBack} onRenamedSelf={reload} />
  }

  return { SettingsHome, DevicesPage }
}
