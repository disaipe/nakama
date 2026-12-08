/**
 * Страница «Агенты» (`createAgentsPage` в chat-page.tsx): агенты каталога ядра (установка, обновление, удаление по кнопке; диалоги
 * рисует ядро) и свои команды. Все агенты работают одновременно; здесь выбирается агент по умолчанию
 * для новых сессий и файл окружения каждого.
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react"
import { useT, type AgentCatalogEntry, type AgentInfo, type HermesConnection, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { ArrowUpCircleIcon, ChevronDownIcon, ExternalLinkIcon, LogInIcon, PlusIcon, RefreshCwIcon, ShieldCheckIcon, TrashIcon, TriangleAlertIcon, UserIcon } from "lucide-react"

import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { Progress } from "@nakama/agent-chat/ui/progress.tsx"
import { ConnectionsPanel, type ConnectionsHost, type ConnectionState } from "@nakama/agent-chat/hermes/connections-panel.tsx"
import { profileTitle } from "@nakama/agent-chat/hermes/profiles-model.ts"
import { AgentIcon } from "./agent-icon.tsx"
import { LoginButtons } from "./chat-view.tsx"
import { connectionOf, hermesAgent } from "./hermes-driver.ts"
import { splitArgs, type AgentsStore } from "./store.ts"

const useStore = (store: AgentsStore) => useSyncExternalStore(store.subscribe, () => store.revision)

type T = ReturnType<typeof useT>

/** Агенты каталога и программы с переводом описания и подсказки установки. */
const KNOWN = ["pi", "claude", "goose", "vtcode"]
/** Агенты каталога с известным ограничением: предупреждение на карточке (`agents.caveat.<id>`). */
const CAVEATS = ["vtcode"]
const KNOWN_PROGRAMS = ["node", "pi", "npm"]

/** Дата и время по-местному: «3 дек., 14:20». */
const when = (ctx: PluginContext, ms: number | string | null | undefined) => {
  if (ms == null) return ""
  const d = new Date(ms)
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString(ctx.i18n.language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

function Badge({ kind, children }: { kind?: "ok" | "warn" | "err"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "rounded-full border px-2 py-px text-xs font-normal whitespace-nowrap",
        kind === "ok" && "border-success/50 text-success",
        kind === "warn" && "border-warning/50 text-warning",
        kind === "err" && "border-destructive/50 text-destructive",
        !kind && "text-muted-foreground",
      )}
    >
      {children}
    </span>
  )
}

function Plate({ kind, icon, children }: { kind: "warn" | "err"; icon: ReactNode; children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex gap-2 rounded-lg border px-3 py-2 text-sm",
        kind === "warn" ? "border-warning/50 bg-warning/10" : "border-destructive/40 text-destructive",
      )}
    >
      <span className={cn("mt-0.5 shrink-0 [&_svg]:size-4", kind === "warn" && "text-warning")}>{icon}</span>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </div>
  )
}

/** Сведения строками «название: значение». */
function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-muted px-1 py-0.5 text-xs break-all">{children}</code>

/** Как показать запуск: аргументы с пробелами в кавычках. */
const commandLine = (a: AgentInfo) => [a.program ?? a.command, ...a.args].map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(" ")

/** Поле файла окружения: сохраняется по Enter и при уходе из поля. */
function EnvField({ t, value, onSave, testId }: { t: T; value: string; onSave: (v: string) => void; testId: string }) {
  // Новое сохранённое значение приходит новым `key`: поле начинается с него.
  const [text, setText] = useState(value)
  const save = () => text.trim() !== value && onSave(text.trim())
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{t("agents.envFile")}</span>
      <Input
        value={text}
        placeholder="~/.config/…/env"
        data-testid={testId}
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === "Enter" && save()}
      />
      <span className="text-xs text-muted-foreground">{t("agents.envFileHint")}</span>
    </label>
  )
}

/** Состояние агента для строки «Состояние». */
function stateText(t: T, store: AgentsStore, agent: string): string {
  const c = store.conn(agent)
  if (c.needsLogin) return t("agents.state.login")
  if (c.connecting || c.status?.state === "starting") return t("agents.state.starting")
  if (c.connected) return t("agents.state.running", { count: c.sessions.length })
  if (c.connectError || c.status?.state === "failed") return t("agents.state.failed")
  return t("agents.state.stopped")
}

