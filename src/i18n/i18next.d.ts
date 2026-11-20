import "i18next"
import type en from "./locales/en.json"

// Типизированные ключи: t("plugins.manage") проверяется компилятором.
declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation"
    resources: { translation: typeof en }
  }
}
