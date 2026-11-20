import { useEffect, useState, type KeyboardEvent } from "react"
import { useT, type GitCommitFile, type GitStash, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ArchiveIcon, ArchiveRestoreIcon, ChevronRightIcon, PackageOpenIcon, Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { fileName, dirName } from "./changes.ts"
import type { DiffStore } from "./diff-store.ts"
import { useObservable } from "./observable.ts"
import { stashTitle, type Sequence } from "./sequence.ts"
import type { TreeState } from "./repos.ts"

/** Раздел «Stash» под изменениями: спрятать, список записей, их файлы и diff. */
export function createStashPanel(ctx: PluginContext, seq: Sequence, diff: DiffStore) {
  function StashForm({ root, onDone }: { root: string; onDone: () => void }) {
    const t = useT(ctx)
    const [message, setMessage] = useState("")
    const [untracked, setUntracked] = useState(true)
    const [busy, setBusy] = useState(false)
    const save = async () => {
      setBusy(true)
      const ok = await seq.stashPush(root, { message: message.trim() || undefined, includeUntracked: untracked })
      setBusy(false)
      if (ok) onDone()
    }
    return (
      <div
        className="flex flex-col gap-2 rounded-lg border p-2"
        data-testid="git-stash-form"
        onKeyDown={(e: KeyboardEvent) => {
          if (e.code === "Enter" || e.code === "NumpadEnter") {
            e.preventDefault()
            void save()
          } else if (e.code === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            onDone()
          }
        }}
      >
        <Input
          autoFocus
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t("stash.messagePlaceholder")}
          aria-label={t("stash.message")}
          className="h-8"
          data-git-stash-message
        />
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} data-git-stash-untracked />
          {t("stash.includeUntracked")}
        </label>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onDone}>
            {t("cancel")}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void save()} data-git-stash-save>
            {t("stash.save")}
          </Button>
        </div>
      </div>
    )
  }

  function StashRow({ root, entry }: { root: string; entry: GitStash }) {
    const t = useT(ctx)
    useObservable(diff)
    const [open, setOpen] = useState(false)
    const [files, setFiles] = useState<GitCommitFile[] | null>(null)
    useEffect(() => {
      if (!open || files) return
      let live = true
      ctx.git
        .commit(root, entry.oid)
        .then((c) => live && setFiles(c.files))
        .catch(() => live && setFiles([]))
      return () => {
        live = false
      }
    }, [open, files, root, entry.oid])
    const title = stashTitle(entry.message)
    const when = new Date(entry.time * 1000).toLocaleString(ctx.i18n.language, { dateStyle: "short", timeStyle: "short" })
    const act = (action: "apply" | "pop" | "drop", label: string, Icon: typeof ArchiveIcon) => (
      <Button
        variant="ghost"
        size="icon-xs"
        title={label}
        aria-label={`${label}: ${title}`}
        data-git-stash-action={action}
        onClick={(e) => {
          e.stopPropagation()
          void seq.stashAction(root, entry, action)
        }}
      >
        <Icon />
      </Button>
    )
    return (
      <div className="flex min-w-0 flex-col" data-git-stash={entry.index} data-oid={entry.oid}>
        <div
          role="button"
          tabIndex={0}
          aria-expanded={open}
          className="group/row flex h-7 min-w-0 cursor-default items-center gap-1.5 rounded-md pr-1 pl-1 text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          title={entry.message}
          onClick={() => setOpen(!open)}
          onKeyDown={(e) => {
            if (e.code === "Enter" || e.code === "Space") {
              e.preventDefault()
              setOpen(!open)
            }
          }}
        >
          <ChevronRightIcon className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{when}</span>
          <span className="flex shrink-0 items-center opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
            {act("apply", t("stash.apply"), ArchiveRestoreIcon)}
            {act("pop", t("stash.pop"), PackageOpenIcon)}
            {act("drop", t("stash.drop"), Trash2Icon)}
          </span>
        </div>
        {open && files === null && <p className="py-1 pl-7 text-xs text-muted-foreground">{t("loading")}</p>}
        {open &&
          files?.map((f) => {
            const target = diff.target
            const selected = !!target && target.kind === "commit" && target.oid === entry.oid && target.file === f.path
            return (
              <button
                key={f.path}
                type="button"
                className={cn(
                  "flex h-7 min-w-0 items-center gap-2 rounded-md pr-1 pl-7 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "bg-accent text-accent-foreground" : "hover:bg-muted",
                )}
                title={f.path}
                data-git-stash-file={f.path}
                onClick={() => diff.open({ path: root, kind: "commit", oid: entry.oid, file: f.path, origPath: f.origPath, stash: true })}
              >
                <span className="w-4 shrink-0 text-center font-mono text-xs font-semibold">{f.status}</span>
                <span className="truncate">{fileName(f.path)}</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">{dirName(f.path)}</span>
              </button>
            )
          })}
      </div>
    )
  }

  return function StashPanel({ tree }: { tree: TreeState }) {
    const t = useT(ctx)
    useObservable(seq)
    const root = tree.wt.path
    const [form, setForm] = useState(false)
    // Состояние каталога обновилось (stash, checkout, коммит) — список перечитать.
    useEffect(() => {
      void seq.loadStashes(root)
    }, [root, tree.info, tree.status])
    const list = seq.stashes.get(root) ?? []
    const changes = tree.status?.files.length ?? 0
    return (
      <div className="flex min-w-0 flex-col gap-1" data-testid="git-stash" data-count={list.length}>
        <div className="flex h-7 items-center gap-2 pr-1 pl-2 text-xs font-medium text-muted-foreground">
          <span>{t("stash.title")}</span>
          {list.length > 0 && <span className="tabular-nums">{list.length}</span>}
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-6 px-2 text-xs"
            disabled={changes === 0 || form}
            title={t("stash.pushHint")}
            data-git-stash-push
            onClick={() => setForm(true)}
          >
            <ArchiveIcon />
            {t("stash.push")}
          </Button>
        </div>
        {form && <StashForm root={root} onDone={() => setForm(false)} />}
        {list.length === 0 && !form && <p className="pl-2 text-xs text-muted-foreground">{t("stash.empty")}</p>}
        {list.map((s) => (
          <StashRow key={s.oid} root={root} entry={s} />
        ))}
      </div>
    )
  }
}
