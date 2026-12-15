// Новая задача с телефона (макеты phone-mockup-v2, экран 4, phone-hosts-v1 и qwen-composer): над
// полем ввода строка кнопок хоста (первым; хост не в сети недоступен), агента и проекта (только
// разрешённые на этом хосте), каждая открывает лист выбора; модель слева в карточке поля. «Отправить» кладёт команду `new` в папку хоста; как только хост принял её и назвал
// созданную сессию, экран становится этой сессией. Хост не в сети: отправка выключена (решение 6
// плана компаньона: очереди нет).
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown, LoaderCircle } from "lucide-react"
import type { PluginContext } from "@nakama/plugin-api"
import { hostOnline, settled, type PhoneHost } from "@nakama/agent-chat/companion-model.ts"
import { errText } from "../api"
import { t } from "../i18n"
import { Sheet } from "../sheet"
import { AgentBadge } from "./agent-badge"
import { readFiles, useAttachments } from "./attach"
import { AttachButton, AttachList } from "./attach-bar"
import { bad, stateText } from "./command-text"
import { ComposerCard, SendButton, composerText } from "./composer"
import { ExpandButton, FullEditor } from "./expand"
import { isTall, useAutoGrow } from "./grow"
import { canCreate } from "./hosts"
import type { LinkState, PhoneLink } from "./link"

/** Последний выбор формы (хост, агент, проект, модель агента): переживает перезапуск. */
const LAST_KEY = "nakama.agents.new"

interface Last {
  host?: string
  agent?: string
  project?: string
  models?: Record<string, string>
}

function loadLast(): Last {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}") as unknown
    return v && typeof v === "object" ? (v as Last) : {}
  } catch {
    return {}
  }
}

type Picker = "host" | "agent" | "project"

function pick<T extends string>(wanted: T | undefined, list: readonly T[]): T | "" {
  return wanted && list.includes(wanted) ? wanted : (list[0] ?? "")
}

/** Хост по умолчанию: из «＋» его строки или группы, иначе последний, иначе первый, принимающий задачи. */
function firstHost(hosts: readonly PhoneHost[], wanted: string | undefined, last: string | undefined, now: number): string {
  for (const id of [wanted, last]) if (id && hosts.some((h) => h.id === id && hostOnline(h.file, now))) return id
  return (hosts.find((h) => canCreate(h, now)) ?? hosts.find((h) => hostOnline(h.file, now)) ?? hosts[0])?.id ?? ""
}

