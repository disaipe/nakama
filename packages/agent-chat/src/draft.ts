import { useEffect, useState } from "react"
import type { PluginContext } from "@nakama/plugin-api"

/** Задержка записи черновика: не на каждую букву. */
const SAVE_DELAY_MS = 300

/**
 * Черновик сообщения сессии `id`: переживает переключение вкладок и перезапуск. Хранится в
 * состоянии вида плагина (`ctx.state`) `drafts` (`id → текст`), пустой черновик убирается из него.
 */
export function useChatDraft(ctx: PluginContext, id: string): [string, (text: string) => void] {
  const [draft, setDraft] = useState(() => ctx.state.get<Record<string, string>>("drafts", {})[id] ?? "")
  useEffect(() => {
    const timer = setTimeout(() => {
      const all = { ...ctx.state.get<Record<string, string>>("drafts", {}) }
      if (draft) all[id] = draft
      else delete all[id]
      ctx.state.set("drafts", all)
    }, SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [ctx, draft, id])
  return [draft, setDraft]
}