/** Мегабайты по языку интерфейса: «1,2 МБ». */
const megabytes = (ctx: PluginContext, n: number) =>
  (n / (1 << 20)).toLocaleString(ctx.i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/** Ход установки: этап, числа и полоса. Загрузка с процентом; у зависимостей npm общего объёма нет, полоса без процента. */
function InstallProgress({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  const p = store.installProgress
  if (!p) return null
  const percent = p.stage === "download" && p.total ? Math.floor(((p.done ?? 0) / p.total) * 100) : null
  const seconds = Math.floor(p.elapsedMs / 1000)
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  const text =
    p.stage === "download"
      ? p.total
        ? t("agents.progress.download", { done: megabytes(ctx, p.done ?? 0), total: megabytes(ctx, p.total) })
        : t("agents.progress.downloadPlain", { done: megabytes(ctx, p.done ?? 0) })
      : p.stage === "deps"
        ? t("agents.progress.deps", { done: megabytes(ctx, p.done ?? 0), elapsed })
        : t(`agents.progress.${p.stage}`)
  return (
    <div className="flex flex-col gap-1.5" data-testid="agent-progress" data-stage={p.stage} data-percent={percent ?? undefined}>
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="min-w-0 truncate text-muted-foreground">{text}</span>
        {percent !== null && <span className="shrink-0 font-medium tabular-nums">{percent}%</span>}
      </div>
      <Progress value={percent} aria-label={text} />
    </div>
  )
}

function CatalogCard({ ctx, store, entry }: { ctx: PluginContext; store: AgentsStore; entry: AgentCatalogEntry }) {
  const t = useT(ctx)
  const agent = store.agents.find((a) => a.id === entry.agentId) ?? null
  const active = !!agent && store.active?.id === agent.id
  const conn = agent ? store.conn(agent.id) : null
  const installing = store.installing === entry.id
  const busy = !!conn?.status?.busy
  const missing = entry.requirements.filter((r) => !r.ok)
  const latest = entry.latest
  const [envFile, setEnvFile] = useState("")
  const state = installing
    ? "installing"
    : !entry.installed
      ? missing.length
        ? "missing"
        : "none"
      : conn?.needsLogin
        ? "login"
        : entry.update
          ? "update"
          : "ready"
  const badge = {
    none: <Badge>{t("agents.badge.none")}</Badge>,
    missing: <Badge kind="err">{t("agents.badge.missing")}</Badge>,
    installing: <Badge>{t(entry.installed ? "agents.badge.updating" : "agents.badge.installing")}</Badge>,
    login: <Badge kind="warn">{t("agents.badge.login")}</Badge>,
    update: <Badge kind="warn">{t("agents.badge.update")}</Badge>,
    ready: <Badge kind="ok">{t("agents.badge.ready")}</Badge>,
  }[state]
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-testid="agent-card" data-agent={entry.id} data-state={state}>
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-muted">
          <AgentIcon source={entry.id} name={entry.name} className={entry.id === "pi" ? "size-9" : "size-6"} />
        </div>
        <div className="flex min-w-0 grow flex-col gap-0.5">
          <div className="flex flex-wrap items-baseline gap-2 font-semibold">
            {entry.name}
            {entry.installed && (
              <span className="text-xs font-normal text-muted-foreground">
                {entry.installed.version} · {when(ctx, entry.installed.installedAt)}
              </span>
            )}
            {badge}
            {active && <Badge kind="ok">{t("agents.inChat")}</Badge>}
          </div>
          <p className="text-sm text-muted-foreground">
            {KNOWN.includes(entry.id) ? t(`agents.catalog.${entry.id}`) : entry.description}{" "}
            <a className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline" href={entry.url} target="_blank" rel="noreferrer">
              {entry.repository}
              <ExternalLinkIcon className="size-3" />
            </a>
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {installing && !store.installProgress && <Spinner className="size-4 self-center" />}
          {!entry.installed && latest && !installing && (
            <Button size="sm" disabled={installing || !!missing.length || !!store.installing} data-testid="agent-install" onClick={() => void store.install(entry.id, envFile)}>
              {t("agents.install")}
            </Button>
          )}
          {entry.installed && entry.update && latest && !installing && (
            <Button size="sm" disabled={installing || busy || !!missing.length || !!store.installing} data-testid="agent-update" onClick={() => void store.install(entry.id)}>
              <ArrowUpCircleIcon />
              {t("agents.updateTo", { version: latest.version })}
            </Button>
          )}
        </div>
      </div>

      {installing && <InstallProgress ctx={ctx} store={store} />}

      {CAVEATS.includes(entry.id) && (
        <Plate kind="warn" icon={<TriangleAlertIcon />}>
          <p data-testid="agent-caveat">{t(`agents.caveat.${entry.id}`)}</p>
        </Plate>
      )}

      {!entry.installed && !latest && (
        <Plate kind="err" icon={<TriangleAlertIcon />}>
          <p>{t("agents.noRelease", { reason: entry.error ?? "" })}</p>
        </Plate>
      )}
      {missing.length > 0 && (
        <Plate kind="err" icon={<TriangleAlertIcon />}>
          {missing.map((r) => (
            <p key={r.name} data-requirement={r.name}>
              {r.found
                ? t("agents.oldProgram", { name: r.name, version: r.version ?? "?", need: r.need ?? "" })
                : KNOWN_PROGRAMS.includes(r.name)
                  ? t(`agents.noProgram.${r.name}`, { need: r.need ?? "" })
                  : t("agents.noProgram.other", { name: r.name })}
            </p>
          ))}
          <div>
            <Button size="sm" variant="outline" onClick={() => void store.loadCatalog()}>
              {t("agents.checkAgain")}
            </Button>
          </div>
        </Plate>
      )}
      {entry.installed && entry.update && latest && (
        <Plate kind="warn" icon={<ArrowUpCircleIcon />}>
          <p>
            {busy
              ? t("agents.updateBusy")
              : latest.upstreamCommit
                ? t("agents.updateAvailable", {
                    version: latest.version,
                    date: when(ctx, latest.publishedAt),
                    upstream: latest.upstreamCommit.slice(0, 7),
                  })
                : t("agents.updateAvailablePlain", { version: latest.version })}
          </p>
        </Plate>
      )}
      {agent && conn?.needsLogin && (
        <Plate kind="warn" icon={<LogInIcon />}>
          <p>
            <b className="font-medium">{t("login.needed")}</b> {t("login.hint")}
          </p>
          <div className="flex flex-wrap gap-2">
            <LoginButtons ctx={ctx} store={store} agent={agent.id} />
            <Button size="sm" variant="outline" onClick={() => void store.reconnect(agent.id)}>
              {t("login.restart")}
            </Button>
          </div>
        </Plate>
      )}
      {entry.error && latest && <p className="text-xs text-muted-foreground">{t("agents.offline", { date: when(ctx, entry.checkedAt) })}</p>}

      {entry.installed && agent && (
        <Facts
          rows={[
            [
              t("agents.version"),
              <>
                {entry.installed.tag === entry.installed.version ? entry.installed.version : `${entry.installed.version}, ${entry.installed.tag}`}
                {latest?.testedWith && !entry.update ? `, ${t("agents.testedWith", { version: latest.testedWith })}` : ""}
              </>,
            ],
            [t("agents.folder"), <Code>{entry.dir}</Code>],
            [t("agents.run"), <Code>{commandLine(agent)}</Code>],
            [t("agents.stateLabel"), stateText(t, store, agent.id)],
          ]}
        />
      )}

      {agent ? (
        <EnvField key={agent.envFile} t={t} value={agent.envFile} testId="agent-env" onSave={(v) => void store.setEnvFile(agent.id, v)} />
      ) : (
        !installing && latest && <EnvField key={envFile} t={t} value={envFile} testId="agent-env" onSave={setEnvFile} />
      )}

      {entry.installed && agent && (
        <div className="flex flex-wrap gap-2">
          {!active && (
            <Button size="sm" data-testid="agent-use" onClick={() => store.use(agent.id)}>
              {t("agents.use")}
            </Button>
          )}
          <Button size="sm" variant="outline" data-testid="agent-restart" disabled={conn?.connecting} onClick={() => void store.reconnect(agent.id)}>
            {t("agents.restart")}
          </Button>
          <Button size="sm" variant="outline" data-testid="agent-refresh" disabled={store.catalogLoading} onClick={() => void store.loadCatalog(true)}>
            <RefreshCwIcon className={cn(store.catalogLoading && "animate-spin")} />
            {t("agents.checkUpdates")}
          </Button>
          <Button size="sm" variant="outline" className="text-destructive" data-testid="agent-uninstall" disabled={busy || !!store.installing} onClick={() => void store.uninstall(entry.id)}>
            <TrashIcon />
            {t("agents.uninstall")}
          </Button>
        </div>
      )}
    </div>
  )
}

/** Состояние соединения агента подключения Hermes для точки панели подключений. */
function hermesState(store: AgentsStore, connection: string): ConnectionState {
  const agent = hermesAgent(connection)
  if (!store.info(agent)) return { state: "idle" }
  const c = store.conn(agent)
  const version = c.status?.agentInfo?.version ?? null
  if (c.connectError) return { state: "failed", reason: c.connectError, version }
  const s = c.status?.state
  if (c.reconnecting) return { state: "reconnecting", reason: c.reconnecting.reason, version }
  if (c.connecting || s === "starting") return { state: "connecting", version }
  if (!s) return { state: "idle" }
  return { state: s === "connected" ? "connected" : s === "failed" ? "failed" : "closed", reason: c.status?.reason, version }
}

/** Кнопка профиля подключения: меню профилей Hermes (`profiles.list`). */
function ProfileButton({ ctx, store, agent }: { ctx: PluginContext; store: AgentsStore; agent: string }) {
  const t = useT(ctx)
  const list = store.hermes.profilesOf(agent)
  const chosen = store.hermes.profileOf(agent)
  const title = profileTitle(list, chosen, t)
  const error = store.hermes.profilesError(agent)
  const menu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const items: MenuItem[] = list.map((p) => ({
      label: profileTitle(list, p.name, t),
      checked: p.name === chosen,
      onSelect: () => void store.setHermesProfile(agent, p.name),
    }))
    if (!items.length) items.push({ label: error ?? t("hermes.noProfiles"), disabled: true, onSelect: () => {} })
    ctx.ui.contextMenu({ clientX: r.left, clientY: r.bottom, currentTarget: e.currentTarget }, items)
  }
  return (
    <Tip content={t("hermes.profileTip")}>
      <Button type="button" variant="outline" size="sm" className="h-7 max-w-40 gap-1 px-2 font-normal" data-hermes-profile={agent} onClick={menu}>
        <UserIcon className="opacity-60" />
        <span className="truncate">{title}</span>
        <ChevronDownIcon className="opacity-60" />
      </Button>
    </Tip>
  )
}

