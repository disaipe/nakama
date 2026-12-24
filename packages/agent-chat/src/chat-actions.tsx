import type { MouseEvent, ReactNode } from "react"
import { Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"

/**
 * Кнопки сообщения (как у Hermes): видны при наведении и фокусе, место занимают всегда (лента не прыгает).
 * Пока у кнопки открыто подтверждение (`data-confirm-open` ставит ядро), ряд тоже виден.
 */
export function MessageActions({ children }: { children: ReactNode }) {
  return (
    <div data-hermes-actions className="flex items-center gap-0.5 text-muted-foreground opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 has-data-confirm-open:opacity-100">
      {children}
    </div>
  )
}

export function ActionButton({ label, action, disabled, onClick, children }: { label: string; action: string; disabled?: boolean; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) {
  return (
    <Tip content={label}>
      <button
        type="button"
        className="inline-flex size-6 items-center justify-center rounded hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        aria-label={label}
        data-hermes-action={action}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </button>
    </Tip>
  )
}

/**
 * Строка правой панели «Сессия» (как у Hermes): подпись слева, значение справа (обрезается,
 * полное в подсказке); `onClick`: значение кнопкой (меню, копирование).
 */
export function InfoRow({ label, value, title, onClick, mono }: { label: string; value: string; title?: ReactNode; onClick?: (e: MouseEvent<HTMLElement>) => void; mono?: boolean }) {
  const body = <span className={cn("min-w-0 truncate text-right", mono && "font-mono text-[0.95em]")}>{value}</span>
  return (
    <div className="flex items-baseline justify-between gap-3 px-2 py-0.5" data-hermes-info-row>
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <Tip content={title}>
        {onClick ? (
          <button type="button" className="min-w-0 truncate rounded-sm text-right hover:text-foreground hover:underline" title={title ? undefined : value} onClick={onClick} onContextMenu={onClick}>
            {body}
          </button>
        ) : (
          <span className="flex min-w-0 justify-end" title={title ? undefined : value}>
            {body}
          </span>
        )}
      </Tip>
    </div>
  )
}

/** Полоса заполнения контекста под строкой «Контекст» (доля 0…1). */
export function InfoMeter({ label, share }: { label: string; share: number }) {
  return (
    <div className="mx-2 mt-0.5 mb-1 h-1.5 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} aria-label={label}>
      <div className="h-full rounded-full bg-foreground/70" style={{ width: `${Math.max(1, Math.min(1, share) * 100)}%` }} data-hermes-info-meter />
    </div>
  )
}
