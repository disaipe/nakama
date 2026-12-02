// Экраны мобильного приложения (docs/plans/mobile.md): список заметок, окно синхронизации,
// шапка и уведомления. Корень и переходы: root.tsx, редактор: note-editor.tsx.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { listen } from "@tauri-apps/api/event"
import { ChevronLeft, Cloud, CloudOff, FileText, Folder, Plus, RefreshCw } from "lucide-react"
import { errText, files, sync, type Account, type Node, type Status, type Vault } from "./api"
import { toasts } from "./ctx"
import { t } from "./i18n"

export type Screen = { kind: "list"; dir: string } | { kind: "note"; path: string } | { kind: "sync" }

const button = "inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium disabled:opacity-50"
const primary = `${button} bg-primary text-primary-foreground`
const outline = `${button} border bg-background`
const ghost = `${button} hover:bg-accent`
const input = "w-full rounded-md border bg-background px-3 py-2 text-base outline-none focus:ring-2 focus:ring-ring/50"

/** Изменения файлов библиотеки (наблюдатель ядра). */
function useFileChanges(fn: (paths: string[]) => void) {
  const ref = useRef(fn)
  useEffect(() => {
    ref.current = fn
  })
  useEffect(() => {
    const un = listen<{ paths: string[] }>("files://changed", (e) => ref.current(e.payload.paths))
    return () => void un.then((f) => f())
  }, [])
}

export function Header({ title, onBack, children }: { title: string; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="safe-top shrink-0 border-b">
      <div className="flex h-14 items-center gap-1 px-2">
        {onBack && (
          <button className={ghost} onClick={onBack} aria-label={t("back")}>
            <ChevronLeft className="size-5" />
          </button>
        )}
        <h1 className="min-w-0 flex-1 truncate px-2 text-lg font-semibold">{title}</h1>
        {children}
      </div>
    </header>
  )
}

/** Уведомления `ctx.ui.toast` над нижним краем экрана. */
export function Toasts() {
  const list = useSyncExternalStore(toasts.subscribe, toasts.get)
  if (list.length === 0) return null
  return (
    <div className="safe-bottom pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 p-3" data-testid="toasts">
      {list.map((x) => (
        <button
          key={x.id}
          className={`pointer-events-auto w-full max-w-md rounded-lg border bg-popover px-3 py-2 text-left text-sm text-popover-foreground shadow-md ${x.kind === "error" ? "border-destructive/50" : ""}`}
          data-toast={x.kind ?? "info"}
          onClick={() => toasts.remove(x.id)}
        >
          <div className={x.kind === "error" ? "font-medium text-destructive" : "font-medium"}>{x.message}</div>
          {x.description && <div className="truncate text-xs text-muted-foreground">{x.description}</div>}
        </button>
      ))}
    </div>
  )
}

function findDir(nodes: Node[], dir: string): Node[] {
  if (!dir) return nodes
  let list = nodes
  for (const part of dir.split("/")) list = list.find((n) => n.kind === "dir" && n.name === part)?.children ?? []
  return list
}

function SyncBadge({ status, onClick }: { status: Status | null; onClick: () => void }) {
  const bad = status && ["offline", "error", "locked"].includes(status.state)
  return (
    <button className={ghost} onClick={onClick} aria-label={t("sync")} data-testid="sync-badge" data-state={status?.state ?? "none"}>
      {status?.state === "syncing" ? (
        <RefreshCw className="size-5 animate-spin" />
      ) : bad || !status ? (
        <CloudOff className={`size-5 ${bad ? "text-destructive" : "text-muted-foreground"}`} />
      ) : (
        <Cloud className="size-5" />
      )}
      {!!status?.conflicts && <span className="text-xs text-destructive">{status.conflicts}</span>}
    </button>
  )
}

