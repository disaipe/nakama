import { useEffect, useRef, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { FolderIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { shortOid } from "./format.ts"
import { useObservable } from "./observable.ts"
import { dirName, type WorktreeSource, type Worktrees } from "./worktrees.ts"

/**
 * Диалог «Новый worktree» / «Перенести worktree». Рисуется внутри страницы плагина
 * (fixed поверх окна): стили плагина действуют только в его разметке.
 */
export function createWorktreeDialog(ctx: PluginContext, worktrees: Worktrees) {
  function sourceText(t: (k: string, v?: Record<string, string>) => string, s: WorktreeSource) {
    if (s.kind === "branch") return t("worktree.fromBranch", { name: s.name })
    if (s.kind === "remote") return t("worktree.fromRemote", { name: s.short })
    return t("worktree.fromCommit", { oid: shortOid(s.oid) })
  }

  return function WorktreeDialog() {
    const t = useT(ctx)
    useObservable(worktrees)
    const f = worktrees.form
    const panel = useRef<HTMLDivElement>(null)
    const first = useRef<HTMLInputElement>(null)
    /** Имя каталога следует за именем новой ветки, пока его не правили руками. */
    const nameTouched = useRef(false)
    const opener = useRef<HTMLElement | null>(null)
    const open = f !== null
    useEffect(() => {
      if (!open) return
      nameTouched.current = false
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      first.current?.focus()
      first.current?.select()
      return () => opener.current?.focus()
    }, [open])
    if (!f) return null

    const withBranch = f.mode === "add" && f.source?.kind !== "branch"
    const branchRequired = f.mode === "add" && f.source?.kind === "remote"
    const base = f.base ?? f.defaultBase
    const canSubmit = !f.busy && !!f.name.trim() && (!branchRequired || !!f.newBranch.trim())

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        worktrees.close()
      } else if ((e.code === "Enter" || e.code === "NumpadEnter") && e.target instanceof HTMLInputElement) {
        e.preventDefault()
        void worktrees.submit()
      } else if (e.code === "Tab") {
        const items = [...(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? [])]
        if (items.length === 0) return
        const i = items.indexOf(document.activeElement as HTMLElement)
        const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1
        e.preventDefault()
        items[next].focus()
      }
    }

    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) worktrees.close()
        }}
      >
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby="git-worktree-title"
          className="flex w-full max-w-xl flex-col gap-4 rounded-xl border bg-background p-5 text-foreground shadow-lg outline-none"
          data-testid="git-worktree-dialog"
          data-mode={f.mode}
          onKeyDown={onKeyDown}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <h2 id="git-worktree-title" className="text-lg font-semibold">
                {t(f.mode === "add" ? "worktree.addTitle" : "worktree.moveTitle")}
              </h2>
              <p className="truncate text-xs text-muted-foreground">
                {f.mode === "add" && f.source ? sourceText(t, f.source) : f.path}
              </p>
            </div>
            <Button variant="ghost" size="icon-sm" title={t("close")} aria-label={t("close")} onClick={() => worktrees.close()}>
              <XIcon />
            </Button>
          </div>

          {withBranch && (
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">{t("worktree.newBranch")}</span>
              <Input
                ref={first}
                value={f.newBranch}
                placeholder={branchRequired ? "" : t("worktree.detachedPlaceholder")}
                className="font-mono"
                data-git-wt-branch
                onChange={(e) => {
                  const v = e.target.value
                  worktrees.update(nameTouched.current || !v.trim() ? { newBranch: v } : { newBranch: v, name: dirName(v) || f.name })
                }}
              />
              {!branchRequired && <span className="text-xs text-muted-foreground">{t("worktree.newBranchHint")}</span>}
            </label>
          )}

          <div className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">{t("worktree.location")}</span>
            <div className="flex min-w-0 items-center gap-2">
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={base} data-git-wt-base>
                {base}
              </span>
              {f.base !== null && f.mode === "add" && (
                <Button size="sm" variant="ghost" onClick={() => worktrees.update({ base: null })} data-git-wt-default>
                  {t("worktree.defaultBase")}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => void worktrees.pickBase()} data-git-wt-pick>
                {t("worktree.pickBase")}
              </Button>
            </div>
            <Input
              ref={withBranch ? undefined : first}
              value={f.name}
              aria-label={t("worktree.folderName")}
              placeholder={t("worktree.folderName")}
              className="font-mono"
              data-git-wt-name
              onChange={(e) => {
                nameTouched.current = true
                worktrees.update({ name: e.target.value })
              }}
            />
            <span className="truncate text-xs text-muted-foreground" title={`${base}/${f.name}`} data-git-wt-path>
              {`${base}/${f.name.trim()}`}
            </span>
          </div>

          {f.error && (
            <p className="text-sm text-destructive" role="alert" data-git-wt-error>
              {f.error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => worktrees.close()}>
              {t("cancel")}
            </Button>
            <Button disabled={!canSubmit} onClick={() => void worktrees.submit()} data-git-wt-submit>
              {t(f.mode === "add" ? "worktree.create" : "worktree.move")}
            </Button>
          </div>
        </div>
      </div>
    )
  }
}
