/**
 * Правая панель чата (как у Hermes): строки «Сессия» из счётчиков `/status`, «Фоновая работа»
 * (субагенты и процессы, состояния значками) и «Файлы агента» (`MEDIA:` из истории). Общие у
 * плагина hermes и «Агентов»; данные даёт плагин.
 */
import { useState, useSyncExternalStore } from "react"
import { useT, type MenuItem, type PluginContext } from "@nakama/plugin-api"
import { Spinner, Tip } from "@nakama/plugin-api/ui"
import { BotIcon, CheckIcon, FileCodeIcon, FileIcon, FileTextIcon, ImageIcon, SquareTerminalIcon, TriangleAlertIcon } from "lucide-react"

import { InfoMeter, InfoRow } from "./chat-actions.tsx"
import { sessionFacts, type AgentFile, type Fact, type LiveFacts, type SessionStats } from "./hermes/session-stats.ts"
import { mediaFolder, mediaKind, mediaName } from "./media.ts"
import { TipBody } from "./tip-body.tsx"
import { formatUptime, workMemory, type ProcessWork, type SessionWork, type SubagentWork, type WorkState } from "./work.ts"

/**
 * Строки «Сессия» по счётчикам и живому состоянию чата (`sessionFacts`) с подписями `info.<ключ>`,
 * полоса заполнения под «Контекстом». `when`: время для строк «Создана» и «Активность».
 */
export function StatsRows({
  ctx,
  stats,
  live,
  lastActive,
  when,
  available,
}: {
  ctx: PluginContext
  stats: SessionStats | null
  live: LiveFacts
  /** Последняя активность (секунды Unix) или `null`. */
  lastActive: number | null
  when: (sec: number) => string
  /** Счётчики доступны (ядро и Hermes знают `session.stats`); нет: строка-пояснение. */
  available: boolean
}) {
  const t = useT(ctx)
  const facts = sessionFacts(stats, live, ctx.i18n.language, {
    rate: (n) => t("info.rate", { n }),
    seconds: (n) => t("info.seconds", { n }),
    unknown: { value: t("info.unknown"), title: t("info.contextUnknown") },
  })
  const times: Fact[] = [
    ...(stats?.startedAt ? [{ key: "started", value: when(stats.startedAt) }] : []),
    ...(lastActive ? [{ key: "active", value: when(lastActive) }] : []),
  ]
  return (
    <>
      {[...facts.rows, ...times].map((f) => (
        <div key={f.key} data-hermes-info={f.key}>
          <InfoRow label={t(`info.${f.key}`)} value={f.value} title={f.title} mono={f.key === "model" || f.key === "fallback"} />
          {f.key === "context" && facts.context !== null && <InfoMeter label={t("info.context")} share={facts.context} />}
        </div>
      ))}
      {!available && <p className="px-2 pt-1 text-[11px] text-muted-foreground">{t("info.statsOff")}</p>}
    </>
  )
}

function StateIcon({ state, title }: { state: WorkState; title: string }) {
  if (state === "running") return <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-label={title} />
  if (state === "failed") return <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-label={title} />
  return <CheckIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label={title} />
}

/**
 * «Фоновая работа» сессии `id`: то же, что стек над полем ввода (видимое по `workMemory`),
 * состояния значками, вывод процесса щелчком, «Скрыть завершённое». Нечего показать: `null`.
 */
