/**
 * Документы markdown-library по слову `@…` в поле ввода (команда `markdown-library.findFiles`):
 * подставляется абсолютный путь этого компьютера. Общие у плагина hermes и «Агентов»; агенту на
 * другой машине их не предлагать (путь ему не прочесть). Библиотека выключена: пусто.
 */
import type { PluginContext } from "@nakama/plugin-api"

import { libraryCompletion, libraryQuery, type CompletionItem, type CompletionToken } from "./chat-model.ts"

/** Сколько документов показывать. */
const LIBRARY_LIMIT = 20

export async function libraryCompletions(ctx: PluginContext, token: CompletionToken): Promise<CompletionItem[]> {
  const query = libraryQuery(token)
  if (!query) return []
  const found = await ctx.commands
    .execute<{ path: string; name: string; folder: string; rel: string }[]>("markdown-library.findFiles", query, LIBRARY_LIMIT)
    .catch(() => [])
  const label = ctx.i18n.t("composer.library")
  return Array.isArray(found) ? found.map((f) => libraryCompletion(f, label)) : []
}
