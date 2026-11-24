/**
 * Контекстное меню редактора: оформление выделения (или слова под курсором), ссылка,
 * вид абзаца и буфер обмена. Рисует ядро (`ctx.ui.contextMenu`); пункты — те же действия,
 * что у сочетаний клавиш и меню «/».
 */
import type { IconComponent, MenuItem } from "@nakama/plugin-api"
import type { EditorView } from "@codemirror/view"
import {
  BoldIcon,
  ClipboardPasteIcon,
  CodeIcon,
  CopyIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  ListTodoIcon,
  PilcrowIcon,
  ScissorsIcon,
  SquareCodeIcon,
  StrikethroughIcon,
  TextQuoteIcon,
  UnlinkIcon,
} from "lucide-react"

import { activeBlock, toggleBlock, wrapCodeBlock, type BlockKind } from "./block-format.ts"
import { readClipboard, writeClipboard } from "./clipboard.ts"
import { markActive, toggleMark, type Mark } from "./format.ts"
import { linkAt, unlinkSpec } from "./link-edit.ts"

export interface EditorMenuEnv {
  t: (key: string) => string
  openLink: (view: EditorView) => void
  /** Асинхронное действие с уведомлением об ошибке (буфер обмена). */
  attempt: (op: () => Promise<void>) => void
}

const MARKS: { mark: Mark; key: string; icon: IconComponent; shortcut?: string }[] = [
  { mark: "**", key: "editor.bold", icon: BoldIcon, shortcut: "Ctrl+B" },
  { mark: "*", key: "editor.italic", icon: ItalicIcon, shortcut: "Ctrl+I" },
  { mark: "~~", key: "editor.strike", icon: StrikethroughIcon, shortcut: "Ctrl+Shift+X" },
  { mark: "`", key: "editor.code", icon: CodeIcon },
]

const BLOCKS: { kind: BlockKind; key: string; icon: IconComponent }[] = [
  { kind: "h1", key: "slash.h1", icon: Heading1Icon },
  { kind: "h2", key: "slash.h2", icon: Heading2Icon },
  { kind: "h3", key: "slash.h3", icon: Heading3Icon },
  { kind: "bullet", key: "slash.bullet", icon: ListIcon },
  { kind: "numbered", key: "slash.numbered", icon: ListOrderedIcon },
  { kind: "task", key: "slash.task", icon: ListTodoIcon },
  { kind: "quote", key: "slash.quote", icon: TextQuoteIcon },
]

/** Текст всех выделений (несколько — через перевод строки, как копирует CodeMirror). */
function selectedText(view: EditorView): string {
  const { state } = view
  return state.selection.ranges
    .filter((r) => !r.empty)
    .map((r) => state.sliceDoc(r.from, r.to))
    .join(state.lineBreak)
}

/** Вставка из буфера тем же путём, что Ctrl+V: обработчики вставки редактора (HTML → markdown, адрес, таблица). */
function pasteInto(view: EditorView, text: string, html: string | null) {
  const data = new DataTransfer()
  data.setData("text/plain", text)
  if (html) data.setData("text/html", html)
  view.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
}

export function editorMenu(view: EditorView, env: EditorMenuEnv): MenuItem[] {
  const { state } = view
  const { t } = env
  const main = state.selection.main
  const run = (spec: Parameters<EditorView["dispatch"]>[0]) => {
    view.dispatch(spec)
    view.focus()
  }

  const marks: MenuItem[] = MARKS.map((m) => ({
    label: t(m.key),
    icon: m.icon,
    shortcut: m.shortcut,
    checked: markActive(state, m.mark),
    onSelect: () => run(toggleMark(view.state, m.mark)),
  }))

  const link = linkAt(state, main.from)
  const onLink = link && main.from >= link.from && main.to <= link.to
  const links: MenuItem[] = onLink
    ? [
        { label: t("link.edit"), icon: LinkIcon, shortcut: "Ctrl+K", onSelect: () => env.openLink(view) },
        { label: t("link.unlink"), icon: UnlinkIcon, onSelect: () => run(unlinkSpec(link)) },
      ]
    : [{ label: t("editor.link"), icon: LinkIcon, shortcut: "Ctrl+K", onSelect: () => env.openLink(view) }]

  const block = activeBlock(state)
  const paragraph: MenuItem = {
    label: t("editor.paragraph"),
    icon: PilcrowIcon,
    items: [
      ...BLOCKS.map(
        (b): MenuItem => ({
          label: t(b.key),
          icon: b.icon,
          checked: block === b.kind,
          onSelect: () => run(toggleBlock(view.state, b.kind)),
        }),
      ),
      { type: "separator" },
      { label: t("slash.code"), icon: SquareCodeIcon, onSelect: () => run(wrapCodeBlock(view.state)) },
    ],
  }

  const text = selectedText(view)
  const clipboard: MenuItem[] = [
    {
      label: t("editor.cut"),
      icon: ScissorsIcon,
      shortcut: "Ctrl+X",
      disabled: !text,
      onSelect: () =>
        env.attempt(async () => {
          await writeClipboard(text)
          run({ ...view.state.replaceSelection(""), userEvent: "delete.cut", scrollIntoView: true })
        }),
    },
    {
      label: t("editor.copy"),
      icon: CopyIcon,
      shortcut: "Ctrl+C",
      disabled: !text,
      onSelect: () => env.attempt(() => writeClipboard(text)),
    },
    {
      label: t("editor.paste"),
      icon: ClipboardPasteIcon,
      shortcut: "Ctrl+V",
      onSelect: () =>
        env.attempt(async () => {
          const clip = await readClipboard()
          view.focus()
          pasteInto(view, clip.text, clip.html)
        }),
    },
  ]

  return [...marks, ...links, { type: "separator" }, paragraph, { type: "separator" }, ...clipboard]
}
