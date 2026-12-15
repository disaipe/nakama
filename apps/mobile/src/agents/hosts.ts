// Хосты канала на телефоне (протокол 2, docs/plans/agent-host.md): подписи и проверки, общие для
// панели сессий, новой задачи, шапки сессии и экрана «Агенты: хосты».
import { hostOnline, type HostFile, type PhoneHost } from "@nakama/agent-chat/companion-model.ts"
import { t } from "../i18n"

/** Время метки: сегодня часы и минуты, иначе дата. */
export const clock = (ms: number) => {
  const d = new Date(ms)
  const today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" })
}

/** Роль хоста подписью: «ПК» или «шлюз» (протокол 1: ПК). */
export const roleText = (file: HostFile) => t(file.role === "host" ? "agents.role.host" : "agents.role.pc")

/** Хост может принять новую задачу: в сети, есть агенты и проекты. */
export const canCreate = (h: PhoneHost, now: number) => hostOnline(h.file, now) && h.file.agents.length > 0 && h.file.projects.length > 0

/** Состояние хоста одной строкой: «в сети» или «не в сети с …». */
export const onlineText = (file: HostFile, now: number) => (hostOnline(file, now) ? t("agents.online") : t("agents.offlineSince", { time: clock(file.seen) }))
