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
import { useStore } from "@/lib/use-store"
import { answerAskpass, askpassDialog, type AskpassRequest } from "../host"

/**
 * Запрос ssh (SSH_ASKPASS) у хоста с «Запоминать пароль»: пароль или passphrase (можно
 * сохранить в системном хранилище), код, подтверждение ключа сервера. Рисует ядро:
 * введённое уходит прямо в Rust, плагин его не видит.
 */
export function AskpassDialog() {
  const req = useStore(askpassDialog)
  return (
    <AlertDialog open={!!req} onOpenChange={(open) => !open && answerAskpass(null, false)}>
      {/* key даёт новое поле на каждый запрос: прежний ввод не остаётся. */}
      {req && <AskpassContent key={req.request} req={req} />}
    </AlertDialog>
  )
}

function AskpassContent({ req }: { req: AskpassRequest }) {
  const { t } = useTranslation()
  const [value, setValue] = useState("")
  const [remember, setRemember] = useState(true)
  const confirm = req.kind === "confirm"
  return (
    <AlertDialogContent data-testid="askpass-dialog" data-kind={req.kind}>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          answerAskpass(value, req.kind === "secret" && remember)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t("terminal.askpassTitle", { host: req.host })}</AlertDialogTitle>
          <AlertDialogDescription className="max-h-60 overflow-y-auto font-mono text-xs whitespace-pre-wrap wrap-anywhere">
            {req.prompt.trim()}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!confirm && (
          <Input
            type={req.kind === "secret" ? "password" : "text"}
            autoFocus
            autoComplete="off"
            data-testid="askpass-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
        {req.kind === "secret" && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              data-testid="askpass-remember"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span className="grid gap-0.5">
              {t("terminal.askpassRemember")}
              <span className="text-xs text-muted-foreground">{t("terminal.askpassRememberHint")}</span>
            </span>
          </label>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel type="button" data-testid="askpass-cancel" onClick={() => answerAskpass(confirm ? "no" : null, false)}>
            {confirm ? t("terminal.askpassNo") : t("dialog.cancel")}
          </AlertDialogCancel>
          {confirm ? (
            <Button type="button" data-testid="askpass-ok" onClick={() => answerAskpass("yes", false)}>
              {t("terminal.askpassYes")}
            </Button>
          ) : (
            <Button type="submit" data-testid="askpass-ok">
              {t("dialog.ok")}
            </Button>
          )}
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  )
}
