import assert from "node:assert/strict"
import test from "node:test"

import { COMMIT_TAG, commitsInCode, isCommitWord, remarkCommits, splitCommits } from "../src/commit-links.ts"

test("хеш коммита: 7–40 строчных шестнадцатеричных знаков; в тексте есть цифра и буква, в коде любой", () => {
  assert.equal(isCommitWord("98d8200"), true)
  assert.equal(isCommitWord("d0d95c3a1b2c3d4e5f60718293a4b5c6d7e8f901"), true)
  assert.equal(isCommitWord("1234567"), false) // число в тексте
  assert.equal(isCommitWord("defaced"), false) // слово в тексте
  // В коде: короткий хеш из одних цифр бывает (`7502264`).
  assert.equal(isCommitWord("7502264", "code"), true)
  assert.equal(isCommitWord("defaced", "code"), true)
  assert.equal(isCommitWord("98d820", "code"), false)
  assert.equal(isCommitWord("98D8200", "code"), false)
  assert.equal(isCommitWord("98d8200 x", "code"), false)
})

test("хеш коммита в тексте: отдельным словом, не в пути, UUID, адресе и имени файла", () => {
  const hashes = (s: string) => splitCommits(s).filter((p) => p.hash).map((p) => p.text)
  assert.deepEqual(hashes("98d8200 feat(core): ..., d0d95c3."), ["98d8200", "d0d95c3"])
  assert.deepEqual(hashes("коммит 98d8200: готово"), ["98d8200"])
  assert.deepEqual(hashes("a/98d8200 x-98d8200 98d8200-x 98d8200.txt #98d8200 3ec6f93fe063-11aa"), [])
  assert.deepEqual(hashes("1234567 и job 3ec6f93fe063"), ["3ec6f93fe063"])
  assert.equal(splitCommits("без хешей").length, 1)
  assert.equal(splitCommits("a 98d8200 b").map((p) => p.text).join(""), "a 98d8200 b")
})

test("хеш внутри кода со строкой: первым словом (git log --oneline) любой, дальше по правилу текста", () => {
  const hashes = (s: string) => commitsInCode(s)?.filter((p) => p.hash).map((p) => p.text) ?? null
  assert.deepEqual(hashes("51728b9 feat(agents): хеши коммитов ссылками на плагин Git"), ["51728b9"])
  assert.deepEqual(hashes("7502264 feat: one"), ["7502264"])
  assert.deepEqual(hashes("git show 98d8200 --stat"), ["98d8200"])
  assert.equal(hashes("npm run build"), null)
  // Число первым словом тоже кандидат: ссылкой станет, только если Git найдёт такой коммит.
  assert.deepEqual(hashes("1234567 строк"), ["1234567"])
  assert.equal(commitsInCode("51728b9 feat: x")!.map((p) => p.text).join(""), "51728b9 feat: x")
})

test("remarkCommits: хеши текста элементами commit-ref, ссылки и код не трогает", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "text", value: "сделал 98d8200 и " },
          { type: "link", children: [{ type: "text", value: "d0d95c3" }] },
          { type: "inlineCode", value: "abc1234" },
        ],
      },
    ],
  }
  remarkCommits()(tree)
  const p = tree.children[0]!.children as { type: string; value?: string; data?: { hName?: string; hProperties?: { hash?: string } } }[]
  assert.deepEqual(
    p.map((n) => n.type),
    ["text", "commitRef", "text", "link", "inlineCode"],
  )
  assert.equal(p[1]!.data?.hName, COMMIT_TAG)
  assert.equal(p[1]!.data?.hProperties?.hash, "98d8200")
  assert.equal(p[0]!.value, "сделал ")
})
