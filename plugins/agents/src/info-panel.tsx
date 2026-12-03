import { useSyncExternalStore, type MouseEvent } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { CopyIcon } from "lucide-react"

import { InfoMeter, InfoRow } from "@nakama/agent-chat/chat-actions.tsx"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { CHAT_PAGE, NEW_RESOURCE, splitKey, type AgentsStore } from "./store.ts"

/** Сессия активной вкладки чата (форма новой сессии и прежний ключ без агента: `null`). */
export function activeSession(ctx: PluginContext): string | null {
  const resource = ctx.tabs.active(CHAT_PAGE)
  return resource && resource !== NEW_RESOURCE && splitKey(resource) ? resource : null
}

/** Короткая запись числа токенов: 12 345 → 12,3K. */
function tokens(n: number, lang: string): string {
  return new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: 1 }).format(n)
}

/**
 * Правая панель чата «Сессия» (как у Hermes в пределах ACP): агент, название, модель,
 * рассуждение, контекст (`usage_update`), папка и id. Модель и уровень из настроек сессии.
 */
export function createSessionInfo(ctx: PluginContext, store: AgentsStore) {
  return function SessionInfo() {
    const t = useT(ctx)
    useSyncExternalStore(store.subscribe, () => store.revision)
    const key = useSyncExternalStore(ctx.tabs.subscribe, () => activeSession(ctx))
    if (!key) return null
    const k = splitKey(key)!
    const s = store.chats.get(key)?.state ?? null
    const agent = store.info(k.agent)
    const cwd = store.cwdOf(key)
    const lang = ctx.i18n.language
    const menu = (items: MenuItem[]) => (e: MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      ctx.ui.contextMenu(e.type === "contextmenu" ? e : { clientX: r.right, clientY: r.bottom, currentTarget: e.currentTarget }, items)
    }
    const shortId = k.sid.length > 18 ? `${k.sid.slice(0, 10)}…${k.sid.slice(-4)}` : k.sid
    const home = /^\/home\/[^/]+/.exec(cwd ?? "")?.[0]
    const shownCwd = cwd ? (home ? `~${cwd.slice(home.length)}` : cwd) : ""
    const usage = s?.usage ?? null
    const share = usage?.contextLength ? usage.contextTokens / usage.contextLength : null
    const title = store.titleOf(key)
    return (
      <div className="flex flex-col text-xs" data-testid="agents-info-session" data-session={key}>
        {agent && (
          <div data-hermes-info="agent">
            <InfoRow label={t("info.agent")} value={agent.name} />
          </div>
        )}
        {title && (
          <div data-hermes-info="title">
            <InfoRow label={t("info.titleRow")} value={title} title={title} />
          </div>
        )}
        {s?.model && (
          <div data-hermes-info="model">
            <InfoRow label={t("info.model")} value={s.model} mono />
          </div>
        )}
        {s?.reasoning && (
          <div data-hermes-info="reasoning">
            <InfoRow label={t("info.reasoning")} value={s.reasoning} />
          </div>
        )}
        <div data-hermes-info="context">
          {usage ? (
            <InfoRow
              label={t("info.context")}
              value={
                usage.contextLength
                  ? `${tokens(usage.contextTokens, lang)} / ${tokens(usage.contextLength, lang)} (${Math.round((share ?? 0) * 100)}%)`
                  : tokens(usage.contextTokens, lang)
              }
            />
          ) : (
            <InfoRow label={t("info.context")} value={t("info.unknown")} title={t("info.contextUnknown")} />
          )}
          {share !== null && <InfoMeter label={t("info.context")} share={share} />}
        </div>
        {cwd && (
          <div data-hermes-info="cwd">
            <InfoRow
              label={t("info.cwd")}
              value={shownCwd}
              title={cwd}
              mono
              onClick={menu([{ label: t("tree.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, cwd, "pathCopied") }])}
            />
          </div>
        )}
        <div data-hermes-info="id">
          <InfoRow label={t("info.id")} value={shortId} title={`${k.sid}\n${t("info.copyId")}`} mono onClick={(e) => (e.preventDefault(), void copyText(ctx, k.sid))} />
        </div>
      </div>
    )
  }
}
