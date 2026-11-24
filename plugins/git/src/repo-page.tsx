import { useEffect } from "react"
import { useSetting, useT, type GitOperation, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CloudIcon, GitBranchIcon, GitBranchPlusIcon, GitCommitHorizontalIcon, FolderSearchIcon, Settings2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { createChangesPanel } from "./changes-panel.tsx"
import type { Branches } from "./branches.ts"
import type { DiffStore } from "./diff-store.ts"
import { createRefFormView } from "./ref-form.tsx"
import type { RefMenus } from "./ref-menus.ts"
import { createRepoSettingsDialog, type RepoSettings } from "./repo-settings.tsx"
import { createWorktreeDialog } from "./worktree-dialog.tsx"
import { createMergeDialog } from "./merge-dialog.tsx"
import { createRewordDialog } from "./reword-dialog.tsx"
import type { Favorites } from "./favorites.ts"
import type { Worktrees } from "./worktrees.ts"
import { controlsFor, type Sequence } from "./sequence.ts"
import { groupChanges } from "./changes.ts"
import type { Ops } from "./ops.ts"
import { createSyncBar } from "./sync-bar.tsx"
import { createDiffView } from "./diff-view.tsx"
import type { History } from "./history.ts"
import { createHistoryPanel } from "./history-panel.tsx"
import { shortOid } from "./format.ts"
import type { EditStore } from "./edits.ts"
import { useObservable } from "./observable.ts"
import { REPO_PAGE, treeName, type Repos } from "./repos.ts"
import { createHeadText, trackingText } from "./status.tsx"

export type Tab = "history" | "changes"
export const TAB_DEFAULT: Tab = "history"

/** Страница рабочего каталога (репозитория или его worktree): сводка, история, изменения. */
export function createRepoPage(
  ctx: PluginContext,
  repos: Repos,
  history: History,
  diff: DiffStore,
  ops: Ops,
  branches: Branches,
  menus: RefMenus,
  settings: RepoSettings,
  worktrees: Worktrees,
  seq: Sequence,
  favorites: Favorites,
  edits: EditStore,
) {
  const HeadText = createHeadText(ctx)
  const DiffView = createDiffView(ctx, repos, diff, seq, edits)
  const ChangesPanel = createChangesPanel(ctx, repos, diff, ops, seq, DiffView)
  const SyncBar = createSyncBar(ctx, ops)
  const HistoryPanel = createHistoryPanel(ctx, repos, history, diff, DiffView, menus, favorites)
  const RefFormView = createRefFormView(ctx, branches)
  const RepoSettingsDialog = createRepoSettingsDialog(ctx, repos, settings)
  const WorktreeDialog = createWorktreeDialog(ctx, worktrees)
  const MergeDialog = createMergeDialog(ctx, seq)
  const RewordDialog = createRewordDialog(ctx, seq)

  function Tabs({ tab, setTab, changes }: { tab: Tab; setTab: (t: Tab) => void; changes: number }) {
    const t = useT(ctx)
    const item = (id: Tab, label: string, extra?: React.ReactNode) => (
      <button
        type="button"
        role="tab"
        aria-selected={tab === id}
        className={cn(
          "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
          tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
        )}
        data-git-tab={id}
        onClick={() => {
          setTab(id)
          ctx.pages.open(REPO_PAGE) // видимость правой панели «Коммит» зависит от вкладки
        }}
      >
        {label}
        {extra}
      </button>
    )
    return (
      <div role="tablist" className="flex border-b">
        {item("history", t("tab.history"))}
        {item("changes", t("tab.changes"), changes > 0 && <span className="text-xs text-muted-foreground tabular-nums">{changes}</span>)}
      </div>
    )
  }

  /** Факт в строке сводки; подпись — подсказкой и для экранного диктора. */
  function Fact({ icon: Icon, label, children }: { icon: typeof CloudIcon; label: string; children: React.ReactNode }) {
    return (
      <span className="flex min-w-0 items-center gap-1.5" title={label}>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="sr-only">{label}</span>
        {children}
      </span>
    )
  }

  const banner = "rounded-lg border px-3 py-2 text-sm"

  /** Идёт merge/rebase/cherry-pick/revert: сколько конфликтов и что дальше. */
  function OperationBanner({ path, operation, conflicts }: { path: string; operation: GitOperation; conflicts: number }) {
    const t = useT(ctx)
    useObservable(seq)
    const can = controlsFor(operation, conflicts)
    return (
      <div
        className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm"
        role="status"
        data-testid="git-operation"
        data-operation={operation}
        data-conflicts={conflicts}
      >
        <span className="min-w-0 flex-1">
          <span className="font-medium">{t(`operation.${operation}`)}</span>
          {" — "}
          {conflicts > 0 ? t("operation.conflicts", { n: conflicts }) : t("operation.resolved")}
        </span>
        {can.continue && (
          <Button size="sm" disabled={seq.busy} data-git-op-control="continue" onClick={() => void seq.control(path, "continue")}>
            {t("operation.continue")}
          </Button>
        )}
        {can.skip && (
          <Button size="sm" variant="outline" disabled={seq.busy} data-git-op-control="skip" onClick={() => void seq.control(path, "skip")}>
            {t("operation.skip")}
          </Button>
        )}
        {can.abort && (
          <Button size="sm" variant="outline" disabled={seq.busy} data-git-op-control="abort" onClick={() => void seq.control(path, "abort")}>
            {t("operation.abort")}
          </Button>
        )}
      </div>
    )
  }

  return function RepoPage() {
    const t = useT(ctx)
    useObservable(repos)
    const [tab, setTab] = useSetting<Tab>(ctx, "tab", TAB_DEFAULT)
    const current = repos.current
    const path = current?.tree.wt.exists ? current.tree.wt.path : null
    useEffect(() => {
      if (path && tab === "history") history.open(path)
    }, [path, tab])
    if (!current) {
      return (
        <div className="flex flex-col items-start gap-2" data-testid="git-page" data-status="empty">
          <p className="text-sm text-muted-foreground">{t("page.empty")}</p>
          <Button size="sm" variant="outline" onClick={() => void repos.add()}>
            {t("addRepo")}
          </Button>
        </div>
      )
    }
    const { repo, tree } = current
    const { info } = tree
    const exists = repo.repo.exists && tree.wt.exists
    const error = repo.error ?? tree.error
    const conflicts = groupChanges(tree.status?.files ?? []).conflicts.length
    return (
      <div
        className="flex w-full min-w-0 flex-col gap-4"
        data-testid="git-page"
        data-repo={repo.repo.path}
        data-worktree={tree.wt.path}
        data-status={!exists ? "missing" : error ? "error" : info ? "ready" : "loading"}
      >
        <div className="relative flex min-w-0 flex-col gap-1 pr-9">
          {exists && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="absolute top-0 right-0"
              title={t("settings.button")}
              aria-label={t("settings.button")}
              data-git-settings
              onClick={() => settings.open(tree.wt.path)}
            >
              <Settings2Icon />
            </Button>
          )}
          <h2 className="truncate text-lg font-semibold">
            {treeName(tree)}
            {!tree.wt.main && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                {t("worktreeOf", { name: repo.repo.name })}
              </span>
            )}
          </h2>
          {/* Путь — кнопкой: открыть каталог в файловом менеджере. */}
          <button
            type="button"
            className="group/path flex max-w-full min-w-0 items-center gap-1 self-start rounded-sm text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
            title={t("page.revealHint", { path: tree.wt.path })}
            disabled={!exists}
            data-git-reveal
            onClick={() => void repos.reveal(tree.wt.path)}
          >
            <span className="truncate">{tree.wt.path}</span>
            {exists && <FolderSearchIcon className="size-3.5 shrink-0 opacity-60 group-hover/path:opacity-100" />}
          </button>
          {info && (
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <Fact icon={GitBranchIcon} label={t("page.branch")}>
                <HeadText info={info} className="font-medium" />
                {!info.head.branch && <span className="text-muted-foreground">({t("detached")})</span>}
              </Fact>
              <Fact icon={CloudIcon} label={t("page.upstream")}>
                <span className="truncate" data-testid="git-tracking">
                  {trackingText(ctx, info)}
                </span>
              </Fact>
              <Fact icon={GitCommitHorizontalIcon} label={t("page.head")}>
                {info.head.oid ? (
                  <span className="font-mono" title={info.head.oid}>
                    {shortOid(info.head.oid)}
                  </span>
                ) : (
                  <span className="text-muted-foreground">{t("unborn")}</span>
                )}
              </Fact>
            </div>
          )}
        </div>
        {exists && info && <SyncBar tree={tree} />}
        {!exists && <div className={cn(banner, "border-destructive/40 text-destructive")}>{t("page.missing")}</div>}
        {error && <div className={cn(banner, "border-destructive/40 text-destructive")}>{error}</div>}
        {exists && info && !info.head.branch && info.head.oid && (
          <div className={cn(banner, "flex flex-wrap items-center gap-2 border-amber-500/50 bg-amber-500/10")} data-testid="git-detached">
            <span className="min-w-0 flex-1">{t("detachedBanner", { oid: shortOid(info.head.oid) })}</span>
            <Button size="sm" variant="outline" data-git-detached-branch onClick={() => branches.openForm("branch", tree.wt.path, info.head.oid!)}>
              <GitBranchPlusIcon />
              {t("menu.newBranchHere")}
            </Button>
          </div>
        )}
        {exists && <RefFormView path={tree.wt.path} />}
        {info?.operation && <OperationBanner path={tree.wt.path} operation={info.operation} conflicts={conflicts} />}
        {exists && <Tabs tab={tab} setTab={setTab} changes={tree.status?.files.length ?? 0} />}
        {exists && (tab === "history" ? <HistoryPanel /> : <ChangesPanel tree={tree} />)}
        <RepoSettingsDialog />
        <WorktreeDialog />
        <MergeDialog />
        <RewordDialog />
      </div>
    )
  }
}
