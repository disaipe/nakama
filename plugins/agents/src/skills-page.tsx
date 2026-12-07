/**
 * Страница «Навыки»: какие навыки есть у агентов этого компьютера, кто из агентов их видит,
 * где они лежат, для чего (описание) и как часто вызывались. Только просмотр: опись делает
 * ядро (`ctx.agents.skills()`), файл навыка открывает страница «Файл» ядра.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useT, type MenuItem, type PluginContext, type SkillAgent, type SkillLocation, type SkillsReport } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { ArrowDownWideNarrowIcon, ChevronRightIcon, CopyIcon, FileTextIcon, PanelRightIcon, RefreshCwIcon, SearchIcon, TriangleAlertIcon, UnlinkIcon } from "lucide-react"

import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { AgentIcon } from "./agent-icon.tsx"
import { SKILL_AGENTS, groupSkills, selectSkills, skillStats, type SkillFilter, type SkillGroup, type SkillSort } from "./skills-model.ts"

type T = ReturnType<typeof useT>

const FILTERS: readonly SkillFilter[] = ["all", "used", "unused", "problems"]
const SORTS: readonly SkillSort[] = ["recent", "count", "name"]

const agentName = (t: T, a: SkillAgent) => t(`skills.agent.${a}`)

/** Дата по-местному: «3 дек.»; в этом году без года. */
const day = (ctx: PluginContext, ms: number) => {
  const d = new Date(ms)
  const year = d.getFullYear() !== new Date().getFullYear()
  return d.toLocaleDateString(ctx.i18n.language, { day: "numeric", month: "short", year: year ? "numeric" : undefined })
}

/** Путь с `~` вместо домашнего каталога (короче; полный: в подсказке). */
const tilde = (path: string, home: string | null) => (home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)

/** Домашний каталог из пути общего каталога `~/.agents/skills`. */
const homeOf = (report: SkillsReport) => report.locations.find((l) => l.kind === "shared")?.path.replace(/\/\.agents\/skills$/, "") ?? null

function locationTitle(t: T, l: SkillLocation) {
  return l.kind === "claude-plugin" ? t("skills.kind.claude-plugin", { plugin: l.plugin ?? "" }) : t(`skills.kind.${l.kind}`)
}

function Chip({ active, onClick, children, testId }: { active: boolean; onClick: () => void; children: ReactNode; testId?: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-active={active || undefined}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs whitespace-nowrap",
        active ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
      )}
    >
      {children}
    </button>
  )
}

function Badge({ kind, icon, children, tip }: { kind: "warn" | "err" | "muted"; icon?: ReactNode; children: ReactNode; tip?: string }) {
  return (
    <Tip content={tip ?? ""}>
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-full border px-2 py-px text-xs whitespace-nowrap [&_svg]:size-3",
          kind === "warn" && "border-warning/50 text-warning",
          kind === "err" && "border-destructive/50 text-destructive",
          kind === "muted" && "text-muted-foreground",
        )}
      >
        {icon}
        {children}
      </span>
    </Tip>
  )
}

/** Значки агентов, которые видят навык; выключенные: бледно. Подсказка одна на группу: подсказок у
 *  каждого значка в длинном списке слишком много для прокрутки. */
function AgentIcons({ t, group }: { t: T; group: SkillGroup }) {
  const list = SKILL_AGENTS.filter((a) => group.agents.includes(a) || group.disabled.includes(a))
  const tip = list.map((a) => (group.disabled.includes(a) ? t("skills.disabledFor", { agent: agentName(t, a) }) : agentName(t, a))).join("\n")
  return (
    <Tip content={tip}>
      <span className="flex shrink-0 items-center gap-1">
        {list.map((a) => {
          const off = group.disabled.includes(a)
          return (
            <span key={a} className={cn("inline-flex", off && "opacity-30 grayscale")} data-agent={a} data-off={off || undefined}>
              <AgentIcon source={a} name={agentName(t, a)} className="size-4" />
            </span>
          )
        })}
      </span>
    </Tip>
  )
}

