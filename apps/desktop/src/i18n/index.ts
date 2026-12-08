/**
 * Локализация (i18next + react-i18next). Строки приложения: namespace `translation`
 * в src/i18n/locales/<язык>.json; плагины добавляют свои namespace через ctx.i18n.
 */
import i18n from "i18next"
import { initReactI18next } from "react-i18next"

import { appSettings } from "@/lib/settings"
import en from "./locales/en.json"
import ru from "./locales/ru.json"

export const LANGUAGES = [
  { code: "en", label: "English" },
  { code: "ru", label: "Русский" },
] as const
export type Language = (typeof LANGUAGES)[number]["code"]

/** Подписи строк таблицы диалога подтверждения (`ConfirmOptions.details`). */
export type DetailKey = keyof (typeof en)["dialog"]["detail"]

const STORAGE_KEY = "language"
const isLanguage = (v: unknown): v is Language => LANGUAGES.some((l) => l.code === v)

function initialLanguage(): Language {
  const saved = appSettings.get<unknown>(STORAGE_KEY, null)
  if (isLanguage(saved)) return saved
  const system = navigator.language.slice(0, 2)
  return isLanguage(system) ? system : "en"
}

void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, ru: { translation: ru } },
  lng: initialLanguage(),
  fallbackLng: "en",
  interpolation: { escapeValue: false }, // React сам экранирует
  initAsync: false, // ресурсы встроены, инициализируемся синхронно, до первого рендера
})

document.documentElement.lang = i18n.language
i18n.on("languageChanged", (lng) => {
  document.documentElement.lang = lng
  // Язык из файла настроек (прочитан после запуска или поправлен руками) уже записан.
  if (appSettings.get<unknown>(STORAGE_KEY, null) !== lng) appSettings.set(STORAGE_KEY, lng)
})
// Файл настроек прочитан или поправлен снаружи: другой язык.
appSettings.subscribe(() => {
  const saved = appSettings.get<unknown>(STORAGE_KEY, null)
  if (isLanguage(saved) && saved !== i18n.language) void i18n.changeLanguage(saved)
})

export const setLanguage = (lng: Language) => i18n.changeLanguage(lng)
export default i18n
