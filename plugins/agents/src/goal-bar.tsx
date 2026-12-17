/**
 * Полоса цели над чатом сессии цели (макет «Цели» v1, вкладки 4 и 6): цель, её стадия и главное
 * действие стадии («Составить план», «Запустить план», «Итог на доске»), «Доска цели». Ставится в
 * `store.sessionHooks` в `main.tsx`.
 */
import { useSyncExternalStore } from "react"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { Spinner } from "@nakama/plugin-api/ui"
import { SquareKanbanIcon, TargetIcon } from "lucide-react"

import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { childrenOf, goalProgress, goalStage, planToRun } from "./queue/board.ts"
import type { QueueHost } from "./queue/host.ts"

export function GoalBar({ ctx, host, sid }: { ctx: PluginContext; host: QueueHost; sid: string }) {
  const t = useT(ctx)
  useSyncExternalStore(host.subscribe, () => host.revision)
  const hit = host.goalOfSession(sid)
  if (!hit) return null
  const { project, goal } = hit
  const all = host.tasks(project)
  const kids = childrenOf(all, goal.id)
  const st = goalStage(goal, kids)
  const p = goalProgress(kids)
  const toRun = planToRun(all, goal.id).length
  const planner = goal.status === "ready" || goal.status === "running"
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-lg border px-2 py-1 text-xs" data-testid="goal-bar" data-goal={goal.id} data-stage={st}>
      <TargetIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">
        <span className="text-muted-foreground">{t("tasks.goal.bar", { id: goal.id })}</span> {goal.title}
      </span>
      <span className="shrink-0 rounded-full border px-1.5 text-[11px] font-medium" data-testid="goal-bar-stage">
        {t(`tasks.stage.${st}`)}
        {st === "work" && p.total ? ` ${p.done}/${p.total}` : ""}
      </span>
      {planner && <Spinner className="size-3 shrink-0" />}
      <span className="grow" />
      {goal.status === "backlog" && !kids.length && (
        <Button size="xs" onClick={() => void host.planGoal(project, goal.id)} data-testid="goal-bar-plan">
          {t("tasks.goal.plan")}
        </Button>
      )}
      {toRun > 0 && (
        <Button size="xs" onClick={() => void host.runPlan(project, goal.id)} data-testid="goal-bar-run">
          {t("tasks.runPlan", { count: toRun })}
        </Button>
      )}
      <Button variant={st === "result" ? "default" : "outline"} size="xs" onClick={() => host.showGoal(project, goal.id)} data-testid="goal-bar-board">
        <SquareKanbanIcon />
        {st === "result" ? t("tasks.result.title") : t("tasks.goal.board")}
      </Button>
    </div>
  )
}