/** Строка навыка; `memo`: при прокрутке перерисовываются только новые строки. */
const SkillRow = memo(function SkillRow({ ctx, group, home, open, last, onToggle }: { ctx: PluginContext; group: SkillGroup; home: string | null; open: boolean; last: boolean; onToggle: (name: string) => void }) {
  const t = useT(ctx)
  const file = group.entries.find((e) => e.entry.file)?.entry.file ?? null
  const menu = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
    const items: MenuItem[] = file
      ? [
          { label: t("skills.open"), icon: FileTextIcon, onSelect: () => ctx.pages.openFile(file) },
          { label: t("skills.openSide"), icon: PanelRightIcon, onSelect: () => ctx.pages.openFile(file, { side: true }) },
          { type: "separator" },
          { label: t("skills.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, file, "pathCopied") },
        ]
      : [{ label: t("skills.copyPath"), icon: CopyIcon, onSelect: () => void copyText(ctx, group.entries[0]!.entry.path, "pathCopied") }]
    ctx.ui.contextMenu(e, items)
  }
  return (
    <div className={cn(!last && "border-b")} data-testid="skill-row" data-skill={group.name} data-open={open || undefined}>
      <button type="button" onClick={() => onToggle(group.name)} onContextMenu={menu} className="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left hover:bg-accent/50">
        <ChevronRightIcon className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate font-mono text-sm font-medium">{group.name}</span>
            <AgentIcons t={t} group={group} />
            {group.conflict && (
              <Badge kind="warn" icon={<TriangleAlertIcon />} tip={t("skills.conflictHint")}>
                {t("skills.conflict")}
              </Badge>
            )}
            {group.broken && (
              <Badge kind="err" icon={<UnlinkIcon />} tip={t("skills.brokenHint")}>
                {t("skills.broken")}
              </Badge>
            )}
          </span>
          <span className={cn("text-xs text-muted-foreground", !open && "line-clamp-2")}>{group.description || t("skills.noDescription")}</span>
        </span>
        <span className="shrink-0 text-right text-xs text-muted-foreground tabular-nums" data-testid="skill-usage">
          {group.total > 0 ? (
            <>
              <span className="font-medium text-foreground">{t("skills.calls", { count: group.total })}</span>
              {group.lastUsed !== null && <span className="block">{day(ctx, group.lastUsed)}</span>}
            </>
          ) : (
            t("skills.never")
          )}
        </span>
      </button>
      {open && <SkillDetails ctx={ctx} group={group} home={home} />}
    </div>
  )
})

function SkillDetails({ ctx, group, home }: { ctx: PluginContext; group: SkillGroup; home: string | null }) {
  const t = useT(ctx)
  return (
    <div className="flex flex-col gap-3 px-9 pb-3 text-sm">
      <div className="flex flex-col gap-1.5">
        {group.entries.map(({ entry, location }) => (
          <div key={entry.path} className="flex min-w-0 items-start gap-2" data-testid="skill-entry">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-xs text-muted-foreground">
                {locationTitle(t, location)}
                {entry.category && ` · ${entry.category}`}
                {entry.disabled && ` · ${t("skills.disabled")}`}
              </span>
              <Tip content={entry.path}>
                <span className="truncate font-mono text-xs">{tilde(entry.path, home)}</span>
              </Tip>
              {entry.link && (
                <Tip content={entry.link}>
                  <span className={cn("truncate font-mono text-xs text-muted-foreground", !entry.file && "text-destructive")}>
                    → {tilde(entry.link, home)}
                  </span>
                </Tip>
              )}
            </div>
            {entry.file && (
              <Button size="sm" variant="ghost" className="shrink-0" onClick={() => ctx.pages.openFile(entry.file!)}>
                <FileTextIcon />
                {t("skills.openShort")}
              </Button>
            )}
          </div>
        ))}
      </div>
      {group.usage.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {group.usage.map((u) => (
            <span key={u.agent} className="inline-flex items-center gap-1.5">
              <AgentIcon source={u.agent} name={agentName(t, u.agent)} className="size-3.5" />
              {t("skills.usageBy", { agent: agentName(t, u.agent), count: u.count })}
              {u.lastUsed && Date.parse(u.lastUsed) ? `, ${day(ctx, Date.parse(u.lastUsed))}` : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function Locations({ ctx, report, home }: { ctx: PluginContext; report: SkillsReport; home: string | null }) {
  const t = useT(ctx)
  const counts = new Map<number, number>()
  for (const s of report.skills) counts.set(s.location, (counts.get(s.location) ?? 0) + 1)
  return (
    <details className="rounded-lg border" data-testid="skills-locations">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{t("skills.locations", { count: report.locations.length })}</summary>
      <ul className="flex flex-col border-t">
        {report.locations.map((l, i) => (
          <li key={l.path} className="flex min-w-0 items-center gap-3 border-b px-3 py-1.5 last:border-b-0">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-xs text-muted-foreground">{locationTitle(t, l)}</span>
              <Tip content={l.path}>
                <span className={cn("truncate font-mono text-xs", !l.exists && "text-muted-foreground line-through")}>{tilde(l.path, home)}</span>
              </Tip>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {l.agents.map((a) => (
                <Tip key={a} content={agentName(t, a)}>
                  <span className="inline-flex">
                    <AgentIcon source={a} name={agentName(t, a)} className="size-4" />
                  </span>
                </Tip>
              ))}
            </span>
            <span className="w-10 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{l.exists ? (counts.get(i) ?? 0) : t("skills.missing")}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

/**
 * Виртуальный список: рисуются только строки у видимой области, высоту строки (и раскрытой)
 * измеряет библиотека. Отдельный компонент: прокрутка перерисовывает только его, а не всю страницу.
 */
function SkillList({ ctx, shown, home, open, onToggle, scroller }: { ctx: PluginContext; shown: SkillGroup[]; home: string | null; open: ReadonlySet<string>; onToggle: (name: string) => void; scroller: RefObject<HTMLDivElement | null> }) {
  // eslint-disable-next-line react-hooks/incompatible-library -- значения виртуализатора читаются только при отрисовке
  const virt = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 64,
    getItemKey: (i) => shown[i]!.name,
    overscan: 6,
  })
  return (
    <div className="relative w-full overflow-hidden rounded-lg border" style={{ height: virt.getTotalSize() }}>
      {virt.getVirtualItems().map((v) => {
        const g = shown[v.index]!
        return (
          <div key={v.key} data-index={v.index} ref={virt.measureElement} className="absolute top-0 left-0 w-full" style={{ transform: `translateY(${v.start}px)` }}>
            <SkillRow ctx={ctx} group={g} home={home} open={open.has(g.name)} last={v.index === shown.length - 1} onToggle={onToggle} />
          </div>
        )
      })}
    </div>
  )
}

export function SkillsPage({ ctx }: { ctx: PluginContext }) {
  const t = useT(ctx)
  const [report, setReport] = useState<SkillsReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState("")
  const [agent, setAgent] = useState<SkillAgent | null>(null)
  const [filter, setFilter] = useState<SkillFilter>("all")
  const [sort, setSort] = useState<SkillSort>("recent")
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())

  // Опись читается при открытии страницы и по кнопке: навыки меняются вне приложения.
  const fetchReport = useCallback(
    () =>
      ctx.agents
        .skills()
        .then(
          (r) => {
            setReport(r)
            setError(null)
          },
          (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
        )
        .finally(() => setLoading(false)),
    [ctx],
  )
  useEffect(() => void fetchReport(), [fetchReport])
  const load = () => {
    setLoading(true)
    void fetchReport()
  }

  const groups = useMemo(() => (report ? groupSkills(report) : []), [report])
  const shown = useMemo(() => selectSkills(groups, { text, agent, filter, sort }), [groups, text, agent, filter, sort])
  const stats = useMemo(() => skillStats(groups), [groups])
  const home = report ? homeOf(report) : null
  // Агенты для фильтра: те, что есть на компьютере, и те, чьи навыки нашлись.
  const agents = SKILL_AGENTS.filter((a) => report?.agents.includes(a) || groups.some((g) => g.agents.includes(a)))

  const sortMenu = (e: MouseEvent<HTMLElement>) =>
    ctx.ui.contextMenu(
      e,
      SORTS.map((s) => ({ label: t(`skills.sort.${s}`), checked: s === sort, onSelect: () => setSort(s) })),
    )
  const scroller = useRef<HTMLDivElement>(null)
  // Другой запрос: список с начала.
  useEffect(() => scroller.current?.scrollTo({ top: 0 }), [text, agent, filter, sort])
  const toggle = useCallback(
    (name: string) =>
      setOpen((prev) => {
        const next = new Set(prev)
        if (!next.delete(name)) next.add(name)
        return next
      }),
    [],
  )

  return (
    <div className="flex h-[calc(100svh-var(--app-header)-2rem)] min-h-0 flex-col gap-2" data-testid="skills-page" data-loading={loading || undefined} data-count={shown.length}>
      <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold">{t("skills.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("skills.subtitle")}</p>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t("skills.search")} className="pl-8" data-testid="skills-search" />
            </div>
            <Button variant="outline" size="sm" onClick={sortMenu} data-testid="skills-sort">
              <ArrowDownWideNarrowIcon />
              {t(`skills.sort.${sort}`)}
            </Button>
            <Tip content={t("skills.refresh")}>
              <Button variant="ghost" size="icon-sm" onClick={() => void load()} disabled={loading} aria-label={t("skills.refresh")} data-testid="skills-refresh">
                {loading ? <Spinner className="size-4" /> : <RefreshCwIcon />}
              </Button>
            </Tip>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip active={agent === null} onClick={() => setAgent(null)} testId="skills-agent-all">
              {t("skills.allAgents")}
            </Chip>
            {agents.map((a) => (
              <Chip key={a} active={agent === a} onClick={() => setAgent(agent === a ? null : a)} testId={`skills-agent-${a}`}>
                <AgentIcon source={a} name={agentName(t, a)} className="size-3.5" />
                {agentName(t, a)}
              </Chip>
            ))}
            <span className="mx-1 h-4 w-px bg-border" />
            {FILTERS.map((f) => (
              <Chip key={f} active={filter === f} onClick={() => setFilter(f)} testId={`skills-filter-${f}`}>
                {t(`skills.filter.${f}`)}
              </Chip>
            ))}
          </div>
          {report && (
            <p className="text-xs text-muted-foreground" data-testid="skills-stats">
              {t("skills.stats", stats)}
            </p>
          )}
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!report && loading && <Spinner className="size-5" />}
        {report && shown.length === 0 && <p className="text-sm text-muted-foreground">{t("skills.empty")}</p>}
      </div>
      {/* Своя область прокрутки во всю ширину: полоса у края страницы, содержимое колонкой. */}
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" data-testid="skills-scroller">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 pb-2">
          {shown.length > 0 && <SkillList ctx={ctx} shown={shown} home={home} open={open} onToggle={toggle} scroller={scroller} />}
          {report && <Locations ctx={ctx} report={report} home={home} />}
          {report && <p className="text-xs text-muted-foreground">{t("skills.usageNote")}</p>}
        </div>
      </div>
    </div>
  )
}
