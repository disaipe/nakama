/**
 * Подписи состояния репозитория — чистая логика без React и ctx (тесты в Node).
 * Типы повторяют ответ `ctx.git.info` структурно, чтобы не тянуть в тесты пакет API.
 */

export interface HeadLike {
  oid: string | null
  branch: string | null
}

export interface UpstreamLike {
  name: string
  ahead: number
  behind: number
  gone: boolean
}

export const shortOid = (oid: string) => oid.slice(0, 7)

/** Что показать вместо имени ветки. */
export type HeadLabel =
  | { kind: "branch"; text: string }
  /** Detached HEAD: короткий хеш. */
  | { kind: "detached"; text: string }
  /** Нет ни ветки, ни коммита — так не бывает, но и не падаем. */
  | { kind: "unknown"; text: "" }

export function headLabel(head: HeadLike): HeadLabel {
  if (head.branch) return { kind: "branch", text: head.branch }
  if (head.oid) return { kind: "detached", text: shortOid(head.oid) }
  return { kind: "unknown", text: "" }
}

/** Синхронизация с upstream. */
export type Tracking =
  | { kind: "none" }
  | { kind: "gone"; upstream: string }
  | { kind: "synced"; upstream: string }
  | { kind: "diverged"; upstream: string; ahead: number; behind: number }

export function tracking(upstream: UpstreamLike | null): Tracking {
  if (!upstream) return { kind: "none" }
  if (upstream.gone) return { kind: "gone", upstream: upstream.name }
  if (upstream.ahead === 0 && upstream.behind === 0) return { kind: "synced", upstream: upstream.name }
  return { kind: "diverged", upstream: upstream.name, ahead: upstream.ahead, behind: upstream.behind }
}

/** Ключ перевода для кода ошибки `GitError`; `null` — показать сообщение git как есть. */
export function errorKey(code: string | undefined): string | null {
  switch (code) {
    case "not_installed":
      return "error.notInstalled"
    case "not_repo":
      return "error.notRepo"
    case "denied":
      return "error.denied"
    case "timeout":
      return "error.timeout"
    case "cancelled":
      return "error.cancelled"
    case "busy":
      return "error.busy"
    case "auth":
      return "error.auth"
    case "no_upstream":
      return "error.noUpstream"
    case "rejected":
      return "error.rejected"
    case "diverged":
      return "error.diverged"
    case "conflict":
      return "error.conflict"
    case "dirty":
      return "error.dirty"
    case "not_merged":
      return "error.notMerged"
    case "exists":
      return "error.exists"
    case "checked_out":
      return "error.checkedOut"
    case "locked":
      return "error.locked"
    case "index_locked":
      return "error.indexLocked"
    case "changed":
      return "error.changed"
    case "not_found":
      return "error.notFound"
    case "too_large":
      return "error.tooLarge"
    case "binary":
      return "error.binary"
    default:
      return null
  }
}
