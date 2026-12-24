/**
 * «Настройки проекта»: одно окно для проекта Hermes (имя, цвет, значок, папки: хранит Hermes) и
 * проекта доски «Задачи» (команда worktree: настройки плагина). Пара находится по папке
 * (`project-link.ts`); чего нет, то можно создать: проект Hermes из папки репозитория или
 * репозиторий на доске. Открывается с доски (меню проекта, кнопка у имени) и из меню группы в
 * дереве сессий. Рисуется порталом в `body` с областью стилей плагина: в боковой панели
 * `position: fixed` не должен зависеть от её вёрстки.
 */
import { useContext, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useT, type PluginContext } from "@nakama/plugin-api"
import { PluginScopeContext, Tip } from "@nakama/plugin-api/ui"
import { cn } from "cn"
import { CheckIcon, CopyIcon, FolderIcon, FolderOpenIcon, FolderPlusIcon, StarIcon, Trash2Icon, XIcon } from "lucide-react"

import { copyText } from "@nakama/agent-chat/clipboard.ts"
import { PROJECT_COLORS, PROJECT_ICONS } from "@nakama/agent-chat/hermes/project-look.tsx"
import { Button } from "@nakama/agent-chat/ui/button.tsx"
import { Input } from "@nakama/agent-chat/ui/input.tsx"
import { hermesProjectFor, repoFor } from "./project-link.ts"
import type { QueueHost } from "./queue/host.ts"
import type { AgentsStore } from "./store.ts"

/** Что открыли: репозиторий доски или проект Hermes (ключ группы дерева). */
export type ProjectTarget = { repo: string } | { project: string }

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p

export function ProjectSettingsDialog({ ctx, store, queue, target, onClose }: { ctx: PluginContext; store: AgentsStore; queue: QueueHost; target: ProjectTarget; onClose: () => void }) {
  const scope = useContext(PluginScopeContext)
  return createPortal(
    <div className="contents" data-plugin-scope={scope ?? undefined}>
      <Settings ctx={ctx} store={store} queue={queue} target={target} onClose={onClose} />
    </div>,
    document.body,
  )
}

function Settings({ ctx, store, queue, target, onClose }: { ctx: PluginContext; store: AgentsStore; queue: QueueHost; target: ProjectTarget; onClose: () => void }) {
  const t = useT(ctx)
  useSyncExternalStore(store.subscribe, () => store.revision)
  useSyncExternalStore(queue.subscribe, () => queue.revision)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    box.current?.focus()
    return () => prev?.focus?.()
  }, [])

  const projects = store.treeGrouping().projects
  const hermes = "project" in target ? (projects.find((p) => p.key === target.project) ?? null) : hermesProjectFor(projects, target.repo)
  const repo = "repo" in target ? target.repo : hermes ? repoFor(queue.repos, hermes) : null
  const onBoard = !!repo && queue.repos.some((r) => r.path === repo && r.exists)
  const name = hermes?.name ?? (repo ? (queue.repos.find((r) => r.path === repo)?.name ?? baseName(repo)) : "")
  const ops = hermes ? store.hermesProjects(hermes.key) : null
  const h = hermes?.hermes

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("projectSettings.title")}
        data-testid="project-settings"
        data-project={hermes?.key}
        data-repo={repo ?? undefined}
        className="flex max-h-[85vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-xl border bg-background p-4 shadow-xl outline-none"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return
          e.stopPropagation()
          onClose()
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 truncate text-sm font-semibold">
            {t("projectSettings.title")}: {name}
          </h2>
          <span className="grow" />
          <Button type="button" variant="ghost" size="icon-xs" aria-label={t("projectSettings.close")} onClick={onClose} data-testid="project-settings-close">
            <XIcon />
          </Button>
        </div>

        <Section title={t("projectSettings.hermes")}>
          {h && hermes && ops ? (
            <div className="grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] items-start gap-x-3 gap-y-3 text-sm">
              <Label>{t("projectSettings.name")}</Label>
              <SavedInput key={`name:${hermes.name}`} value={hermes.name} onSave={(v) => void store.renameProject(hermes.key, v)} testId="project-name" />
              <Label>{t("project.color")}</Label>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("project.color")}>
                <Swatch on={!h.color} label={t("project.noColor")} onPick={() => void ops.setLook(hermes.key, { color: null })} testId="project-color-none">
                  <XIcon className="size-3 text-muted-foreground" />
                </Swatch>
                {PROJECT_COLORS.map((c, i) => (
                  <Swatch key={c} on={h.color === c} label={t(`color.${i}`)} onPick={() => void ops.setLook(hermes.key, { color: c })} testId="project-color" style={{ background: c }} />
                ))}
              </div>
              <Label>{t("project.icon")}</Label>
              <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t("project.icon")}>
                <IconChoice on={!h.icon} label={t("project.noIcon")} onPick={() => void ops.setLook(hermes.key, { icon: null })} testId="project-icon-none">
                  <FolderIcon />
                </IconChoice>
                {PROJECT_ICONS.map(([id, Icon]) => (
                  <IconChoice key={id} on={h.icon === id} label={t(`icon.${id}`)} onPick={() => void ops.setLook(hermes.key, { icon: id })} testId="project-icon" value={id}>
                    <Icon />
                  </IconChoice>
                ))}
              </div>
              <Label>{t("project.folders")}</Label>
              <div className="flex min-w-0 flex-col gap-1">
                {h.folders.map((f) => (
                  <div key={f.path} className="flex min-w-0 items-center gap-1 rounded-md border px-2 py-1" data-testid="project-folder" data-primary={f.primary || undefined}>
                    {f.primary ? <StarIcon className="size-3.5 shrink-0 text-warning" /> : <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                    <span className="min-w-0 grow truncate font-mono text-xs" title={f.path}>
                      {f.path}
                    </span>
                    {ops.canOpenFolder && (
                      <IconButton label={t("project.openFolder")} onClick={() => void ops.openFolder(f.path)}>
                        <FolderOpenIcon />
                      </IconButton>
                    )}
                    <IconButton label={t("project.copyPath")} onClick={() => void copyText(ctx, f.path, "pathCopied")}>
                      <CopyIcon />
                    </IconButton>
                    <IconButton label={t("project.setPrimary")} disabled={f.primary} onClick={() => void ops.setPrimary(hermes.key, f.path)} testId="project-folder-primary">
                      <StarIcon />
                    </IconButton>
                    <IconButton label={t("project.removeFolder")} disabled={h.folders.length < 2} onClick={() => void ops.removeFolder(hermes.key, f.path)} testId="project-folder-remove">
                      <Trash2Icon />
                    </IconButton>
                  </div>
                ))}
                <div>
                  <Button type="button" variant="outline" size="xs" onClick={() => void ops.addFolder(hermes.key)} data-testid="project-folder-add">
                    <FolderPlusIcon />
                    {t("project.addFolder")}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <Missing text={t(store.projectHost ? "projectSettings.noHermes" : "projectSettings.noHermesAgent")}>
              {repo && store.projectHost && (
                <Button type="button" variant="outline" size="xs" onClick={() => void store.createProjectAt(repo)} data-testid="project-create-hermes">
                  <FolderPlusIcon />
                  {t("projectSettings.createHermes")}
                </Button>
              )}
            </Missing>
          )}
        </Section>

        <Section title={t("projectSettings.tasks")}>
          {repo && onBoard ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 text-sm">
                <Label>{t("projectSettings.worktree")}</Label>
                <SavedInput key={`wt:${queue.worktreeCommand(repo)}`} value={queue.worktreeCommand(repo)} placeholder={t("projectSettings.worktreePlaceholder")} onSave={(v) => queue.setWorktreeCommand(repo, v)} mono testId="worktree-command" />
              </div>
              <p className="text-xs text-muted-foreground">{t("projectSettings.worktreeHint")}</p>
            </div>
          ) : (
            <Missing text={t("projectSettings.notOnBoard")}>
              <Button type="button" variant="outline" size="xs" onClick={() => void queue.addProject()} data-testid="project-add-board">
                <FolderPlusIcon />
                {t("tasks.addProject")}
              </Button>
            </Missing>
          )}
        </Section>
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  )
}

