import { definePlugin, type GitChange, type GitChangeKind } from "@nakama/plugin-api"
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
import { isCommitHash, repoLink, searchOrder, treeOf, type TreeRef } from "./links.ts"

/** Пространство плагина в переключателе левой панели. */
const SPACE = "repos"

export default definePlugin({
  activate(ctx) {
    ctx.i18n.addTranslations(translations)
    // Выбранный репозиторий, вкладка, свёрнутое, ширина списка, область истории: состояние вида,
    // прежние версии хранили его в настройках.
    ctx.state.moveFromSettings(["tab", "selected", "collapsed", "branchGroupsOpen", "changesListWidth", "historyScope", "historyBranches"])
    const repos = new Repos(ctx)
    const history = new History(ctx, repos)
    const t = (key: string) => () => ctx.i18n.t(key)
    const diff = new DiffStore(ctx, repos)
    const edits = new EditStore(ctx, repos)
    // Правка в просмотре изменений: несохранённое на диск до закрытия окна.
    ctx.onDispose(ctx.app.onBeforeClose(() => edits.flush()))
    const ops = new Ops(ctx, repos, () => {
      ctx.state.set<Tab>("tab", "changes")
      ctx.pages.open(REPO_PAGE)
    })
    const branches = new Branches(ctx, repos, ops)
    const worktrees = new Worktrees(ctx, repos)
    const seq = new Sequence(ctx, repos, () => {
      ctx.state.set<Tab>("tab", "changes")
      ctx.pages.open(REPO_PAGE)
    })
    const favorites = new Favorites(ctx)
    const menus = createRefMenus(ctx, repos, branches, worktrees, seq, favorites)
    const repoSettings = new RepoSettings(ctx, repos)
    ops.openSettings = (path) => repoSettings.open(path)
    seq.suggestDraft = (path, message) => ops.suggestDraft(path, message)
    // Сменилось сообщение, у коммита новый хеш: выбор в истории переходит на него.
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
        ctx.state.set<Tab>("tab", "history")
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
      // Заголовок страницы: имя открытого репозитория или worktree.
      title: () => {
        const current = repos.current
        return current ? treeName(current.tree) : ctx.i18n.t("pageTitle")
      },
      component: createRepoPage(ctx, repos, history, diff, ops, branches, menus, repoSettings, worktrees, seq, favorites, edits),
    })
    // Подробности выбранного коммита справа, пока открыта история.
    ctx.sidebar.addSection({
      id: "commit",
      title: t("commit.title"),
      component: createCommitPanel(ctx, repos, history, diff, seq),
      side: "right",
      pages: [REPO_PAGE],
      visible: () =>
        ctx.pages.current() === REPO_PAGE &&
        ctx.state.get<Tab>("tab", TAB_DEFAULT) === "history" &&
        history.selected !== null,
    })
    const apply = (change: GitChange, withRepos = true) => {
      if (withRepos) repos.onChange(change)
      history.onRepoChange(change.repo, change.what)
      diff.onRepoChange(change)
      edits.onRepoChange(change)
    }
    // Пространство скрыто: git не запускаем, изменения копим по репозиториям и применяем
    // при входе. Сборка или кэш в рабочем каталоге иначе гоняли бы git, пока смотрят другое.
    // Страница может быть открыта и в чужом пространстве (рядом с чатом агента): тогда тоже видно.
    const shown = () => ctx.spaces.isOpen(SPACE) || ctx.pages.shown(REPO_PAGE)
    const pending = new Map<string, { what: Set<GitChangeKind>; worktrees: Set<string> }>()
    let loaded = false
    let stale = false
    ctx.git.onChange((change) => {
      if (loaded && shown()) return apply(change)
      let p = pending.get(change.repo)
      if (!p) pending.set(change.repo, (p = { what: new Set(), worktrees: new Set() }))
      for (const w of change.what) p.what.add(w)
      for (const w of change.worktrees) p.worktrees.add(w)
    })
    const catchUp = () => {
      if (!shown()) return
      // Список и состояние перечитываются целиком: изменения репозиториев уже учтены.
      const full = !loaded || stale
      if (!loaded) void repos.load()
      else if (stale) void repos.refreshAll()
      loaded = true
      stale = false
      const changes = [...pending].map(([repo, p]) => ({ repo, what: [...p.what], worktrees: [...p.worktrees] }))
      pending.clear()
      for (const change of changes) apply(change, !full)
    }
    ctx.onDispose(ctx.spaces.subscribe(catchUp))
    ctx.onDispose(ctx.tabs.subscribe(catchUp))
    // Ветка или HEAD worktree изменились, метки в истории тоже.
    ctx.onDispose(repos.subscribe(() => history.onReposUpdate()))

    // Удалённый или возвращённый каталог репозитория наблюдатель не видит,
    // замечаем, когда окно снова получает фокус (скрытое пространство: при входе).
    const onFocus = () => {
      if (!loaded) return
      if (shown()) void repos.refreshAll()
      else stale = true
    }
    window.addEventListener("focus", onFocus)
    ctx.onDispose(() => window.removeEventListener("focus", onFocus))

    catchUp()

    // Ссылки из других плагинов (хеш коммита и папка сессии в чате агента). Репозитории только
    // подключённые к Git: чужую папку плагин не открывает.
    let treesCache: { at: number; trees: Promise<TreeRef[]> } | null = null
    const trees = (): Promise<TreeRef[]> => {
      // Список worktree читается запуском git: несколько ссылок подряд: один раз.
      if (treesCache && Date.now() - treesCache.at < 10_000) return treesCache.trees
      const load = async () => {
        const list = (await ctx.git.repos()).filter((r) => r.exists)
        const all = await Promise.all(
          list.map(async (r) => {
            const wts = await ctx.git.worktrees(r.path).catch(() => [])
            const paths = wts.filter((w) => w.exists && !w.bare).map((w) => w.path)
            return (paths.includes(r.path) ? paths : [r.path, ...paths]).map((path) => ({ repo: r.path, path }))
          }),
        )
        return all.flat()
      }
      treesCache = { at: Date.now(), trees: load() }
      return treesCache.trees
    }
    /**
     * Показать страницу репозитория: рядом с открытой (в соседней группе этого пространства) или в
     * пространстве Git. Уже на экране в этом пространстве: остаётся на месте (иначе «рядом» из
     * группы Git перенесло бы её на место чата).
     */
    const showPage = (path: string, where: { space?: boolean }) => {
      ctx.state.set<Tab>("tab", "history")
      repos.select(path, false)
      const tab = { page: REPO_PAGE, resource: null }
      if (where.space) ctx.tabs.open(tab, "keep", { space: "page" })
      else ctx.tabs.open(tab, "keep", ctx.pages.shown(REPO_PAGE) ? { space: "current" } : { side: true, space: "current" })
    }
    // `git.findRepo(cwd)`: рабочий каталог подключённого репозитория, в котором лежит папка, имя
    // репозитория, worktree и ветка (`RepoLink`); нет: `null`.
    ctx.commands.register("findRepo", async (cwd) => {
      if (typeof cwd !== "string" || !cwd) return null
      const tree = treeOf(await trees(), cwd)
      if (!tree) return null
      const info = await ctx.git.info(tree.path).catch(() => null)
      return repoLink(tree, info?.head ?? null)
    })
    // `git.findCommit(cwd, hash)`: коммит в подключённых репозиториях (сначала в каталоге папки
    // сессии): `{ path, oid, summary }`; нет или хеш неоднозначен: `null`.
    ctx.commands.register("findCommit", async (cwd, hash) => {
      if (typeof hash !== "string" || !isCommitHash(hash)) return null
      for (const path of searchOrder(await trees(), typeof cwd === "string" ? cwd : null)) {
        try {
          const c = await ctx.git.commit(path, hash)
          return { path, oid: c.oid, summary: c.message.split("\n")[0] ?? "" }
        } catch {
          // Нет в этом репозитории: дальше.
        }
      }
      return null
    })
    // `git.showRepo(path, { space? })`, `git.showCommit(path, oid, { space? })`: `space`: в
    // пространстве Git, иначе рядом с открытой страницей.
    ctx.commands.register("showRepo", (path, where) => {
      if (typeof path !== "string") return
      showPage(path, (where ?? {}) as { space?: boolean })
    })
    ctx.commands.register("showCommit", async (path, oid, where) => {
      if (typeof path !== "string" || typeof oid !== "string" || !isCommitHash(oid)) return
      showPage(path, (where ?? {}) as { space?: boolean })
      await history.showCommit(path, oid)
    })
  },
})
