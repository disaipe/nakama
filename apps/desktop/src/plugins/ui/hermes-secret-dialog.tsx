import { useState } from "react"
import { useTranslation } from "react-i18next"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { PasswordInput } from "@nakama/plugin-api/ui"
import { useStore } from "@/lib/use-store"
import { answerHermesSecret, hermesSecretDialog, type HermesSecretRequest } from "../hermes-host"

/**
 * Пароль sudo или секрет, который просит агент Hermes, и пароль входа в подключение «адрес».
 * Рисует ядро: введённое уходит прямо в Rust (и gateway), плагин его не видит.
 */
export function HermesSecretDialog() {
  const req = useStore(hermesSecretDialog)
  return (
    <AlertDialog open={!!req} onOpenChange={(open) => !open && answerHermesSecret(null)}>
      {/* key даёт новое поле на каждый запрос: прежний ввод не остаётся. */}
      {req && <SecretContent key={String(req.id)} req={req} />}
    </AlertDialog>
  )
}

function SecretContent({ req }: { req: HermesSecretRequest }) {
  const { t } = useTranslation()
  const [value, setValue] = useState("")
  const sudo = req.kind === "sudo"
  const signIn = req.kind === "signIn"
  return (
    <AlertDialogContent data-testid="hermes-secret-dialog" data-kind={req.kind}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          answerHermesSecret(value)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{signIn ? t("hermes.signInTitle") : sudo ? t("hermes.sudoTitle") : t("hermes.secretTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="max-h-60 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere">
            {signIn
              ? t("hermes.signInDescription", { user: req.envVar ?? "", prompt: req.prompt.trim() })
              : sudo
                ? t("hermes.sudoDescription", { plugin: req.pluginName, command: req.prompt.trim() })
                : t("hermes.secretDescription", { plugin: req.pluginName, name: req.envVar ?? "", prompt: req.prompt.trim() })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <PasswordInput
          component={Input}
          autoFocus
          autoComplete="off"
          data-testid="hermes-secret-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{signIn ? t("hermes.signInHint") : t("hermes.secretHint")}</p>
        <AlertDialogFooter>
          <AlertDialogCancel type="button" data-testid="hermes-secret-cancel" onClick={() => answerHermesSecret(null)}>
            {t("dialog.cancel")}
          </AlertDialogCancel>
          <Button type="submit" data-testid="hermes-secret-ok">
            {signIn ? t("hermes.signIn") : t("dialog.ok")}
          </Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  )
}