export function NewSessionView({
  ctx,
  link,
  state,
  now,
  host: initialHost,
  project: initialProject,
  onCreated,
}: {
  ctx: PluginContext
  link: PhoneLink
  state: LinkState
  now: number
  /** Хост из «＋» его строки или группы панели. */
  host?: string
  /** Проект из «＋» у группы панели. */
  project?: string
  onCreated: (session: string) => void
}) {
  const [last] = useState(loadLast)
  const [hostId, setHostId] = useState(() => firstHost(state.hosts, initialHost, last.host, Date.now()))
  const host = state.hosts.find((h) => h.id === hostId) ?? null
  const online = !!host && hostOnline(host.file, now)
  const agents = host?.file.agents ?? []
  const projects = host?.file.projects ?? []
  const [agentId, setAgent] = useState(() => pick(last.agent, agents.map((a) => a.id)))
  const [projectPath, setProject] = useState(() => pick(initialProject ?? last.project, projects.map((p) => p.path)))
  const [models, setModels] = useState<Record<string, string>>(() => last.models ?? {})
  const [text, setText] = useState("")
  const input = useRef<HTMLTextAreaElement>(null)
  useAutoGrow(input, text)
  const [full, setFull] = useState(false)
  const [picker, setPicker] = useState<Picker | null>(null)
  const [sentId, setSentId] = useState<string | null>(null)
  const attach = useAttachments(ctx)
  const [sending, setSending] = useState(false)
  const agent = agents.find((a) => a.id === agentId) ?? agents[0]
  const project = projects.find((p) => p.path === projectPath) ?? projects[0]
  const list = agent?.models ?? []
  // Выбранная модель агента: только из нынешнего списка ПК; иначе «по умолчанию».
  const model = agent && list.some((m) => m.value === models[agent.id]) ? models[agent.id] : ""
  const sent = sentId ? state.sent.find((c) => c.id === sentId) : undefined
  const busy = sending || (!!sent && !settled(sent.state) && !sent.session)
  const canSend = online && !!agent && !!project && (!!text.trim() || attach.files.length > 0) && !busy

  // ПК принял и назвал сессию: экран становится ею.
  useEffect(() => {
    if (sent?.session && !bad(sent)) onCreated(sent.session)
  }, [sent, onCreated])

  const submit = async () => {
    const task = text.trim()
    if (!canSend || !host || !agent || !project) return
    localStorage.setItem(LAST_KEY, JSON.stringify({ host: host.id, agent: agent.id, project: project.path, models } satisfies Last))
    setSending(true)
    try {
      const files = await readFiles(attach.files)
      const c = await link.send({ kind: "new", host: host.id, agent: agent.id, project: project.path, text: task, ...(model ? { model } : {}), ...(files.length ? { files } : {}) })
      setSentId(c.id)
      attach.clear()
    } catch (e) {
      ctx.ui.toast(errText(e), { kind: "error" })
    } finally {
      setSending(false)
    }
  }

  const defaultName = agent?.model ? (list.find((m) => m.value === agent.model)?.name ?? agent.model) : null

  const hostOff = (h: PhoneHost) => !hostOnline(h.file, now)
  const choose = (fn: () => void) => () => {
    fn()
    setPicker(null)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="phone-new">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center">
        {agent && <AgentBadge agent={agent} id={agent.id} className="size-10" />}
        <div className="text-lg font-semibold" data-testid="phone-new-hello">
          {t("agents.newHello")}
        </div>
        {host && agent && project && (
          <div className="text-sm text-muted-foreground" data-testid="phone-new-where">
            {t("agents.newWhere", { agent: agent.name, host: host.file.name, project: project.name })}
          </div>
        )}
        {!online && (
          <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="phone-new-offline">
            {t("agents.newOffline")}
          </p>
        )}
        {!agents.length && (
          <p className="text-sm text-muted-foreground" data-testid="phone-new-no-agents">
            {t("agents.noAgents")}
          </p>
        )}
        {!projects.length && (
          <p className="text-sm text-muted-foreground" data-testid="phone-new-no-projects">
            {t("agents.noProjects")}
          </p>
        )}
        {sent && (
          <p className={`text-xs ${bad(sent) ? "text-destructive" : "text-muted-foreground"}`} data-testid="phone-new-state" data-command-state={sent.state} data-command-reason={sent.reason}>
            {busy && <LoaderCircle className="mr-1 inline size-3 animate-spin" />}
            {t("agents.cmd.new", { state: stateText(sent) })}
          </p>
        )}
      </div>
      <div className="flex shrink-0 gap-2 overflow-x-auto px-3 pb-2 [scrollbar-width:none]">
        <Pill kind="host" value={host?.id} label={t("agents.host")} disabled={busy} onClick={() => setPicker("host")}>
          {host && <span className={`size-2 shrink-0 rounded-full ${online ? "bg-success" : "bg-muted-foreground"}`} />}
          {host?.file.name ?? t("agents.host")}
        </Pill>
        {agent && (
          <Pill kind="agent" value={agent.id} label={t("agents.agent")} onClick={() => setPicker("agent")}>
            <AgentBadge agent={agent} id={agent.id} />
            {agent.name}
          </Pill>
        )}
        {project && (
          <Pill kind="project" value={project.path} label={t("agents.project")} onClick={() => setPicker("project")}>
            {project.name}
          </Pill>
        )}
      </div>
      <ComposerCard
        testid="phone-new-composer"
        top={<AttachList files={attach.files} onRemove={attach.remove} testid="phone-new-attachments" />}
        left={
          agent &&
          list.length > 0 && (
            <label className="relative flex min-w-0 items-center rounded-full px-2 py-1.5 active:bg-accent">
              <span className="sr-only">{t("agents.model")}</span>
              <select
                className="min-w-0 max-w-full appearance-none truncate bg-transparent pr-5 text-sm outline-none"
                value={model}
                data-testid="phone-new-model"
                onChange={(e) => setModels((m) => ({ ...m, [agent.id]: e.target.value }))}
              >
                <option value="">{defaultName ? t("agents.modelDefaultNamed", { name: defaultName }) : t("agents.modelDefault")}</option>
                {list.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
            </label>
          )
        }
        right={
          <>
            <AttachButton disabled={!online || busy} onPick={attach.add} testid="phone-new-attach" />
            <SendButton disabled={!canSend} busy={busy} testid="phone-new-send" onClick={() => void submit()} />
          </>
        }
      >
        <textarea
          ref={input}
          className={`${composerText} ${isTall(text) ? "pr-9" : ""}`}
          rows={1}
          value={text}
          disabled={!online}
          placeholder={online ? t("agents.taskPlaceholder") : t("agents.messageOffline")}
          aria-label={t("agents.taskPlaceholder")}
          data-testid="phone-new-text"
          onChange={(e) => setText(e.target.value)}
        />
        {online && isTall(text) && <ExpandButton testid="phone-new-expand" onClick={() => setFull(true)} />}
      </ComposerCard>
      {full && (
        <FullEditor
          value={text}
          onChange={setText}
          onClose={() => setFull(false)}
          onSend={() => void submit()}
          canSend={canSend}
          placeholder={t("agents.taskPlaceholder")}
          testid="phone-new-full"
        />
      )}
      {picker === "host" && (
        <Sheet title={t("agents.host")} onClose={() => setPicker(null)} testid="phone-new-sheet">
          <div role="radiogroup" aria-label={t("agents.host")}>
            {state.hosts.map((h) => (
              <Choice key={h.id} on={h.id === hostId} disabled={hostOff(h)} attr={{ "data-new-host": h.id, "data-online": String(!hostOff(h)) }} onClick={choose(() => setHostId(h.id))}>
                <span className={`size-2 shrink-0 rounded-full ${hostOff(h) ? "bg-muted-foreground" : "bg-success"}`} />
                {h.file.name}
              </Choice>
            ))}
          </div>
        </Sheet>
      )}
      {picker === "agent" && (
        <Sheet title={t("agents.agent")} onClose={() => setPicker(null)} testid="phone-new-sheet">
          <div role="radiogroup" aria-label={t("agents.agent")}>
            {agents.map((a) => (
              <Choice key={a.id} on={a.id === agent?.id} attr={{ "data-new-agent": a.id }} onClick={choose(() => setAgent(a.id))}>
                <AgentBadge agent={a} id={a.id} className="size-5" />
                {a.name}
              </Choice>
            ))}
          </div>
        </Sheet>
      )}
      {picker === "project" && (
        <Sheet title={t("agents.project")} onClose={() => setPicker(null)} testid="phone-new-sheet">
          <div role="radiogroup" aria-label={t("agents.project")}>
            {projects.map((p) => (
              <Choice key={p.path} on={p.path === project?.path} attr={{ "data-new-project": p.path }} onClick={choose(() => setProject(p.path))}>
                {p.name}
              </Choice>
            ))}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/** Кнопка выбора над полем (хост, агент, проект): открывает лист со списком. */
function Pill({ kind, value, label, disabled, onClick, children }: { kind: Picker; value?: string; label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="inline-flex max-w-[70%] shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm active:bg-accent disabled:opacity-50"
      aria-label={label}
      aria-haspopup="dialog"
      disabled={disabled}
      data-new-pick={kind}
      data-value={value}
      onClick={onClick}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">{children}</span>
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  )
}

/** Строка листа выбора: отмечена галочкой. */
function Choice({ on, disabled, attr, onClick, children }: { on: boolean; disabled?: boolean; attr: Record<string, string>; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      disabled={disabled}
      className={`flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-base active:bg-accent disabled:opacity-50 ${on ? "font-medium" : ""}`}
      onClick={onClick}
      {...attr}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 truncate">{children}</span>
      {on && <Check className="size-4 shrink-0" />}
    </button>
  )
}