/**
 * Карточка Hermes: программа этого компьютера (поиск, разрешение запуска), подключения (этот
 * компьютер, SSH-хосты, адреса dashboard; каждое отдельный агент) и профиль каждого подключения.
 */
function HermesCard({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  const h = store.hermes
  const program = h.program
  const local = hermesAgent("local")
  const ready = !!store.info(local)
  const state = !program ? "loading" : !program.path ? "missing" : !program.approved ? "approve" : "ready"
  const host = useMemo(
    (): ConnectionsHost => ({
        subscribe: store.subscribe,
        revision: () => store.revision,
        connections: () => store.hermes.connections,
        error: () => store.hermes.connectionsError,
        reload: () => store.loadAgents(),
        connect: (id) => store.connectHermes(id),
        state: (id) => hermesState(store, id),
        saved: (id) => void store.allowHermes(id),
        removed: () => {},
        get hint() {
          return ctx.i18n.t("hermes.connHint")
        },
        extra: (c: HermesConnection) => <ConnectionExtra ctx={ctx} store={store} connection={c} />,
    }),
    [ctx, store],
  )
  const badge = {
    loading: null,
    missing: <Badge kind="err">{t("hermes.badge.missing")}</Badge>,
    approve: <Badge kind="warn">{t("hermes.badge.approve")}</Badge>,
    ready: <Badge kind="ok">{t("agents.badge.ready")}</Badge>,
  }[state]
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-testid="agent-card" data-agent="hermes" data-state={state}>
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-muted">
          <AgentIcon source="hermes" name="Hermes" className="size-9" />
        </div>
        <div className="flex min-w-0 grow flex-col gap-0.5">
          <div className="flex flex-wrap items-baseline gap-2 font-semibold">
            Hermes
            {store.conn(local).status?.agentInfo?.version && <span className="text-xs font-normal text-muted-foreground">{store.conn(local).status?.agentInfo?.version}</span>}
            {badge}
          </div>
          <p className="text-sm text-muted-foreground">
            {t("hermes.description")}{" "}
            <a className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline" href="https://github.com/NousResearch/hermes-agent" target="_blank" rel="noreferrer">
              NousResearch/hermes-agent
              <ExternalLinkIcon className="size-3" />
            </a>
          </p>
        </div>
      </div>

      {state === "missing" && (
        <Plate kind="err" icon={<TriangleAlertIcon />}>
          <p>{t("hermes.notFound")}</p>
          <div>
            <Button size="sm" variant="outline" onClick={() => void store.loadAgents()}>
              {t("agents.checkAgain")}
            </Button>
          </div>
        </Plate>
      )}
      {state === "approve" && (
        <Plate kind="warn" icon={<ShieldCheckIcon />}>
          <p>{t("hermes.approveHint")}</p>
          <div>
            <Button size="sm" data-testid="hermes-allow" onClick={() => void store.allowHermes("local")}>
              {t("hermes.allow")}
            </Button>
          </div>
        </Plate>
      )}

      {program?.path && (
        <Facts
          rows={[
            [t("hermes.programPath"), <Code>{program.path}</Code>],
            ...(ready ? ([[t("agents.stateLabel"), stateText(t, store, local)]] as [string, ReactNode][]) : []),
          ]}
        />
      )}
      {program && <ProgramField key={program.program} t={t} value={program.program} onSave={(v) => void store.setHermesProgram(v)} />}

      <ConnectionsPanel ctx={ctx} host={host} />
    </div>
  )
}