export function NoteList({
  root,
  dir,
  status,
  onOpen,
  onBack,
}: {
  root: string
  dir: string
  status: Status | null
  onOpen: (s: Screen) => void
  onBack?: () => void
}) {
  const [tree, setTree] = useState<Node[]>([])
  const [error, setError] = useState("")
  const [naming, setNaming] = useState<string | null>(null)
  const load = useCallback(
    () =>
      void files(root)
        .tree()
        .then((t) => (setTree(t), setError("")))
        .catch((e) => setError(errText(e))),
    [root],
  )
  useEffect(load, [load])
  useFileChanges(load)
  const list = findDir(tree, dir)
  const create = async () => {
    const name = (naming ?? "").trim()
    if (!name) return
    try {
      const file = name.toLowerCase().endsWith(".md") ? name : `${name}.md`
      const r = await files(root).create(dir, file, `# ${name.replace(/\.md$/i, "")}\n\n`)
      setNaming(null)
      onOpen({ kind: "note", path: r.path })
    } catch (e) {
      setError(errText(e))
    }
  }
  return (
    <>
      <Header title={dir ? dir.split("/").pop()! : t("library")} onBack={onBack}>
        <SyncBadge status={status} onClick={() => onOpen({ kind: "sync" })} />
      </Header>
      {error && <div className="px-4 py-2 text-sm text-destructive">{error}</div>}
      <ul className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="note-list">
        {list.length === 0 && <li className="px-4 py-8 text-center text-sm text-muted-foreground">{t("empty")}</li>}
        {list.map((n) => (
          <li key={n.path}>
            <button
              className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-accent"
              data-node={n.path}
              onClick={() => onOpen(n.kind === "dir" ? { kind: "list", dir: n.path } : { kind: "note", path: n.path })}
            >
              {n.kind === "dir" ? <Folder className="size-5 text-muted-foreground" /> : <FileText className="size-5 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{n.kind === "file" ? n.name.replace(/\.md$/i, "") : n.name}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="safe-bottom shrink-0 border-t p-3">
        {naming === null ? (
          <button className={`${primary} w-full`} onClick={() => setNaming("")} data-testid="new-note">
            <Plus className="size-4" /> {t("newNote")}
          </button>
        ) : (
          <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), void create())}>
            <input className={input} autoFocus value={naming} placeholder={t("noteName")} onChange={(e) => setNaming(e.target.value)} />
            <button className={primary} type="submit">
              {t("create")}
            </button>
            <button className={outline} type="button" onClick={() => setNaming(null)}>
              {t("cancel")}
            </button>
          </form>
        )}
      </div>
    </>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  )
}

export function SyncScreen({ root, status, reloadStatus, onBack }: { root: string; status: Status | null; reloadStatus: () => void; onBack: () => void }) {
  const [account, setAccount] = useState<Account | null>(null)
  const [vaults, setVaults] = useState<Vault[]>([])
  const [url, setUrl] = useState("")
  const [code, setCode] = useState("")
  const [device, setDevice] = useState("")
  const [name, setName] = useState("")
  const [pass, setPass] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const reload = useCallback(
    () =>
      sync.accounts().then(async (list) => {
        const a = list[0] ?? null
        setAccount(a)
        setVaults(a ? await sync.vaults(a.id).catch(() => []) : [])
        reloadStatus()
      }),
    [reloadStatus],
  )
  useEffect(() => {
    void reload()
    void sync.deviceName().then(setDevice)
  }, [reload])
  const run = (op: () => Promise<unknown>) => async () => {
    setBusy(true)
    setError("")
    try {
      await op()
      await reload()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Header title={t("sync")} onBack={onBack} />
      <div className="safe-bottom min-h-0 flex-1 overflow-y-auto p-4" data-testid="sync-screen">
        <div className="flex flex-col gap-3">
          {error && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
          {!account && (
            <>
              <div className="text-sm text-muted-foreground">{t("notConnected")}</div>
              <input className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t("server")} inputMode="url" autoCapitalize="off" />
              <input className={input} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("inviteCode")} autoCapitalize="off" />
              <input className={input} value={device} onChange={(e) => setDevice(e.target.value)} placeholder={t("deviceName")} />
              <button className={primary} disabled={busy || !url || !code} onClick={run(() => sync.connect(url.trim(), code.trim(), device.trim()))}>
                {t("connect")}
              </button>
            </>
          )}
          {account && (
            <div className="text-sm text-muted-foreground">{t("connected", { url: account.url, device: account.deviceName })}</div>
          )}
          {account && status && (
            <div className="rounded-md border p-3">
              <div className="pb-2 font-medium">
                {status.vaultName}
                {status.encrypted && <span className="text-muted-foreground"> · {t("encryptedMark")}</span>}
              </div>
              <Row label={t("state")}>{t(`state.${status.state}`)}</Row>
              <Row label={t("lastSync")}>{status.lastSync ? new Date(status.lastSync).toLocaleString() : t("never")}</Row>
              <Row label={t("conflicts")}>{status.conflicts}</Row>
              {status.error && <div className="pt-1 text-sm text-destructive">{status.error}</div>}
              <div className="flex flex-wrap gap-2 pt-3">
                <button className={primary} disabled={busy} onClick={run(() => sync.now(root))}>
                  {t("syncNow")}
                </button>
                <button className={outline} disabled={busy} onClick={run(() => sync.pause(root, status.state !== "paused"))}>
                  {status.state === "paused" ? t("resume") : t("pause")}
                </button>
                <button className={outline} disabled={busy} onClick={run(() => sync.unbind(root))}>
                  {t("unbind")}
                </button>
              </div>
            </div>
          )}
          {account && !status && (
            <>
              <input className={input} type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder={t("password")} />
              {vaults.length > 0 && <div className="pt-2 text-sm font-medium">{t("vaults")}</div>}
              {vaults.map((v) => (
                <button
                  key={v.id}
                  className={`${outline} justify-start`}
                  disabled={busy || (!!v.encryption && !pass)}
                  onClick={run(() => sync.bind({ root, account: account.id, vault: v.id, passphrase: v.encryption ? pass : null }))}
                >
                  {t("connectVault", { name: v.name })}
                  {v.encryption ? ` · ${t("encryptedMark")}` : ""}
                </button>
              ))}
              <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("vaultName")} />
              <button className={outline} disabled={busy || !name} onClick={run(() => sync.bind({ root, account: account.id, name, encrypted: false }))}>
                {t("newVault")}
              </button>
              <button
                className={outline}
                disabled={busy || !name || !pass}
                onClick={run(() => sync.bind({ root, account: account.id, name, encrypted: true, passphrase: pass }))}
              >
                {t("newEncryptedVault")}
              </button>
            </>
          )}
          {account && (
            <button className={`${ghost} text-destructive`} disabled={busy} onClick={run(() => sync.disconnect(account.id))}>
              {t("disconnect")}
            </button>
          )}
        </div>
      </div>
    </>
  )
}
