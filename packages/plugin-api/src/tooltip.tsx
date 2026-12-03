/**
 * Подсказки shadcn (Radix Tooltip) для ядра и всех плагинов: одна копия Radix, один провайдер
 * (`TooltipProvider` в `main.tsx` ядра), поэтому задержка и «режим просмотра» общие на всё окно:
 * первая подсказка появляется после паузы `TOOLTIP_DELAY_MS`, а пока мышь переходит от одного
 * элемента с подсказкой к соседнему, следующие открываются сразу (`skipDelayDuration` Radix).
 */
import { useContext, type ComponentProps, type ReactElement, type ReactNode } from "react"
import { cn } from "cn"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { PluginScopeContext } from "./plugin-scope.ts"

/** Пауза до первой подсказки, мс: при простом движении мыши по окну подсказки не выскакивают. */
export const TOOLTIP_DELAY_MS = 600

function TooltipProvider({
  delayDuration = TOOLTIP_DELAY_MS,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />
}

function Tooltip({ ...props }: ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({ ...props }: ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

/**
 * `hideWhenDetached` по умолчанию: у кнопок, видимых только при наведении (`hidden group-hover:block`),
 * во время угасания подсказки `display: none`, и без него Radix считает её место от нулевого
 * прямоугольника: она мелькает в левом верхнем углу окна.
 */
function TooltipContent({
  className,
  sideOffset = 0,
  hideWhenDetached = true,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
  const scope = useContext(PluginScopeContext)
  const content = (
    <TooltipPrimitive.Content
      data-slot="tooltip-content"
      sideOffset={sideOffset}
      hideWhenDetached={hideWhenDetached}
      className={cn(
        "z-50 inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      {...props}
    >
      {children}
      <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
    </TooltipPrimitive.Content>
  )
  return (
    <TooltipPrimitive.Portal>
      {scope === null ? (
        content
      ) : (
        <div className="contents" data-plugin-scope={scope}>
          {content}
        </div>
      )}
    </TooltipPrimitive.Portal>
  )
}

/**
 * Подсказка к одному элементу вместо системного `title` (тот без подсветки, и его не находят).
 * Пустой `content`: элемент без подсказки. Строки с `\n` с переносами. Доступное имя
 * кнопок-значков по-прежнему даёт `aria-label` самого элемента.
 */
function Tip({
  content,
  children,
  side = "top",
  delay,
  className,
}: {
  content: ReactNode
  children: ReactElement
  side?: "top" | "bottom" | "left" | "right"
  /** Своя пауза, мс, вместо общей `TOOLTIP_DELAY_MS`. */
  delay?: number
  className?: string
}) {
  if (content === null || content === undefined || content === false || content === "") return children
  return (
    <Tooltip delayDuration={delay}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        sideOffset={4}
        collisionPadding={8}
        className={cn("block whitespace-pre-line break-words", className)}
      >
        {content}
      </TooltipContent>
    </Tooltip>
  )
}

export { Tip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