/** Программа Hermes этого компьютера: сохраняется по Enter и при уходе из поля. */
function ProgramField({ t, value, onSave }: { t: T; value: string; onSave: (v: string) => void }) {
  // Новое сохранённое значение приходит новым `key`: поле начинается с него.
  const [text, setText] = useState(value)
  const save = () => text.trim() !== value && onSave(text.trim())
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{t("hermes.program")}</span>
      <Input
        value={text}
        placeholder="hermes"
        className="font-mono text-xs"
        data-testid="hermes-program"
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === "Enter" && save()}
      />
      <span className="text-xs text-muted-foreground">{t("hermes.programHint")}</span>
    </label>
  )
}

/** Справа у подключения: профиль и «по умолчанию» у агента; не одобренное: «Подключить». */
function ConnectionExtra({ ctx, store, connection }: { ctx: PluginContext; store: AgentsStore; connection: HermesConnection }) {
  const t = useT(ctx)
  const agent = hermesAgent(connection.id)
  if (!store.info(agent)) {
    // Этот компьютер без программы или разрешения: кнопка в плашке карточки.
    if (connection.kind === "local") return null
    return (
      <Button size="sm" variant="outline" className="h-7 px-2" data-hermes-allow={connection.id} onClick={() => void store.allowHermes(connectionOf(agent))}>
        {t("hermes.allowConn")}
      </Button>
    )
  }
  const active = store.active?.id === agent
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {active ? (
        <Badge kind="ok">{t("agents.inChat")}</Badge>
      ) : (
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" data-hermes-use={connection.id} onClick={() => store.use(agent)}>
          {t("agents.use")}
        </Button>
      )}
      {store.conn(agent).connected && <ProfileButton ctx={ctx} store={store} agent={agent} />}
    </span>
  )
}

