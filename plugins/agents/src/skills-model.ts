/**
 * Модель страницы «Навыки»: навыки из описи ядра (`ctx.agents.skills()`) сводятся по имени.
 * Один файл через ссылки в нескольких каталогах: один навык, который видят несколько агентов;
 * разные файлы под одним именем: конфликт.
 */
import type { SkillAgent, SkillEntry, SkillLocation, SkillsReport, SkillUsage } from "@nakama/plugin-api"

export const SKILL_AGENTS: readonly SkillAgent[] = ["pi", "claude", "codex", "hermes"]

export interface SkillGroup {
  name: string
  description: string
  entries: { entry: SkillEntry; location: SkillLocation }[]
  /** Агенты, которым навык доступен (без выключенных). */
  agents: SkillAgent[]
  /** Агенты, у которых навык лежит в каталоге, но выключен. */
  disabled: SkillAgent[]
  usage: SkillUsage[]
  total: number
  /** Последний вызов любым агентом, мс. */
  lastUsed: number | null
  /** Под этим именем разные файлы. */
  conflict: boolean
  /** Есть битая ссылка. */
  broken: boolean
}

const time = (s: string | null) => {
  const ms = s ? Date.parse(s) : NaN
  return Number.isNaN(ms) ? null : ms
}

export function groupSkills(report: SkillsReport): SkillGroup[] {
  const usage = new Map<string, SkillUsage[]>()
  for (const u of report.usage) usage.set(u.skill, [...(usage.get(u.skill) ?? []), u])
  const groups = new Map<string, SkillGroup>()
  for (const entry of report.skills) {
    const location = report.locations[entry.location]
    if (!location) continue
    let g = groups.get(entry.name)
    if (!g) {
      const used = usage.get(entry.name) ?? []
      const times = used.map((u) => time(u.lastUsed)).filter((t): t is number => t !== null)
      g = {
        name: entry.name,
        description: "",
        entries: [],
        agents: [],
        disabled: [],
        usage: used,
        total: used.reduce((n, u) => n + u.count, 0),
        lastUsed: times.length ? Math.max(...times) : null,
        conflict: false,
        broken: false,
      }
      groups.set(entry.name, g)
    }
    g.entries.push({ entry, location })
    if (!g.description) g.description = entry.description
    if (!entry.file) {
      g.broken = true
      continue
    }
    for (const a of location.agents) {
      const list = entry.disabled ? g.disabled : g.agents
      if (!list.includes(a)) list.push(a)
    }
  }
  for (const g of groups.values()) {
    // Выключен в одном каталоге, но доступен из другого: агент его видит.
    g.disabled = g.disabled.filter((a) => !g.agents.includes(a))
    g.agents.sort((a, b) => SKILL_AGENTS.indexOf(a) - SKILL_AGENTS.indexOf(b))
    g.conflict = new Set(g.entries.map((e) => e.entry.file).filter(Boolean)).size > 1
  }
  return [...groups.values()]
}

export type SkillFilter = "all" | "used" | "unused" | "problems"
export type SkillSort = "recent" | "count" | "name"

export interface SkillQuery {
  text: string
  agent: SkillAgent | null
  filter: SkillFilter
  sort: SkillSort
}

/** Все слова запроса в имени или описании (без учёта регистра). */
const matches = (g: SkillGroup, text: string) => {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  const hay = `${g.name} ${g.description}`.toLowerCase()
  return words.every((w) => hay.includes(w))
}

export function selectSkills(groups: readonly SkillGroup[], q: SkillQuery): SkillGroup[] {
  const usedBy = (g: SkillGroup) => (q.agent ? g.usage.filter((u) => u.agent === q.agent) : g.usage)
  const count = (g: SkillGroup) => usedBy(g).reduce((n, u) => n + u.count, 0)
  const last = (g: SkillGroup) => Math.max(0, ...usedBy(g).map((u) => time(u.lastUsed) ?? 0))
  const out = groups.filter((g) => {
    if (q.agent && !g.agents.includes(q.agent) && !g.disabled.includes(q.agent)) return false
    if (q.filter === "used" && count(g) === 0) return false
    if (q.filter === "unused" && count(g) > 0) return false
    if (q.filter === "problems" && !(g.conflict || g.broken)) return false
    return matches(g, q.text)
  })
  const byName = (a: SkillGroup, b: SkillGroup) => a.name.localeCompare(b.name)
  if (q.sort === "name") return out.sort(byName)
  if (q.sort === "count") return out.sort((a, b) => count(b) - count(a) || byName(a, b))
  return out.sort((a, b) => last(b) - last(a) || byName(a, b))
}

/** Сводка для полосы над списком. */
export function skillStats(groups: readonly SkillGroup[]) {
  return {
    total: groups.length,
    used: groups.filter((g) => g.total > 0).length,
    shared: groups.filter((g) => g.agents.length > 1).length,
    problems: groups.filter((g) => g.conflict || g.broken).length,
  }
}
