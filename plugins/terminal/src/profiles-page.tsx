import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { TerminalError, useT, type PluginContext, type TerminalProfile, type TerminalProfileInfo } from "@nakama/plugin-api"
import { PlusIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { formatEnv, joinArgs, parseEnv, splitArgs } from "./args.ts"
import { removeProfile } from "./sidebar.tsx"
import type { Terminals } from "./terminals.ts"

interface Draft {
  name: string
  command: string
  args: string
  cwd: string
  env: string
  tmux: boolean
  copyOnSelect: boolean
  contextMenu: boolean
}

const draftOf = (p?: TerminalProfile): Draft => ({
  name: p?.name ?? "",
  command: p?.command ?? "",
  args: p ? joinArgs(p.args) : "",
  cwd: p?.cwd ?? "",
  env: p ? formatEnv(p.env) : "",
  tmux: p?.tmux ?? false,
  copyOnSelect: p?.copyOnSelect ?? false,
  contextMenu: p?.contextMenu ?? true,
})

/** Профиль, который открыть на странице: id или `new` (новый). */
export const EDIT_KEY = "editProfile"

/** Страница «Профили терминала»: правка команды, аргументов, папки и окружения. */
export function createProfilesPage(ctx: PluginContext, terms: Terminals) {
  function ProfileCard({ profile, onDone }: { profile?: TerminalProfileInfo; onDone?: () => void }) {
    const t = useT(ctx)
    const [draft, setDraft] = useState<Draft>(() => draftOf(profile))
    const [error, setError] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)
    const base = draftOf(profile)
    const dirty = (Object.keys(base) as (keyof Draft)[]).some((k) => base[k] !== draft[k])
    const field = (key: "name" | "command" | "args" | "cwd" | "env") => ({
      value: draft[key],
      onChange: (e: { target: { value: string } }) => setDraft({ ...draft, [key]: e.target.value }),
      "data-field": key,
    })

    const save = async () => {
      const { env, bad } = parseEnv(draft.env)
      if (bad.length) return setError(t("errors.env", { lines: bad.join(", ") }))
      setSaving(true)
      try {
        await ctx.terminal.saveProfile({
          id: profile?.id ?? "",
          name: draft.name,
          command: draft.command,
          args: splitArgs(draft.args),
          cwd: draft.cwd,
          env,
          tmux: draft.tmux,
          copyOnSelect: draft.copyOnSelect,
          contextMenu: draft.contextMenu,
        })
        setError(null)
        await terms.loadProfiles()
        onDone?.()
      } catch (e) {
        setError(e instanceof TerminalError && e.code === "invalid" ? t("errors.invalid", { message: e.message }) : String(e))
      }
      setSaving(false)
    }

    return (
      <form
        className="flex flex-col gap-3 rounded-lg border p-4"
        data-term-profile-card={profile?.id ?? "new"}
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate font-medium">{profile ? profile.name : t("newProfile")}</h3>
          {profile && !profile.approved && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <ShieldAlertIcon className="size-3.5" />
              {t("needsApproval")}
            </span>
          )}
          {profile?.id === terms.defaultProfile && <span className="text-xs text-muted-foreground">{t("default")}</span>}
        </div>
        <label className="grid gap-1 text-sm">
          {t("field.name")}
          <Input {...field("name")} />
        </label>
        <label className="grid gap-1 text-sm">
          {t("field.command")}
          <Input {...field("command")} placeholder="/bin/bash" className="font-mono" />
        </label>
        <label className="grid gap-1 text-sm">
          {t("field.args")}
          <Input {...field("args")} placeholder="-l" className="font-mono" />
        </label>
        <label className="grid gap-1 text-sm">
          {t("field.cwd")}
          <Input {...field("cwd")} placeholder={t("field.cwdHint")} className="font-mono" />
        </label>
        <label className="grid gap-1 text-sm">
          {t("field.env")}
          <Textarea {...field("env")} placeholder="EDITOR=nvim" rows={3} className="font-mono" />
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            data-field="tmux"
            checked={draft.tmux}
            disabled={!terms.tmuxVersion && !draft.tmux}
            onChange={(e) => setDraft({ ...draft, tmux: e.target.checked })}
          />
          <span className="grid gap-0.5">
            {t("field.tmux")}
            <span className="text-xs text-muted-foreground">
              {terms.tmuxVersion ? t("field.tmuxHint", { version: terms.tmuxVersion }) : t("tmuxMissing")}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            data-field="copyOnSelect"
            checked={draft.copyOnSelect}
            onChange={(e) => setDraft({ ...draft, copyOnSelect: e.target.checked })}
          />
          {t("field.copyOnSelect")}
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            data-field="noContextMenu"
            checked={!draft.contextMenu}
            onChange={(e) => setDraft({ ...draft, contextMenu: !e.target.checked })}
          />
          <span className="grid gap-0.5">
            {t("field.noContextMenu")}
            <span className="text-xs text-muted-foreground">{t(draft.tmux ? "field.noContextMenuTmux" : "field.noContextMenuHint")}</span>
          </span>
        </label>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={!dirty || saving} data-term-action="save">
            {t("save")}
          </Button>
          {profile ? (
            <>
              {dirty && (
                <Button type="button" size="sm" variant="outline" onClick={() => setDraft(base)}>
                  {t("cancel")}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={profile.id === terms.defaultProfile}
                onClick={() => void ctx.terminal.setDefaultProfile(profile.id).then(() => terms.loadProfiles())}
              >
                {t("makeDefault")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="ml-auto text-destructive"
                disabled={terms.profiles.length === 1}
                onClick={() => void removeProfile(ctx, terms, profile)}
              >
                <Trash2Icon />
                {t("remove")}
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="outline" onClick={onDone}>
              {t("cancel")}
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t("approvalNote")}</p>
      </form>
    )
  }

  return function ProfilesPage() {
    const t = useT(ctx)
    useSyncExternalStore(terms.subscribe, () => terms.revision)
    const target = useSyncExternalStore(ctx.settings.subscribe, () => ctx.settings.get<string | null>(EDIT_KEY, null))
    const [adding, setAdding] = useState(false)
    const root = useRef<HTMLDivElement>(null)

    // Открыли из меню профиля — показать его карточку (или новую).
    useEffect(() => {
      if (!target) return
      if (target === "new") setAdding(true)
      requestAnimationFrame(() => {
        const card = root.current?.querySelector<HTMLElement>(`[data-term-profile-card="${target}"]`)
        card?.scrollIntoView({ block: "nearest" })
        card?.querySelector<HTMLInputElement>("input")?.focus()
      })
      ctx.settings.set(EDIT_KEY, null)
    }, [target])

    return (
      <div ref={root} data-testid="term-profiles-page" className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t("profilesIntro")}</p>
        {adding ? (
          <ProfileCard onDone={() => setAdding(false)} />
        ) : (
          <Button variant="outline" size="sm" className="self-start" data-term-action="add" onClick={() => setAdding(true)}>
            <PlusIcon />
            {t("addProfile")}
          </Button>
        )}
        {terms.profiles.map((p) => (
          <ProfileCard key={`${p.id}:${p.name}:${p.command}:${p.args.join(" ")}:${p.cwd}:${formatEnv(p.env)}:${p.tmux}:${p.copyOnSelect}:${p.contextMenu}`} profile={p} />
        ))}
      </div>
    )
  }
}