function CustomCard({ ctx, store, agent }: { ctx: PluginContext; store: AgentsStore; agent: AgentInfo }) {
  const t = useT(ctx)
  const active = store.active?.id === agent.id
  const conn = store.conn(agent.id)
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-testid="agent-custom" data-agent={agent.id}>
      <div className="flex flex-wrap items-center gap-2 font-semibold">
        <AgentIcon source={agent.source} name={agent.name} className="size-6 text-sm" />
        {agent.name}
        <Badge>{t("custom.badge")}</Badge>
        {active && <Badge kind="ok">{t("agents.inChat")}</Badge>}
        {!agent.program && <Badge kind="err">{t("custom.noProgram")}</Badge>}
      </div>
      <Facts
        rows={[
          [t("agents.run"), <Code>{commandLine(agent)}</Code>],
          [t("agents.stateLabel"), stateText(t, store, agent.id)],
        ]}
      />
      <EnvField key={agent.envFile} t={t} value={agent.envFile} testId="custom-env" onSave={(v) => void store.setEnvFile(agent.id, v)} />
      <div className="flex flex-wrap gap-2">
        {!active && (
          <Button size="sm" data-testid="custom-use" onClick={() => store.use(agent.id)}>
            {t("agents.use")}
          </Button>
        )}
        <Button size="sm" variant="outline" data-testid="custom-restart" disabled={conn.connecting} onClick={() => void store.reconnect(agent.id)}>
          {t("agents.restart")}
        </Button>
        <Button size="sm" variant="outline" className="text-destructive" onClick={() => void store.removeAgent(agent.id)}>
          <TrashIcon />
          {t("custom.remove")}
        </Button>
      </div>
    </div>
  )
}

