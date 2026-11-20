/** Панель поиска для плагинов (как в VS Code); состояние и поиск — `find.ts`. */
import { useEffect, useRef, type KeyboardEvent } from "react"
import { CaseSensitiveIcon, ChevronDownIcon, ChevronUpIcon, RegexIcon, WholeWordIcon, XIcon } from "lucide-react"

import type { FindOptions, FindState } from "./find.ts"
import type { PluginContext } from "./index.ts"

const LABELS = {
  en: {
    find: "Find",
    caseSensitive: "Match case (Alt+C)",
    wholeWord: "Match whole word (Alt+W)",
    regex: "Use regular expression (Alt+R)",
    prev: "Previous match (Shift+Enter, Shift+F3)",
    next: "Next match (Enter, F3)",
    close: "Close (Esc)",
    none: "No results",
    invalid: "Invalid expression",
    of: (n: number, total: number) => `${n} of ${total}`,
  },
  ru: {
    find: "Найти",
    caseSensitive: "С учётом регистра (Alt+C)",
    wholeWord: "Слово целиком (Alt+W)",
    regex: "Регулярное выражение (Alt+R)",
    prev: "Предыдущее совпадение (Shift+Enter, Shift+F3)",
    next: "Следующее совпадение (Enter, F3)",
    close: "Закрыть (Esc)",
    none: "Нет совпадений",
    invalid: "Ошибка в выражении",
    of: (n: number, total: number) => `${n} из ${total}`,
  },
}

const iconButton =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4"

/**
 * Панель поиска (как в VS Code): поле, «Aa», «целое слово», «.*», счётчик, ↑ ↓, закрыть.
 * Enter / Shift+Enter — следующее / предыдущее, Esc — закрыть, Alt+C / W / R — флаги.
 * `total` — число совпадений у владельца; текущее — `state.index`.
 */
export function FindBar({
  ctx,
  state,
  total,
  onNext,
  onPrev,
  className,
}: {
  ctx: PluginContext
  state: FindState
  total: number
  onNext: () => void
  onPrev: () => void
  className?: string
}) {
  const l = ctx.i18n.language.startsWith("ru") ? LABELS.ru : LABELS.en
  const input = useRef<HTMLInputElement>(null)
  // show() — фокус в поле и весь текст выделен (как Ctrl+F в VS Code).
  useEffect(() => {
    if (!state.open) return
    input.current?.focus()
    input.current?.select()
  }, [state.open, state.focusRequest])
  if (!state.open) return null
  const invalid = state.pattern instanceof Error
  const status = invalid ? l.invalid : state.query === "" ? "" : total === 0 ? l.none : l.of(Math.min(state.index, total - 1) + 1, total)
  const toggle = (key: keyof FindOptions, Icon: typeof RegexIcon, label: string) => (
    <button
      type="button"
      className={`${iconButton} ${state.options[key] ? "bg-accent text-foreground ring-1 ring-ring/50" : ""}`}
      aria-pressed={state.options[key]}
      title={label}
      aria-label={label}
      data-find-option={key}
      onClick={() => {
        state.toggle(key)
        input.current?.focus()
      }}
    >
      <Icon />
    </button>
  )
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (e.key === "Enter") {
      e.preventDefault()
      if (e.shiftKey) onPrev()
      else onNext()
    } else if (e.key === "Escape") {
      e.preventDefault()
      state.close()
    } else if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const key = e.code === "KeyC" ? "caseSensitive" : e.code === "KeyW" ? "wholeWord" : e.code === "KeyR" ? "regex" : null
      if (key) {
        e.preventDefault()
        state.toggle(key)
      }
    }
  }
  return (
    <div
      role="search"
      className={`flex min-w-0 flex-wrap items-center gap-1 rounded-md border bg-background p-1 shadow-sm ${className ?? ""}`}
      data-testid="find-bar"
      data-total={total}
      data-index={total ? Math.min(state.index, total - 1) : -1}
    >
      <input
        ref={input}
        value={state.query}
        placeholder={l.find}
        aria-label={l.find}
        aria-invalid={invalid}
        spellCheck={false}
        className="h-6 w-48 min-w-0 flex-1 rounded-sm border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring aria-invalid:border-destructive"
        data-find-input
        onChange={(e) => state.setQuery(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {toggle("caseSensitive", CaseSensitiveIcon, l.caseSensitive)}
      {toggle("wholeWord", WholeWordIcon, l.wholeWord)}
      {toggle("regex", RegexIcon, l.regex)}
      <span
        className={`min-w-20 px-1 text-xs tabular-nums ${invalid || (state.query && total === 0) ? "text-destructive" : "text-muted-foreground"}`}
        aria-live="polite"
        data-find-status
      >
        {status}
      </span>
      <button type="button" className={iconButton} disabled={total === 0} title={l.prev} aria-label={l.prev} data-find-prev onClick={onPrev}>
        <ChevronUpIcon />
      </button>
      <button type="button" className={iconButton} disabled={total === 0} title={l.next} aria-label={l.next} data-find-next onClick={onNext}>
        <ChevronDownIcon />
      </button>
      <button type="button" className={iconButton} title={l.close} aria-label={l.close} data-find-close onClick={state.close}>
        <XIcon />
      </button>
    </div>
  )
}
