import { useState, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { Sequence } from "./sequence.ts"

/** Форма «Спрятать изменения» (кнопка в заголовке «Изменений»): сообщение и новые файлы. */
export function createStashForm(ctx: PluginContext, seq: Sequence) {
  return function StashForm({ root, onDone }: { root: string; onDone: () => void }) {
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
}
