import * as React from "react"
import { Progress as ProgressPrimitive } from "radix-ui"
import { cn } from "cn"

/**
 * Полоса прогресса (shadcn `progress`). `value`: 0..100; `null`: объём работы неизвестен,
 * полоса заполнена и пульсирует.
 */
function Progress({ className, value, ...props }: React.ComponentProps<typeof ProgressPrimitive.Root>) {
  const known = typeof value === "number"
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={known ? value : null}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn("size-full bg-primary transition-transform", !known && "animate-pulse opacity-60")}
        style={{ transform: `translateX(-${known ? 100 - Math.min(100, Math.max(0, value)) : 0}%)` }}
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
