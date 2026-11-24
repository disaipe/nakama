/**
 * Изоляция стилей плагина: правила его `main.css` действуют только внутри того, что
 * рисует сам плагин (страница, секции панелей, панель настроек — ядро оборачивает их
 * в `[data-plugin-scope="<id>"]`). Иначе утилита плагина вроде `.hidden` перебивает
 * одноимённую утилиту приложения (`hidden md:flex` у левой панели) или другого плагина.
 *
 * Правило, где только CSS-переменные (`:root { --x }`, `.dark { --x }`, начальные `--tw-*`),
 * остаётся общим — так работают цвета тем. `@keyframes`, `@property`, `@font-face` тоже
 * общие. Остальным селекторам добавляется условие «внутри области плагина» у самого
 * элемента: `.a .b::before` → `.a .b:where([data-plugin-scope="id"] *)::before`.
 * `:where()` не меняет специфичность, поэтому порядок слоёв и утилит прежний.
 */

export const SCOPE_ATTR = "data-plugin-scope"

/** Селекторы списка через запятую верхнего уровня (не внутри `()`, `[]`, строк и экранирования). */
export function splitSelectors(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(" || ch === "[") depth++
    else if (ch === ")" || ch === "]") depth--
    else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(text.slice(start).trim())
  return out.filter(Boolean)
}

/** Псевдоэлемент в конце селектора (условие вставляется перед ним). */
const TRAILING_PSEUDO = /((?<!\\)::[\w-]+(\([^()]*\))?|(?<!\\):(before|after|first-line|first-letter))+$/

export function scopeSelector(selector: string, id: string): string {
  const cond = `:where([${SCOPE_ATTR}="${id}"] *)`
  const m = TRAILING_PSEUDO.exec(selector)
  if (!m) return selector + cond
  return selector.slice(0, m.index) + cond + selector.slice(m.index)
}

/** Только CSS-переменные — правило общее (темы, значения по умолчанию). */
function onlyCustomProperties(style: CSSStyleDeclaration): boolean {
  if (style.length === 0) return false
  for (let i = 0; i < style.length; i++) if (!style[i].startsWith("--")) return false
  return true
}

function scopeRules(rules: CSSRuleList, id: string) {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule) {
      if (!onlyCustomProperties(rule.style)) {
        rule.selectorText = splitSelectors(rule.selectorText)
          .map((s) => scopeSelector(s, id))
          .join(", ")
      }
      // Вложенные правила (CSS nesting) относительны родителю — уже внутри области.
    } else if ("cssRules" in rule && !(rule instanceof CSSKeyframesRule)) {
      // @layer, @media, @supports, @container.
      scopeRules((rule as CSSGroupingRule).cssRules, id)
    }
  }
}

/** CSS плагина, ограниченный его областью. */
export function scopePluginCss(css: string, id: string): string {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  scopeRules(sheet.cssRules, id)
  return Array.from(sheet.cssRules, (r) => r.cssText).join("\n")
}
