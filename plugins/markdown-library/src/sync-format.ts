/** Время, размеры и подписи синхронизации по языку приложения. */
import type { SyncSkipped, SyncVaultSettings } from "@nakama/plugin-api"
import { formatDateTime } from "@nakama/plugin-api/date-format"

export const MB = 1024 * 1024

/** Дата и время в формате по умолчанию (телефон); на десктопе: `ctx.app.formatDate` по настройкам приложения. */
export function formatTime(lang: string, ms: number): string {
  return formatDateTime(ms, "datetime", lang)
}

export function formatSize(lang: string, bytes: number): string {
  const units = ["B", "KB", "MB", "GB"]
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  const n = new Intl.NumberFormat(lang, { maximumFractionDigits: i === 0 ? 0 : 1 }).format(value)
  return `${n} ${units[i]}`
}

/** Поля формы настроек хранилища → изменения для `updateVault` (`null`: значения неверны). */
export function settingsPatch(
  current: SyncVaultSettings,
  form: { maxMb: string; days: string },
): { maxFileSize?: number; historyDays?: number } | null {
  const mb = Number(form.maxMb.replace(",", "."))
  const days = Number(form.days)
  if (!Number.isFinite(mb) || mb <= 0 || !Number.isInteger(days) || days < 0) return null
  const patch: { maxFileSize?: number; historyDays?: number } = {}
  const size = Math.round(mb * MB)
  if (size !== current.maxFileSize) patch.maxFileSize = size
  if (days !== current.historyDays) patch.historyDays = days
  return patch
}

/** Значения формы из настроек хранилища. */
export function settingsForm(s: SyncVaultSettings): { maxMb: string; days: string } {
  const mb = s.maxFileSize / MB
  return { maxMb: String(Math.round(mb * 10) / 10), days: String(s.historyDays) }
}

export function skippedKey(s: SyncSkipped): string {
  return s.reason === "tooLarge" ? "sync.skipped.tooLarge" : "sync.skipped.failed"
}
