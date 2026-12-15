// Раздел «Агенты» телефона (docs/plans/agent-companion.md, этап 3; несколько хостов:
// docs/plans/agent-host.md): подключение к каналу компаньона и сессии агентов хостов. Главный экран: открытая сессия (session.tsx), список сессий:
// левая панель (panel.tsx; ☰ в начале шапки или смахивание от левого края). Канал и снимки: link.ts,
// формат: общий модуль `@nakama/agent-chat/companion-model.ts` (тот же, что пишет плагин agents на ПК).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { Brain, ChevronRight, Ellipsis, LoaderCircle, Menu, RefreshCw, Settings, Wrench } from "lucide-react"
import { useSetting, type PluginContext, type SyncAccount } from "@nakama/plugin-api"
import { PasswordInput, TooltipProvider } from "@nakama/plugin-api/ui"
import { hostOnline, type PhoneHost } from "@nakama/agent-chat/companion-model.ts"
import type { ReadMarks } from "@nakama/agent-chat/session-status.ts"
import { errText } from "../api"
import { Header } from "../app"
import { t } from "../i18n"
import { Sheet, SheetItem } from "../sheet"
import { backLayers, ghost, input, outline, primary, useBackLayer } from "../ui"
import { AgentBadge } from "./agent-badge"
import { createAgentsContext } from "./context"
import { clock, onlineText, roleText } from "./hosts"
import { hostOfKey, type PhoneLink, type RemoteVault } from "./link"
import { MenuHost } from "./menu"
import { NewSessionView } from "./new-session"
import { SessionsPanel } from "./panel"
import { SessionView } from "./session"

