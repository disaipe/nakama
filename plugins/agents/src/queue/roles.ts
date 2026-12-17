/**
 * Роли очереди: агент + модель + уровень рассуждения + инструкция. Общий список в настройках
 * плагина, проект переопределяет его файлом `.nakama/roles.md`; агент или модель, указанные у
 * задачи, важнее роли.
 *
 * `.nakama/roles.md`: раздел `## <роль>` на роль; в начале раздела строки `agent: …`,
 * `model: …`, `effort: …` (любая может отсутствовать), остальной текст раздела: инструкция.
 * Поле, которого нет в разделе, берётся из общей роли с тем же именем.
 */
import type { AcpConfigOption } from "@nakama/agent-chat/acp-chat.ts"

import type { Lang, Task } from "./task.ts"

export interface Role {
  id: string
  agent: string | null
  model: string | null
  effort: string | null
  instruction: string
}

const INSTRUCTIONS: Record<Lang, Record<"planner" | "coder" | "reviewer", string>> = {
  ru: {
    planner:
      "Разбей цель на самодостаточные задачи. Каждое принятое решение (схема, имена, формат) повтори в каждой зависимой задаче. У каждой задачи обязательны критерии приёмки и команды проверок. Размер задачи: один заход исполнителя.",
    coder: "Следуй правилам проекта. Работай только в своей рабочей папке. Перед сдачей задачи прогони её проверки.",
    reviewer: "Сверь изменения с критериями приёмки и итогом проверок. Код не правь: только проверяй. Итог: принять или вернуть на доработку с конкретными замечаниями.",
  },
  en: {
    planner:
      "Split the goal into self-contained tasks. Repeat every decision (schema, names, format) in each dependent task. Every task needs acceptance criteria and check commands. Task size: one run of an executor.",
    coder: "Follow the project rules. Work only in your working folder. Run the task checks before completing it.",
    reviewer: "Compare the changes with the acceptance criteria and check results. Do not edit code: only review. Outcome: accept or send for fixes with specific remarks.",
  },
}

/** Роли по умолчанию: агент и модель не выбраны (выбирает пользователь в «Настройках»). */
export function defaultRoles(lang: Lang = "ru"): Role[] {
  return (["planner", "coder", "reviewer"] as const).map((id) => ({ id, agent: null, model: null, effort: null, instruction: INSTRUCTIONS[lang][id] }))
}

export type RoleOverride = { id: string } & Partial<Omit<Role, "id">>

/** `.nakama/roles.md` в переопределения ролей. */
export function parseRolesMd(text: string): RoleOverride[] {
  const out: RoleOverride[] = []
  let cur: RoleOverride | null = null
  let head = true
  let body: string[] = []
  const flush = () => {
    if (!cur) return
    const instruction = body.join("\n").trim()
    if (instruction) cur.instruction = instruction
    out.push(cur)
  }
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      flush()
      cur = { id: h[1].replace(/`/g, "").trim() }
      head = true
      body = []
      continue
    }
    if (!cur) continue
    const kv = head ? /^\s*(agent|model|effort)\s*:\s*(.*?)\s*$/i.exec(line) : null
    if (kv) {
      const key = kv[1].toLowerCase() as "agent" | "model" | "effort"
      cur[key] = kv[2].replace(/^`|`$/g, "") || null
      continue
    }
    if (head && !line.trim()) continue
    head = false
    body.push(line)
  }
  flush()
  return out
}

/** Общие роли с переопределениями проекта: совпавшее имя дополняет общую роль, новое добавляется. */
export function mergeRoles(global: Role[], project: RoleOverride[]): Role[] {
  const out = global.map((r) => ({ ...r }))
  for (const o of project) {
    const at = out.findIndex((r) => r.id === o.id)
    const base: Role = at >= 0 ? out[at] : { id: o.id, agent: null, model: null, effort: null, instruction: "" }
    const next: Role = {
      id: o.id,
      agent: o.agent !== undefined ? o.agent : base.agent,
      model: o.model !== undefined ? o.model : base.model,
      effort: o.effort !== undefined ? o.effort : base.effort,
      instruction: o.instruction !== undefined ? o.instruction : base.instruction,
    }
    if (at >= 0) out[at] = next
    else out.push(next)
  }
  return out
}

export interface Resolved {
  role: Role
  agent: string
  model: string | null
  effort: string | null
}

export type ResolveError = { error: "no_role"; role: string } | { error: "no_agent"; role: string }

/**
 * Агент, модель и уровень задачи. Агент задачи отличается от агента роли: модель роли к нему не
 * относится и не берётся (модель задачи или модель агента по умолчанию); уровень берётся.
 */
export function resolveRole(task: Pick<Task, "role" | "agent" | "model" | "effort">, roles: Role[]): Resolved | ResolveError {
  const role = roles.find((r) => r.id === task.role)
  if (!role) return { error: "no_role", role: task.role }
  const agent = task.agent || role.agent
  if (!agent) return { error: "no_agent", role: role.id }
  const sameAgent = !task.agent || task.agent === role.agent
  return { role, agent, model: task.model || (sameAgent ? role.model : null), effort: task.effort || role.effort }
}

export interface ConfigStep {
  configId: string
  value: string
}

/**
 * Модель и уровень в настройки сессии: настройка ищется по категории (`model`,
 * `thought_level`), а не по id (у Claude уровень `effort`, у pi `thought_level`, у Hermes
 * `reasoning`). Значение сравнивается с `value` и с именем, без регистра, а для `провайдер/модель`
 * и по части после `/`. Нет такого значения: `missing` (задача ждёт с причиной).
 */
export function configSteps(options: AcpConfigOption[], want: { model: string | null; effort: string | null }): { steps: ConfigStep[]; missing: { category: string; value: string } | null } {
  const steps: ConfigStep[] = []
  for (const [category, value] of [
    ["model", want.model],
    ["thought_level", want.effort],
  ] as const) {
    if (!value) continue
    const opt = options.find((o) => o.category === category) ?? options.find((o) => o.id === category)
    const v = value.toLowerCase()
    const hit = opt?.options.find((x) => x.value.toLowerCase() === v || x.name.toLowerCase() === v) ?? opt?.options.find((x) => x.value.toLowerCase().split("/").pop() === v)
    if (!opt || !hit) return { steps, missing: { category, value } }
    if (opt.currentValue !== hit.value) steps.push({ configId: opt.id, value: hit.value })
  }
  return { steps, missing: null }
}

/** Текущая модель в настройках сессии (категория `model`); нет такой настройки: `null`. */
export function currentModel(options: AcpConfigOption[]): string | null {
  const opt = options.find((o) => o.category === "model") ?? options.find((o) => o.id === "model")
  return opt?.currentValue || null
}

/** Первый ход попытки: инструкция роли, затем постановка. */
export function firstPrompt(role: Role, statement: string): string {
  return role.instruction.trim() ? `${role.instruction.trim()}\n\n${statement.trim()}` : statement.trim()
}