function AddCustom({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  const [form, setForm] = useState({ name: "", command: "", args: "", envFile: "" })
  const field = (key: keyof typeof form, placeholder: string) => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{t(`custom.${key}`)}</span>
      <Input value={form[key]} placeholder={placeholder} data-testid={`custom-${key}`} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </label>
  )
  const add = async () => {
    if (!form.name.trim() || !form.command.trim()) {
      ctx.ui.toast(t("custom.required"), { kind: "error" })
      return
    }
    const info = await store.saveAgent({ name: form.name.trim(), command: form.command.trim(), args: splitArgs(form.args), envFile: form.envFile.trim() })
    if (info) setForm({ name: "", command: "", args: "", envFile: "" })
  }
  return (
    <details className="rounded-xl border bg-card p-4">
      <summary className="cursor-pointer text-sm text-muted-foreground">{t("custom.title")}</summary>
      <div className="mt-3 flex flex-col gap-3">
        {field("name", t("custom.namePlaceholder"))}
        {field("command", "node")}
        {field("args", "~/…/pi-acp/dist/index.js")}
        {field("envFile", "~/.config/…/env")}
        <p className="text-xs text-muted-foreground">{t("custom.hint")}</p>
        <div>
          <Button size="sm" data-testid="custom-add" onClick={() => void add()}>
            <PlusIcon />
            {t("custom.add")}
          </Button>
        </div>
      </div>
    </details>
  )
}

export function AgentsPage({ ctx, store }: { ctx: PluginContext; store: AgentsStore }) {
  const t = useT(ctx)
  useStore(store)
  useEffect(() => {
    void store.loadAgents()
    void store.loadCatalog()
  }, [store])
  const custom = store.agents.filter((a) => !a.source)
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4" data-testid="agents-list-page">
      <div>
        <h1 className="text-xl font-semibold">{t("agents.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("agents.subtitle")}</p>
      </div>
      {store.catalogError && <p className="text-sm text-destructive">{store.catalogError}</p>}
      {store.catalog.length === 0 && store.catalogLoading && <Spinner className="size-5" />}
      {ctx.hermes && <HermesCard ctx={ctx} store={store} />}
      {store.catalog.map((entry) => (
        <CatalogCard key={entry.id} ctx={ctx} store={store} entry={entry} />
      ))}
      {custom.map((agent) => (
        <CustomCard key={agent.id} ctx={ctx} store={store} agent={agent} />
      ))}
      <AddCustom ctx={ctx} store={store} />
      <p className="text-xs text-muted-foreground">{t("agents.later")}</p>
    </div>
  )
}
