// Поле ввода телефона одной карточкой (как у Qwen, макет qwen-composer): вложения сверху, текст,
// под ним строка кнопок: слева своё (модель в новой задаче), справа «+» и круглая отправка.
// Общее для сессии и новой задачи.
import type { MouseEvent, ReactNode } from "react"
import { ArrowUp, LoaderCircle, Square } from "lucide-react"
import { t } from "../i18n"

/** Класс текстового поля внутри карточки: без своей рамки, фон карточки. */
export const composerText = "block w-full resize-none bg-transparent px-2 py-2 text-base outline-none placeholder:text-muted-foreground disabled:opacity-60"

export function ComposerCard({ top, children, left, right, testid }: { top?: ReactNode; children: ReactNode; left?: ReactNode; right: ReactNode; testid: string }) {
  return (
    <div className="mx-2 mb-2 shrink-0 rounded-3xl border bg-card px-1.5 pt-1 pb-1.5 focus-within:ring-2 focus-within:ring-ring/50" data-testid={testid}>
      {top}
      <div className="relative">{children}</div>
      <div className="flex min-w-0 items-center gap-1">
        <div className="flex min-w-0 flex-1 items-center">{left}</div>
        {right}
      </div>
    </div>
  )
}

/**
 * Нажатие не забирает фокус у поля: иначе на телефоне касание сначала уводит фокус, клавиатура
 * закрывается, окно вырастает и кнопка уезжает из-под пальца до `click`, отправка только со
 * второго касания. С фокусом в поле клавиатура остаётся открытой, как в мессенджерах.
 */
const keepFocus = (e: MouseEvent) => e.preventDefault()

/** Круглая отправка со стрелкой вверх. */
export function SendButton({ disabled, busy, onClick, testid }: { disabled: boolean; busy?: boolean; onClick: () => void; testid: string }) {
  return (
    <button type="button" className="grid size-9 shrink-0 place-items-center rounded-full bg-foreground text-background disabled:opacity-30" disabled={disabled} aria-label={t("agents.send")} data-testid={testid} onMouseDown={keepFocus} onClick={onClick}>
      {busy ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowUp className="size-5" strokeWidth={2.5} />}
    </button>
  )
}

/** «Стоп» на месте отправки, пока агент работает и поле пусто. */
export function StopButton({ disabled, onClick, testid }: { disabled: boolean; onClick: () => void; testid: string }) {
  return (
    <button type="button" className="grid size-9 shrink-0 place-items-center rounded-full border-2 border-foreground disabled:opacity-40" disabled={disabled} aria-label={t("agents.stop")} data-testid={testid} onMouseDown={keepFocus} onClick={onClick}>
      <Square className="size-3.5 fill-current" />
    </button>
  )
}
