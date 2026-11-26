import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, CloudDownloadIcon, CloudIcon, LoaderIcon, RefreshCwIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useObservable } from "./observable.ts"
import { PUSH_FLAG, PUSH_VARIANTS, pushFlagList, type Choosing, type Ops, type ProblemAction } from "./ops.ts"
import type { TreeState } from "./repos.ts"

/** Fetch / Pull / Push / Sync рабочего каталога, ход операции с отменой и плашка ошибки. */
export function createSyncBar(ctx: PluginContext, ops: Ops) {
  function actionLabel(t: (k: string, v?: Record<string, string | number>) => string, a: ProblemAction) {
    switch (a.kind) {
      case "publish":
        return t("action.publish", { remote: a.remote })
      case "pullAndPush":
        return t("action.pullAndPush")
      case "forcePush":
        return t("action.forcePush")
      case "pull":
        return t(a.mode === "rebase" ? "action.pullRebase" : "action.pullMerge")
      case "showChanges":
        return t("action.showChanges")
    }
  }

  function ProblemBanner({ path }: { path: string }) {
    const t = useT(ctx)
    const [open, setOpen] = useState(false)
    const p = ops.problems.get(path)
    if (!p) return null
    const key = `problem.${p.code}`
    // «failed» — общий текст с названием операции (у него есть свой ключ, но с подстановкой {{op}}).
    const text = p.code === "failed" || ctx.i18n.t(key) === key ? t("problem.failed", { op: t(`op.${p.op}`) }) : t(key)
    return (
      <div
        className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm"
        role="alert"
        data-testid="git-problem"
        data-code={p.code}
        data-op={p.op}
      >
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1">{text}</p>
          <Button variant="ghost" size="icon-xs" title={t("problem.dismiss")} aria-label={t("problem.dismiss")} onClick={() => ops.dismiss(path)}>
            <XIcon />
          </Button>
        </div>
        {(p.actions.length > 0 || p.detail) && (
          <div className="flex flex-wrap items-center gap-2">
            {p.actions.map((a, i) => (
              <Button
                key={i}
                size="sm"
                variant={a.kind === "forcePush" ? "destructive" : i === 0 ? "default" : "outline"}
                data-git-problem-action={a.kind}
                onClick={() => void ops.act(path, a)}
              >
                {actionLabel(t, a)}
              </Button>
            ))}
            {p.detail && (
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
                {t(open ? "problem.hideDetails" : "problem.details")}
              </Button>
            )}
          </div>
        )}
        {open && (
          <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap" data-testid="git-problem-detail">
            {p.detail}
          </pre>
        )}
      </div>
    )
  }

  /** Список «Отправить в / Получить из» под кнопкой; ↑↓, Enter, Esc, клик мимо — закрыть. */
  function Chooser({ c }: { c: Choosing }) {
    const t = useT(ctx)
    const box = useRef<HTMLDivElement>(null)
    const flags = pushFlagList(c.flags)
    useEffect(() => {
      box.current?.querySelector<HTMLElement>("[data-git-choice]")?.focus()
      const onDown = (e: MouseEvent) => {
        if (!box.current?.contains(e.target as Node)) ops.closeChooser()
      }
      document.addEventListener("mousedown", onDown, true)
      return () => document.removeEventListener("mousedown", onDown, true)
    }, [])
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        ops.closeChooser()
        return
      }
      if (e.code !== "ArrowDown" && e.code !== "ArrowUp") return
      const items = [...(box.current?.querySelectorAll<HTMLElement>("[data-git-choice]:not(:disabled)") ?? [])]
      const i = items.indexOf(document.activeElement as HTMLElement)
      items[(i + (e.code === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
      e.preventDefault()
    }
    return (
      <div
        ref={box}
        role="menu"
        aria-label={t(`choose.${c.op}`)}
        className="absolute top-full left-0 z-30 mt-1 flex w-72 flex-col rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
        data-testid="git-remote-chooser"
        data-op={c.op}
        onKeyDown={onKeyDown}
      >
        <p className="px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">{t(`choose.${c.op}`)}</p>
        {c.remotes.map((r) => (
          <button
            key={r}
            type="button"
            role="menuitem"
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted"
            data-git-choice
            data-git-remote-choice={r}
            onClick={() => void ops.chosen(r)}
          >
            <CloudIcon className="size-3.5 shrink-0 opacity-60" />
            <span className="min-w-0 flex-1 truncate">{r}</span>
            {r === c.current && <CheckIcon className="size-3.5 shrink-0 opacity-70" aria-label={t("choose.tracked")} />}
          </button>
        ))}
        {c.op === "push" && (
          <>
            <div role="separator" className="-mx-1 my-1 h-px bg-border" />
            <p className="px-2 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">{t("push.variants")}</p>
            {PUSH_VARIANTS.map((v) => (
              <button
                key={v}
                type="button"
                role="menuitemcheckbox"
                aria-checked={!!c.flags[v]}
                className={cn(
                  "flex h-7 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted",
                  v === "forceWithLease" && "text-destructive",
                )}
                title={t(`push.${v}.hint`)}
                data-git-choice
                data-git-push-variant={v}
                onClick={() => ops.togglePushFlag(v)}
              >
                <CheckIcon className={cn("size-3.5 shrink-0", !c.flags[v] && "invisible")} />
                <span className="min-w-0 flex-1 truncate">{t(`push.${v}`)}</span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{PUSH_FLAG[v]}</span>
              </button>
            ))}
            <button
              type="button"
              role="menuitem"
              disabled={flags.length === 0}
              className="mt-1 flex h-7 items-center gap-2 rounded-md bg-primary px-2 text-left text-sm text-primary-foreground outline-none hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
              title={flags.join(" ")}
              data-git-choice
              data-git-push-with-flags
              onClick={() => void ops.pushWithFlags(c.path)}
            >
              <ArrowUpIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t("push.withFlags")}</span>
            </button>
            <p className="px-2 pt-1 pb-0.5 text-xs text-muted-foreground" data-git-push-flags-hint>
              {t(flags.length === 0 ? "push.flagsNone" : "push.flagsHint")}
            </p>
          </>
        )}
      </div>
    )
  }

  return function SyncBar({ tree }: { tree: TreeState }) {
    const t = useT(ctx)
    useObservable(ops)
    const path = tree.wt.path
    const run = ops.running.get(path)
    const up = tree.info?.upstream ?? null
    const branch = tree.info?.head.branch ?? null
    const busy = !!run
    const net = run && run.kind !== "commit"
    const opText = run && (run.step ? t(`op.${run.step}`) : t(`op.${run.kind}`))
    const choosing = ops.choosing?.path === path ? ops.choosing : null
    /** Кнопка операции и стрелка ▾ «выбрать удалённый»; под ними — список. */
    // Функция, а не компонент: компонент, объявленный при отрисовке, пересоздавался бы каждый раз.
    const split = (op: "push" | "pull", disabled: boolean, children: React.ReactNode) => (
      <div className="relative flex">
        {children}
        <Button
          size="sm"
          variant="outline"
          className="-ml-px rounded-l-none px-1"
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={choosing?.op === op}
          title={t(`choose.${op}`)}
          aria-label={t(`choose.${op}`)}
          data-git-op-choose={op}
          onClick={() => (choosing?.op === op ? ops.closeChooser() : void ops.choose(path, op))}
        >
          <ChevronDownIcon />
        </Button>
        {choosing?.op === op && <Chooser c={choosing} />}
      </div>
    )
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="git-sync" data-running={run?.kind} data-step={run?.step}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={busy} title={t("sync.fetchHint")} data-git-op="fetch" onClick={() => void ops.fetch(path)}>
            <CloudDownloadIcon />
            {t("op.fetch")}
          </Button>
          {split(
            "pull",
            busy || !branch,
            <Button
              size="sm"
              variant="outline"
              className="rounded-r-none"
              disabled={busy || !branch}
              title={up ? t("sync.pullHint", { name: up.name }) : t("sync.pullChoose")}
              data-git-op="pull"
              onClick={() => void ops.pull(path)}
            >
              <ArrowDownIcon />
              {t("op.pull")}
              {up && up.behind > 0 && <span className="tabular-nums">{up.behind}</span>}
            </Button>,
          )}
          {split(
            "push",
            busy || !branch,
            <Button
              size="sm"
              variant="outline"
              className="rounded-r-none"
              disabled={busy || !branch}
              title={up ? t("sync.pushHint", { name: up.name }) : t("sync.publishHint")}
              data-git-op="push"
              onClick={() => void ops.push(path)}
            >
              <ArrowUpIcon />
              {t("op.push")}
              {up && up.ahead > 0 && <span className="tabular-nums">{up.ahead}</span>}
            </Button>,
          )}
          <div className="relative">
            <Button size="sm" variant="outline" disabled={busy || !branch} title={t("sync.syncHint")} data-git-op="sync" onClick={() => void ops.sync(path)}>
              <RefreshCwIcon className={cn(net && "animate-spin")} />
              {t("op.sync")}
            </Button>
            {choosing?.op === "sync" && <Chooser c={choosing} />}
          </div>
          {run && (
            <div className="flex min-w-0 flex-1 items-center gap-2 pl-2 text-xs text-muted-foreground" aria-live="polite" data-testid="git-progress">
              <LoaderIcon className="size-3.5 shrink-0 animate-spin" />
              <span className="shrink-0">{opText}</span>
              <span className="min-w-0 truncate font-mono" title={run.progress}>
                {run.progress}
              </span>
              <Button size="sm" variant="ghost" className="ml-auto" data-git-cancel onClick={() => ops.cancel(path)}>
                {t("cancel")}
              </Button>
            </div>
          )}
        </div>
        <ProblemBanner path={path} />
      </div>
    )
  }
}