export function WorkList({ ctx, id, work, testId }: { ctx: PluginContext; id: string; work: SessionWork; testId: string }) {
  const t = useT(ctx)
  useSyncExternalStore(workMemory.subscribe, () => workMemory.revision)
  const [shown, setShown] = useState<string | null>(null)
  const { subagents, processes } = workMemory.visible(id, work)
  if (!subagents.length && !processes.length) return null
  const finished = [...subagents, ...processes].some((x) => x.state !== "running")
  const stateTitle = (state: WorkState) => t(`work.${state === "running" ? "running" : state === "failed" ? "failed" : "done"}`)

  const sub = (a: SubagentWork) => (
    <Tip key={`s:${a.id}`} content={[a.goal, a.tool && `${a.tool} · ${t("work.tools", { count: a.tools })}`, stateTitle(a.state)].filter(Boolean).join("\n")}>
      <li className="flex items-center gap-2 rounded-md px-2 py-1" style={{ paddingLeft: 8 + (a.depth - 1) * 12 }} data-hermes-panel-subagent={a.id} data-state={a.state}>
        <BotIcon className="size-3.5 shrink-0 opacity-60" />
        <span className="min-w-0 flex-1 truncate">{a.goal}</span>
        <StateIcon state={a.state} title={stateTitle(a.state)} />
      </li>
    </Tip>
  )
  const proc = (p: ProcessWork) => {
    const k = `p:${p.id}`
    const open = shown === k
    const title = p.state === "failed" && p.exitCode !== null ? t("work.exitCode", { code: p.exitCode }) : stateTitle(p.state)
    return (
      <li key={k} data-hermes-panel-process={p.id} data-state={p.state}>
        <Tip
          content={
            <TipBody
              title={
                <>
                  <span className="font-mono">{p.command || p.id}</span>
                  <br />
                  {title}
                </>
              }
              ctx={ctx}
              actions={[{ how: "click", text: t(open ? "work.hideOutput" : "work.showOutput") }]}
            />
          }
        >
          <button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sidebar-accent" aria-expanded={open} onClick={() => setShown(open ? null : k)}>
            <SquareTerminalIcon className="size-3.5 shrink-0 opacity-60" />
            <span className="min-w-0 flex-1 truncate font-mono">{p.command || p.id}</span>
            {p.state === "running" && p.uptime !== null && <span className="shrink-0 text-muted-foreground tabular-nums">{formatUptime(p.uptime)}</span>}
            <StateIcon state={p.state} title={title} />
          </button>
        </Tip>
        {open && (
          <pre className="mx-2 mb-1 max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap" data-hermes-panel-output>
            {p.output || t("work.noOutput")}
          </pre>
        )}
      </li>
    )
  }
  return (
    <div className="flex flex-col text-xs" data-testid={testId}>
      <ul className="flex flex-col">
        {subagents.map(sub)}
        {processes.map(proc)}
      </ul>
      {finished && (
        <button type="button" className="self-start rounded-sm px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline" data-hermes-panel-clear onClick={() => workMemory.hideFinished(id, work)}>
          {t("work.clear")}
        </button>
      )}
    </div>
  )
}

function fileIcon(path: string) {
  const kind = mediaKind(path)
  if (kind === "image") return ImageIcon
  if (kind === "html") return FileCodeIcon
  return /\.(md|markdown|txt)$/i.test(path) ? FileTextIcon : FileIcon
}

/** «Файлы агента»: имя и папка, щелчок открывает, правый щелчок: меню плагина (`menu`). Пусто: `null`. */
export function AgentFileList({ ctx, files, testId, onOpen, menu }: { ctx: PluginContext; files: readonly AgentFile[]; testId: string; onOpen: (f: AgentFile) => void; menu: (f: AgentFile) => MenuItem[] }) {
  const t = useT(ctx)
  if (!files.length) return null
  return (
    <ul className="flex flex-col text-xs" data-testid={testId}>
      {files.map((f) => {
        const Icon = fileIcon(f.path)
        const folder = mediaName(mediaFolder(f.path))
        return (
          <li key={f.path}>
            <Tip content={<TipBody
                  ctx={ctx}
                  title={f.path}
                  actions={[
                    { how: "click", text: t("files.hint") },
                    { how: "rightClick", text: t("rightClick.more") },
                  ]}
                />}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sidebar-accent"
                data-hermes-panel-file={f.path}
                onClick={() => onOpen(f)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  ctx.ui.contextMenu(e, menu(f))
                }}
              >
                <Icon className="size-3.5 shrink-0 opacity-60" />
                <span className="min-w-0 flex-1 truncate">{mediaName(f.path)}</span>
                {folder && <span className="max-w-[40%] shrink truncate text-muted-foreground">{folder}</span>}
              </button>
            </Tip>
          </li>
        )
      })}
    </ul>
  )
}
