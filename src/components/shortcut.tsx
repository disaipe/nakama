import { cn } from "cn"

import { Kbd, KbdGroup } from "@/components/ui/kbd"

/**
 * Сочетание клавиш компонентом shadcn Kbd: `"Ctrl+1"` → [Ctrl] [1]. В пункте меню прижато
 * вправо, а у выделенного пункта клавиши светлеют до фона — иначе `bg-muted` сливается с `bg-accent`.
 */
export function Shortcut({ keys, className }: { keys: string; className?: string }) {
  // «Ctrl++» — последняя клавиша сама «+».
  const parts = keys.endsWith("++") ? [...keys.slice(0, -2).split("+"), "+"] : keys.split("+")
  return (
    <KbdGroup className={cn("ml-auto", className)} aria-label={keys}>
      {parts.map((key, i) => (
        <Kbd key={i} className="group-focus/dropdown-menu-item:bg-background group-focus/dropdown-menu-item:text-foreground">
          {key}
        </Kbd>
      ))}
    </KbdGroup>
  )
}
