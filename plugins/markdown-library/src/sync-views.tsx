/** Конфликт синхронизации (плашка и слияние) и «История версий» файла. */
import { useEffect, useRef } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { MergeView } from "@codemirror/merge"
import { EditorState } from "@codemirror/state"
import { EditorView, lineNumbers } from "@codemirror/view"
import { cn } from "cn"
import { GitCompareArrowsIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { FileRef } from "./document"
import type { Library } from "./library"
import { Modal } from "./modal"
import { useObservable } from "./observable"
import { fileKind } from "./paths"
import { formatSize, formatTime } from "./sync-format"

export function createSyncViews(ctx: PluginContext, library: Library) {
  const sync = library.sync

  /** Плашка над документом: файл правили и здесь, и на другом устройстве. */
  function ConflictBanner({ file }: { file: FileRef }) {
    const t = useT(ctx)
    useObservable(sync)
    const c = sync.conflictOf(file)
    const status = sync.statusOf(file.root)
    if (!c || !status) return null
    const merging = sync.merge?.file.root === file.root && sync.merge.file.path === file.path
    const note = fileKind(file.path) === "note"
    return (
      <div
        className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm"
        data-testid="ml-sync-conflict"
      >
        <div className="min-w-0 flex-1">
          <strong>{t("sync.conflict.title")}</strong>{" "}
          {t("sync.conflict.body", { device: sync.deviceLabel(status.account, c.device), time: formatTime(ctx.i18n.language, c.time) })}
        </div>
        {note && !merging && (
          <Button size="sm" variant="outline" data-ml-sync-merge onClick={() => void sync.startMerge(file)}>
            <GitCompareArrowsIcon /> {t("sync.conflict.merge")}
          </Button>
        )}
        <Button size="sm" variant="outline" data-ml-sync-take-remote onClick={() => void sync.resolve(file, "remote")}>
          {t("sync.conflict.takeRemote")}
        </Button>
        <Button size="sm" data-ml-sync-keep-local onClick={() => void sync.resolve(file, "local")}>
          {t("sync.conflict.keepLocal")}
        </Button>
      </div>
    )
  }

  /** Слияние: слева версия сервера, справа файл на диске — его правят, ⟲ переносит блок слева. */
  function MergePanel() {
    const t = useT(ctx)
    useObservable(sync)
    const m = sync.merge
    const host = useRef<HTMLDivElement>(null)
    const view = useRef<MergeView | null>(null)
    useEffect(() => {
      if (!m || !host.current) return
      const wrap = EditorView.lineWrapping
      const label = ctx.i18n.t("sync.merge.take")
      // Переводы строк — как в самих текстах: иначе CodeMirror сохранит CRLF как LF.
      const sep = (text: string) => EditorState.lineSeparator.of(text.includes("\r\n") ? "\r\n" : "\n")
      view.current = new MergeView({
        a: { doc: m.remote, extensions: [sep(m.remote), lineNumbers(), wrap, EditorState.readOnly.of(true), EditorView.editable.of(false)] },
        b: { doc: m.local, extensions: [sep(m.local), lineNumbers(), wrap] },
        parent: host.current,
        revertControls: "a-to-b",
        renderRevertControl: () => {
          const b = document.createElement("button")
          b.type = "button"
          b.className = "ml-merge-revert"
          b.title = label
          b.setAttribute("aria-label", label)
          b.textContent = "⟲"
          return b
        },
        gutter: true,
      })
      return () => {
        view.current?.destroy()
        view.current = null
      }
    }, [m])
    if (!m) return null
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="ml-sync-merge">
        {/* Кнопки — над колонками: длинный документ не уводит их за край окна. */}
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{t("sync.merge.title")}</span>
          <Button size="sm" variant="outline" onClick={() => sync.cancelMerge()}>
            {t("sync.merge.cancel")}
          </Button>
          <Button size="sm" data-ml-sync-merge-save onClick={() => view.current && void sync.saveMerge(view.current.b.state.sliceDoc())}>
            {t("sync.merge.save")}
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs font-medium text-muted-foreground">
          <span className="truncate">{t("sync.merge.remote")}</span>
          <span className="truncate">{t("sync.merge.local")}</span>
        </div>
        <div ref={host} className="ml-merge min-h-0 flex-1 rounded-lg border" />
      </div>
    )
  }

  /** Версии файла на сервере; заметку можно вернуть к выбранной версии. */
  function HistoryDialog() {
    const t = useT(ctx)
    useObservable(sync)
    const h = sync.history
    if (!h) return null
    const lang = ctx.i18n.language
    const status = sync.statusOf(h.file.root)
    const note = fileKind(h.file.path) === "note"
    const name = h.file.path.split("/").pop() ?? h.file.path
    const sel = h.selected
    return (
      <Modal title={t("sync.history.title", { name })} onClose={() => sync.closeHistory()} wide testId="ml-sync-history" closeLabel={t("close")}>
        {h.error && <p className="mb-2 text-sm text-destructive">{h.error}</p>}
        {h.versions === null ? (
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        ) : h.versions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("sync.history.empty")}</p>
        ) : (
          <div className="grid min-h-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
            <ul className="flex max-h-[60svh] flex-col gap-1 overflow-y-auto">
              {h.versions.map((v) => (
                <li key={v.seq}>
                  <button
                    type="button"
                    className={cn(
                      "flex w-full flex-col items-start rounded-md border px-2.5 py-1.5 text-left text-sm",
                      sel?.seq === v.seq ? "border-primary bg-muted/50" : "hover:bg-muted/40",
                    )}
                    data-ml-sync-version={v.seq}
                    onClick={() => void sync.selectVersion(v, note)}
                  >
                    <span className="flex w-full items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate">{formatTime(lang, v.time)}</span>
                      {v.head && <span className="rounded-sm bg-primary/10 px-1 text-[10px] font-medium text-primary uppercase">{t("sync.history.current")}</span>}
                      {v.conflict && (
                        <span className="rounded-sm bg-amber-500/15 px-1 text-[10px] font-medium text-amber-700 uppercase dark:text-amber-400">
                          {t("sync.history.conflict")}
                        </span>
                      )}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {status ? sync.deviceLabel(status.account, v.device) : v.device.slice(0, 8)} ·{" "}
                      {v.blob ? formatSize(lang, v.size) : t("sync.history.deleted")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex min-w-0 flex-col gap-2">
              {!sel ? (
                <p className="text-sm text-muted-foreground">{t("sync.history.pick")}</p>
              ) : !note ? (
                <p className="text-sm text-muted-foreground">{t("sync.history.noPreview")}</p>
              ) : !sel.blob ? (
                <p className="text-sm text-muted-foreground">{t("sync.history.deleted")}</p>
              ) : h.preview === null ? (
                <p className="text-sm text-muted-foreground">{t("loading")}</p>
              ) : (
                <>
                  <pre className="max-h-[52svh] overflow-auto rounded-md border bg-muted/30 p-2 text-xs whitespace-pre-wrap" data-ml-sync-preview>
                    {h.preview}
                  </pre>
                  {!sel.head && (
                    <div>
                      <Button size="sm" data-ml-sync-restore onClick={() => void sync.restore()}>
                        {t("sync.history.restore")}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </Modal>
    )
  }

  return { ConflictBanner, MergePanel, HistoryDialog }
}
