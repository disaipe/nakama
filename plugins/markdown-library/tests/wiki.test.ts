// Тесты src/wiki.ts: node --test tests/wiki.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { markdownLanguage } from "@codemirror/lang-markdown"
import { fromMarkdown } from "mdast-util-from-markdown"

import { embedSize, imageRefs, imagesAnchor, indentPrefix, parseWiki, remarkWiki, resolveWiki, wikiLabel } from "../src/wiki.ts"

const FILES = [
  "Личное/Машина.md",
  "Личное/_attachments/photo_1_.jpg",
  "Проекты/_attachments/photo_1_.jpg",
  "_attachments/shared.png",
  "a/deep/shared.png",
  "План.md",
  "notes/План.md",
  "notes/v1.2.md",
  "Pasted image 2024.png",
]

test("parseWiki: цель, раздел, подпись", () => {
  assert.deepEqual(parseWiki("папка/заметка#Раздел|подпись"), { target: "папка/заметка", heading: "Раздел", alias: "подпись" })
  assert.deepEqual(parseWiki(" x.png |300"), { target: "x.png", heading: "", alias: "300" })
  assert.deepEqual(parseWiki("#локальный"), { target: "", heading: "локальный", alias: null })
})

test("embedSize: ширина, ширина×высота, иначе подпись", () => {
  assert.deepEqual(embedSize("300"), { width: 300 })
  assert.deepEqual(embedSize("300x200"), { width: 300, height: 200 })
  assert.equal(embedSize("фото"), null)
  assert.equal(embedSize(null), null)
})

test("wikiLabel", () => {
  assert.equal(wikiLabel(parseWiki("notes/План.md")), "notes/План")
  assert.equal(wikiLabel(parseWiki("План#Итоги")), "План › Итоги")
  assert.equal(wikiLabel(parseWiki("План|мой план")), "мой план")
})

test("resolveWiki: по имени: в папке документа, иначе ближе к корню; регистр не важен", () => {
  const doc = "Личное/Машина.md"
  assert.equal(resolveWiki("photo_1_.jpg", doc, FILES), "Личное/_attachments/photo_1_.jpg")
  assert.equal(resolveWiki("photo_1_.jpg", "Проекты/x.md", FILES), "Проекты/_attachments/photo_1_.jpg")
  assert.equal(resolveWiki("shared.png", doc, FILES), "_attachments/shared.png")
  assert.equal(resolveWiki("PASTED IMAGE 2024.png", doc, FILES), "Pasted image 2024.png")
  assert.equal(resolveWiki("нет.png", doc, FILES), null)
})

test("resolveWiki: заметки без .md; имя с точкой", () => {
  assert.equal(resolveWiki("План", "x.md", FILES), "План.md")
  assert.equal(resolveWiki("План", "notes/y.md", FILES), "notes/План.md")
  assert.equal(resolveWiki("v1.2", "x.md", FILES), "notes/v1.2.md")
})

test("resolveWiki: с путём: от корня, от документа, по концу пути", () => {
  assert.equal(resolveWiki("notes/План", "Личное/Машина.md", FILES), "notes/План.md")
  assert.equal(resolveWiki("_attachments/photo_1_.jpg", "Личное/Машина.md", FILES), "Личное/_attachments/photo_1_.jpg")
  assert.equal(resolveWiki("deep/shared.png", "x.md", FILES), "a/deep/shared.png")
  assert.equal(resolveWiki("/План", "notes/y.md", FILES), "План.md")
})

test("imageRefs: md и wiki, код пропускается, не-картинки нет", () => {
  const text = [
    "# Заголовок",
    "![[photo_1_.jpg]] и ![[shared.png|200]]",
    "![схема](img/a.png) ![веб](https://e.com/x.png)",
    "`![[в коде.png]]`",
    "```",
    "![[в блоке.png]]",
    "```",
    "![[Заметка]] ![](doc.pdf)",
    "![[x.png|подпись]]",
  ].join("\r\n")
  const refs = imageRefs(text, true)
  assert.deepEqual(
    refs.map((r) => [r.kind, r.src, r.alt, r.width ?? null]),
    [
      ["wiki", "photo_1_.jpg", "photo_1_.jpg", null],
      ["wiki", "shared.png", "shared.png", 200],
      ["md", "img/a.png", "схема", null],
      ["md", "https://e.com/x.png", "веб", null],
      ["wiki", "x.png", "подпись", null],
    ],
  )
  // Позиция: конец своей строки (до \r\n).
  const line2 = text.split("\r\n").slice(0, 2).join("\r\n").length
  assert.equal(refs[0].lineEnd, line2)
  assert.equal(refs[1].lineEnd, line2)
  assert.equal(text.slice(refs[4].lineEnd), "")
  assert.deepEqual(imageRefs(text, false).map((r) => r.kind), ["md", "md"])
  // Готовое дерево (редактор передаёт своё): тот же результат, что с новым разбором.
  assert.deepEqual(imageRefs(text, true, markdownLanguage.parser.parse(text)), refs)
})

