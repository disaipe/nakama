/**
 * Страница «Телефон» (docs/plans/agent-companion.md, решения 9-11): включение связи с телефоном,
 * её состояние, агенты и проекты, доступные с телефона, ответы на запросы агента и журнал команд.
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { useT, type PluginContext, type SyncAccount, type SyncDevice, type SyncVault } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { FolderPlusIcon } from "lucide-react"
import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { PasswordInput } from "@nakama/plugin-api/ui"

import { AgentIcon } from "@nakama/agent-chat/agent-icon.tsx"
import type { PhoneLink, PhoneProject } from "./companion.ts"
import type { LogEntry } from "@nakama/agent-chat/companion-model.ts"
import { type AgentsStore } from "./store.ts"

const NEW = "__new__"

const when = (ctx: PluginContext, ms: number | null | undefined) => (ms == null ? "" : ctx.app.formatDate(ms, "compact"))

function Switch({ checked, disabled, onChange, ...rest }: { checked: boolean; disabled?: boolean; onChange: (on: boolean) => void } & Record<`data-${string}`, string>) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-[1.15rem] w-8 shrink-0 items-center rounded-full border border-transparent transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-primary" : "bg-input dark:bg-input/80",
      )}
      {...rest}
    >
      <span className={cn("pointer-events-none block size-4 rounded-full bg-background ring-0 transition-transform", checked ? "translate-x-[calc(100%-2px)]" : "translate-x-0")} />
    </button>
  )
}

function Card({ title, children, aside, testid }: { title: ReactNode; children: ReactNode; aside?: ReactNode; testid?: string }) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-testid={testid}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  )
}

function Badge({ kind, children, ...rest }: { kind?: "ok" | "warn" | "err"; children: ReactNode } & Record<`data-${string}`, string>) {
  return (
    <span
      className={cn(
        "rounded-full border px-2 py-px text-xs font-normal whitespace-nowrap",
        kind === "ok" && "border-success/50 text-success",
        kind === "warn" && "border-warning/50 text-warning",
        kind === "err" && "border-destructive/50 text-destructive",
        !kind && "text-muted-foreground",
      )}
      {...rest}
    >
      {children}
    </span>
  )
}

const selectClass = "h-9 w-full min-w-0 rounded-md border bg-transparent px-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

/** Связь выключена: сервер, хранилище, пароль. */
function EnableForm({ ctx, link }: { ctx: PluginContext; link: PhoneLink }) {
  const t = useT(ctx)
  const [accounts, setAccounts] = useState<SyncAccount[] | null>(null)
  const [account, setAccount] = useState("")
  const [vaults, setVaults] = useState<SyncVault[]>([])
  const [vault, setVault] = useState(NEW)
  const [name, setName] = useState(() => t("phone.defaultVault"))
  const [pass, setPass] = useState("")
  const [pass2, setPass2] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void ctx.sync.accounts().then((list) => {
      setAccounts(list)
      setAccount((a) => a || list[0]?.id || "")
    })
  }, [ctx])
  useEffect(() => {
    if (!account) return
    let live = true
    ctx.sync
      .vaults(account)
      .then((list) => live && setVaults(list.filter((v) => v.encrypted)))
      .catch(() => live && setVaults([]))
    return () => {
      live = false
    }
  }, [ctx, account])

  if (accounts === null) return <Spinner className="size-5" />
  if (!accounts.length) return <p className="text-sm text-muted-foreground" data-phone="no-account">{t("phone.noAccount")}</p>

  const submit = async () => {
    setError(null)
    if (!pass) return setError(t("phone.passRequired"))
    if (vault === NEW && pass !== pass2) return setError(t("phone.passMismatch"))
    if (vault === NEW && !name.trim()) return setError(t("phone.nameRequired"))
    setBusy(true)
    try {
      await link.enable(vault === NEW ? { account, name: name.trim(), passphrase: pass } : { account, vault, passphrase: pass })
    } catch (e) {
      const code = (e as { code?: string }).code
      setError(code === "wrong_password" ? t("phone.wrongPassword") : e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title={t("phone.enableTitle")} testid="phone-enable">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1 text-sm">
          <span className="font-medium">{t("phone.server")}</span>
          <select className={selectClass} value={account} data-phone="account" onChange={(e) => setAccount(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {`${a.url.replace(/^https?:\/\//, "")} · ${a.deviceName}`}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-sm">
          <span className="font-medium">{t("phone.vault")}</span>
          <select className={selectClass} value={vault} data-phone="vault" onChange={(e) => setVault(e.target.value)}>
            <option value={NEW}>{t("phone.newVault")}</option>
            {vaults.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
        {vault === NEW && (
          <label className="flex min-w-0 flex-col gap-1 text-sm sm:col-span-2">
            <span className="font-medium">{t("phone.vaultName")}</span>
            <Input value={name} data-phone="name" onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        <label className="flex min-w-0 flex-col gap-1 text-sm">
          <span className="font-medium">{t("phone.pass")}</span>
          <PasswordInput component={Input} autoComplete="new-password" value={pass} data-phone="pass" onChange={(e) => setPass(e.target.value)} />
        </label>
        {vault === NEW && (
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            <span className="font-medium">{t("phone.pass2")}</span>
            <PasswordInput component={Input} autoComplete="new-password" value={pass2} data-phone="pass2" onChange={(e) => setPass2(e.target.value)} />
          </label>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("phone.enableHint")}</p>
      {error && (
        <p className="text-sm text-destructive" data-phone="error">
          {error}
        </p>
      )}
      <div>
        <Button size="sm" disabled={busy} data-phone="enable" onClick={() => void submit()}>
          {busy && <Spinner className="size-4" />}
          {t("phone.enable")}
        </Button>
      </div>
    </Card>
  )
}

function StatusCard({ ctx, link, devices }: { ctx: PluginContext; link: PhoneLink; devices: SyncDevice[] }) {
  const t = useT(ctx)
  const s = link.status
  if (!s) return null
  // Сразу после включения первого прохода ещё не было: «синхронизация…», а не «синхронизировано».
  const synced = s.state === "idle" && s.lastSync != null
  const kind = synced ? "ok" : s.state === "idle" || s.state === "syncing" ? undefined : "warn"
  const label = synced ? t("phone.synced", { time: when(ctx, s.lastSync) }) : t(`phone.state.${s.state === "idle" ? "syncing" : s.state}`)
  const last = link.log[0]
  const phone = last ? (devices.find((d) => d.id === last.device)?.name ?? last.device) : null
  const disable = async () => {
    const ok = await ctx.ui.confirm({ title: t("phone.disableTitle"), description: t("phone.disableText"), confirmLabel: t("phone.disable"), danger: true })
    if (ok) await link.disable().catch((e) => ctx.ui.toast(e instanceof Error ? e.message : String(e), { kind: "error" }))
  }
  return (
    <Card
      testid="phone-status"
      title={
        <>
          {t("phone.on")}
          <Badge kind={kind} data-phone="status" data-sync-state={s.state}>
            {label}
          </Badge>
        </>
      }
      aside={
        <Button size="sm" variant="outline" className="text-destructive" data-phone="disable" onClick={() => void disable()}>
          {t("phone.disable")}
        </Button>
      }
    >
      <p className="truncate text-sm text-muted-foreground" title={s.vaultName}>
        {t("phone.vaultLine", { vault: s.vaultName })}
      </p>
      {s.error && <p className="text-sm text-destructive">{s.error}</p>}
      <p className="text-sm text-muted-foreground" data-phone="device">
        {phone ? t("phone.lastCommand", { device: phone, time: when(ctx, last?.at) }) : t("phone.noCommands")}
      </p>
    </Card>
  )
}

/** «Все» в шапке списка: разрешить всё, в том числе то, что появится потом. */
function AllSwitch({ ctx, checked, testid, onChange }: { ctx: PluginContext; checked: boolean; testid: string; onChange: (on: boolean) => void }) {
  const t = useT(ctx)
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground" title={t("phone.allHint")}>
      {t("phone.all")}
      <Switch checked={checked} data-phone={testid} onChange={onChange} />
    </label>
  )
}

function AgentsCard({ ctx, store, link }: { ctx: PluginContext; store: AgentsStore; link: PhoneLink }) {
  const t = useT(ctx)
  const all = link.allAgents
  const on = all ? store.agents.filter((a) => a.approved).map((a) => a.id) : link.chosenAgents
  return (
    <Card title={t("phone.agentsTitle")} testid="phone-agents" aside={<AllSwitch ctx={ctx} checked={all} testid="all-agents" onChange={(v) => link.setAllAgents(v)} />}>
      {store.agents.length ? (
        <div className="flex flex-col divide-y">
          {store.agents.map((a) => (
            <div key={a.id} className="flex min-w-0 items-center gap-3 py-2 text-sm" data-phone-agent={a.id}>
              <AgentIcon source={a.source} name={a.name} className="size-5" />
              <span className="min-w-0 grow truncate">{a.name}</span>
              {!a.approved && <Badge>{t("phone.notApproved")}</Badge>}
              <Switch checked={on.includes(a.id) && a.approved} disabled={!a.approved || all} data-phone-switch={a.id} onChange={(v) => link.setAgent(a.id, v)} />
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t("phone.noAgents")}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("phone.agentsHint")}</p>
    </Card>
  )
}

function ProjectsCard({ ctx, store, link }: { ctx: PluginContext; store: AgentsStore; link: PhoneLink }) {
  const t = useT(ctx)
  const all = link.allProjects
  const on = new Set((all ? link.candidates() : link.chosenProjects).map((p) => p.path))
  const [extra, setExtra] = useState<PhoneProject[]>([])
  const list = [...link.candidates(), ...extra.filter((x) => !link.candidates().some((p) => p.path === x.path))]
  const add = async () => {
    const path = await store.pickFolder(null, t("phone.addFolderTitle"))
    if (!path) return
    const project = { path, name: path.replace(/\/+$/, "").split("/").pop() || path, folders: [path] }
    setExtra((x) => [...x.filter((p) => p.path !== path), project])
    link.setProject(project, true)
  }
  return (
    <Card
      title={t("phone.projectsTitle")}
      testid="phone-projects"
      aside={
        <div className="flex items-center gap-3">
          <Button size="sm" variant="outline" data-phone="add-folder" onClick={() => void add()}>
            <FolderPlusIcon />
            {t("phone.addFolder")}
          </Button>
          <AllSwitch ctx={ctx} checked={all} testid="all-projects" onChange={(v) => link.setAllProjects(v)} />
        </div>
      }
    >
      {list.length ? (
        <div className="flex flex-col divide-y">
          {list.map((p) => (
            <div key={p.path} className="flex min-w-0 items-center gap-3 py-2 text-sm" data-phone-project={p.path}>
              <Switch checked={on.has(p.path)} disabled={all} data-phone-switch={p.path} onChange={(v) => link.setProject(p, v)} />
              <span className="shrink-0">{p.name}</span>
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={p.path}>
                {p.path}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t("phone.noProjects")}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("phone.projectsHint")}</p>
    </Card>
  )
}

function LogCard({ ctx, store, link }: { ctx: PluginContext; store: AgentsStore; link: PhoneLink }) {
  const t = useT(ctx)
  const log = link.log
  const what = (e: LogEntry) => {
    const parts = [t(`phone.kind.${e.kind}`)]
    if (e.agent) parts.push(store.info(e.agent)?.name ?? e.agent)
    if (e.project) parts.push(e.project.replace(/\/+$/, "").split("/").pop() ?? e.project)
    else if (e.session) parts.push(store.titleOf(e.session) || t("untitled"))
    return parts.join(" · ")
  }
  return (
    <Card title={t("phone.logTitle")} testid="phone-log">
      {log.length ? (
        <table className="w-full text-sm">
          <tbody>
            {log.map((e) => (
              <tr key={e.id} className="border-t first:border-t-0" data-phone-log={e.id} data-state={e.state} data-reason={e.reason}>
                <td className="py-1.5 pr-3 align-middle text-xs whitespace-nowrap text-muted-foreground tabular-nums">{when(ctx, e.at)}</td>
                <td className="min-w-0 py-1.5 pr-3 align-middle break-words">{what(e)}</td>
                <td className="py-1.5 text-right align-middle">
                  <Badge kind={e.state === "done" || e.state === "accepted" ? "ok" : "warn"}>
                    {e.reason ? t("phone.outcome.withReason", { state: t(`phone.outcome.${e.state}`), reason: t(`phone.reason.${e.reason}`) }) : t(`phone.outcome.${e.state}`)}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-sm text-muted-foreground">{t("phone.noCommands")}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("phone.logHint")}</p>
    </Card>
  )
}

export function PhonePage({ ctx, store, link }: { ctx: PluginContext; store: AgentsStore; link: PhoneLink }) {
  const t = useT(ctx)
  useSyncExternalStore(link.subscribe, () => link.revision)
  useSyncExternalStore(store.subscribe, () => store.revision)
  const [devices, setDevices] = useState<SyncDevice[]>([])
  const account = link.status?.account
  // Устройство последней команды: имя с сервера (новый телефон: список перечитывается).
  const lastDevice = link.log[0]?.device
  const known = !lastDevice || devices.some((d) => d.id === lastDevice)
  useEffect(() => {
    void store.loadAgents()
    void link.refresh()
  }, [store, link])
  useEffect(() => {
    if (!account || known) return
    ctx.sync
      .devices(account)
      .then(setDevices)
      .catch(() => setDevices([]))
  }, [ctx, account, known])

  const state = !link.available ? "unavailable" : link.status === undefined ? "loading" : link.status ? "on" : "off"
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4" data-testid="phone-page" data-state={state}>
      <div>
        <h1 className="text-xl font-semibold">{t("phone.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("phone.subtitle")}</p>
      </div>
      {state === "unavailable" && <p className="text-sm text-muted-foreground">{t("phone.unavailable")}</p>}
      {state === "loading" && <Spinner className="size-5" />}
      {state === "off" && <EnableForm ctx={ctx} link={link} />}
      {state === "on" && (
        <>
          <StatusCard ctx={ctx} link={link} devices={devices} />
          <AgentsCard ctx={ctx} store={store} link={link} />
          <ProjectsCard ctx={ctx} store={store} link={link} />
          <Card title={t("phone.rightsTitle")} testid="phone-rights">
            <div className="flex items-center gap-3 text-sm">
              <div className="flex min-w-0 grow flex-col">
                <span>{t("phone.respond")}</span>
                <span className="text-xs text-muted-foreground">{t("phone.respondHint")}</span>
              </div>
              <Switch checked={link.respond} data-phone="respond" onChange={(v) => link.setRespond(v)} />
            </div>
          </Card>
          <LogCard ctx={ctx} store={store} link={link} />
        </>
      )}
    </div>
  )
}
