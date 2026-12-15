// «+» (вложить) и карточки вложений поля ввода телефона (сессия и новая задача): системный выбор
// файла или фото (`<input type=file>`, на Android окно выбора системы), до отправки карточки
// с именем, размером и миниатюрой картинки, крестик убирает файл.
import { useRef } from "react"
import { FileText, Plus, X } from "lucide-react"
import { t } from "../i18n"
import { sizeText, type PendingFile } from "./attach"

/** «+»: выбор файлов (несколько сразу). */
export function AttachButton({ disabled, onPick, testid }: { disabled?: boolean; onPick: (files: File[]) => void; testid: string }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <button
        type="button"
        className="grid size-10 shrink-0 place-items-center rounded-full active:bg-accent disabled:opacity-40"
        disabled={disabled}
        aria-label={t("agents.attach.add")}
        data-testid={testid}
        onClick={() => input.current?.click()}
      >
        <span className="grid size-8 place-items-center rounded-full border-2 border-foreground">
          <Plus className="size-4" strokeWidth={2.5} />
        </span>
      </button>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        data-testid={`${testid}-input`}
        onChange={(e) => {
          const files = [...(e.currentTarget.files ?? [])]
          // Тот же файл можно выбрать снова (после крестика).
          e.currentTarget.value = ""
          if (files.length) onPick(files)
        }}
      />
    </>
  )
}

/** Карточки выбранных файлов над полем ввода. */
export function AttachList({ files, onRemove, testid }: { files: readonly PendingFile[]; onRemove: (id: string) => void; testid: string }) {
  if (!files.length) return null
  return (
    <div className="flex gap-2 overflow-x-auto px-1 pt-1.5 pb-1" data-testid={testid}>
      {files.map((f) => (
        <div key={f.id} className="relative flex w-40 shrink-0 items-center gap-2 rounded-lg border bg-muted/40 py-1.5 pr-7 pl-1.5" data-attachment={f.name} data-attachment-kind={f.preview ? "image" : "file"}>
          {f.preview ? (
            <img src={f.preview} alt="" className="size-9 shrink-0 rounded object-cover" draggable={false} />
          ) : (
            <span className="grid size-9 shrink-0 place-items-center rounded bg-background text-muted-foreground">
              <FileText className="size-5" />
            </span>
          )}
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-xs font-medium">{f.name}</span>
            <span className="text-[11px] text-muted-foreground">{sizeText(f.size)}</span>
          </span>
          <button
            type="button"
            className="absolute top-1 right-1 grid size-6 place-items-center rounded-full text-muted-foreground active:bg-accent"
            aria-label={t("agents.attach.remove", { name: f.name })}
            data-attachment-remove={f.name}
            onClick={() => onRemove(f.id)}
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}

/** Имена вложений в пузыре сообщения (файлы; картинки показаны миниатюрами). */
export function AttachedNames({ names }: { names?: readonly string[] }) {
  if (!names?.length) return null
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="phone-user-files">
      {names.map((n, i) => (
        <span key={`${n}-${i}`} className="flex max-w-full items-center gap-1 rounded-md border bg-background/60 px-1.5 py-0.5 text-xs" data-user-file={n}>
          <FileText className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{n}</span>
        </span>
      ))}
    </div>
  )
}
