import { definePlugin } from "@nakama/plugin-api"
import { GitBranchIcon, PlusIcon } from "lucide-react"

import "./style.css"
import { translations } from "./i18n.ts"
import { createCommitPanel } from "./commit-panel.tsx"
import { Branches } from "./branches.ts"
import { DiffStore } from "./diff-store.ts"
import { EditStore } from "./edits.ts"
import { createRefMenus } from "./ref-menus.ts"
import { RepoSettings } from "./repo-settings.tsx"
import { Worktrees } from "./worktrees.ts"
import { Sequence } from "./sequence.ts"
import { Favorites } from "./favorites.ts"
import { History } from "./history.ts"
import { Ops, PULL_MODE_DEFAULT } from "./ops.ts"
import { createRepoPage, TAB_DEFAULT, type Tab } from "./repo-page.tsx"
import { REPO_PAGE, Repos, treeName } from "./repos.ts"
import { createSidebar } from "./sidebar.tsx"

/** Пространство плагина в переключателе левой панели. */
const SPACE = "repos"

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    const repos = new Repos(ctx)
    const history = new History(ctx, repos)
    const t = (key: string) => () => ctx.i18n.t(key)
    const diff = new DiffStore(ctx, repos)
    const edits = new EditStore(ctx, repos)
    // Правка в просмотре изменений: несохранённое — на диск до закрытия окна.
    ctx.onDispose(ctx.app.onBeforeClose(() => edits.flush()))
    const ops = new Ops(ctx, repos, () => {
      ctx.settings.set<Tab>("tab", "changes")
      ctx.pages.open(REPO_PAGE)
    })
    const branches = new Branches(ctx, repos, ops)
    const worktrees = new Worktrees(ctx, repos)
    const seq = new Sequence(ctx, repos, () => {
      ctx.settings.set<Tab>("tab", "changes")
      ctx.pages.open(REPO_PAGE)
    })
    const favorites = new Favorites(ctx)
    const menus = createRefMenus(ctx, repos, branches, worktrees, seq, favorites)
    const repoSettings = new RepoSettings(ctx, repos)
    ops.openSettings = (path) => repoSettings.open(path)
    seq.suggestDraft = (path, message) => ops.suggestDraft(path, message)
    // Сменилось сообщение — у коммита новый хеш: выбор в истории переходит на него.
    seq.onReworded = (path, oid, created) => {
      if (history.path === path && history.selected === oid) void history.select(created)
    }
    ctx.settings.define([
      {
        type: "select",
        key: "pullMode",
        label: t("settings.pullMode"),
        description: t("settings.pullModeHint"),
        default: PULL_MODE_DEFAULT,
        options: [
          { value: "ff-only", label: t("settings.pull.ff-only") },
          { value: "rebase", label: t("settings.pull.rebase") },
          { value: "merge", label: t("settings.pull.merge") },
        ],
      },
      { type: "toggle", key: "fetchPrune", label: t("settings.prune"), description: t("settings.pruneHint"), default: true },
    ])

    // Своё пространство: репозитории не смешиваются в левой панели с секциями других плагинов.
    ctx.spaces.register({ id: SPACE, title: t("space"), icon: GitBranchIcon, order: 20, page: REPO_PAGE })
    ctx.sidebar.addSection({
      id: "repos",
      space: SPACE,
      title: t("section"),
      component: createSidebar(ctx, repos, branches, menus, worktrees, seq, favorites, diff, (path, ref) => {
        ctx.settings.set<Tab>("tab", "history")
        repos.select(path)
        void history.showBranch(path, ref.name, ref.oid)
      }, (path, branch, oid) => {
        repos.select(path)
        if (branch && oid) void history.showBranch(path, `refs/heads/${branch}`, oid)
        else history.setScope("current")
      }),
      action: { title: t("addRepo"), icon: PlusIcon, onSelect: () => void repos.add() },
      order: 20,
    })
    ctx.pages.register({
      id: REPO_PAGE,
      space: SPACE,
      // Заголовок страницы — имя открытого репозитория или worktree.
      title: () => {
        const current = repos.current
        return current ? treeName(current.tree) : ctx.i18n.t("pageTitle")
      },
      component: createRepoPage(ctx, repos, history, diff, ops, branches, menus, repoSettings, worktrees, seq, favorites, edits),
    })
    // Подробности выбранного коммита — справа, пока открыта история.
    ctx.sidebar.addSection({
      id: "commit",
      title: t("commit.title"),
      component: createCommitPanel(ctx, repos, history, diff, seq),
      side: "right",
      pages: [REPO_PAGE],
      visible: () =>
        ctx.pages.current() === REPO_PAGE &&
        ctx.settings.get<Tab>("tab", TAB_DEFAULT) === "history" &&
        history.selected !== null,
    })
    ctx.git.onChange((change) => {
      repos.onChange(change)
      history.onRepoChange(change.repo, change.what)
      diff.onRepoChange(change)
      edits.onRepoChange(change)
    })
    // Ветка или HEAD worktree изменились — метки в истории тоже.
    ctx.onDispose(repos.subscribe(() => history.onReposUpdate()))

    // Удалённый или возвращённый каталог репозитория наблюдатель не видит —
    // замечаем, когда окно снова получает фокус.
    const onFocus = () => void repos.refreshAll()
    window.addEventListener("focus", onFocus)
    ctx.onDispose(() => window.removeEventListener("focus", onFocus))

    void repos.load()
  },
})
