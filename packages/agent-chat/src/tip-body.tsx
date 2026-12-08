import type { ReactNode } from "react"
import type { PluginContext } from "@nakama/plugin-api"
import { MouseLeftIcon, MouseRightIcon } from "lucide-react"

/** Чем вызывается действие: щелчок, Ctrl+щелчок, правый щелчок. */
export type Gesture = "click" | "ctrlClick" | "rightClick"

/** Действие подсказки: жест значком слева и что произойдёт. */
export interface TipAction {
  how: Gesture
  text: string
}

/** Клавиша в тёмной подсказке (как `Kbd` в меню, без `data-slot`: иначе подсказка меняет отступ). */
function Key({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-4 items-center rounded-sm bg-background/20 px-1 font-sans text-[10px] leading-none font-medium dark:bg-background/10">{children}</kbd>
}

function GestureMark({ ctx, how }: { ctx: PluginContext; how: Gesture }) {
  return (
    <span className="inline-flex items-center gap-1 justify-self-end text-background/90" data-gesture={how}>
      {how === "ctrlClick" && <Key>Ctrl</Key>}
      {how === "rightClick" ? <MouseRightIcon className="size-4" aria-hidden /> : <MouseLeftIcon className="size-4" aria-hidden />}
      {/* Значок не читается вслух: жест словами для чтения с экрана. */}
      <span className="sr-only">{ctx.i18n.t(`gesture.${how}`)}</span>
    </span>
  )
}

/**
 * Содержимое подсказки из двух частей: что под указателем (`title`, обычным цветом) и что с ним
 * можно сделать (`actions`, мельче и приглушённо, по одному на строку: жест значком мыши, затем
 * действие). Подсказка тёмная (`bg-foreground`), поэтому приглушённый цвет: `text-background` с
 * прозрачностью.
 */
export function TipBody({ ctx, title, actions }: { ctx: PluginContext; title: ReactNode; actions: readonly TipAction[] }) {
  return (
    <span className="flex flex-col gap-1" data-tip-body="">
      <span className="font-medium">{title}</span>
      <span className="grid grid-cols-[auto_1fr] items-center gap-x-1.5 gap-y-0.5 text-[11px] text-background/65" data-tip-actions="">
        {actions.map((a) => (
          <span key={a.how + a.text} className="contents" data-tip-action={a.how}>
            <GestureMark ctx={ctx} how={a.how} />
            <span>{a.text}</span>
          </span>
        ))}
      </span>
    </span>
  )
}
