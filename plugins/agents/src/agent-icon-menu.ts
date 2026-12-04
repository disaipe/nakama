/** Значок агента компонентом для меню и `quickPick` (по умолчанию 16 px: меню задаёт размер только `svg`). */
import { createElement } from "react"
import type { IconComponent } from "@nakama/plugin-api"
import { cn } from "cn"

import { AgentIcon } from "./agent-icon.tsx"

export function agentIconComponent(source: string | null | undefined, name: string): IconComponent {
  return function Icon({ className }: { className?: string }) {
    return createElement(AgentIcon, { source, name, className: cn("size-4", className) })
  }
}
