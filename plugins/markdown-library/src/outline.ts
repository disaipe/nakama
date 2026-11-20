/** Заголовки документа по синтаксическому дереву CodeMirror (не путает # в коде и frontmatter). */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language"
import type { EditorState } from "@codemirror/state"

export interface Heading {
  level: number
  text: string
  /** Позиция начала заголовка в документе. */
  from: number
}

const HEADING = /^(?:ATX|Setext)Heading(\d)$/

/** Текст заголовка без разметки: `## **Важное** [ссылка](x) ##` → `Важное ссылка`. */
function plain(raw: string, atx: boolean): string {
  let s = atx ? raw.replace(/^#{1,6}[ \t]*/, "").replace(/[ \t]+#+[ \t]*$/, "") : raw.split(/\r?\n/)[0]
  s = s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/(\*\*|__|\*|_|~~|`)/g, "")
  return s.trim()
}

export function headingsOf(state: EditorState): Heading[] {
  // Разбор ленивый; для оглавления дочитываем документ (не дольше 200 мс).
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state)
  const out: Heading[] = []
  tree.iterate({
    enter(node) {
      const m = HEADING.exec(node.name)
      if (!m) return
      const text = plain(state.sliceDoc(node.from, node.to), node.name.startsWith("ATX"))
      if (text) out.push({ level: Number(m[1]), text, from: node.from })
      return false
    },
  })
  return out
}

/** Индекс заголовка, в разделе которого стоит курсор, или -1. */
export function activeHeading(headings: Heading[], pos: number): number {
  let active = -1
  for (let i = 0; i < headings.length && headings[i].from <= pos; i++) active = i
  return active
}
