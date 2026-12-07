/**
 * Подключения к Hermes: этот компьютер, SSH-хосты и адреса dashboard. Список хранит ядро
 * (`ctx.hermes.connections()`); новое удалённое подключение одобряется в диалоге ядра при первом
 * подключении, пароль «адреса» спрашивает тоже ядро. Общий у плагина hermes («Настройки», выбор
 * подключения для «Сессий») и «Агентов» (карточка Hermes: каждое подключение отдельный агент).
 */
import { useEffect, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react"
import { useT, type HermesConnection, type HermesSshHost, type HermesTarget, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { ChevronDownIcon, EllipsisIcon, GlobeIcon, LogInIcon, LogOutIcon, MonitorIcon, PencilIcon, PlugIcon, PlusIcon, ServerIcon, Trash2Icon } from "lucide-react"

import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { describeHermesError } from "./client.ts"

export const LOCAL_CONNECTION = "local"

/** Состояние соединения для точки у подключения; `idle`: соединения нет. */
export interface ConnectionState {
  state: "idle" | "connecting" | "reconnecting" | "connected" | "failed" | "closed"
  outdated?: boolean
  /** Почему не подключено (подсказка точки). */
  reason?: string | null
  version?: string | null
}

export interface ConnectionsHost {
  subscribe: (fn: () => void) => () => void
  revision: () => number
  connections: () => HermesConnection[]
  error: () => string | null
  /** Перечитать подключения из ядра. */
  reload: () => Promise<void>
  /** «Подключить» в меню: подключить заново (диалоги одобрения и входа рисует ядро). */
  connect: (id: string) => Promise<void>
  state: (id: string) => ConnectionState
  /** Подписка на состояние соединения подключения (по умолчанию: `subscribe`). */
  subscribeState?: (id: string, fn: () => void) => () => void
  /** Сохранили подключение (новое: `created`). */
  saved: (id: string, created: boolean) => void
  /** Удалили подключение. */
  removed: (id: string) => void
  /** Подпись под заголовком панели. */
  hint: string
  /** Выбор одного подключения радиокнопкой (плагин hermes: что показывают «Сессии»). */
  selection?: { active: () => string; all: () => boolean; select: (id: string) => void; tip: string }
  /** Дополнение строки подключения справа (профиль, кнопка подключения). */
  extra?: (c: HermesConnection) => ReactNode
}

/** Черновик формы: новое (`id` пустой) или изменяемое подключение. */
type Draft = { id: string; name: string } & ({ kind: "ssh"; host: string; program: string } | { kind: "url"; url: string; username: string })

const emptyDraft = (kind: "ssh" | "url"): Draft => (kind === "ssh" ? { id: "", name: "", kind, host: "", program: "" } : { id: "", name: "", kind, url: "", username: "" })

function toDraft(c: HermesConnection): Draft | null {
  if (c.kind === "ssh") return { id: c.id, name: c.name, kind: "ssh", host: c.host, program: c.program }
  if (c.kind === "url") return { id: c.id, name: c.name, kind: "url", url: c.url, username: c.username }
  return null
}

const connectionIcon = (c: Pick<HermesConnection, "kind">) => (c.kind === "local" ? MonitorIcon : c.kind === "ssh" ? ServerIcon : GlobeIcon)

/** Точка состояния соединения подключения с подсказкой. */
export function ConnectionDot({ ctx, host, id }: { ctx: PluginContext; host: ConnectionsHost; id: string }) {
  const t = useT(ctx)
  const s = useSyncExternalStore((fn) => (host.subscribeState ?? ((_, f) => host.subscribe(f)))(id, fn), () => JSON.stringify(host.state(id)))
  const st = JSON.parse(s) as ConnectionState
  const look =
    st.state === "connected"
      ? st.outdated
        ? "bg-warning"
        : "bg-success"
      : st.state === "failed" || st.state === "closed"
        ? "bg-destructive"
        : st.state === "idle"
          ? "border border-muted-foreground"
          : "bg-muted-foreground"
  const label = st.state === "connected" && st.outdated ? t("conn.state.outdated") : t(`conn.state.${st.state}`)
  return (
    <Tip content={st.reason || label}>
      <span role="img" aria-label={label} data-conn-state={st.state} className={cn("size-2 shrink-0 rounded-full", look)} />
    </Tip>
  )
}

function subtitle(host: ConnectionsHost, c: HermesConnection, t: (k: string, v?: Record<string, unknown>) => string): string {
  const version = host.state(c.id).version
  const v = version ? ` · Hermes ${version}` : ""
  if (c.kind === "ssh") return `SSH · ${c.host}${c.program ? ` · ${c.program}` : ""}${v}`
  if (c.kind === "url") return `${c.url} · ${c.username} · ${c.signedIn ? t("conn.signedIn") : t("conn.notSignedIn")}${v}`
  return `${t("conn.localHint")}${v}`
}

function HostButton({ ctx, value, onChange }: { ctx: PluginContext; value: string; onChange: (alias: string, host: HermesSshHost) => void }) {
  const t = useT(ctx)
  const [hosts, setHosts] = useState<HermesSshHost[] | null>(null)
  useEffect(() => {
    let alive = true
    ctx.hermes.sshHosts().then(
      (h) => alive && setHosts(h),
      () => alive && setHosts([]),
    )
    return () => {
      alive = false
    }
  }, [ctx])
  const label = (h: HermesSshHost) => [h.alias, h.hostName && h.hostName !== h.alias ? h.hostName : null, h.user].filter(Boolean).join(" · ")
  const current = hosts?.find((h) => h.alias === value)
  const menu = (e: MouseEvent) => {
    if (!hosts?.length) return
    // Группы `~/.ssh/config`: подменю (как в терминале), без группы: сразу в списке.
    const groups = new Map<string, HermesSshHost[]>()
    for (const h of hosts) groups.set(h.group ?? "", [...(groups.get(h.group ?? "") ?? []), h])
    const item = (h: HermesSshHost): MenuItem => ({ label: label(h), checked: h.alias === value, onSelect: () => onChange(h.alias, h) })
    const items: MenuItem[] = [...(groups.get("") ?? []).map(item)]
    for (const [g, list] of groups) if (g) items.push({ label: g, icon: ServerIcon, items: list.map(item) })
    ctx.ui.contextMenu({ clientX: e.currentTarget.getBoundingClientRect().left, clientY: e.currentTarget.getBoundingClientRect().bottom, currentTarget: e.currentTarget }, items)
  }
  return (
    <Button type="button" variant="outline" size="sm" className="h-8 w-full justify-between font-normal" data-testid="hermes-conn-host" onClick={menu} disabled={!hosts?.length}>
      <span className="truncate">{current ? label(current) : value || (hosts && !hosts.length ? t("conn.noHosts") : t("conn.pickHost"))}</span>
      <ChevronDownIcon className="opacity-60" />
    </Button>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  )
}

function Form({ ctx, host, initial, onDone }: { ctx: PluginContext; host: ConnectionsHost; initial: Draft; onDone: () => void }) {
  const t = useT(ctx)
  const [d, setD] = useState<Draft>(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editing = !!initial.id
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }) as Draft)
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const target: HermesTarget = d.kind === "ssh" ? { kind: "ssh", host: d.host, program: d.program } : { kind: "url", url: d.url, username: d.username }
      const saved = await ctx.hermes.saveConnection({ ...target, id: d.id || undefined, name: d.name })
      await host.reload()
      onDone()
      host.saved(saved.id, !editing)
    } catch (e) {
      setError(describeHermesError(e))
    }
    setBusy(false)
  }
  const kinds: { kind: "ssh" | "url"; label: string }[] = [
    { kind: "ssh", label: t("conn.kind.ssh") },
    { kind: "url", label: t("conn.kind.url") },
  ]
  return (
    <form
      className="grid gap-3 rounded-lg border p-3"
      data-testid="hermes-conn-form"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      {!editing && (
        <div className="flex overflow-hidden rounded-md border" role="radiogroup" aria-label={t("conn.kind")}>
          {kinds.map((k) => (
            <button
              key={k.kind}
              type="button"
              role="radio"
              aria-checked={d.kind === k.kind}
              data-hermes-conn-kind={k.kind}
              className={cn("flex-1 py-1.5 text-xs", d.kind === k.kind ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:bg-accent/50")}
              onClick={() => d.kind !== k.kind && setD({ ...emptyDraft(k.kind), name: d.name })}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}
      {d.kind === "ssh" ? (
        <>
          <Field label={t("conn.host")} hint={t("conn.hostHint")}>
            <HostButton ctx={ctx} value={d.host} onChange={(alias) => set({ host: alias, name: d.name || alias })} />
          </Field>
          <Field label={t("conn.name")}>
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} className="h-8" data-testid="hermes-conn-name" />
          </Field>
          <Field label={t("conn.program")} hint={t("conn.programHint")}>
            <Input value={d.program} placeholder="hermes" onChange={(e) => set({ program: e.target.value })} className="h-8 font-mono text-xs" data-testid="hermes-conn-program" />
          </Field>
        </>
      ) : (
        <>
          <Field label={t("conn.url")} hint={t("conn.urlHint")}>
            <Input value={d.url} placeholder="https://host:9119" onChange={(e) => set({ url: e.target.value })} className="h-8 font-mono text-xs" data-testid="hermes-conn-url" />
          </Field>
          <Field label={t("conn.username")} hint={t("conn.usernameHint")}>
            <Input value={d.username} onChange={(e) => set({ username: e.target.value })} className="h-8" data-testid="hermes-conn-username" autoComplete="off" />
          </Field>
          <Field label={t("conn.name")}>
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} className="h-8" data-testid="hermes-conn-name" />
          </Field>
        </>
      )}
      {error && <p className="text-xs text-destructive" data-testid="hermes-conn-error">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onDone}>
          {t("conn.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy} data-testid="hermes-conn-save">
          {t("conn.save")}
        </Button>
      </div>
    </form>
  )
}

/** Панель подключений Hermes; `host` создаётся один раз (вне отрисовки). */
export function ConnectionsPanel({ ctx, host }: { ctx: PluginContext; host: ConnectionsHost }) {
  const t = useT(ctx)
  useSyncExternalStore(host.subscribe, host.revision)
  const [form, setForm] = useState<Draft | null>(null)
  useEffect(() => {
    void host.reload()
  }, [host])
  const sel = host.selection
  const menu = (e: MouseEvent, c: HermesConnection) => {
    const r = e.currentTarget.getBoundingClientRect()
    const draft = toDraft(c)
    const items: MenuItem[] = [
      { label: t("conn.connect"), icon: PlugIcon, onSelect: () => void host.connect(c.id) },
      ...(draft ? [{ label: t("conn.edit"), icon: PencilIcon, onSelect: () => setForm(draft) }] : []),
      ...(c.kind === "url"
        ? [
            {
              label: t("conn.signInAgain"),
              icon: LogInIcon,
              onSelect: () =>
                void ctx.hermes.signIn(c.id).then(
                  (ok) => ok && void host.reload().then(() => host.connect(c.id)),
                  (err: unknown) => ctx.ui.toast(t("conn.signInFailed"), { kind: "error", description: describeHermesError(err) }),
                ),
            },
            ...(c.signedIn ? [{ label: t("conn.signOut"), icon: LogOutIcon, onSelect: () => void ctx.hermes.signOut(c.id).then(() => host.reload()) }] : []),
          ]
        : []),
      ...(c.id !== LOCAL_CONNECTION
        ? [
            { type: "separator" as const },
            {
              label: t("conn.remove"),
              icon: Trash2Icon,
              danger: true,
              onSelect: () =>
                void ctx.ui.confirm({ title: t("conn.removeTitle", { name: c.name }), description: t("conn.removeHint"), confirmLabel: t("conn.remove"), danger: true }).then(async (ok) => {
                  if (!ok) return
                  try {
                    await ctx.hermes.removeConnection(c.id)
                    host.removed(c.id)
                    await host.reload()
                  } catch (err) {
                    ctx.ui.toast(t("conn.removeFailed"), { kind: "error", description: describeHermesError(err) })
                  }
                }),
            },
          ]
        : []),
    ]
    ctx.ui.contextMenu({ clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, items)
  }
  const caption = (c: HermesConnection) => {
    const Icon = connectionIcon(c)
    return (
      <>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="grid min-w-0">
          <span className="truncate text-sm font-medium">{c.kind === "local" ? t("conn.local") : c.name}</span>
          <span className="truncate text-xs text-muted-foreground">{subtitle(host, c, t)}</span>
        </span>
      </>
    )
  }
  return (
    <div className="grid gap-2" data-testid="hermes-connections">
      <div>
        <h3 className="text-sm font-medium">{t("conn.title")}</h3>
        <p className="text-sm text-muted-foreground">{host.hint}</p>
      </div>
      <div className="grid gap-1.5" role={sel ? "radiogroup" : "list"} aria-label={t("conn.title")}>
        {host.connections().map((c) => {
          const selected = !!sel && !sel.all() && c.id === sel.active()
          return (
            <div key={c.id} role={sel ? undefined : "listitem"} className={cn("flex items-center gap-2.5 rounded-lg border px-2.5 py-2", selected && "border-foreground/60")} data-hermes-connection={c.id}>
              {sel ? (
                <Tip content={sel.tip}>
                  <button type="button" role="radio" aria-checked={selected} className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => sel.select(c.id)}>
                    <span className={cn("size-3.5 shrink-0 rounded-full border-[1.5px] border-muted-foreground", selected && "border-4 border-foreground")} />
                    {caption(c)}
                  </button>
                </Tip>
              ) : (
                <span className="flex min-w-0 flex-1 items-center gap-2.5">{caption(c)}</span>
              )}
              {host.extra?.(c)}
              <ConnectionDot ctx={ctx} host={host} id={c.id} />
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={t("conn.actions")}
                aria-haspopup="menu"
                data-hermes-connection-menu={c.id}
                onClick={(e) => menu(e, c)}
              >
                <EllipsisIcon className="size-4" />
              </button>
            </div>
          )
        })}
      </div>
      {host.error() && <p className="text-xs text-destructive">{host.error()}</p>}
      {form ? (
        <Form key={form.id || "new"} ctx={ctx} host={host} initial={form} onDone={() => setForm(null)} />
      ) : (
        <div>
          <Button variant="outline" size="sm" data-testid="hermes-conn-add" onClick={() => setForm(emptyDraft("ssh"))}>
            <PlusIcon />
            {t("conn.add")}
          </Button>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t("conn.remoteNote")}</p>
    </div>
  )
}
