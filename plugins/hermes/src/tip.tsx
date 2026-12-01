import type { ReactElement, ReactNode } from "react"
import { cn } from "cn"

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

/**
 * Подсказка shadcn к одному элементу вместо системного `title` (тот без задержки не виден и
 * не находится). Пустой `content`: элемент без подсказки. Строки с `\n` с переносами.
 * Доступное имя кнопок-значков по-прежнему даёт `aria-label` самого элемента.
 */
export function Tip({
  content,
  children,
  side = "top",
  delay,
  className,
}: {
  content: ReactNode
  children: ReactElement
  side?: "top" | "bottom" | "left" | "right"
  /** Задержка, мс: для строк длинных списков, чтобы подсказки не мелькали при движении мыши. */
  delay?: number
  className?: string
}) {
  if (content === null || content === undefined || content === false || content === "") return children
  return (
    <Tooltip delayDuration={delay}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} sideOffset={4} collisionPadding={8} className={cn("block whitespace-pre-line break-words", className)}>
        {content}
      </TooltipContent>
    </Tooltip>
  )
}