type Node = { type: string; value?: string; url?: string; alt?: string; children?: Node[]; data?: { hProperties?: Record<string, unknown> } }
const run = (md: string) => {
  const tree = fromMarkdown(md) as unknown as Node
  remarkWiki({ resolve: (t) => resolveWiki(t, "Личное/Машина.md", FILES) })()(tree as never)
  return tree
}
const flat = (n: Node): Node[] => [n, ...(n.children ?? []).flatMap(flat)]

test("remarkWiki: настоящий разбор markdown: картинки и ссылки", () => {
  const nodes = flat(run("Фото ![[photo_1_.jpg|300]] и [[План|план]], [[нет]].\n\n`[[код]]` [ссылка [[x]]](u)"))
  const img = nodes.find((n) => n.type === "image")!
  assert.equal(img.data?.hProperties?.["data-ml-path"], "Личное/_attachments/photo_1_.jpg")
  assert.equal(img.data?.hProperties?.width, 300)
  const links = nodes.filter((n) => n.type === "link" && n.data?.hProperties)
  assert.deepEqual(
    links.map((l) => [l.children?.[0].value, l.data?.hProperties?.["data-ml-path"]]),
    [
      ["план", "План.md"],
      ["нет", ""],
    ],
  )
  // Код и текст внутри обычной ссылки не тронуты.
  assert.ok(nodes.some((n) => n.type === "inlineCode" && n.value === "[[код]]"))
  assert.ok(nodes.some((n) => n.type === "text" && n.value?.includes("[[x]]")))
})

test("remarkWiki: имена с подчёркиваниями не становятся курсивом", () => {
  const nodes = flat(run("![[PvpTN-dJiGiAX5bwCSUAgiBhqs0ilg_l4FfT13O9bkk_.jpg]]"))
  assert.ok(!nodes.some((n) => n.type === "emphasis"))
  assert.equal(nodes.filter((n) => n.type === "image").length, 1)
})

test("indentPrefix: картинки под строкой начинаются с её текста", () => {
  const cut = (s: string) => s.slice(0, indentPrefix(s))
  assert.equal(cut("![](a.png)"), "")
  assert.equal(cut("text ![](a.png)"), "")
  assert.equal(cut("    ![](a.png)"), "    ")
  assert.equal(cut("\t\t![[a.png]]"), "\t\t")
  assert.equal(cut("- ![](a.png)"), "- ")
  assert.equal(cut("  * text ![](a.png)"), "  * ")
  assert.equal(cut("12. ![](a.png)"), "12. ")
  assert.equal(cut("- [x] ![](a.png)"), "- [x] ")
  assert.equal(cut("> > - ![](a.png)"), "> > - ")
  // Без пробела после `-` это не маркер списка.
  assert.equal(cut("-![](a.png)"), "")
})

test("imagesAnchor: продолжение пункта списка выравнивается по тексту пункта", () => {
  const doc = ["Plain", "![](a.png)", "", "- item", "  ![](a.png)", "- ![](a.png)", "\t- [ ] nested", "\t\t![](a.png)", "", "> ![](a.png)", ""].join("\n")
  const from = (n: number) => doc.split("\n").slice(0, n - 1).join("\n").length + (n > 1 ? 1 : 0)
  const at = (n: number) => imagesAnchor(doc, from(n))
  assert.equal(at(2), from(2))
  assert.equal(at(5), from(4) + 2) // текст «item»
  assert.equal(at(6), from(6) + 2) // своя строка пункта
  assert.equal(at(8), from(7) + "\t- [ ] ".length) // текст «nested»
  assert.equal(at(10), from(10) + 2)
})
