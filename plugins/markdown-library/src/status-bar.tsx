import { useT, type PluginContext } from "@nakama/plugin-api"

import type { DocSession } from "./document"
import { useDocRevision } from "./observable"
import { formatSize } from "./stats"

/**
 * Плашка поверх документа в правом нижнем углу: размер, символы, слова; при выделении — его объём.
 * Обёртка нулевой высоты прилипает к низу окна и не сдвигает текст.
 */
export function createStatusBar(ctx: PluginContext) {
  return function StatusBar({ session, showSelection }: { session: DocSession; showSelection: boolean }) {
    const t = useT(ctx)
    useDocRevision(session) // не чаще раза в 150 мс
    const lang = ctx.i18n.language
    const stats = session.stats(lang)
    if (!stats) return null
    const sel = showSelection ? session.selectionStats(lang) : null
    const num = (n: number) => new Intl.NumberFormat(lang).format(n)
    const size = formatSize(stats.bytes, lang, [t("unit.b"), t("unit.kb"), t("unit.mb")])

    const sep = <span aria-hidden className="opacity-40">·</span>

    return (
      <div className="pointer-events-none sticky bottom-4 z-10 mt-auto h-0">
        <footer
          data-testid="ml-statusbar"
          data-bytes={stats.bytes}
          data-chars={stats.chars}
          data-chars-no-spaces={stats.charsNoSpaces}
          data-words={stats.words}
          data-sel-chars={sel?.chars}
          data-sel-words={sel?.words}
          className="pointer-events-auto absolute right-0 bottom-0 flex items-center gap-2 rounded-md border bg-background/85 px-2 py-1 text-xs text-muted-foreground tabular-nums shadow-sm backdrop-blur-sm"
        >
          {sel && (
            <>
              <span data-testid="ml-selection" title={t("stats.noSpaces", { n: num(sel.charsNoSpaces) })}>
                {t("stats.selected", {
                  chars: t("stats.chars", { count: sel.chars, n: num(sel.chars) }),
                  words: t("stats.words", { count: sel.words, n: num(sel.words) }),
                })}
              </span>
              {sep}
            </>
          )}
          <span title={t("stats.sizeHint")}>{size}</span>
          {sep}
          <span title={t("stats.noSpaces", { n: num(stats.charsNoSpaces) })}>
            {t("stats.chars", { count: stats.chars, n: num(stats.chars) })}
          </span>
          {sep}
          <span>{t("stats.words", { count: stats.words, n: num(stats.words) })}</span>
        </footer>
      </div>
    )
  }
}
