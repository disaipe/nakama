// Панель оформления над клавиатурой (экран заметки): заголовки, списки, флажки, жирный,
// курсив, ссылка, код. Правки: те же функции, что меню редактора десктопа (block-format.ts,
// format.ts, окно ссылки editing.ts); фокус остаётся в редакторе, клавиатура не прячется.
import { useState, type ReactNode } from "react"
import type { EditorState, TransactionSpec } from "@codemirror/state"
import { Bold, Code, Heading1, Heading2, Heading3, Italic, Keyboard, Link, List, ListOrdered, ListTodo, Paperclip, SquareCode } from "lucide-react"

import { activeBlock, toggleBlock, wrapCodeBlock, type BlockKind } from "../../../plugins/markdown-library/src/block-format"
import type { DocSession } from "../../../plugins/markdown-library/src/document"
import { openLinkEditor } from "../../../plugins/markdown-library/src/editing"
import { markActive, toggleMark, type Mark } from "../../../plugins/markdown-library/src/format"
import { useObservable } from "../../../plugins/markdown-library/src/observable"
import { t, type Key } from "./i18n"
import type { MobileLibrary } from "./library"

const BLOCKS: [BlockKind, Key, ReactNode][] = [
  ["h1", "fmt.h1", <Heading1 className="size-5" />],
  ["h2", "fmt.h2", <Heading2 className="size-5" />],
  ["h3", "fmt.h3", <Heading3 className="size-5" />],
  ["bullet", "fmt.bullet", <List className="size-5" />],
  ["numbered", "fmt.numbered", <ListOrdered className="size-5" />],
  ["task", "fmt.task", <ListTodo className="size-5" />],
]
const MARKS: [Mark, Key, ReactNode][] = [
  ["**", "fmt.bold", <Bold className="size-5" />],
  ["*", "fmt.italic", <Italic className="size-5" />],
  ["`", "fmt.code", <Code className="size-5" />],
]

export function FormatBar({ session, library }: { session: DocSession; library: MobileLibrary }) {
  // Курсор и текст меняются: подсветка нажатых кнопок (EditorUi.changed на каждое обновление).
  useObservable(session.ui)
  // Поле выбора файла: состоянием (callback ref), а не useRef: обращаться к нему нужно из
  // обработчика, созданного во время отрисовки.
  const [picker, setPicker] = useState<HTMLInputElement | null>(null)
  const view = session.editorView
  const state = view?.state ?? null
  const block = state ? activeBlock(state) : null
  const apply = (fn: (s: EditorState) => TransactionSpec) => {
    if (!view) return
    view.dispatch(fn(view.state))
    view.focus()
  }
  // Выбор файла: системное окно Android (ACTION_GET_CONTENT через WebView), разрешений не нужно.
  // Файл копируется в библиотеку, ссылка встаёт на место курсора (оно сохраняется без фокуса).
  const attach = async (files: File[]) => {
    if (!files.length) return
    const paths = await library.attachFiles(files)
    const v = session.editorView
    if (v) library.insertAttachments(v, session.file.path, paths)
  }
  const key = (id: string, label: Key, icon: ReactNode, onPress: () => void, pressed?: boolean) => (
    <button
      key={id}
      className={`flex size-10 shrink-0 items-center justify-center rounded-md active:bg-accent ${pressed ? "bg-secondary text-secondary-foreground" : ""}`}
      aria-label={t(label)}
      title={t(label)}
      aria-pressed={pressed}
      data-fmt={id}
      // Касание кнопки не должно забирать фокус у редактора (иначе клавиатура закроется).
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
    >
      {icon}
    </button>
  )
  return (
    <div className="safe-bottom shrink-0 border-t bg-background" role="toolbar" aria-label={t("fmt.label")} data-testid="format-bar">
      <div className="no-scrollbar flex items-center gap-0.5 overflow-x-auto px-1 py-1">
        {BLOCKS.map(([kind, label, icon]) => key(kind, label, icon, () => apply((s) => toggleBlock(s, kind)), block === kind))}
        <div className="mx-1 h-6 w-px shrink-0 bg-border" />
        {MARKS.map(([mark, label, icon]) => key(mark, label, icon, () => apply((s) => toggleMark(s, mark)), !!state && markActive(state, mark)))}
        {key("link", "fmt.link", <Link className="size-5" />, () => view && openLinkEditor(view, session.ui))}
        {key("attach", "fmt.attach", <Paperclip className="size-5" />, () => picker?.click())}
        <input
          ref={setPicker}
          type="file"
          multiple
          hidden
          data-testid="attach-input"
          onChange={(e) => {
            // Сбросить выбор: тот же файл можно выбрать снова.
            const input = e.currentTarget
            const files = [...(input.files ?? [])]
            input.value = ""
            void attach(files)
          }}
        />
        {key("codeBlock", "fmt.codeBlock", <SquareCode className="size-5" />, () => apply(wrapCodeBlock))}
        <div className="mx-1 h-6 w-px shrink-0 bg-border" />
        {key("hide", "fmt.hideKeyboard", <Keyboard className="size-5" />, () => view?.contentDOM.blur())}
      </div>
    </div>
  )
}
