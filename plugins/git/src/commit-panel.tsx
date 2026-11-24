import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CopyIcon, PencilIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fileName, toneOf } from "./changes.ts"
import { shortOid } from "./format.ts"
import type { DiffStore } from "./diff-store.ts"
import type { History } from "./history.ts"
import { useObservable } from "./observable.ts"
import type { Repos } from "./repos.ts"
import type { Sequence } from "./sequence.ts"

/** Правая панель «Коммит»: подробности выбранного в истории коммита. */
export function createCommitPanel(ctx: PluginContext, repos: Repos, history: History, diff: DiffStore, seq: Sequence) {
  function Person({ label, name, email, time }: { label: string; name: string; email: string; time: number }) {
    const date = new Intl.DateTimeFormat(ctx.i18n.language, { dateStyle: "medium", timeStyle: "short" })
    return (
      <div className="min-w-0 text-xs">
        <span className="text-sidebar-foreground/60">{label} </span>
        <span className="font-medium" title={email}>
          {name}
        </span>
        <div className="text-sidebar-foreground/60 tabular-nums">{date.format(new Date(time * 1000))}</div>
      </div>
    )
  }

  return function CommitPanel() {
    const t = useT(ctx)
    useObservable(history)
    useObservable(diff)
    useObservable(seq)
    const d = history.details
    if (!history.selected) return <p className="px-2 py-1 text-xs text-sidebar-foreground/60">{t("commit.none")}</p>
    if (history.detailsError) return <p className="px-2 py-1 text-xs text-destructive">{history.detailsError}</p>
    if (!d) return <p className="px-2 py-1 text-xs text-sidebar-foreground/60">{t("loading")}</p>
    const [subject, ...body] = d.message.split("\n")
    const text = body.join("\n").trim()
    const sameCommitter = d.committer === d.author && d.committerEmail === d.authorEmail && d.commitTime === d.authorTime
    return (
      <div className="flex min-w-0 flex-col gap-3 px-2 py-1 text-sm" data-testid="git-commit" data-oid={d.oid}>
        <div className="min-w-0">
          <div className="flex items-start gap-1">
            <p className="min-w-0 flex-1 font-medium break-words">{subject}</p>
            {/* Как в меню коммита: только неотправленный коммит текущей ветки. */}
            {history.path && history.local.includes(d.oid) && seq.branchOf(history.path) && (
              <Button
                variant="ghost"
                size="icon-xs"
                className="-mt-0.5 shrink-0"
                title={t("reword.edit")}
                aria-label={t("reword.edit")}
                disabled={seq.operationOf(history.path) !== null || seq.busy}
                data-git-reword
                onClick={() => history.path && void seq.openReword(history.path, d.oid)}
              >
                <PencilIcon />
              </Button>
            )}
          </div>
          {text && <p className="mt-1 text-xs whitespace-pre-wrap break-words text-sidebar-foreground/80">{text}</p>}
        </div>
        <div className="flex items-center gap-1">
          <span className="min-w-0 truncate font-mono text-xs" title={d.oid}>
            {d.oid}
          </span>
          <Button variant="ghost" size="icon-xs" title={t("menu.copyHash")} aria-label={t("menu.copyHash")} onClick={() => void repos.copy(d.oid, "copiedHash")}>
            <CopyIcon />
          </Button>
        </div>
        <Person label={t("commit.author")} name={d.author} email={d.authorEmail} time={d.authorTime} />
        {!sameCommitter && <Person label={t("commit.committer")} name={d.committer} email={d.committerEmail} time={d.commitTime} />}
        {d.parents.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 text-xs">
            <span className="text-sidebar-foreground/60">{t(d.parents.length > 1 ? "commit.parents" : "commit.parent")}</span>
            {d.parents.map((p) => (
              <button
                key={p}
                type="button"
                className="rounded px-1 font-mono hover:bg-sidebar-accent"
                title={p}
                data-git-parent={p}
                onClick={() => void history.select(p)}
              >
                {shortOid(p)}
              </button>
            ))}
          </div>
        )}
        <div className="flex min-w-0 flex-col">
          <p className="pb-1 text-xs font-medium text-sidebar-foreground/60">
            {t("commit.files", { n: d.files.length })}
          </p>
          {d.files.map((f) => {
            const selected = diff.target?.kind === "commit" && diff.target.oid === d.oid && diff.target.file === f.path
            return (
              <button
                type="button"
                key={`${f.status}${f.path}`}
                aria-pressed={selected}
                className={cn(
                  "flex h-6 min-w-0 items-center gap-2 rounded px-1 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
                )}
                title={f.origPath ? `${f.path}\n${t("renamedFrom", { path: f.origPath })}` : f.path}
                data-git-commit-file={f.path}
                data-code={f.status}
                onClick={() => {
                  if (!history.path) return
                  diff.open({ path: history.path, kind: "commit", oid: d.oid, file: f.path, origPath: f.origPath })
                }}
              >
                <span className={cn("w-3 shrink-0 text-center font-mono font-semibold", `git-tone-${toneOf(f.status)}`)}>
                  {f.status}
                </span>
                <span className="truncate">{fileName(f.path)}</span>
                <span className="min-w-0 truncate text-sidebar-foreground/50">{f.path.slice(0, -fileName(f.path).length - 1)}</span>
              </button>
            )
          })}
        </div>
      </div>
    )
  }
}
