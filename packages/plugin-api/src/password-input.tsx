import { useState, type ComponentProps, type ComponentType } from "react"
import { cn } from "cn"
import { EyeIcon, EyeOffIcon } from "lucide-react"

const LABELS = {
  en: { show: "Show password", hide: "Hide password" },
  ru: { show: "Показать пароль", hide: "Скрыть пароль" },
}

/**
 * Поле пароля с кнопкой «глаз»: показать введённое и проверить раскладку и регистр. Вид поля
 * задаёт место вызова: `component` (поле shadcn `Input`) или `className` обычного `<input>`; кнопка
 * встаёт внутрь справа.
 * Язык подписи кнопки: `lang` у `<html>` (ядро и телефон его ставят).
 */
export function PasswordInput({
  component: Field = "input",
  className,
  disabled,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { component?: ComponentType<ComponentProps<"input">> | "input" }) {
  const [shown, setShown] = useState(false)
  const l = document.documentElement.lang.startsWith("ru") ? LABELS.ru : LABELS.en
  const label = shown ? l.hide : l.show
  const Icon = shown ? EyeOffIcon : EyeIcon
  return (
    <div className="relative w-full min-w-0">
      <Field
        {...props}
        type={shown ? "text" : "password"}
        disabled={disabled}
        // Видимый пароль не уходит в подсказки и исправления клавиатуры.
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className={cn(className, "pr-9")}
      />
      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground disabled:pointer-events-none disabled:opacity-50"
        title={label}
        aria-label={label}
        aria-pressed={shown}
        disabled={disabled}
        data-password-toggle
        // Фокус остаётся в поле: на телефоне клавиатура не прячется.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setShown((v) => !v)}
      >
        <Icon className="size-4" aria-hidden />
      </button>
    </div>
  )
}