const Label = ({ children }: { children: ReactNode }) => <span className="pt-1 text-sm text-muted-foreground">{children}</span>

function Missing({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <span>{text}</span>
      {children}
    </div>
  )
}

/** Поле, которое сохраняется по Enter и при уходе из поля; новое сохранённое значение приходит новым `key`. */
function SavedInput({ value, onSave, placeholder, mono, testId }: { value: string; onSave: (v: string) => void; placeholder?: string; mono?: boolean; testId: string }) {
  const [text, setText] = useState(value)
  return (
    <Input
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text.trim() !== value && onSave(text.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur()
        else if (e.key === "Escape" && text !== value) {
          e.stopPropagation()
          setText(value)
        }
      }}
      className={cn("h-8 min-w-0", mono && "font-mono text-xs md:text-xs")}
      data-testid={testId}
    />
  )
}

function Swatch({ on, label, onPick, testId, style, children }: { on: boolean; label: string; onPick: () => void; testId: string; style?: CSSProperties; children?: ReactNode }) {
  return (
    <Tip content={label}>
      <button
        type="button"
        role="radio"
        aria-checked={on}
        aria-label={label}
        onClick={onPick}
        style={style}
        data-testid={testId}
        data-on={on || undefined}
        className={cn("inline-flex size-6 items-center justify-center rounded-full border", on && "ring-2 ring-ring ring-offset-1 ring-offset-background")}
      >
        {/* theme-colors: data (галочка на цвете проекта, одинаковом в обеих темах) */}
        {on && !children ? <CheckIcon className="size-3.5 text-white" /> : children}
      </button>
    </Tip>
  )
}

function IconChoice({ on, label, onPick, testId, value, children }: { on: boolean; label: string; onPick: () => void; testId: string; value?: string; children: ReactNode }) {
  return (
    <Tip content={label}>
      <button
        type="button"
        role="radio"
        aria-checked={on}
        aria-label={label}
        onClick={onPick}
        data-testid={testId}
        data-value={value}
        data-on={on || undefined}
        className={cn("inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-4", on && "bg-accent text-foreground ring-1 ring-ring")}
      >
        {children}
      </button>
    </Tip>
  )
}

function IconButton({ label, onClick, disabled, testId, children }: { label: string; onClick: () => void; disabled?: boolean; testId?: string; children: ReactNode }) {
  return (
    <Tip content={label}>
      <Button type="button" variant="ghost" size="icon-xs" aria-label={label} disabled={disabled} onClick={onClick} data-testid={testId}>
        {children}
      </Button>
    </Tip>
  )
}
