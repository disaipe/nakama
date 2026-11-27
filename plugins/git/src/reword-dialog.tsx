import { useEffect, useRef, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { shortOid } from "./format.ts"
import { useObservable } from "./observable.ts"
import type { Sequence } from "./sequence.ts"

/**
 * Диалог «Изменить сообщение коммита». Рисуется внутри страницы плагина (fixed поверх окна):
 * стили плагина действуют только в его разметке. Ctrl+Enter — сохранить, Esc — закрыть.
 */
export function createRewordDialog(ctx: PluginContext, seq: Sequence) {
  return function RewordDialog() {
    const t = useT(ctx)
    useObservable(seq)
    const f = seq.rewordForm
    const panel = useRef<HTMLDivElement>(null)
    const opener = useRef<HTMLElement | null>(null)
    const open = f !== null
    useEffect(() => {
      if (!open) return
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const area = panel.current?.querySelector<HTMLTextAreaElement>("textarea")
      if (area) {
        area.focus()
        // Курсор — в конец первой строки: чаще всего правят заголовок.
        const end = area.value.indexOf("\n")
        area.setSelectionRange(end < 0 ? area.value.length : end, end < 0 ? area.value.length : end)
      }
      return () => opener.current?.focus()
    }, [open])
    if (!f) return null

    const empty = f.message.trim() === ""
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        seq.closeReword()
      } else if ((e.ctrlKey || e.metaKey) && (e.code === "Enter" || e.code === "NumpadEnter")) {
        e.preventDefault()
        void seq.submitReword()
      } else if (e.code === "Tab") {
        const items = [...(panel.current?.querySelectorAll<HTMLElement>("button:not([disabled]), textarea") ?? [])]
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
          if (e.target === e.currentTarget) seq.closeReword()
        }}
      >
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby="git-reword-title"
          className="flex w-full max-w-2xl flex-col gap-4 rounded-xl border bg-background p-5 text-foreground shadow-lg outline-none"
          data-testid="git-reword-dialog"
          data-oid={f.oid}
          onKeyDown={onKeyDown}
        >
          <div className="flex items-start gap-2">
            <h2 id="git-reword-title" className="min-w-0 flex-1 text-lg font-semibold break-words">
              {t("reword.title", { oid: shortOid(f.oid) })}
            </h2>
            <Button variant="ghost" size="icon-sm" title={t("close")} aria-label={t("close")} onClick={() => seq.closeReword()}>
              <XIcon />
            </Button>
          </div>
          <Textarea
            value={f.message}
            onChange={(e) => seq.updateReword(e.target.value)}
            aria-label={t("commitBox.label")}
            className="max-h-[60svh] min-h-40 font-mono text-xs md:text-xs"
            data-git-reword-message
          />
          <p className="text-xs text-muted-foreground">{t("reword.hint")}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => seq.closeReword()}>
              {t("cancel")}
            </Button>
            <Button disabled={seq.busy || empty} title={t("reword.shortcut")} onClick={() => void seq.submitReword()} data-git-reword-submit>
              {t("reword.submit")}
            </Button>
          </div>
        </div>
      </div>
    )
  }
}
