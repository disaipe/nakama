import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { GitBranchPlusIcon, TagIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { Branches } from "./branches.ts"
import { useObservable } from "./observable.ts"

/** Форма «Новая ветка / Новый тег» над вкладками страницы: имя, переключиться или сообщение тега. */
export function createRefFormView(ctx: PluginContext, branches: Branches) {
  return function RefFormView({ path }: { path: string }) {
    const t = useT(ctx)
    useObservable(branches)
    const f = branches.form
    const [name, setName] = useState("")
    const [doSwitch, setSwitch] = useState(true)
    const [message, setMessage] = useState("")
    const input = useRef<HTMLInputElement>(null)
    const key = f ? `${f.kind}\0${f.oid}` : ""
    // Каждая новая форма — с чистыми полями (компонент остаётся смонтированным между формами).
    useEffect(() => {
      setName("")
      setMessage("")
      setSwitch(true)
      input.current?.focus()
    }, [key])
    if (!f || f.path !== path) return null
    const submit = () => void branches.submit(name, { switch: doSwitch, message })
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        branches.closeForm()
      } else if ((e.code === "Enter" || e.code === "NumpadEnter") && (e.target instanceof HTMLInputElement || e.ctrlKey)) {
        e.preventDefault()
        submit()
      }
    }
    const Icon = f.kind === "branch" ? GitBranchPlusIcon : TagIcon
    return (
      <div
        className="flex min-w-0 flex-col gap-2 rounded-lg border bg-muted/30 px-3 py-2"
        data-testid="git-ref-form"
        data-kind={f.kind}
        onKeyDown={onKeyDown}
      >
        <p className="flex items-center gap-2 text-sm font-medium">
          <Icon className="size-4 text-muted-foreground" />
          {t(f.kind === "branch" ? "form.newBranch" : "form.newTag", { from: f.from })}
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Input
            ref={input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t(f.kind === "branch" ? "form.branchName" : "form.tagName")}
            aria-label={t(f.kind === "branch" ? "form.branchName" : "form.tagName")}
            aria-invalid={!!f.error}
            className="h-7 max-w-80 flex-1 font-mono text-xs md:text-xs"
            disabled={f.busy}
            data-git-ref-name
          />
          {f.kind === "branch" && (
            <Button size="sm" variant={doSwitch ? "secondary" : "ghost"} aria-pressed={doSwitch} data-git-ref-switch onClick={() => setSwitch(!doSwitch)}>
              {t("form.switch")}
            </Button>
          )}
          <Button size="sm" disabled={!name.trim() || f.busy} data-git-ref-create onClick={submit}>
            {t("form.create")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => branches.closeForm()}>
            {t("cancel")}
          </Button>
        </div>
        {f.kind === "tag" && (
          <Textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t("form.tagMessage")}
            aria-label={t("form.tagMessage")}
            className="max-h-40 min-h-12 font-mono text-xs md:text-xs"
            rows={2}
            disabled={f.busy}
            data-git-ref-message
          />
        )}
        {f.error && (
          <p className="text-xs text-destructive" role="alert" data-testid="git-ref-error">
            {f.error}
          </p>
        )}
      </div>
    )
  }
}
