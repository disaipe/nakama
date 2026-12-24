import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { FileIcon, ImageIcon, PaperclipIcon, SendHorizontalIcon, SquareIcon, XIcon } from "lucide-react"

import { Button } from "./ui/button.tsx"
import { Textarea } from "./ui/textarea.tsx"
import { applyCompletion, completionToken, isImageName, pastedImageName, type Attachment, type CompletionItem, type CompletionToken } from "./chat-model.ts"
import { forgetTextUndo, Tip } from "@nakama/plugin-api/ui"

/** Задержка запроса вариантов: печать не должна слать запрос на каждую букву. */
const COMPLETE_DELAY_MS = 120

interface Completion {
  token: CompletionToken
  items: CompletionItem[]
  replaceFrom: number | null
  index: number
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

/**
 * Что поле ввода просит у драйвера агента: варианты дополнения, выбор файлов и чтение буфера
 * обмена ядром. Без необязательного метода нет и его возможности (нет `pickFiles`: нет скрепки).
 */
export interface ComposerHost {
  /** Варианты для токена у курсора (`/команда`, путь); `sessionId: null`: новая сессия. */
  complete(sessionId: string | null, token: CompletionToken): Promise<{ items: CompletionItem[]; replaceFrom: number | null }>
  /** Системный диалог выбора файлов; пустой список: отмена. */
  pickFiles?(title: string): Promise<string[]>
  /** Картинка из буфера обмена, которую WebKitGTK странице не отдал (base64), или `null`. */
  clipboardImage?(): Promise<string | null>
  /** Пути файлов, скопированных в файловом менеджере (`text/uri-list`). */
  clipboardFiles?(): Promise<string[]>
}

/**
 * Поле сообщения: Enter: отправить, Shift+Enter: перенос, Esc: остановить ход.
 * `/…` и пути (`@file:`, `./`) дополняются вариантами драйвера; скрепка и вставка картинки: вложения.
 * Подсказку в поле (`placeholder`) даёт плагин: она зависит от агента и его режима во время хода.
 */
export function Composer({
  ctx,
  host,
  sessionId,
  value,
  onChange,
  attachments,
  onAttachments,
  onSend,
  disabled,
  running,
  onStop,
  autoFocus,
  placeholder,
  testId,
  testPrefix,
}: {
  ctx: PluginContext
  host: ComposerHost
  /** Сессия для путей и команд; `null`: новая сессия (пути не дополняются). */
  sessionId: string | null
  value: string
  onChange: (v: string) => void
  attachments: Attachment[]
  onAttachments: (list: Attachment[]) => void
  /** `how: "queue"`: кнопка во время хода: в очередь явно. */
  onSend: (how?: "queue") => void
  disabled?: boolean
  running?: boolean
  onStop?: () => void
  autoFocus?: boolean
  placeholder: string
  testId: string
  /** Начало `data-testid` частей поля (`<prefix>-send`, `<prefix>-attach` …). */
  testPrefix: string
}) {
  const t = useT(ctx)
  const area = useRef<HTMLTextAreaElement>(null)
  const [completion, setCompletion] = useState<Completion | null>(null)
  const request = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const caretAfter = useRef<number | null>(null)
  const sent = useRef(false)

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])

  // Курсор после подставленного варианта (когда новый текст уже в поле).
  useLayoutEffect(() => {
    const el = area.current
    if (el && caretAfter.current != null) {
      el.setSelectionRange(caretAfter.current, caretAfter.current)
      caretAfter.current = null
    }
  })

  const lookup = (text: string, caret: number) => {
    if (timer.current) clearTimeout(timer.current)
    const token = completionToken(text, caret)
    const seq = ++request.current
    if (!token) {
      setCompletion(null)
      return
    }
    // Другое слово или другой вид (команда ↔ путь): старые варианты сразу прочь, не дожидаясь новых.
    setCompletion((c) => (c && (c.token.kind !== token.kind || c.token.start !== token.start) ? null : c))
    timer.current = setTimeout(() => {
      void host.complete(sessionId, token).then((r) => {
        if (seq !== request.current) return // пока ждали, текст изменился
        setCompletion(r.items.length ? { token, items: r.items, replaceFrom: r.replaceFrom, index: 0 } : null)
      })
    }, COMPLETE_DELAY_MS)
  }

  const accept = (c: Completion, i: number) => {
    const next = applyCompletion(value, c.token, c.items[i].text, c.replaceFrom)
    request.current++
    setCompletion(null)
    caretAfter.current = next.caret
    onChange(next.text)
    // Папка или `@file:`: сразу следующий уровень.
    if (/[/:]$/.test(c.items[i].text)) lookup(next.text, next.caret)
  }

  // Сообщение ушло и поле очистилось: Ctrl+Z не возвращает отправленное (откат хода: `/undo`).
  // Старое ядро без общей отмены функцию не отдаёт.
  useLayoutEffect(() => {
    if (!sent.current || value) return
    sent.current = false
    if (typeof forgetTextUndo === "function") forgetTextUndo(area.current)
  }, [value])

  const send = (how?: "queue") => {
    request.current++
    setCompletion(null)
    sent.current = true
    onSend(how)
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    const c = completion
    if (c) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const step = e.key === "ArrowDown" ? 1 : -1
        setCompletion({ ...c, index: (c.index + step + c.items.length) % c.items.length })
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        request.current++
        setCompletion(null)
        return
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        // Слово уже набрано целиком: Enter отправляет, а не подставляет то же самое. Hermes отдаёт
        // точное совпадение с пробелом на конце (`snapshot `); без выбора стрелками: любой вариант.
        const typed = value.slice(c.token.kind === "slash" ? (c.replaceFrom ?? 1) : c.token.start, c.token.end)
        const exact = c.items[c.index].text.trimEnd() === typed || (c.index === 0 && c.items.some((item) => item.text.trimEnd() === typed))
        if (!(e.key === "Enter" && exact)) {
          e.preventDefault()
          accept(c, c.index)
          return
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      if (!disabled) send()
    } else if (e.key === "Escape" && running && onStop) {
      e.preventDefault()
      onStop()
    }
  }

  const pick = async () => {
    if (!host.pickFiles) return
    const paths = await host.pickFiles(t("attach.pick"))
    if (!paths.length) return
    onAttachments([...attachments, ...fromPaths(paths)])
    area.current?.focus()
  }

  /** Пути файлов → вложения: картинки и прочие файлы. */
  const fromPaths = (paths: string[]): Attachment[] =>
    paths.map((path) => ({ id: crypto.randomUUID(), kind: isImageName(path) ? "image" : "file", name: baseName(path), path }))

  /**
   * Вставка: картинка (снимок экрана) байтами; файлы, скопированные в файловом менеджере
   * (`text/uri-list`), путями, которые ядро прочитает из буфера само. Вставка без данных или
   * только с `text/html` вокруг `<img>`: картинка, которую WebKitGTK странице не отдал, её читает
   * ядро. Иначе обычный текст.
   */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = e.clipboardData
    const images = [...data.files].filter((f) => f.type.startsWith("image/"))
    const copiedFiles = data.types.includes("text/uri-list") || [...data.files].some((f) => !f.type.startsWith("image/"))
    // «Копировать изображение» в браузере кладёт рядом с картинкой `text/html` с `<img>`: это тоже картинка.
    const html = data.getData("text/html")
    const imageOnly = !html || /<img\b/i.test(html)
    if (host.clipboardImage && !copiedFiles && images.length === 0 && !data.getData("text/plain") && imageOnly) {
      e.preventDefault()
      ctx.log.info("paste without data, types:", [...data.types])
      void host.clipboardImage().then((base64) => {
        if (!base64) return
        const name = pastedImageName(new Date())
        onAttachments([...attachments, { id: crypto.randomUUID(), kind: "image", name, base64 }])
      })
      return
    }
    if (copiedFiles && host.clipboardFiles) {
      e.preventDefault()
      const text = data.getData("text/plain")
      const el = e.currentTarget
      const [from, to] = [el.selectionStart, el.selectionEnd]
      void host.clipboardFiles().then((paths) => {
        if (paths.length) onAttachments([...attachments, ...fromPaths(paths)])
        else if (text) onChange(value.slice(0, from) + text + value.slice(to)) // не файлы: вставить текст, как обычно
      })
      return
    }
    if (!images.length) return
    e.preventDefault()
    const now = new Date()
    void Promise.all(
      images.map(async (f, i): Promise<Attachment> => {
        const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png"
        const name = f.name && f.name !== "image.png" ? f.name : pastedImageName(now, ext, i)
        return { id: crypto.randomUUID(), kind: "image", name, base64: await readBase64(f) }
      }),
    ).then((added) => onAttachments([...attachments, ...added]))
  }

  const canSend = !disabled && (!!value.trim() || attachments.length > 0)
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-testid={`${testPrefix}-attachments`}>
          {attachments.map((a) => (
            <span key={a.id} data-attachment={a.kind} className="flex max-w-64 items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-1.5 text-xs">
              {a.kind === "image" ? <ImageIcon className="size-3.5 shrink-0" /> : <FileIcon className="size-3.5 shrink-0" />}
              <span className="min-w-0 truncate" title={a.path ?? a.name}>
                {a.name}
              </span>
              <Tip content={t("attach.remove")}>
                <button
                  type="button"
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={t("attach.remove")}
                  onClick={() => onAttachments(attachments.filter((x) => x.id !== a.id))}
                >
                  <XIcon className="size-3" />
                </button>
              </Tip>
            </span>
          ))}
        </div>
      )}
      <div className="relative flex items-end gap-2">
        {completion && (
          <ul
            role="listbox"
            data-testid={`${testPrefix}-completions`}
            className="absolute bottom-full left-0 z-20 mb-1 max-h-64 w-full max-w-xl overflow-y-auto rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
          >
            {completion.items.map((item, i) => (
              <li
                key={`${item.text}-${i}`}
                role="option"
                aria-selected={i === completion.index}
                data-completion={item.text}
                ref={(el) => {
                  if (el && i === completion.index) el.scrollIntoView({ block: "nearest" })
                }}
                className={cn("flex min-w-0 cursor-pointer items-baseline gap-2 rounded-sm px-2 py-1", i === completion.index && "bg-accent text-accent-foreground")}
                onMouseDown={(e) => {
                  e.preventDefault() // фокус остаётся в поле
                  accept(completion, i)
                }}
              >
                <span className="shrink-0 font-mono text-xs">{item.display}</span>
                {item.meta && <span className="min-w-0 truncate text-xs text-muted-foreground">{item.meta}</span>}
              </li>
            ))}
          </ul>
        )}
        <Textarea
          ref={area}
          data-testid={testId}
          value={value}
          autoFocus={autoFocus}
          rows={2}
          placeholder={placeholder}
          onChange={(e) => {
            sent.current = false
            onChange(e.target.value)
            lookup(e.target.value, e.target.selectionStart)
          }}
          onKeyDown={onKey}
          onPaste={onPaste}
          onBlur={() => {
            request.current++
            setCompletion(null)
          }}
          className="max-h-60 min-h-16 resize-none"
        />
        <div className="flex shrink-0 flex-col gap-1.5">
          {host.pickFiles && (
            <Tip content={t("attach.add")}>
              <Button size="icon" variant="ghost" aria-label={t("attach.add")} data-testid={`${testPrefix}-attach`} disabled={disabled} onClick={() => void pick()}>
                <PaperclipIcon />
              </Button>
            </Tip>
          )}
          {/* Ход идёт и поле пустое: на месте «Отправить» стоит «Остановить»; набран текст: он встанет в очередь. */}
          {running && onStop && !canSend ? (
            <Tip content={t("composer.stop")}>
              <Button size="icon" variant="secondary" aria-label={t("composer.stop")} data-testid={`${testPrefix}-stop`} onClick={onStop}>
                <SquareIcon className="fill-current" />
              </Button>
            </Tip>
          ) : (
            <Tip content={running ? t("composer.queue") : t("composer.send")}>
              <Button size="icon" aria-label={running ? t("composer.queue") : t("composer.send")} data-testid={`${testPrefix}-send`} disabled={!canSend} onClick={() => send(running ? "queue" : undefined)}>
                <SendHorizontalIcon />
              </Button>
            </Tip>
          )}
        </div>
      </div>
    </div>
  )
}
