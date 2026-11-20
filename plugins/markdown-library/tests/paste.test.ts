// Тесты src/paste.ts: вставка HTML как markdown.
import assert from "node:assert/strict"
import { test } from "node:test"

import { htmlToMarkdown } from "../src/paste.ts"

const TABLE = `<meta charset="utf-8"><!--StartFragment--><p>Контрольных точек нет.</p><table><thead><tr><th>Двойник</th><th>Счёт</th><th>Сейчас (последняя дата)</th><th>После удаления</th></tr></thead><tbody>
<tr><td>#9082, 600 EUR, 05.06.2026</td><td>#588 «Счет …1»</td><td>5 617,26 EUR (18.06.2026)</td><td>5 017,26 EUR</td></tr>
<tr><td>#6418, 3000 GBP | x</td><td>#581 <strong>«Revolut»</strong></td><td>151 135,94 GBP</td><td>148 135,94 GBP</td></tr>
</tbody></table><!--EndFragment-->`

test("table from a web page becomes a GFM table", () => {
  const md = htmlToMarkdown(TABLE)!
  const lines = md.split("\n")
  assert.equal(lines[0], "Контрольных точек нет.")
  assert.equal(lines[2], "| Двойник | Счёт | Сейчас (последняя дата) | После удаления |")
  assert.match(lines[3], /^\| -+ \| -+ \| -+ \| -+ \|$/)
  assert.equal(lines[4], "| #9082, 600 EUR, 05.06.2026 | #588 «Счет …1» | 5 617,26 EUR (18.06.2026) | 5 017,26 EUR |")
  // Вертикальная черта в ячейке экранируется, жирный остаётся жирным.
  assert.equal(lines[5], "| #6418, 3000 GBP \\| x | #581 **«Revolut»** | 151 135,94 GBP | 148 135,94 GBP |")
})

test("lists, links, headings, code", () => {
  const md = htmlToMarkdown(
    '<h2>Итоги</h2><ul><li>один</li><li><a href="https://x.org">ссылка</a><ul><li>вложенный</li></ul></li></ul>' +
      '<ol start="3"><li>три</li><li>четыре</li></ol><pre><code class="language-ts">const a = 1</code></pre>',
  )
  assert.equal(md, "## Итоги\n\n- один\n- [ссылка](https://x.org)\n  - вложенный\n\n3. три\n4. четыре\n\n```ts\nconst a = 1\n```")
})

test("HTML without markup (code editors) is pasted as plain text", () => {
  assert.equal(htmlToMarkdown('<div style="color:#333"><span>const x = 1 * 2</span><br><span>// _x_</span></div>'), null)
  assert.equal(htmlToMarkdown('<b style="font-weight:normal" id="docs-internal-guid-1"><span>просто текст</span></b>'), null)
})

test("Google Docs wrapper is not bold", () => {
  assert.equal(htmlToMarkdown('<b style="font-weight:normal"><p>Текст <a href="https://a.b">ссылка</a></p></b>'), "Текст [ссылка](https://a.b)")
})
