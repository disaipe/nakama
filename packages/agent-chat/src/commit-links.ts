/**
 * Хеши коммитов в ответе агента (`98d8200` в коде и в тексте): кандидаты в ссылки на коммит.
 * Ссылкой хеш становится, только если плагин Git нашёл коммит в подключённых репозиториях
 * (`CommitHost.find`), поэтому здесь отбор грубый: слово из 7–40 строчных шестнадцатеричных
 * знаков. В коде этого достаточно (короткий хеш бывает из одних цифр: `7502264`); в тексте нужны
 * и цифра, и буква, иначе каждое число и слово вроде `defaced` гоняло бы поиск по репозиториям.
 * Чистые функции; `remarkCommits`: плагин remark для `Markdown`.
 */

/** Коммит, найденный плагином Git: рабочий каталог, полный хеш, первая строка сообщения. */
export interface CommitLink {
  path: string
  oid: string
  summary: string
}

/** Поиск и показ коммитов (плагин Git); нет: хеши остаются текстом. */
export interface CommitHost {
  find(hash: string): Promise<CommitLink | null>
  /** Уже найденный коммит (без ожидания): перерисованное сообщение сразу со ссылкой, без мигания. */
  known(hash: string): CommitLink | null
  /** `space`: в пространстве Git, иначе рядом с чатом. */
  show(link: CommitLink, where: { space: boolean }): void
}

/** Хеш-кандидат: в коде (`` `7502264` ``) любой, в тексте с цифрой и буквой. */
export const isCommitWord = (s: string, where: "code" | "text" = "text"): boolean =>
  where === "code" ? /^[0-9a-f]{7,40}$/.test(s) : /^(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/.test(s)

// Слово целиком: не часть пути, адреса, UUID или идентификатора (`a/98d8200`, `x-98d8200`, `98d8200.txt`).
const WORD = /(?<![\w./#@:-])[0-9a-f]{7,40}(?![\w-]|\.\w)/g

/** Куски текста: обычный текст и хеши-кандидаты. */
export function splitCommits(text: string): { text: string; hash?: boolean }[] {
  const out: { text: string; hash?: boolean }[] = []
  let at = 0
  for (const m of text.matchAll(WORD)) {
    if (!isCommitWord(m[0])) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ text: m[0], hash: true })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/**
 * Хеши внутри кода в строке, где код не только хеш: `` `51728b9 feat(agents): …` `` (строка
 * `git log --oneline`). Первое слово по правилу кода (короткий хеш бывает из одних цифр), остальные
 * по правилу текста. Хешей нет: `null`.
 */
export function commitsInCode(code: string): { text: string; hash?: boolean }[] | null {
  const lead = /^([0-9a-f]{7,40})(?=\s)/.exec(code)?.[1]
  const rest = lead ? code.slice(lead.length) : code
  const parts = [...(lead ? [{ text: lead, hash: true }] : []), ...splitCommits(rest)]
  return parts.some((p) => p.hash) ? parts : null
}

interface MdNode {
  type: string
  value?: string
  children?: MdNode[]
  data?: Record<string, unknown>
}

/** Элемент разметки для хеша в тексте: `Markdown` рисует его компонентом `commit-ref`. */
export const COMMIT_TAG = "commit-ref"

/**
 * Плагин remark: хеши в тексте (не в ссылках и не в коде: код разбирает `Markdown` сам) становятся
 * элементами `commit-ref` с атрибутом `hash`.
 */
export function remarkCommits() {
  const walk = (node: MdNode) => {
    if (!node.children || node.type === "link" || node.type === "linkReference") return
    const next: MdNode[] = []
    let changed = false
    for (const child of node.children) {
      if (child.type !== "text" || !child.value) {
        walk(child)
        next.push(child)
        continue
      }
      const parts = splitCommits(child.value)
      if (parts.length === 1 && !parts[0]!.hash) {
        next.push(child)
        continue
      }
      changed = true
      for (const p of parts) {
        next.push(
          p.hash
            ? { type: "commitRef", value: p.text, data: { hName: COMMIT_TAG, hProperties: { hash: p.text }, hChildren: [{ type: "text", value: p.text }] } }
            : { type: "text", value: p.text },
        )
      }
    }
    if (changed) node.children = next
  }
  return (tree: MdNode) => walk(tree)
}
