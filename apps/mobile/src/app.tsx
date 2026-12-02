// Каркас мобильного приложения (этап 2, docs/plans/mobile.md): список заметок,
// простой редактор и окно синхронизации. Редактор markdown-library: этап 3.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { listen } from "@tauri-apps/api/event"
import { ChevronLeft, Cloud, CloudOff, FileText, Folder, Plus, RefreshCw, Trash2 } from "lucide-react"
import { errCode, errText, files, libraryRoot, sync, type Account, type Node, type Status, type Vault } from "./api"
import { t } from "./i18n"

type Screen = { kind: "list"; dir: string } | { kind: "note"; path: string } | { kind: "sync" }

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

/** Состояние синхронизации библиотеки (событие `sync://status`). */
function useSyncStatus(): [Status | null, () => void] {
  const [status, setStatus] = useState<Status | null>(null)
  const reload = useCallback(() => void sync.status().then((l) => setStatus(l[0] ?? null)), [])
  useEffect(() => {
    reload()
    const un = listen<Status>("sync://status", (e) => setStatus(e.payload))
    return () => void un.then((f) => f())
  }, [reload])
  return [status, reload]
}

function Header({ title, onBack, children }: { title: string; onBack?: () => void; children?: ReactNode }) {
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

export function App() {
  const [root, setRoot] = useState<string | null>(null)
  const [screen, setScreen] = useState<Screen>({ kind: "list", dir: "" })
  const [status, reloadStatus] = useSyncStatus()
  useEffect(() => void libraryRoot().then(setRoot), [])
  // Системная кнопка «Назад»: шаг назад по экранам, а не выход из приложения.
  const back = useCallback(() => {
    setScreen((s) => {
      if (s.kind === "note") return { kind: "list", dir: s.path.split("/").slice(0, -1).join("/") }
      if (s.kind === "list" && s.dir) return { kind: "list", dir: s.dir.split("/").slice(0, -1).join("/") }
      return { kind: "list", dir: "" }
    })
  }, [])
  useEffect(() => {
    const atTop = screen.kind === "list" && !screen.dir
    if (atTop) return
    history.pushState(null, "")
    const onPop = () => back()
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [screen, back])

  if (!root) return null
  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {screen.kind === "list" && (
        <NoteList root={root} dir={screen.dir} status={status} onOpen={setScreen} onBack={screen.dir ? () => history.back() : undefined} />
      )}
      {screen.kind === "note" && <NoteEditor key={screen.path} root={root} path={screen.path} onBack={() => history.back()} />}
      {screen.kind === "sync" && <SyncScreen root={root} status={status} reloadStatus={reloadStatus} onBack={() => history.back()} />}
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

function NoteList({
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

/** Простой редактор (этап 2): запись с проверкой версии, внешние изменения с диска. */
function NoteEditor({ root, path, onBack }: { root: string; path: string; onBack: () => void }) {
  const api = useMemo(() => files(root), [root])
  const [text, setText] = useState<string | null>(null)
  const [state, setState] = useState<"saved" | "saving" | "conflict" | "deleted">("saved")
  const version = useRef<string | null>(null)
  const dirty = useRef(false)
  const timer = useRef<number>(0)
  const latest = useRef("")

  const load = useCallback(
    () =>
      api.read(path).then(
        (f) => {
          version.current = f.version
          latest.current = f.content
          dirty.current = false
          setText(f.content)
          setState("saved")
        },
        (e) => errCode(e) === "not_found" && setState("deleted"),
      ),
    [api, path],
  )
  useEffect(() => void load(), [load])

  // «Сохранение…» ставит ввод (onChange); здесь состояние меняется только по ответу ядра.
  const save = useCallback(
    (force = false) => {
      window.clearTimeout(timer.current)
      if (!dirty.current) return Promise.resolve()
      return api.write(path, latest.current, force ? null : version.current).then(
        (r) => {
          version.current = r.version
          dirty.current = false
          setState("saved")
        },
        (e) => setState(errCode(e) === "conflict" ? "conflict" : errCode(e) === "not_found" ? "deleted" : "saved"),
      )
    },
    [api, path],
  )
  // Ушли со страницы или приложение свернули: дописать сразу.
  useEffect(() => {
    const flush = () => void save()
    document.addEventListener("visibilitychange", flush)
    return () => (document.removeEventListener("visibilitychange", flush), flush())
  }, [save])
  useFileChanges((paths) => {
    if (!paths.includes(path)) return
    if (!dirty.current) void load()
    else void api.read(path).then((f) => f.version !== version.current && setState("conflict"), () => setState("deleted"))
  })

  const name = path.split("/").pop()!.replace(/\.md$/i, "")
  const remove = async () => {
    if (!confirm(t("deleteConfirm", { name }))) return
    window.clearTimeout(timer.current)
    dirty.current = false
    await api.trash(path)
    onBack()
  }
  return (
    <>
      <Header title={name} onBack={onBack}>
        <span className="px-2 text-xs text-muted-foreground" data-testid="note-state" data-state={state}>
          {state === "saving" ? t("saving") : state === "saved" ? t("saved") : ""}
        </span>
        <button className={ghost} onClick={() => void remove()} aria-label={t("delete")}>
          <Trash2 className="size-5" />
        </button>
      </Header>
      {state === "conflict" && (
        <div className="flex flex-wrap items-center gap-2 border-b bg-warning/10 px-4 py-2 text-sm">
          <span className="flex-1">{t("conflict")}</span>
          <button className={outline} onClick={() => void load()}>
            {t("reload")}
          </button>
          <button className={primary} onClick={() => (setState("saving"), void save(true))}>
            {t("keepMine")}
          </button>
        </div>
      )}
      {state === "deleted" && <div className="border-b bg-destructive/10 px-4 py-2 text-sm text-destructive">{t("deleted")}</div>}
      {text !== null && (
        <textarea
          className="safe-bottom min-h-0 flex-1 resize-none bg-background p-4 font-mono text-base outline-none"
          value={text}
          spellCheck
          data-testid="note-text"
          onChange={(e) => {
            setText(e.target.value)
            latest.current = e.target.value
            dirty.current = true
            setState((s) => (s === "saved" ? "saving" : s))
            window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => void save(), 800)
          }}
          onBlur={() => void save()}
        />
      )}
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

function SyncScreen({ root, status, reloadStatus, onBack }: { root: string; status: Status | null; reloadStatus: () => void; onBack: () => void }) {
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
