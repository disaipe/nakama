// Экран заметки: редактор markdown-library (DocSession + markdownEditing: живой просмотр,
// таблицы, меню «/», подсказки ссылок, картинки) и просмотр, как на десктопе
// (plugins/markdown-library/src/editor-page.tsx), в раскладке телефона.
import { useEffect, useRef, useState } from "react"
import { EditorSelection } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { useSetting, useT, type PluginContext } from "@nakama/plugin-api"
import { CodeIcon, EyeIcon, SparklesIcon, Trash2 } from "lucide-react"

import type { DocSession } from "../../../plugins/markdown-library/src/document"
import { createEditorOverlays } from "../../../plugins/markdown-library/src/editor-overlays"
import type { Library } from "../../../plugins/markdown-library/src/library"
import { useObservable } from "../../../plugins/markdown-library/src/observable"
import { createPreview } from "../../../plugins/markdown-library/src/preview"
import { docMode, type DocMode } from "../../../plugins/markdown-library/src/settings"
import { refreshLive } from "../../../plugins/markdown-library/src/live-preview"
import { t as appT } from "./i18n"
import { FormatBar } from "./format-bar"
import type { MobileLibrary } from "./library"

const button = "inline-flex items-center justify-center gap-1 rounded-md px-2 py-2 text-sm font-medium disabled:opacity-50"

