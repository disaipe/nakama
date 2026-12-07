/**
 * Значки агентов: настоящие логотипы агентов каталога (по `source` записи), у своих команд буква имени.
 * Hermes: значок репозитория hermes-agent (MIT, `hermes-logo.ts`). pi: `favicon.svg` сайта pi.dev (github.com/earendil-works/pi-website, MIT); Claude Code: значок
 * из Simple Icons (CC0) в цвете бренда. Логотипы принадлежат их владельцам.
 */
import type { ReactNode } from "react"
import { cn } from "cn"

import { HERMES_LOGO } from "./hermes-logo.ts"
import { agentGlyph } from "./store.ts"

/** Цвета логотипов: данные брендов, а не тема (логотип одинаков в светлой и тёмной теме). */
// theme-colors: data
const BRAND = { piBack: "#09090b", piFore: "#ffffff", claude: "#D97757" }

/** Логотип pi: белая «pi» на тёмном скруглённом квадрате (как значок вкладки pi.dev). */
function PiLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 800 800" className={className} aria-hidden="true">
      <rect width="800" height="800" rx="120" fill={BRAND.piBack} />
      <path
        fill={BRAND.piFore}
        fillRule="evenodd"
        d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"
      />
      <path fill={BRAND.piFore} d="M517.36 400H634.72V634.72H517.36Z" />
    </svg>
  )
}

/** Значок Claude Code (пиксельный персонаж) в цвете бренда. */
function ClaudeCodeLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill={BRAND.claude}
        d="M21 10.5h3v3h-3v3h-1.5v3H18v-3h-1.5v3H15v-3H9v3H7.5v-3H6v3H4.5v-3H3v-3H0v-3h3v-6h18Zm-15 0h1.5v-3H6Zm10.5 0H18v-3h-1.5z"
      />
    </svg>
  )
}

/** Значок Hermes Agent (картинкой: исходный SVG слишком тяжёл). */
function HermesLogo({ className }: { className?: string }) {
  return <img src={HERMES_LOGO} alt="" className={cn("rounded-[22%]", className)} draggable={false} />
}

const LOGOS: Record<string, (p: { className?: string }) => ReactNode> = {
  pi: PiLogo,
  claude: ClaudeCodeLogo,
  hermes: HermesLogo,
}

/**
 * Значок агента: логотип агента каталога (`source`: `pi`, `claude`), иначе первая буква имени
 * на плашке. Размер задаёт `className` (`size-4`, `size-9`); у буквы шрифт подстраивается под него.
 */
export function AgentIcon({ source, name, tag, className }: { source?: string | null; name: string; /** Буква в углу логотипа (удалённое подключение Hermes). */ tag?: string; className?: string }) {
  const Logo = source ? LOGOS[source] : undefined
  if (Logo) {
    return (
      <span role="img" aria-label={name} data-agent-icon={source} data-agent-tag={tag} className={cn("relative inline-grid shrink-0 place-items-center [container-type:size]", className)}>
        <Logo className="size-full" />
        {tag && (
          <span
            aria-hidden="true"
            data-glyph={tag}
            className="absolute -right-[15%] -bottom-[15%] grid size-[62%] place-items-center rounded-full bg-foreground leading-none font-bold text-background ring-1 ring-background before:text-[42cqh] before:content-[attr(data-glyph)]"
          />
        )}
      </span>
    )
  }
  // Буква псевдоэлементом: значок не добавляет текст в строку (поиск, `innerText`), имя в `aria-label`.
  return (
    <span
      role="img"
      aria-label={name}
      data-agent-icon=""
      data-glyph={agentGlyph(name)}
      className={cn(
        "inline-grid shrink-0 place-items-center rounded bg-muted leading-none font-semibold text-muted-foreground [container-type:size] before:text-[60cqh] before:content-[attr(data-glyph)]",
        className,
      )}
    />
  )
}
