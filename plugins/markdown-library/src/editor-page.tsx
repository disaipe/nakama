import { useEffect, useRef } from "react"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { EyeIcon, PencilIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { DocSession } from "./document"
import type { Library } from "./library"
import { useObservable } from "./observable"
import { createPreview } from "./preview"
import { useDocumentLook } from "./settings"
import { createStatusBar } from "./status-bar"

type Mode = "edit" | "preview"

export function createEditorPage(ctx: PluginContext, library: Library) {
  const Preview = createPreview(ctx, library)
  const StatusBar = createStatusBar(ctx)

  /** Вид CodeMirror; состояние и история правок живут в сессии и переживают смену режима. */
  function Editor({ session, look }: { session: DocSession; look: string }) {
    const host = useRef<HTMLDivElement>(null)
    const view = useRef<ReturnType<DocSession["attach"]>>(null)
    const ready = session.state !== null
    useEffect(() => {
      if (!host.current || !ready) return
      view.current = session.attach(host.current)
      view.current?.focus()
      return () => {
        view.current = null
        session.detach()
      }
    }, [session, ready])
    // Другой шрифт или размер — CodeMirror должен перемерить строки (курсор, выделение, прокрутка).
    useEffect(() => {
      view.current?.requestMeasure()
    }, [look])
    return <div ref={host} className="min-h-0 flex-1" />
  }

  function ProblemBanner({ session }: { session: DocSession }) {
    const t = useT(ctx)
    const p = session.problem
    if (!p) return null
    const box = "mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-sm"
    if (p.kind === "open-failed") {
      return <div className={cn(box, "border-destructive/40 text-destructive")}>{t("open.error", { message: p.message })}</div>
    }
    if (p.kind === "conflict") {
      return (
        <div className={cn(box, "border-amber-500/50 bg-amber-500/10")} data-testid="ml-conflict">
          <div className="flex-1">
            <strong>{t("conflict.title")}</strong> {t("conflict.body")}
          </div>
          <Button size="sm" variant="outline" data-testid="ml-take-disk" onClick={() => session.takeDisk()}>
            {t("conflict.takeDisk")}
          </Button>
          <Button size="sm" data-testid="ml-keep-mine" onClick={() => void session.keepMine()}>
            {t("conflict.keepMine")}
          </Button>
        </div>
      )
    }
    if (p.kind === "deleted") {
      return (
        <div className={cn(box, "border-destructive/40 text-destructive")} data-testid="ml-deleted">
          <strong>{t("deleted.title")}</strong> {t("deleted.body")}
        </div>
      )
    }
    return (
      <div className={cn(box, "border-destructive/40 text-destructive")} data-testid="ml-save-failed">
        <div className="flex-1">
          <strong>{t("error.title")}</strong> {p.message}
        </div>
        <Button size="sm" variant="outline" onClick={() => void session.retrySave()}>
          {t("error.retry")}
        </Button>
      </div>
    )
  }

  return function EditorPage() {
    const t = useT(ctx)
    useObservable(library)
    const session = library.session
    useObservable(session)
    const [mode, setMode] = useSetting<Mode>(ctx, "mode", "edit")
    const look = useDocumentLook(ctx)

    // Ctrl+E — режим, Ctrl+S — сохранить сейчас. По коду клавиши: работает и в русской раскладке.
    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
        if (e.code === "KeyE") {
          e.preventDefault()
          setMode(mode === "edit" ? "preview" : "edit")
        } else if (e.code === "KeyS") {
          e.preventDefault()
          void session?.flush()
        }
      }
      document.addEventListener("keydown", onKey, true)
      return () => document.removeEventListener("keydown", onKey, true)
    }, [mode, setMode, session])

    if (!session) return <p className="text-sm text-muted-foreground">{t("noFile")}</p>

    const rootName = library.roots.find((r) => r.info.path === session.file.root)?.info.name ?? ""
    const crumbs = [rootName, ...session.file.path.split("/")]

    return (
      <div
        className={cn("mx-auto flex w-full flex-1 flex-col", look.layout === "column" && "max-w-3xl")}
        style={look.style}
        data-testid="ml-page"
        data-mode={mode}
        data-layout={look.layout}
      >
        <div className="sticky top-(--app-header) z-10 -mx-1 mb-2 flex items-center gap-3 bg-background px-1 pb-2 text-sm">
          <div className="min-w-0 flex-1 truncate text-muted-foreground" title={session.file.path}>
            {crumbs.join(" / ")}
          </div>
          <span className="shrink-0 text-xs text-muted-foreground" data-testid="ml-status" data-status={session.status}>
            {t(`status.${session.status}`)}
          </span>
          <div className="flex shrink-0 rounded-lg border p-0.5" title={t("toggleHint")}>
            <Button
              size="xs"
              variant={mode === "edit" ? "secondary" : "ghost"}
              data-testid="ml-mode-edit"
              onClick={() => setMode("edit")}
            >
              <PencilIcon /> {t("edit")}
            </Button>
            <Button
              size="xs"
              variant={mode === "preview" ? "secondary" : "ghost"}
              data-testid="ml-mode-preview"
              onClick={() => setMode("preview")}
            >
              <EyeIcon /> {t("preview")}
            </Button>
          </div>
        </div>
        <ProblemBanner session={session} />
        {session.state === null ? (
          !session.problem && <p className="text-sm text-muted-foreground">{t("status.loading")}</p>
        ) : mode === "edit" ? (
          <Editor key={`${session.file.root}\0${session.file.path}`} session={session} look={look.key} />
        ) : (
          <Preview file={session.file} text={session.text()} />
        )}
        {session.state !== null && <StatusBar session={session} showSelection={mode === "edit"} />}
      </div>
    )
  }
}
