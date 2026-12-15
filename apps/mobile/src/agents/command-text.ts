// Подписи состояния команд телефона: общие для экрана сессии и формы новой сессии.
import type { SentCommand } from "@nakama/agent-chat/companion-model.ts"
import { t, type Key } from "../i18n"

const reasonText = (c: SentCommand) => (c.reason ? t(`agents.reason.${c.reason}` as Key) : c.message || t("agents.reason.failed"))

/** Подпись состояния команды: «отправлено», «ПК принял», «выполнена», отказ с причиной. */
export function stateText(c: SentCommand): string {
  switch (c.state) {
    case "rejected":
      return t("agents.cmd.rejected", { reason: reasonText(c) })
    case "failed":
      return t("agents.cmd.failed", { reason: c.message || reasonText(c) })
    default:
      return t(`agents.cmd.${c.state}` as Key)
  }
}

/** Команда не выполнена: отказ, ошибка или ПК не принял. */
export const bad = (c: SentCommand) => c.state === "rejected" || c.state === "failed" || c.state === "lost"
