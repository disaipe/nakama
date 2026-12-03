import type { ComponentProps } from "react"
import { cn } from "cn"
import { SquareTerminalIcon } from "lucide-react"
import { Spinner } from "@nakama/plugin-api/ui"

/** Значок занятого сеанса в меню (ядро рисует значок как компонент). */
export function BusyIcon({ className }: ComponentProps<"svg">) {
  return <Spinner className={className} />
}

/** Сеанс завершился или потерян: значок приглушён. */
export function DimTerminalIcon({ className }: ComponentProps<"svg">) {
  return <SquareTerminalIcon className={cn(className, "opacity-50")} />
}
