import type { Translations } from "@nakama/plugin-api"

/** Строки плагина. Язык выбирает приложение; если перевода нет — английский. */
export const translations: Translations = {
  en: {
    sidebar: "Hello",
    pageTitle: "Hello plugin",
    cardTitle: "Hello from a plugin",
    cardDescription: "{{name}} v{{version}} — rendered with the app's React, theme and language.",
    counter: "Counter (saved in plugin settings):",
    increment: "+1",
    runCommand: "Run command hello.greet",
    greetingLabel: "Greeting",
    defaultGreeting: "Hello",
  },
  ru: {
    sidebar: "Привет",
    pageTitle: "Плагин «Привет»",
    cardTitle: "Привет из плагина",
    cardDescription: "{{name}} v{{version}} — отрисован React, темой и языком приложения.",
    counter: "Счётчик (хранится в настройках плагина):",
    increment: "+1",
    runCommand: "Выполнить команду hello.greet",
    greetingLabel: "Приветствие",
    defaultGreeting: "Привет",
  },
}
