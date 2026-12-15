// Длинное сообщение: кнопка «На весь экран» в углу поля и редактор на весь экран (макет
// phone-media-composer-v1). Текст общий с полем: редактор правит тот же черновик.
import { useEffect, useRef } from "react"
import { Maximize2, Minimize2 } from "lucide-react"
import { t } from "../i18n"
import { useBackLayer } from "../ui"
import { SendButton } from "./composer"

export function ExpandButton({ onClick, testid }: { onClick: () => void; testid: string }) {
  return (
    <button type="button" className="absolute top-1 right-1 grid size-8 place-items-center rounded-full text-muted-foreground active:bg-accent" aria-label={t("agents.expand")} data-testid={testid} onClick={onClick}>
      <Maximize2 className="size-4" />
    </button>
  )
}

export function FullEditor({
  value,
  onChange,
  onClose,
  onSend,
  canSend,
  placeholder,
  testid,
}: {
  value: string
  onChange: (text: string) => void
  onClose: () => void
  onSend: () => void
  canSend: boolean
  placeholder: string
  testid: string
}) {
  useBackLayer(onClose)
  const area = useRef<HTMLTextAreaElement>(null)
  // Курсор в конец текста, клавиатура остаётся открытой.
  useEffect(() => {
    const el = area.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  return (
    <div className="safe-top fixed inset-0 z-50 flex flex-col bg-background text-foreground" data-testid={testid}>
      <div className="flex h-14 shrink-0 items-center gap-1 border-b px-2">
        <button className="grid size-10 place-items-center rounded-md active:bg-accent" aria-label={t("agents.collapse")} data-testid={`${testid}-collapse`} onClick={onClose}>
          <Minimize2 className="size-5" />
        </button>
        <span className="min-w-0 flex-1 truncate text-base font-semibold">{t("agents.messageTitle")}</span>
        <SendButton
          disabled={!canSend}
          testid={`${testid}-send`}
          onClick={() => {
            onSend()
            onClose()
          }}
        />
      </div>
      <textarea
        ref={area}
        className="safe-bottom-overlay min-h-0 flex-1 resize-none bg-background px-4 py-3 text-base outline-none"
        value={value}
        placeholder={placeholder}
        aria-label={t("agents.messageTitle")}
        data-testid={`${testid}-text`}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}
