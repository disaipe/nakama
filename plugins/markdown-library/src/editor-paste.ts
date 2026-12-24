/**
 * Вставка файлов в документ: Ctrl+V с файлом из файлового менеджера или картинкой (скриншот)
 * сохраняет файл в папку вложений и вставляет ссылку. Остальное (текст, HTML) как раньше.
 */
import { Prec, type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

import { attachmentLink, readClip } from "./attachments"
import { docText } from "./doc-text"
import { cellPaste } from "./table-widget"

/**
 * `image`: вставка без данных (ни файлов, ни текста, ни HTML): так WebKitGTK вставляет картинку
 * из буфера (снимок экрана), не отдавая её странице; её прочитает ядро.
 */
export type PasteHandler = (clip: { files: File[]; fileUris: boolean; image: boolean }) => Promise<string[]>

export function attachmentPaste(save: PasteHandler, docPath: () => string): Extension {
  return [
    // Ячейки таблицы правятся вне CodeMirror: им тот же обработчик (table-widget.ts).
    cellPaste.of({ save, docPath }),
    Prec.high(
      EditorView.domEventHandlers({
        paste(event, view) {
          const clip = event.clipboardData && readClip(event.clipboardData)
          if (!clip) return false
          event.preventDefault()
          void save(clip).then((paths) => {
            const { state } = view
            // Ничего не сохранили (в буфере не было файла): вставить текст, как обычная вставка.
            const insert = paths.length ? paths.map((p) => attachmentLink(docPath(), p)).join("\n") : clip.plain
            if (!insert) return
            view.dispatch(state.replaceSelection(docText(insert)), { userEvent: "input.paste", scrollIntoView: true })
            view.focus()
          })
          return true
        },
      }),
    ),
  ]
}
