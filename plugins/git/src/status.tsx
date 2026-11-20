import { useT, type GitInfo, type PluginContext } from "@nakama/plugin-api"
import { cn } from "cn"
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"

import { headLabel, tracking } from "./format.ts"

/** Ветка или короткий хеш detached HEAD. */
export function createHeadText(ctx: PluginContext) {
  return function HeadText({ info, className }: { info: GitInfo; className?: string }) {
    const t = useT(ctx)
    const head = headLabel(info.head)
    if (head.kind === "branch") {
      return (
        <span className={cn("truncate", className)} title={info.head.oid ? undefined : t("unborn")}>
          {head.text}
        </span>
      )
    }
    return (
      <span className={cn("truncate font-mono", className)} title={t("detached")}>
        {head.text || t("detached")}
      </span>
    )
  }
}

/** ↑ не отправлено, ↓ не получено; ничего, если всё совпадает. */
export function createAheadBehind(ctx: PluginContext) {
  return function AheadBehind({ info, className }: { info: GitInfo; className?: string }) {
    const t = useT(ctx)
    const state = tracking(info.upstream)
    if (state.kind !== "diverged") return null
    return (
      <span className={cn("flex shrink-0 items-center gap-1 text-xs tabular-nums", className)}>
        {state.ahead > 0 && (
          <span className="flex items-center" title={t("ahead", { n: state.ahead })} data-git-ahead={state.ahead}>
            <ArrowUpIcon className="size-3" />
            {state.ahead}
          </span>
        )}
        {state.behind > 0 && (
          <span className="flex items-center" title={t("behind", { n: state.behind })} data-git-behind={state.behind}>
            <ArrowDownIcon className="size-3" />
            {state.behind}
          </span>
        )}
      </span>
    )
  }
}

/** Отслеживаемая ветка одной фразой. */
export function trackingText(ctx: PluginContext, info: GitInfo): string {
  const state = tracking(info.upstream)
  switch (state.kind) {
    case "none":
      return ctx.i18n.t("tracking.none")
    case "gone":
      return ctx.i18n.t("tracking.gone", { name: state.upstream })
    case "synced":
      return ctx.i18n.t("tracking.synced", { name: state.upstream })
    case "diverged": {
      const parts = [
        state.ahead > 0 && ctx.i18n.t("tracking.toPush", { n: state.ahead }),
        state.behind > 0 && ctx.i18n.t("tracking.toPull", { n: state.behind }),
      ].filter(Boolean)
      return `${state.upstream}: ${parts.join(", ")}`
    }
  }
}
