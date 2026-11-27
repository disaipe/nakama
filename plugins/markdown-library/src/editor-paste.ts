/**
 * Вставка файлов в документ: Ctrl+V с файлом из файлового менеджера или картинкой (скриншот)
 * сохраняет файл в папку вложений и вставляет ссылку. Остальное (текст, HTML) — как раньше.
 */
import { Prec, type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

import { attachmentLink, hasFileUris, hasOnlyFileUris } from "./attachments"

/**
 * `image` — вставка без данных (ни файлов, ни текста, ни HTML): так WebKitGTK вставляет картинку
 * из буфера (снимок экрана), не отдавая её странице, — её прочитает ядро.
 */
export type PasteHandler = (clip: { files: File[]; fileUris: boolean; image: boolean }) => Promise<string[]>

export function attachmentPaste(save: PasteHandler, docPath: () => string): Extension {
  return Prec.high(
    EditorView.domEventHandlers({
      paste(event, view) {
        const data = event.clipboardData
        if (!data) return false
        // Читать буфер можно только сейчас, до первого await.
        const files = [...data.items].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter((f): f is File => !!f)
        const uriList = data.types.includes("text/uri-list") ? data.getData("text/uri-list") : ""
        const plainNow = data.getData("text/plain")
        const types = [...data.types]
        // Файл из файлового менеджера. WebKitGTK сообщает тип text/uri-list, но адреса file:// не
        // отдаёт (getData — пустая строка), поэтому список файлов читает ядро (pasteFiles).
        // Ссылка из браузера тоже text/uri-list, но с адресом и HTML — её вставляем как раньше.
        const hiddenUris = types.includes("text/uri-list") && !uriList.trim() && !types.includes("text/html")
        const fileUris = hasFileUris(uriList) || hasOnlyFileUris(plainNow) || hiddenUris
        const image = files.length === 0 && !fileUris && !plainNow && !types.includes("text/html")
        if (files.length === 0 && !fileUris && !image) return false
        event.preventDefault()
        void save({ files, fileUris, image }).then((paths) => {
          const { state } = view
          // Ничего не сохранили (в буфере не было файла) — вставить текст, как обычная вставка.
          const insert = paths.length ? paths.map((p) => attachmentLink(docPath(), p)).join(state.lineBreak) : plainNow
          if (!insert) return
          view.dispatch(state.replaceSelection(insert), { userEvent: "input.paste", scrollIntoView: true })
          view.focus()
        })
        return true
      },
    }),
  )
}
