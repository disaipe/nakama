/** Правка файла в просмотре изменений: редактор, статус сохранения, конфликт с диском. */
import { useEffect, useRef, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { mountEditor, type CodeEditor, type EditorLayout } from "./code-editor.ts"
import type { EditSession } from "./edit-session.ts"
import { useFitHeight } from "./layout.ts"
import { useObservable } from "./observable.ts"

export interface EditorHandle {
  goChunk(dir: 1 | -1): void
  openSearch(): void
}

export function createFileEditor(ctx: PluginContext) {
  /** Плашка над редактором: конфликт с диском, удалён, не сохранился, не открылся. */
  function ProblemBanner({ session }: { session: EditSession }) {
    const t = useT(ctx)
    const p = session.problem
    if (!p) return null
    const box = "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-sm"
    switch (p.kind) {
      case "open-failed":
        return (
          <div className={cn(box, "border-destructive/40 text-destructive")} data-testid="git-edit-problem" data-kind={p.kind}>
            {t("edit.openFailed", { message: p.message })}
          </div>
        )
      case "deleted":
        return (
          <div className={cn(box, "border-destructive/40 text-destructive")} data-testid="git-edit-problem" data-kind={p.kind}>
            {t("edit.deleted")}
          </div>
        )
      case "save-failed":
        return (
          <div className={cn(box, "border-destructive/40")} data-testid="git-edit-problem" data-kind={p.kind}>
            <span className="text-destructive">{t("edit.saveFailed", { message: p.message })}</span>
            <Button size="sm" variant="outline" onClick={() => void session.retrySave()}>
              {t("edit.retry")}
            </Button>
          </div>
        )
      case "conflict":
        return (
          <div className={cn(box, "border-warning/50 bg-warning/10")} data-testid="git-edit-problem" data-kind={p.kind}>
            <span>{t("edit.conflict")}</span>
            <Button size="sm" variant="outline" data-git-edit-take-disk onClick={() => session.takeDisk()}>
              {t("edit.takeDisk")}
            </Button>
            <Button size="sm" variant="outline" data-git-edit-keep-mine onClick={() => void session.keepMine()}>
              {t("edit.keepMine")}
            </Button>
          </div>
        )
    }
  }

  /**
   * Редактор тянется до низа окна от своего места, со своей прокруткой. Пересоздаётся при смене вида
   * (история правок у вида); текст между видами хранит сессия.
   */
  function FileEditor({
    session,
    layout,
    collapse,
    handle,
  }: {
    session: EditSession
    layout: EditorLayout
    collapse: boolean
    handle: React.RefObject<EditorHandle | null>
  }) {
    const t = useT(ctx)
    useObservable(session)
    const host = useRef<HTMLDivElement>(null)
    const editor = useRef<CodeEditor | null>(null)
    const height = useFitHeight(host, true, 240)
    const ready = session.status !== "loading" && session.problem?.kind !== "open-failed"
    const revert = t("edit.revert")

    useEffect(() => {
      const parent = host.current
      if (!ready || !parent) return
      const ed = mountEditor({
        parent,
        file: session.target.file,
        text: session.text(),
        base: session.base,
        layout,
        collapse,
        labels: { revert },
        onChange: () => session.edited(),
        onSave: () => void session.flush(),
      })
      const getText = () => ed.text()
      session.attach(getText)
      editor.current = ed
      handle.current = { goChunk: (d) => ed.goChunk(d), openSearch: () => ed.openSearch() }
      return () => {
        session.detach(getText)
        // Сменили вид: что напечатано, сохранить сразу.
        void session.flush()
        ed.destroy()
        editor.current = null
        handle.current = null
      }
    }, [session, ready, layout, collapse, revert, handle])

    // Версия с диска или новая версия для сравнения отправляем в уже открытый редактор.
    const { textRevision, baseRevision } = session
    useEffect(() => {
      if (textRevision > 0 && editor.current && editor.current.text() !== session.diskText) editor.current.setText(session.diskText)
    }, [textRevision, session])
    useEffect(() => {
      if (baseRevision > 0) editor.current?.setBase(session.base)
    }, [baseRevision, session])

    return (
      <div className="flex min-w-0 flex-col gap-2">
        <ProblemBanner session={session} />
        {session.status === "loading" && <p className="py-2 text-sm text-muted-foreground">{t("loading")}</p>}
        <div
          ref={host}
          className={cn("git-editor min-w-0 overflow-hidden rounded-md border font-mono text-xs leading-5", `git-editor-${layout}`)}
          style={{ height: height ?? undefined }}
          data-testid="git-editor"
          data-layout={layout}
          data-status={session.status}
          // Esc в редакторе принадлежит ему (закрыть поиск, снять выделение), а не закрыть diff.
          onKeyDown={(e: KeyboardEvent) => {
            if (e.key === "Escape") e.stopPropagation()
          }}
        />
      </div>
    )
  }

  return FileEditor
}
