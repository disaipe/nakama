import { useEffect, useRef, type KeyboardEvent } from "react"
import { useT, type GitMergeMode, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useObservable } from "./observable.ts"
import { MERGE_MODES, type Sequence } from "./sequence.ts"

/**
 * Диалог «Слияние»: режим (перемотка, коммит слияния, squash) и «не создавать коммит».
 * Рисуется внутри страницы плагина (fixed поверх окна): стили плагина действуют только в его разметке.
 */
export function createMergeDialog(ctx: PluginContext, seq: Sequence) {
  return function MergeDialog() {
    const t = useT(ctx)
    useObservable(seq)
    const f = seq.mergeForm
    const panel = useRef<HTMLDivElement>(null)
    const opener = useRef<HTMLElement | null>(null)
    const open = f !== null
    useEffect(() => {
      if (!open) return
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      panel.current?.querySelector<HTMLElement>("[data-git-merge-submit]")?.focus()
      return () => opener.current?.focus()
    }, [open])
    if (!f) return null

    const vars = { name: f.label, into: f.into }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        seq.closeMerge()
      } else if ((e.code === "Enter" || e.code === "NumpadEnter") && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault()
        void seq.submitMerge()
      } else if (e.code === "Tab") {
        const items = [...(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? [])]
        if (items.length === 0) return
        const i = items.indexOf(document.activeElement as HTMLElement)
        const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1
        e.preventDefault()
        items[next].focus()
      }
    }

    const option = (mode: GitMergeMode) => (
      <label
        key={mode}
        className={cn(
          "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm",
          f.mode === mode ? "border-primary bg-muted/50" : "hover:bg-muted/40",
        )}
      >
        <input
          type="radio"
          name="git-merge-mode"
          className="mt-0.5"
          checked={f.mode === mode}
          onChange={() => seq.updateMerge({ mode })}
          data-git-merge-mode={mode}
        />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">{t(`merge.mode.${mode}`)}</span>
          <span className="text-xs text-muted-foreground">{t(`merge.mode.${mode}Hint`, vars)}</span>
        </span>
      </label>
    )

    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) seq.closeMerge()
        }}
      >
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby="git-merge-title"
          className="flex w-full max-w-lg flex-col gap-4 rounded-xl border bg-background p-5 text-foreground shadow-lg outline-none"
          data-testid="git-merge-dialog"
          onKeyDown={onKeyDown}
        >
          <div className="flex items-start gap-2">
            <h2 id="git-merge-title" className="min-w-0 flex-1 text-lg font-semibold break-words">
              {t("merge.title", vars)}
            </h2>
            <Button variant="ghost" size="icon-sm" title={t("close")} aria-label={t("close")} onClick={() => seq.closeMerge()}>
              <XIcon />
            </Button>
          </div>

          <div role="radiogroup" aria-label={t("merge.mode")} className="flex flex-col gap-2">
            {MERGE_MODES.map(option)}
          </div>

          {f.mode !== "squash" && (
            <label className="flex cursor-pointer items-start gap-2.5 px-3 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={f.noCommit}
                onChange={(e) => seq.updateMerge({ noCommit: e.target.checked })}
                data-git-merge-no-commit
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">{t("merge.noCommit")}</span>
                <span className="text-xs text-muted-foreground">{t("merge.noCommitHint")}</span>
              </span>
            </label>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => seq.closeMerge()}>
              {t("cancel")}
            </Button>
            <Button disabled={seq.busy} onClick={() => void seq.submitMerge()} data-git-merge-submit>
              {t("merge.submit")}
            </Button>
          </div>
        </div>
      </div>
    )
  }
}
