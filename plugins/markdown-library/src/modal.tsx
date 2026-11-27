import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "cn"
import { XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"

/**
 * Окно поверх страницы плагина (fixed): стили плагина действуют только в его разметке, поэтому
 * не портал. Esc и клик мимо — закрыть, Tab не уходит наружу, фокус возвращается на открывшего.
 */
export function Modal({
  title,
  onClose,
  children,
  wide,
  testId,
  closeLabel,
}: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  wide?: boolean
  testId?: string
  closeLabel: string
}) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const first = panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current?.querySelector<HTMLElement>(FOCUSABLE)
    first?.focus()
    return () => opener?.focus()
  }, [])

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.code === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    } else if (e.code === "Tab") {
      const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])]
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
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        data-testid={testId}
        onKeyDown={onKeyDown}
        className={cn(
          "flex max-h-[calc(100svh-2rem)] w-full flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-lg",
          wide ? "max-w-4xl" : "max-w-lg",
        )}
      >
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h2>
          <Button size="icon-xs" variant="ghost" title={closeLabel} aria-label={closeLabel} onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{children}</div>
      </div>
    </div>
  )
}

/** Подпись и поле формы. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  )
}

/** Заголовок раздела внутри окна. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t pt-3 first:border-t-0 first:pt-0">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  )
}
