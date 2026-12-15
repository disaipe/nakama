import { useCallback, useEffect, useRef } from "react"
import { useFind, usePagePlace, useSetting, useT, useViewState, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CodeIcon, EyeIcon, SparklesIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { DocSession } from "./document"
import { resourceOf, type Library, type Reveal } from "./library"
import { useObservable } from "./observable"
import { createFavoriteButton, createPageMenuButton } from "./favorite-button"
import { createEditorOverlays } from "./editor-overlays"
import { createFileView } from "./file-view"
import { createNavButtons } from "./nav-buttons"
import { refreshLive } from "./live-preview"
import { createPreview } from "./preview"
import { createPreviewFind } from "./preview-find"
import { findInText } from "./search"
import { EditorSelection } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { docMode, editorMode, useDocumentLook, type DocMode } from "./settings"
import { createStatusBar } from "./status-bar"
import { createSyncDialog } from "./sync-dialog"
import { createSyncViews } from "./sync-views"


export function createEditorPage(ctx: PluginContext, library: Library) {
  const Preview = createPreview(ctx, library)
  const PreviewFind = createPreviewFind(ctx)
  const FavoriteButton = createFavoriteButton(ctx, library)
  const PageMenuButton = createPageMenuButton(ctx, library)
  const NavButtons = createNavButtons(ctx, library)
  const FileView = createFileView(ctx, library, FavoriteButton, PageMenuButton, NavButtons)
  const StatusBar = createStatusBar(ctx)
  const SyncDialog = createSyncDialog(ctx, library)
  const { ConflictBanner, MergePanel, HistoryDialog } = createSyncViews(ctx, library)
  const EditorOverlays = createEditorOverlays(ctx, library)

  /** Вид CodeMirror; состояние и история правок живут в сессии и переживают смену режима. */
  function Editor({ session, look, focus }: { session: DocSession; look: string; focus: boolean }) {
    const host = useRef<HTMLDivElement>(null)
    const view = useRef<ReturnType<DocSession["attach"]>>(null)
    const ready = session.state !== null
    const { group } = usePagePlace()
    useEffect(() => {
      if (!host.current || !ready) return
      view.current = session.attach(host.current)
      // Состояние документа живёт дольше вида: оформление живого просмотра по текущей настройке.
      view.current?.dispatch({ effects: refreshLive.of(null) })
      // Курсор только в группе в фокусе: документ соседней группы фокус не забирает.
      if (focus) view.current?.focus()
      return () => {
        // Уход с документа: строка курсора в историю переходов («Назад» вернёт на неё).
        const state = view.current?.state ?? session.state
        if (state) library.nav.rememberLine(group, resourceOf(session.file), state.doc.lineAt(state.selection.main.head).number - 1)
        view.current = null
        session.detach()
      }
      // focus не зависимость: смена фокуса группы не пересоздаёт вид.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session, ready])
    // Открыли из поиска, «Ссылок на файл» или «Назад»: выделить совпадение и прокрутить к нему.
    // Вид, пересозданный в том же кадре (React в режиме разработки запускает эффекты дважды), прокрутку
    // ещё не выполнил: ту же цель применить и к новому виду.
    const revealed = useRef<{ reveal: Reveal; view: EditorView } | null>(null)
    useEffect(() => {
      const v = view.current
      if (!v) return
      const last = revealed.current
      const r = library.takeReveal(session.file) ?? (last && last.view !== v ? last.reveal : null)
      if (!r) return
      revealed.current = { reveal: r, view: v }
      requestAnimationFrame(() => {
        if (revealed.current?.view === v) revealed.current = null
      })
      const doc = v.state.doc
      if (r.line >= doc.lines) return
      const line = doc.line(r.line + 1)
      const from = Math.min(line.from + r.col, line.to)
      const to = Math.min(from + r.length, line.to)
      v.dispatch({ selection: EditorSelection.single(from, to), effects: EditorView.scrollIntoView(from, { y: "center" }) })
      v.focus()
    })
    // Другой шрифт или размер: CodeMirror должен перемерить строки (курсор, выделение, прокрутка).
    useEffect(() => {
      view.current?.requestMeasure()
    }, [look])
    return (
      <div className="relative min-h-0 flex-1">
        <div ref={host} />
        <EditorOverlays session={session} />
      </div>
    )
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
        <div className={cn(box, "border-warning/50 bg-warning/10")} data-testid="ml-conflict">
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

  /**
   * Документ своей группы и окна синхронизации (они открываются и из дерева, поэтому при любом
   * документе; при двух копиях страницы у главной).
   */
  return function EditorPage() {
    const { primary } = usePagePlace()
    return (
      <>
        <Body />
        {primary && <SyncDialog />}
        {primary && <HistoryDialog />}
      </>
    )
  }

  function Body() {
    const t = useT(ctx)
    useObservable(library)
    useObservable(library.sync)
    const place = usePagePlace()
    const session = library.sessionAt(place.resource)
    useObservable(session)
    const [stored, setStored] = useSetting<string>(ctx, "mode", "live")
    const [, setLastEditor] = useViewState<string>(ctx, "editorMode", "")
    const mode = docMode(ctx, stored)
    const setMode = useCallback(
      (m: DocMode) => {
        setStored(m)
        if (m !== "preview") setLastEditor(m)
      },
      [setStored, setLastEditor],
    )
    const look = useDocumentLook(ctx)
    // «Wiki-ссылки» и смена текста ↔ умного редактора меняют оформление редактора, он пересоздаётся.
    const [wiki] = useSetting<boolean>(ctx, "wikiLinks", true)
    // Ctrl+F в просмотре: общая панель поиска (в редакторе поиск CodeMirror). Другой документ: закрыть.
    const find = useFind()
    const { show: showFind, setIndex: setFindIndex, close: closeFind } = find
    const previewRef = useRef<HTMLDivElement>(null)
    // Ревизия библиотеки: эффект ниже проверяет отложенную прокрутку при каждом её изменении.
    const revision = library.revision
    const resource = session ? `${session.file.root}/${session.file.path}` : null
    useEffect(() => closeFind(), [resource, closeFind])
    // Открыли из поиска в режиме просмотра: подсветить то же совпадение; из «Ссылок на файл» в редактор.
    useEffect(() => {
      const pending = library.pendingReveal
      if (!session || mode !== "preview" || !pending || pending.resource !== resource || session.state === null) return
      if (!pending.query) {
        setMode(editorMode(ctx))
        return
      }
      const r = library.takeReveal(session.file)!
      // Номер совпадения в просмотре ≈ число совпадений выше в тексте документа.
      const before = findInText(session.text(), r.query!, 100000).filter((m) => m.line < r.line || (m.line === r.line && m.col < r.col)).length
      showFind(r.query)
      setFindIndex(before)
    }, [session, mode, resource, setMode, revision, showFind, setFindIndex])

    // История переходов: документ, показанный в группе (заметка, картинка, PDF, другое), в неё
    // попадает; повтор текущей записи (возврат на страницу, переход «Назад») ничего не добавляет.
    const group = place.group
    const shown = place.resource && library.fileOf(place.resource) ? place.resource : null
    useEffect(() => {
      if (shown) library.nav.visit(group, shown)
    }, [group, shown])

    // Боковые кнопки мыши «назад» / «вперёд» над страницей своей группы.
    useEffect(() => {
      const mine = (e: MouseEvent) =>
        (e.button === 3 || e.button === 4) &&
        e.target instanceof Element &&
        e.target.closest("[data-ml-group]")?.getAttribute("data-ml-group") === String(group)
      const onUp = (e: MouseEvent) => {
        if (!mine(e)) return
        e.preventDefault()
        if (e.button === 3) library.goBack(group)
        else library.goForward(group)
      }
      // Нажатие и auxclick тех же кнопок: только не отдать их окну (переход по истории WebKit).
      const swallow = (e: MouseEvent) => mine(e) && e.preventDefault()
      document.addEventListener("mouseup", onUp, true)
      document.addEventListener("mousedown", swallow, true)
      document.addEventListener("auxclick", swallow, true)
      return () => {
        document.removeEventListener("mouseup", onUp, true)
        document.removeEventListener("mousedown", swallow, true)
        document.removeEventListener("auxclick", swallow, true)
      }
    }, [group])

    // Ctrl+E: просмотр ↔ редактор, Ctrl+Shift+E: текст ↔ умный редактор, Ctrl+S: сохранить сейчас,
    // Ctrl+Alt+← / →: назад / вперёд по истории переходов (Alt+← у CodeMirror занят).
    // По коду клавиши: работает и в русской раскладке.
    // Клавиши: страницы в группе в фокусе (в разделённой области копий страницы две).
    const focused = place.focused
    useEffect(() => {
      if (!focused) return
      const onKey = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey)) return
        if (e.altKey) {
          if (!e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
            e.preventDefault()
            e.stopPropagation()
            if (e.code === "ArrowLeft") library.goBack(group)
            else library.goForward(group)
          }
          return
        }
        if (e.shiftKey) {
          if (e.code === "KeyE") {
            e.preventDefault()
            setMode(mode === "source" ? "live" : "source")
          }
          return
        }
        if (e.code === "KeyF" && mode === "preview" && session) {
          e.preventDefault()
          showFind(window.getSelection()?.toString())
        } else if (e.code === "KeyE") {
          e.preventDefault()
          setMode(mode === "preview" ? editorMode(ctx) : "preview")
        } else if (e.code === "KeyS") {
          e.preventDefault()
          void session?.flush()
        }
      }
      document.addEventListener("keydown", onKey, true)
      return () => document.removeEventListener("keydown", onKey, true)
    }, [mode, setMode, session, showFind, focused, group])

    if (!session) {
      // Не заметка (картинка, PDF, другое): просмотр файла.
      const file = library.viewFileAt(place.resource)
      if (file)
        return (
          <div className="contents" data-ml-group={group}>
            <ConflictBanner file={file} />
            <FileView key={`${file.root}\0${file.path}`} file={file} />
          </div>
        )
      return <p className="text-sm text-muted-foreground">{t("noFile")}</p>
    }

    const rootName = library.roots.find((r) => r.info.path === session.file.root)?.info.name ?? ""
    const crumbs = [rootName, ...session.file.path.split("/")]
    // Своя ширина документа (меню «⋯») важнее общей настройки.
    const layout = library.docLayout(session.file) ?? look.layout
    const merge = library.sync.merge
    const merging = merge?.file.root === session.file.root && merge.file.path === session.file.path
    const modeButton = (m: DocMode, icon: React.ReactNode, key: string) => (
      <Button
        size="xs"
        variant={mode === m ? "secondary" : "ghost"}
        aria-pressed={mode === m}
        title={`${t(`mode.${m}Hint`)} (${key})`}
        data-testid={`ml-mode-${m}`}
        onClick={() => setMode(m)}
      >
        {icon} {t(`mode.${m}`)}
      </Button>
    )

    // Сведения о документе у правого края области страницы, а не колонки текста.
    return (
      <div className="flex w-full flex-1 flex-col" data-ml-group={group}>
      <div
        className={cn("mx-auto flex w-full flex-1 flex-col", layout === "column" && "max-w-3xl")}
        style={look.style}
        data-testid="ml-page"
        data-mode={mode}
        data-layout={layout}
      >
        <div className="sticky top-0 z-10 -mx-1 mb-2 flex items-center gap-3 bg-background px-1 pb-2 text-sm">
          <NavButtons />
          <div className="min-w-0 flex-1 truncate text-muted-foreground" title={session.file.path}>
            {crumbs.join(" / ")}
          </div>
          <FavoriteButton file={session.file} />
          <span className="shrink-0 text-xs text-muted-foreground" data-testid="ml-status" data-status={session.status}>
            {t(`status.${session.status}`)}
          </span>
          <div className="flex shrink-0 rounded-lg border p-0.5" role="group" aria-label={t("mode.label")}>
            {modeButton("source", <CodeIcon />, "Ctrl+Shift+E")}
            {modeButton("live", <SparklesIcon />, "Ctrl+Shift+E")}
            {modeButton("preview", <EyeIcon />, "Ctrl+E")}
          </div>
          <PageMenuButton file={session.file} />
        </div>
        <ProblemBanner session={session} />
        <ConflictBanner file={session.file} />
        {merging ? (
          <MergePanel />
        ) : session.state === null ? (
          !session.problem && <p className="text-sm text-muted-foreground">{t("status.loading")}</p>
        ) : mode !== "preview" ? (
          <Editor key={`${session.file.root}\0${session.file.path}\0${wiki}\0${mode}`} session={session} look={look.key} focus={place.focused} />
        ) : (
          <>
            <PreviewFind target={previewRef} find={find} content={session.text()} />
            <div ref={previewRef} className="relative">
              <Preview file={session.file} text={session.text()} />
            </div>
          </>
        )}
      </div>
      {session.state !== null && !merging && <StatusBar session={session} showSelection={mode !== "preview"} />}
      </div>
    )
  }
}
