import { useEffect, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { CheckIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useObservable } from "./observable.ts"
import type { Ops } from "./ops.ts"
import type { TreeState } from "./repos.ts"

/** Длиннее — заголовок коммита обрезается в большинстве инструментов. */
const SUBJECT_LIMIT = 72

/** Поле сообщения и кнопка «Коммит» над списком изменений. */
export function createCommitBox(ctx: PluginContext, ops: Ops) {
  return function CommitBox({ tree, staged }: { tree: TreeState; staged: number }) {
    const t = useT(ctx)
    useObservable(ops)
    const path = tree.wt.path
    const [message, setMessage] = useState(() => ops.drafts.get(path) ?? "")
    const [amend, setAmend] = useState(false)
    const revision = ops.draftRevision
    // Другой рабочий каталог — его черновик; черновик подставили снаружи — перечитать.
    useEffect(() => {
      setMessage(ops.drafts.get(path) ?? "")
      setAmend(false)
    }, [path, revision])
    const change = (text: string) => {
      setMessage(text)
      ops.drafts.set(path, text)
    }
    const running = ops.running.get(path)
    const unborn = !tree.info?.head.oid
    const subject = message.split("\n")[0]
    const empty = message.trim() === ""
    const nothing = staged === 0 && !amend
    const conflicts = tree.status?.files.some((f) => f.kind === "unmerged") ?? false
    const disabled = !!running || empty || nothing || conflicts
    const submit = async () => {
      if (disabled) return
      if (await ops.commit(path, message, amend)) {
        setMessage("")
        setAmend(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      // По физической клавише: в любой раскладке.
      if ((e.ctrlKey || e.metaKey) && (e.code === "Enter" || e.code === "NumpadEnter")) {
        e.preventDefault()
        void submit()
      }
    }
    const toggleAmend = async () => {
      const next = !amend
      setAmend(next)
      if (next && message.trim() === "") change(await ops.lastMessage(path))
    }
    // Изменений нет вовсе — об этом уже говорит список; подсказка нужна, когда есть что подготовить.
    const changed = (tree.status?.files.length ?? 0) > 0
    const hint = conflicts ? t("commitBox.conflicts") : nothing && changed ? t("commitBox.nothing") : null
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="git-commit-box">
        <Textarea
          value={message}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t(amend ? "commitBox.placeholderAmend" : "commitBox.placeholder")}
          aria-label={t("commitBox.label")}
          className="max-h-60 font-mono text-xs md:text-xs"
          rows={3}
          disabled={!!running}
          data-git-message
        />
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn("text-xs tabular-nums", subject.length > SUBJECT_LIMIT ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")}
            title={t("commitBox.subjectHint", { n: SUBJECT_LIMIT })}
            data-git-subject-length={subject.length}
          >
            {subject.length}/{SUBJECT_LIMIT}
          </span>
          <Button
            size="sm"
            variant={amend ? "secondary" : "ghost"}
            aria-pressed={amend}
            disabled={unborn || !!running}
            title={t("commitBox.amendHint")}
            className="ml-auto"
            data-git-amend
            onClick={() => void toggleAmend()}
          >
            {t("commitBox.amend")}
          </Button>
          <Button size="sm" disabled={disabled} title={t("commitBox.shortcut")} data-git-commit-button onClick={() => void submit()}>
            <CheckIcon />
            {t(amend ? "commitBox.amendButton" : "commitBox.button")}
            {staged > 0 && <span className="tabular-nums opacity-80">{staged}</span>}
          </Button>
        </div>
        {hint && (
          <p className="text-xs text-muted-foreground" data-testid="git-commit-hint">
            {hint}
          </p>
        )}
      </div>
    )
  }
}
