/** Значок агента компонентом для меню и `quickPick` (по умолчанию 16 px: меню задаёт размер только `svg`). */
import { createElement } from "react"
import type { IconComponent } from "@nakama/plugin-api"
import { cn } from "cn"

import { AgentIcon } from "@nakama/agent-chat/agent-icon.tsx"

export function agentIconComponent(source: string | null | undefined, name: string, tag?: string): IconComponent {
  return function Icon({ className }: { className?: string }) {
    return createElement(AgentIcon, { source, name, tag, className: cn("size-4", className) })
  }
}
