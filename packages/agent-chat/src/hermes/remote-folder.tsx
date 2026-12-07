/**
 * Выбор папки на хосте удалённого подключения (общий у плагина hermes и «Агентов»): каталоги читает ядро через HTTP-сервер Hermes
 * (`ctx.hermes.listDirs`). Системный диалог тут не годится: он показывает этот компьютер.
 * Окно рисуется на странице чата (`fixed inset-0`: CSS плагина живёт только в его области).
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { ArrowUpIcon, FolderIcon } from "lucide-react"

import { Button } from "../ui/button.tsx"
import { Input } from "../ui/input.tsx"
import { describeHermesError as describeError } from "./client.ts"
import { parentDir, type Ask, type FolderAsk } from "./folder-ask.ts"
import { Spinner, Tip } from "@nakama/plugin-api/ui"

export function RemoteFolderDialog({ ctx, asks }: { ctx: PluginContext; asks: FolderAsk }) {
  const ask = useSyncExternalStore(asks.subscribe, () => asks.current)
  if (!ask) return null
  return <FolderWindow key={`${ask.scope.connection ?? ""}-${ask.title}`} ctx={ctx} ask={ask} onDone={(p) => asks.answer(p)} />
}

function FolderWindow({ ctx, ask, onDone }: { ctx: PluginContext; ask: Ask; onDone: (path: string | null) => void }) {
  const t = useT(ctx)
  const [path, setPath] = useState("")
  const [typed, setTyped] = useState("")
  const [dirs, setDirs] = useState<{ name: string; path: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  const box = useRef<HTMLDivElement>(null)

  const open = (target: string) => {
    const n = ++seq.current
    setLoading(true)
    setError(null)
    ctx.hermes.listDirs(target, ask.scope).then(
      (r) => {
        if (n !== seq.current) return
        setPath(r.path)
        setTyped(r.path)
        setDirs(r.dirs)
        setError(r.error)
        setLoading(false)
      },
      (e: unknown) => {
        if (n !== seq.current) return
        setError(describeError(e))
        setLoading(false)
      },
    )
  }

  useEffect(() => {
    let alive = true
    ctx.hermes.defaultCwd(ask.scope).then(
      (cwd) => alive && open(cwd || "/"),
      () => alive && open("/"),
    )
    box.current?.focus()
    return () => {
      alive = false
    }
    // Один раз на окно: `open` и scope не меняются за время жизни окна.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4"
      data-testid="hermes-remote-folder"
      onMouseDown={(e) => e.target === e.currentTarget && onDone(null)}
    >
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={ask.title}
        className="flex max-h-[80vh] w-full max-w-lg flex-col gap-3 rounded-xl border bg-background p-4 shadow-xl outline-none"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation()
            onDone(null)
          }
        }}
      >
        <div>
          <h2 className="text-sm font-semibold">{ask.title}</h2>
          <p className="text-xs text-muted-foreground">{t("folder.onHost", { name: ask.host })}</p>
        </div>
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            if (typed.trim()) open(typed.trim())
          }}
        >
          <Tip content={t("folder.up")}>
            <Button type="button" size="icon" variant="outline" className="size-8 shrink-0" aria-label={t("folder.up")} onClick={() => open(parentDir(path))}>
              <ArrowUpIcon />
            </Button>
          </Tip>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} className="h-8 font-mono text-xs" data-testid="hermes-remote-folder-path" aria-label={t("folder.path")} />
          <Button type="submit" size="sm" variant="outline" className="h-8 shrink-0">
            {t("folder.go")}
          </Button>
        </form>
        <div className="min-h-40 overflow-y-auto rounded-md border p-1" data-testid="hermes-remote-folder-list">
          {loading ? (
            <p className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              {t("folder.loading")}
            </p>
          ) : error ? (
            <p className="px-2 py-1.5 text-xs text-destructive">{error}</p>
          ) : dirs.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("folder.empty")}</p>
          ) : (
            dirs.map((d) => (
              <button
                key={d.path}
                type="button"
                className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent"
                data-hermes-dir={d.path}
                onClick={() => open(d.path)}
              >
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{d.name}</span>
              </button>
            ))
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onDone(null)}>
            {t("folder.cancel")}
          </Button>
          <Button size="sm" disabled={!path || loading} data-testid="hermes-remote-folder-ok" onClick={() => onDone(path)}>
            {t("folder.choose")}
          </Button>
        </div>
      </div>
    </div>
  )
}
