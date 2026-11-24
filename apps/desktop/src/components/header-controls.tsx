import { useTranslation } from "react-i18next"
import { LanguagesIcon, MonitorIcon, MoonIcon, PanelRightIcon, SunIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { LANGUAGES, setLanguage, type Language } from "@/i18n"
import { rightSidebarOpen, toggleRightSidebar } from "@/lib/right-sidebar"
import { THEME_MODES, themeMode, type ThemeMode } from "@/lib/theme"
import { useStore } from "@/lib/use-store"
import { useRightPanelAvailable } from "@/plugins/ui/use-right-panel"
import { WindowControls } from "@/components/window-controls"

const themeIcon = { light: SunIcon, dark: MoonIcon, system: MonitorIcon } satisfies Record<ThemeMode, unknown>

/** Правая часть верхней полосы: язык, тема, правая панель и кнопки окна в углу. */
export function HeaderControls() {
  const { t, i18n } = useTranslation()
  const mode = useStore(themeMode)
  const rightOpen = useStore(rightSidebarOpen)
  const rightAvailable = useRightPanelAvailable()
  const ThemeIcon = themeIcon[mode]

  return (
    <div className="flex items-center gap-1 pr-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("header.language")} data-testid="language-menu">
            <LanguagesIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuLabel>{t("header.language")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={i18n.resolvedLanguage} onValueChange={(v) => void setLanguage(v as Language)}>
            {LANGUAGES.map((l) => (
              <DropdownMenuRadioItem key={l.code} value={l.code} data-language={l.code}>
                {l.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("header.theme")} data-testid="theme-menu">
            <ThemeIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuLabel>{t("header.theme")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={mode} onValueChange={(v) => themeMode.set(v as ThemeMode)}>
            {THEME_MODES.map((m) => {
              const Icon = themeIcon[m]
              return (
                <DropdownMenuRadioItem key={m} value={m} data-theme-mode={m}>
                  <Icon />
                  {t(`theme.${m}`)}
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Недоступна, когда странице нечего показать справа; подсказка — на обёртке (у disabled-кнопки её не видно). */}
      <span className="hidden lg:inline-flex" title={rightAvailable ? undefined : t("header.rightSidebarUnavailable")}>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("header.toggleRightSidebar")}
          aria-pressed={rightAvailable && rightOpen}
          disabled={!rightAvailable}
          data-testid="toggle-right-sidebar"
          onClick={toggleRightSidebar}
        >
          <PanelRightIcon />
        </Button>
      </span>

      <WindowControls separator />
    </div>
  )
}