export function createNoteEditor(ctx: PluginContext, library: MobileLibrary, ui: { Header: HeaderComponent; trash: (path: string) => Promise<void> }) {
  // Панели и просмотр десктопа берут у `Library` только assets, open, openLink, linkPath и copyText:
  // их и даёт MobileLibrary.
  const lib = library as unknown as Library
  const EditorOverlays = createEditorOverlays(ctx, lib)
  const Preview = createPreview(ctx, lib)
  const { Header } = ui

  /** Вид CodeMirror; состояние и история правок у сессии, переживают смену режима. */
  function Editor({ session }: { session: DocSession }) {
    const host = useRef<HTMLDivElement>(null)
    const ready = session.state !== null
    useEffect(() => {
      if (!host.current || !ready) return
      const view = session.attach(host.current)
      view?.dispatch({ effects: refreshLive.of(null) })
      // Перешли по ссылке на заголовок: курсор на нём, строка вверху экрана.
      const r = library.takeReveal(session.file.path)
      if (view && r && r.line < view.state.doc.lines) {
        const from = view.state.doc.line(r.line + 1).from
        view.dispatch({ selection: EditorSelection.cursor(from), effects: EditorView.scrollIntoView(from, { y: "start", yMargin: 16 }) })
      }
      return () => session.detach()
    }, [session, ready])
    return (
      <div className="relative px-4 pt-2 pb-24">
        <div ref={host} data-testid="note-editor" />
        <EditorOverlays session={session} />
      </div>
    )
  }

  function ProblemBanner({ session }: { session: DocSession }) {
    const t = useT(ctx)
    const p = session.problem
    if (!p) return null
    const box = "flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm"
    if (p.kind === "conflict") {
      return (
        <div className={`${box} bg-warning/10`} data-testid="ml-conflict">
          <div className="w-full">
            <strong>{t("conflict.title")}</strong> {t("conflict.body")}
          </div>
          <button className={`${button} border bg-background`} data-testid="ml-take-disk" onClick={() => session.takeDisk()}>
            {t("conflict.takeDisk")}
          </button>
          <button className={`${button} bg-primary text-primary-foreground`} data-testid="ml-keep-mine" onClick={() => void session.keepMine()}>
            {t("conflict.keepMine")}
          </button>
        </div>
      )
    }
    if (p.kind === "save-failed") {
      return (
        <div className={`${box} bg-destructive/10 text-destructive`} data-testid="ml-save-failed">
          <div className="flex-1">
            <strong>{t("error.title")}</strong> {p.message}
          </div>
          <button className={`${button} border bg-background`} onClick={() => void session.retrySave()}>
            {t("error.retry")}
          </button>
        </div>
      )
    }
    const text = p.kind === "deleted" ? `${t("deleted.title")} ${t("deleted.body")}` : t("open.error", { message: p.message })
    return (
      <div className={`${box} bg-destructive/10 text-destructive`} data-testid={p.kind === "deleted" ? "ml-deleted" : "ml-open-failed"}>
        {text}
      </div>
    )
  }

  return function NoteEditor({ path, onBack }: { path: string; onBack: () => void }) {
    const t = useT(ctx)
    // Экран живёт столько же, сколько документ (key = путь); без StrictMode (main.tsx).
    const [session] = useState(() => library.createSession(path))
    useObservable(session)
    const [stored, setStored] = useSetting<string>(ctx, "mode", "live")
    const mode = docMode(ctx, stored)
    const [wiki] = useSetting<boolean>(ctx, "wikiLinks", true)

    useEffect(() => {
      void session.load()
      // Свернули приложение: дописать сразу, его могут выгрузить.
      const flush = () => document.visibilityState === "hidden" && void session.flush()
      document.addEventListener("visibilitychange", flush)
      const off = ctx.files.onChange((change) => {
        if (change.root !== session.file.root) return
        const p = session.file.path
        if (change.paths.some((c) => c === p || p.startsWith(`${c}/`))) void session.onDiskChange()
      })
      return () => {
        document.removeEventListener("visibilitychange", flush)
        off()
        void session.dispose()
      }
    }, [session])

    const name = session.name.replace(/\.(md|markdown)$/i, "")
    const editing = mode !== "preview" && session.state !== null
    const remove = async () => {
      if (!(await ctx.ui.confirm({ title: appT("deleteConfirm", { name }), confirmLabel: appT("delete"), danger: true }))) return
      await session.dispose()
      await ui.trash(session.file.path)
      onBack()
    }
    const modeButton = (m: DocMode, icon: React.ReactNode) => (
      <button
        className={`${button} ${mode === m ? "bg-secondary text-secondary-foreground" : ""}`}
        aria-pressed={mode === m}
        aria-label={t(`mode.${m}`)}
        title={t(`mode.${m}Hint`)}
        data-testid={`ml-mode-${m}`}
        onClick={() => setStored(m)}
      >
        {icon}
      </button>
    )
    return (
      <>
        <Header title={name} onBack={onBack}>
          <span className="px-1 text-xs text-muted-foreground" data-testid="ml-status" data-status={session.status}>
            {session.status === "saved" ? "" : t(`status.${session.status}`)}
          </span>
          <div className="flex shrink-0 rounded-lg border p-0.5" role="group" aria-label={t("mode.label")}>
            {modeButton("source", <CodeIcon className="size-4" />)}
            {modeButton("live", <SparklesIcon className="size-4" />)}
            {modeButton("preview", <EyeIcon className="size-4" />)}
          </div>
          <button className={button} onClick={() => void remove()} aria-label={appT("delete")} data-testid="note-delete">
            <Trash2 className="size-5" />
          </button>
        </Header>
        <ProblemBanner session={session} />
        <div className={`${editing ? "" : "safe-bottom"} min-h-0 flex-1 overflow-y-auto`} data-testid="note-scroll" data-mode={mode}>
          {session.state === null ? (
            !session.problem && <p className="p-4 text-sm text-muted-foreground">{t("status.loading")}</p>
          ) : mode !== "preview" ? (
            <Editor key={`${wiki}\0${mode}`} session={session} />
          ) : (
            <div className="px-4 pb-24">
              <Preview file={session.file} text={session.text()} />
            </div>
          )}
        </div>
        {editing && <FormatBar session={session} />}
      </>
    )
  }
}

export type HeaderComponent = (props: { title: string; onBack?: () => void; children?: React.ReactNode }) => React.ReactNode
