// Значок агента на телефоне: логотип по `source` агента хоста (общий `AgentIcon` с ПК: агенты
// каталога и Hermes), без него (своя команда, старый хост) буква `glyph`, как раньше.
import { AgentIcon } from "@nakama/agent-chat/agent-icon.tsx"
import type { HostAgent } from "@nakama/agent-chat/companion-model.ts"

export function AgentBadge({ agent, id, className = "size-4", dim }: { agent: Pick<HostAgent, "name" | "glyph" | "source"> | undefined; id: string; className?: string; dim?: boolean }) {
  if (agent?.source) {
    return (
      <span className={`inline-flex shrink-0 ${dim ? "opacity-60" : ""}`} data-agent-glyph={id} data-agent-source={agent.source}>
        <AgentIcon source={agent.source} name={agent.name} className={className} />
      </span>
    )
  }
  return (
    <span className={`grid shrink-0 place-items-center rounded bg-muted text-[calc(var(--spacing)*2.25)] font-bold ${className} ${dim ? "opacity-60" : ""}`} data-agent-glyph={id}>
      {agent?.glyph || id.slice(0, 1).toUpperCase()}
    </span>
  )
}
