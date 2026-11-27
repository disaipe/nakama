import type { SpaceBadge } from "@nakama/plugin-api"

import { cn } from "@/lib/utils"

/** Число отметки пространства; `attention` — заметнее (ждут ответа пользователя). */
export function BadgePill({ badge, space }: { badge: SpaceBadge; space: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] leading-none font-medium tabular-nums",
        badge.attention ? "bg-foreground text-background" : "bg-sidebar-accent text-sidebar-accent-foreground ring-1 ring-sidebar-border",
      )}
      data-space-badge={space}
      data-attention={badge.attention || undefined}
      title={badge.tooltip}
    >
      {badge.count}
    </span>
  )
}