/** Текущее время, раз в 15 с: ПК «не в сети», когда метка устарела, даже без новых событий. */
function useNow(ms = 15_000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

/** Ширина полосы у левого края, с которой смахивание открывает панель, и путь смахивания. */
const EDGE_PX = 24
const SWIPE_PX = 60

/**
 * Раздел «Агенты» и экран «Агенты: хосты» для вкладки «Настройки» (подключение, хосты канала,
 * отключение). `onOpenSettings`: открыть этот экран из раздела, пока связь не настроена.
 */
export function createAgentsSection(base: PluginContext, link: PhoneLink, onOpenSettings: () => void) {
  // Общие компоненты чата: свои настройки, строки пакета и меню листом.
  const ctx = createAgentsContext(base)

  function Connect() {
    const [account, setAccount] = useState<SyncAccount | null | undefined>(undefined)
    const [vaults, setVaults] = useState<RemoteVault[] | null>(null)
    const [vault, setVault] = useState("")
    const [pass, setPass] = useState("")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
      let live = true
      void (async () => {
        try {
          const a = await link.account()
          if (!live) return
          setAccount(a)
          if (!a) return
          const list = await link.vaults(a.id)
          if (!live) return
          setVaults(list)
          setVault((v) => v || list[0]?.id || "")
        } catch (e) {
          if (live) setError(errText(e))
        }
      })()
      return () => {
        live = false
      }
    }, [])

    const submit = async () => {
      if (!account || !vault || !pass) return
      setBusy(true)
      setError(null)
      try {
        await link.enable(account.id, vault, pass)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy(false)
      }
    }

    return (
      <>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4" data-testid="agents-connect">
          <p className="text-sm text-muted-foreground">{t("agents.connectIntro")}</p>
          {account === undefined && !error && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
          {account === null && (
            <p className="text-sm" data-testid="agents-no-account">
              {t("agents.noAccount")}
            </p>
          )}
          {account && (
            <>
              <div className="flex flex-col gap-1">
                <div className="text-xs text-muted-foreground">{t("agents.server")}</div>
                <div className="truncate rounded-md border px-3 py-2 text-sm" data-testid="agents-server">
                  {account.url} <span className="text-muted-foreground">{t("agents.fromSync")}</span>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <div className="text-xs text-muted-foreground">{t("agents.vault")}</div>
                {vaults === null && !error && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
                {vaults?.length === 0 && (
                  <p className="text-sm" data-testid="agents-no-vaults">
                    {t("agents.noVaults")}
                  </p>
                )}
                <div className="flex flex-col gap-1" role="radiogroup">
                  {vaults?.map((v) => (
                    <button
                      key={v.id}
                      role="radio"
                      aria-checked={v.id === vault}
                      className={`rounded-md border px-3 py-2 text-left text-sm ${v.id === vault ? "border-foreground font-medium" : ""}`}
                      data-vault={v.name}
                      onClick={() => setVault(v.id)}
                    >
                      {v.name}
                    </button>
                  ))}
                </div>
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">{t("agents.password")}</span>
                <PasswordInput className={input} value={pass} onChange={(e) => setPass(e.target.value)} data-testid="agents-password" autoComplete="off" />
              </label>
              <button className={`${primary} self-start`} disabled={busy || !vault || !pass} onClick={() => void submit()} data-testid="agents-connect-btn">
                {busy && <LoaderCircle className="size-4 animate-spin" />}
                {t("connect")}
              </button>
              <p className="text-xs text-muted-foreground">{t("agents.encryptedOnly")}</p>
            </>
          )}
          {error && (
            <p className="text-sm text-destructive" data-testid="agents-error">
              {error}
            </p>
          )}
        </div>
      </>
    )
  }

  /**
   * Левая панель поверх экрана (как боковое меню ПК): касание затемнения закрывает. Системная
   * «Назад» при открытой панели закрывает приложение (панель: корень раздела), поэтому своего
   * слоя «Назад» у панели нет.
   */
  function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
    return (
      <div className="fixed inset-0 z-30 flex justify-start" data-testid="agents-drawer">
        <button className="absolute inset-0 bg-overlay/40" aria-label={t("cancel")} data-testid="agents-drawer-backdrop" onClick={onClose} />
        <div className="safe-bottom-overlay relative h-full w-[86%] max-w-sm border-r shadow-xl">{children}</div>
      </div>
    )
  }

  function Main() {
    const state = useSyncExternalStore(link.subscribe, link.get)
    const now = useNow()
    const tick = useNow(1000)
    const [menu, setMenu] = useState(false)
    const [panel, setPanel] = useState(() => !link.get().openKey)
    /** Форма новой задачи на месте ленты (`host`, `project`: из «＋» у хоста или группы панели). */
    const [creating, setCreating] = useState<{ host?: string; project?: string } | null>(null)
    const swipe = useRef<{ x: number; y: number } | null>(null)
    const { index, open, openKey } = state
    const entry = openKey ? index?.sessions.find((s) => s.key === openKey) : undefined
    // Хост открытой сессии: от него «в сети» (отправка, ответы) и строка под названием в шапке.
    const host = hostOfKey(state, openKey)
    const online = !!host && hostOnline(host.file, now)
    const agent = entry ? host?.file.agents.find((a) => a.id === entry.agent) : undefined
    const agentName = entry ? agent?.name || entry.agent : null
    // Вид ленты для всех сессий (настройки телефона, те же ключи, что у ленты ПК).
    const [tools, setTools] = useSetting(ctx, "showTools", true)
    const [reasoning, setReasoning] = useSetting(ctx, "showReasoning", false)
    const waiting = index?.sessions.some((s) => s.waiting > 0 && s.key !== openKey) ?? false
    const isCreating = !!creating
    const created = useCallback((session: string) => {
      link.openSession(session)
      setCreating(null)
    }, [])

    // Живой канал слушается, пока раздел на экране.
    useEffect(() => link.activate(), [])

    // «Назад» (и свайп от края) при закрытой панели: закрывает форму новой сессии, иначе открывает
    // панель сессий. При открытой панели слоя нет: «Назад» закрывает приложение.
    useEffect(() => (panel ? undefined : backLayers.push(() => (isCreating ? setCreating(null) : setPanel(true)))), [panel, isCreating])

    // Открытая сессия прочитана до последнего изменения (точка «новый ответ» в панели).
    useEffect(() => {
      if (!entry) return
      const marks = ctx.state.get<ReadMarks>("readMarks", {})
      if (marks[entry.key] !== entry.updated) ctx.state.set("readMarks", { ...marks, [entry.key]: entry.updated })
    }, [entry])

    return (
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid="agents-main"
        onTouchStart={(e) => {
          const p = e.touches[0]
          swipe.current = p && p.clientX < EDGE_PX ? { x: p.clientX, y: p.clientY } : null
        }}
        onTouchMove={(e) => {
          const s = swipe.current
          const p = e.touches[0]
          if (!s || !p) return
          if (p.clientX - s.x > SWIPE_PX && Math.abs(p.clientY - s.y) < SWIPE_PX) {
            swipe.current = null
            setPanel(true)
          }
        }}
      >
        <Header
          title={creating ? t("agents.newSession") : entry?.title || (openKey ? t("agents.untitled") : t("agents.title"))}
          subtitle={
            !creating && host && entry ? (
              <span className="inline-flex max-w-full items-center gap-1.5" data-testid="agents-header-host" data-host={host.id} data-online={online}>
                <span className={`size-1.5 shrink-0 rounded-full ${online ? "bg-success" : "bg-muted-foreground"}`} />
                <span className="truncate">{host.file.name} ·{" "}</span>
                {/* Логотип агента каталога или Hermes; у своей команды только имя, как раньше. */}
                {agent?.source && <AgentBadge agent={agent} id={entry.agent} className="size-3.5" />}
                <span className="truncate">{agentName}</span>
              </span>
            ) : undefined
          }
        >
          {/* Панель сессий слева, как боковое меню ПК: кнопка в начале шапки. */}
          <button className={`${ghost} relative order-first`} onClick={() => setPanel(true)} aria-label={t("agents.openSessions")} data-testid="agents-panel-open" data-waiting={waiting || undefined}>
            <Menu className="size-5" />
            {waiting && <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-warning" />}
          </button>
          {state.status?.state === "syncing" && <RefreshCw className="size-4 animate-spin text-muted-foreground" />}
          <button className={ghost} onClick={() => setMenu(true)} aria-label={t("more")} data-testid="agents-menu">
            <Ellipsis className="size-5" />
          </button>
        </Header>
        {state.error && <div className="px-4 py-1 text-sm text-destructive">{state.error}</div>}
        {creating ? (
          <NewSessionView ctx={ctx} link={link} state={state} now={now} host={creating.host} project={creating.project} onCreated={created} />
        ) : open ? (
          <SessionView key={open.key} ctx={ctx} link={link} state={state} host={host?.file ?? null} online={online} now={tick} />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground" data-testid="agents-pick">
              {t("agents.pickSession")}
            </p>
            <button className={primary} onClick={() => setPanel(true)}>
              <Menu className="size-4" />
              {t("agents.openSessions")}
            </button>
          </div>
        )}
        {panel && (
          <Drawer onClose={() => setPanel(false)}>
            <SessionsPanel
              ctx={ctx}
              link={link}
              state={state}
              now={now}
              onClose={() => setPanel(false)}
              onNew={(target) => {
                setCreating(target ?? {})
                setPanel(false)
              }}
              onOpen={() => setCreating(null)}
            />
          </Drawer>
        )}
        {menu && (
          <Sheet onClose={() => setMenu(false)} testid="agents-menu-sheet">
            <SheetItem
              icon={<RefreshCw className="size-5" />}
              label={t("syncNow")}
              testid="sync"
              onClick={() => {
                setMenu(false)
                void link.syncNow().catch((e: unknown) => ctx.ui.toast(errText(e), { kind: "error" }))
              }}
            />
            <SheetItem icon={<Wrench className="size-5" />} label={t("agents.view.tools")} testid="view-tools" checked={tools} onClick={() => setTools(!tools)} />
            <SheetItem icon={<Brain className="size-5" />} label={t("agents.view.reasoning")} testid="view-reasoning" checked={reasoning} onClick={() => setReasoning(!reasoning)} />
            <SheetItem
              icon={<Settings className="size-5" />}
              label={t("settings.agentsLink")}
              testid="link-settings"
              onClick={() => {
                setMenu(false)
                onOpenSettings()
              }}
            />
          </Sheet>
        )}
        <MenuHost />
      </div>
    )
  }

  /** Строка таблицы: подпись слева, значение справа. */
  const infoRow = (label: string, value: ReactNode, testid?: string) => (
    <div className="flex justify-between gap-3 border-t px-3 py-2 first:border-t-0" data-testid={testid}>
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right">{value}</span>
    </div>
  )

  /** Строка хоста в списке: роль, агенты, живой канал или «не в сети с …». */
  function hostLine(h: PhoneHost, now: number, live: readonly string[]): string {
    if (!hostOnline(h.file, now)) return onlineText(h.file, now)
    const parts = [roleText(h.file), h.file.agents.map((a) => a.name).join(", ") || t("agents.none")]
    if (live.includes(h.id)) parts.push(t("agents.liveNow"))
    return parts.join(" · ")
  }

  /** Подробности хоста: роль, состояние, агенты, проекты, живой канал, последняя отметка. */
  function HostDetails({ host, onBack }: { host: PhoneHost; onBack: () => void }) {
    const { liveDevices } = useSyncExternalStore(link.subscribe, link.get)
    const now = useNow()
    useBackLayer(onBack)
    const f = host.file
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4" data-testid="agents-host-details" data-host={host.id}>
        <div className="flex flex-col rounded-lg border text-sm">
          {infoRow(t("agents.host"), f.name)}
          {infoRow(t("agents.role"), roleText(f))}
          {infoRow(
            t("agents.state"),
            <span className="inline-flex items-center gap-1.5">
              <span className={`size-2 rounded-full ${hostOnline(f, now) ? "bg-success" : "bg-muted-foreground"}`} />
              {onlineText(f, now)}
            </span>,
          )}
          {infoRow(
            t("agents.agentsList"),
            f.agents.length ? (
              <span className="inline-flex flex-wrap justify-end gap-x-2 gap-y-1">
                {f.agents.map((a) => (
                  <span key={a.id} className="inline-flex items-center gap-1" data-host-agent={a.id}>
                    <AgentBadge agent={a} id={a.id} />
                    {a.name}
                  </span>
                ))}
              </span>
            ) : (
              t("agents.none")
            ),
            "agents-host-agents",
          )}
          {infoRow(t("agents.projectsList"), f.projects.map((p) => p.name).join(", ") || t("agents.none"), "agents-host-projects")}
          {infoRow(t("agents.live"), liveDevices.includes(host.id) ? t("agents.liveConnected") : t("agents.liveIdle"))}
          {infoRow(t("agents.seen"), clock(f.seen))}
        </div>
        {f.respond === false && <p className="text-xs text-muted-foreground">{t("agents.answerOnPc")}</p>}
      </div>
    )
  }

  /** Связь настроена: хранилище, хосты в нём со статусом, синхронизация, «Отключить». */
  function LinkInfo({ onHost }: { onHost: (id: string) => void }) {
    const state = useSyncExternalStore(link.subscribe, link.get)
    const now = useNow()
    const [live, setLive] = useState<boolean | null>(null)
    useEffect(() => {
      link.liveSupported().then(setLive, () => setLive(false))
    }, [])
    const { status, hosts } = state
    if (!status) return null
    const disconnect = async () => {
      const ok = await ctx.ui.confirm({ title: t("agents.disconnectTitle"), description: t("agents.disconnectBody"), confirmLabel: t("agents.disconnect"), danger: true })
      if (!ok) return
      try {
        await link.disable()
      } catch (e) {
        ctx.ui.toast(errText(e), { kind: "error" })
      }
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4" data-testid="agents-link">
        <div className="flex flex-col rounded-lg border text-sm">
          {infoRow(t("agents.vault"), t("agents.encrypted", { name: status.vaultName }), "agents-link-vault")}
          {infoRow(t("agents.live"), live === null ? "…" : live ? t("agents.liveYes") : t("agents.liveNo"), "agents-link-live")}
          {infoRow(t("agents.lastSync"), status.lastSync ? new Date(status.lastSync).toLocaleTimeString() : t("agents.never"), "agents-link-sync")}
        </div>
        <div className="flex flex-col gap-1">
          <div className="px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("agents.hostsTitle")}</div>
          <div className="flex flex-col overflow-hidden rounded-lg border text-sm" data-testid="agents-link-hosts">
            {hosts.length === 0 && <p className="px-3 py-2.5 text-muted-foreground">{t("agents.noHosts")}</p>}
            {hosts.map((h) => {
              const on = hostOnline(h.file, now)
              return (
                <button
                  key={h.id}
                  className="flex w-full items-center gap-3 border-t px-3 py-2.5 text-left first:border-t-0 active:bg-accent"
                  data-testid="agents-link-host"
                  data-host={h.id}
                  data-online={on}
                  onClick={() => onHost(h.id)}
                >
                  <span className={`size-2 shrink-0 rounded-full ${on ? "bg-success" : "bg-muted-foreground"}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{h.file.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{hostLine(h, now, state.liveDevices)}</span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              )
            })}
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t("agents.hostsHint")}</p>
        {status.error && <p className="text-sm text-destructive">{status.error}</p>}
        <button className={outline} data-testid="agents-link-sync-now" onClick={() => void link.syncNow().catch((e: unknown) => ctx.ui.toast(errText(e), { kind: "error" }))}>
          {t("syncNow")}
        </button>
        <p className="text-xs text-muted-foreground">{t("agents.whatHint")}</p>
        <button className={`${ghost} mt-auto text-destructive`} data-testid="disconnect" onClick={() => void disconnect()}>
          {t("agents.disconnectLink")}
        </button>
      </div>
    )
  }

  /** Экран настроек «Агенты: хосты»: подключение или хранилище с хостами; касание хоста: подробности. */
  function LinkScreen({ onBack }: { onBack: () => void }) {
    const { status, hosts } = useSyncExternalStore(link.subscribe, link.get)
    const [hostId, setHostId] = useState<string | null>(null)
    const closeHost = useCallback(() => setHostId(null), [])
    const host = status && hostId ? (hosts.find((h) => h.id === hostId) ?? null) : null
    if (host) {
      return (
        <>
          <Header title={host.file.name} onBack={closeHost} />
          <HostDetails host={host} onBack={closeHost} />
        </>
      )
    }
    return (
      <>
        <Header title={t("settings.agentsLink")} onBack={onBack} />
        {status === undefined ? null : status ? <LinkInfo onHost={setHostId} /> : <Connect />}
      </>
    )
  }

  function AgentsSection() {
    const { status } = useSyncExternalStore(link.subscribe, link.get)
    if (status === undefined) return <Header title={t("agents.title")} />
    if (status) {
      return (
        <TooltipProvider>
          <Main />
        </TooltipProvider>
      )
    }
    return (
      <>
        <Header title={t("agents.title")} />
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="agents-not-configured">
          <p className="text-sm text-muted-foreground">{t("agents.notConfigured")}</p>
          <button className={primary} data-testid="agents-setup" onClick={onOpenSettings}>
            <Settings className="size-4" />
            {t("agents.setup")}
          </button>
        </div>
      </>
    )
  }

  return { AgentsSection, LinkScreen }
}
