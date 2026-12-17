import assert from "node:assert/strict"
import { test } from "node:test"
import { countWork, isUnread, nextMarks, sessionStatus } from "../src/session-status.ts"
import { folderGroups, folderName, groupLanes, laneParts, movableGroups, moveGroup, shiftGroup, projectOf, type TreeGrouping, type TreeProject, loudest, matchesQuery, patchMeta, previewLimit, previewSessions, toggleHidden, TreeSettings, type TreeSession } from "../src/session-tree.ts"

const s = (id: string, cwd: string, lastActive: number, extra: Partial<TreeSession> = {}): TreeSession => ({ id, title: id, cwd, pinned: false, lastActive, ...extra })

test("группы по папкам: свежая папка выше, внутри закреплённые сверху, затем по активности", () => {
  const groups = folderGroups([s("a", "/w/x", 10), s("b", "/w/y", 30), s("c", "/w/x", 20), s("d", "/w/x", 5, { pinned: true })])
  assert.deepEqual(
    groups.map((g) => [g.key, g.sessions.map((x) => x.id)]),
    [
      ["dir:/w/y", ["b"]],
      ["dir:/w/x", ["d", "c", "a"]],
    ],
  )
})

test("поиск: по имени и папке без учёта регистра, пустые группы убираются", () => {
  const list = [s("Alpha", "/w/x", 1), s("beta", "/w/Proj", 2)]
  assert.deepEqual(
    folderGroups(list, "ALP").map((g) => g.sessions.map((x) => x.id)),
    [["Alpha"]],
  )
  assert.deepEqual(
    folderGroups(list, "proj").map((g) => g.cwd),
    ["/w/Proj"],
  )
  assert.equal(folderGroups(list, "zzz").length, 0)
  assert.ok(matchesQuery(list[0]!, "  "))
})

test("имя папки группы: последний компонент пути", () => {
  assert.equal(folderName("/home/u/project/"), "project")
  assert.equal(folderName("/"), "/")
})

test("самое громкое состояние свёрнутой группы", () => {
  assert.equal(loudest(["unread", "working", "waiting"]), "waiting")
  assert.equal(loudest(["working", "unread"]), "unread")
  assert.equal(loudest(["working", "unread"], true), "working")
  assert.equal(loudest(["idle"]), "idle")
})

test("своё имя и закрепление: пустая запись удаляется", () => {
  let m = patchMeta({}, "a", { pinned: true })
  assert.deepEqual(m, { a: { pinned: true } })
  m = patchMeta(m, "a", { title: "Имя" })
  assert.deepEqual(m, { a: { pinned: true, title: "Имя" } })
  m = patchMeta(m, "a", { pinned: false, title: "  " })
  assert.deepEqual(m, {})
})

test("свёрнутая группа: последние три и важные, одну не прячет", () => {
  const list = ["a", "b", "c", "d", "e", "f", "g"].map((id, i) => ({ id, pinned: id === "f", n: i }))
  const r = previewSessions(list, (x) => x.id === "e")
  assert.deepEqual(
    r.shown.map((x) => x.id),
    ["a", "b", "c", "e", "f"],
  )
  assert.equal(r.hidden, 2)
  assert.equal(previewSessions(list.slice(0, 4), () => false).hidden, 0)
  assert.equal(previewSessions(list, () => false, previewLimit("active")).shown.length, 1)
})

test("свёрнутая группа: активная сессия из первой тройки не открывает следующую", () => {
  const list = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, pinned: false }))
  const ids = (sticky: (x: { id: string }) => boolean) => previewSessions(list, sticky).shown.map((x) => x.id)
  assert.deepEqual(ids(() => false), ["a", "b", "c"])
  assert.deepEqual(ids((x) => x.id === "b"), ["a", "b", "c"])
  assert.deepEqual(ids((x) => x.id === "b" || x.id === "e"), ["a", "b", "c", "e"])
})

test("TreeSettings: сворачивание, «Показать ещё» и режим в настройках", () => {
  const store = new Map<string, unknown>()
  let changes = 0
  const view = new TreeSettings({ get: <T>(k: string, d: T) => (store.has(k) ? (store.get(k) as T) : d), set: (k, v) => void store.set(k, v) }, () => changes++)
  view.toggle("dir:/a")
  assert.deepEqual(view.collapsed(), ["dir:/a"])
  view.toggle("dir:/a")
  assert.deepEqual(view.collapsed(), [])
  view.setExpanded("dir:/b", true)
  assert.deepEqual(view.expanded(), ["dir:/b"])
  assert.equal(view.shown(), "recent")
  view.setShown("all")
  assert.equal(view.shown(), "all")
  store.set("sessionsShown", "bogus")
  assert.equal(view.shown(), "recent")
  assert.equal(changes, 4)
})

test("состояние строки и отметки прочтения (общие с hermes)", () => {
  assert.equal(sessionStatus({ waiting: false, running: true, unread: true }), "working")
  const marks = nextMarks({}, [{ id: "a", lastActive: 5 }], () => false)!
  assert.deepEqual(marks, { a: 5 })
  assert.ok(!isUnread(marks, "a", 5))
  assert.ok(isUnread(marks, "a", 6))
  assert.deepEqual(countWork(["working", "waiting", "unread", "background"]), { working: 2, waiting: 1 })
})

test("фильтр «Вида»: флажок убирает ключ из скрытых или добавляет его", () => {
  assert.deepEqual(toggleHidden([], "a"), ["a"])
  assert.deepEqual(toggleHidden(["a", "b"], "a"), ["b"])
  assert.deepEqual(toggleHidden(["b"], "a"), ["b", "a"])
})

const proj = (key: string, folders: string[], lanes: TreeProject["lanes"] = []): TreeProject => ({ key, name: key, color: null, icon: null, path: folders[0]!, folders, lanes })

test("проекты: сессии любого агента под папкой проекта в его группе; самая глубокая папка; прочие по папкам", () => {
  const fo = proj("fo", ["/w/fo"], [
    { id: "m", label: "main", path: "/w/fo", main: true },
    { id: "x", label: "fx", path: "/w/wt/fx", main: false },
  ])
  const agent = proj("agent", ["/w/fo/agent"])
  const grouping: TreeGrouping = { projects: [fo, agent], splitSources: true, byLane: true }
  assert.equal(projectOf(grouping.projects, "/w/fo/agent/src")?.key, "agent")
  assert.equal(projectOf(grouping.projects, "/w/wt/fx")?.key, "fo")
  assert.equal(projectOf(grouping.projects, "/w/fox"), null)
  const groups = folderGroups(
    [
      s("hermes-local/a", "/w/fo", 50),
      s("pi1/b", "/w/fo/src", 40),
      s("hermes-local/c", "/w/wt/fx", 30),
      s("hermes-local/d", "/w/fo", 90, { source: "cron" }),
      s("pi1/e", "/w/other", 60),
      s("hermes-local/f", "/w/fo", 45, { parent: "hermes-local/a" }),
    ],
    "",
    grouping,
  )
  assert.deepEqual(
    groups.map((g) => [g.key, g.sessions.map((x) => x.id)]),
    [
      ["dir:/w/other", ["pi1/e"]],
      ["project:fo", ["hermes-local/a", "hermes-local/f", "pi1/b", "hermes-local/c"]],
      // Проект без сессий виден (в нём можно начать сессию), после проектов с сессиями.
      ["project:agent", []],
      ["source:cron", ["hermes-local/d"]],
    ],
  )
  const fog = groups[1]!
  assert.deepEqual(groupLanes(fog, fog.sessions, grouping)?.map((l) => [l.lane?.id ?? "", l.sessions.map((x) => x.id)]), [
    ["m", ["hermes-local/a", "hermes-local/f", "pi1/b"]],
    ["x", ["hermes-local/c"]],
  ])
  // Без отдельных источников: cron в группе проекта; без полос: одной группой.
  const plain = folderGroups([s("hermes-local/d", "/w/fo", 90, { source: "cron" })], "", { ...grouping, splitSources: false, byLane: false })
  assert.deepEqual(plain.map((g) => g.key), ["project:fo", "project:agent"])
  assert.equal(groupLanes(plain[0]!, plain[0]!.sessions, { ...grouping, byLane: false }), null)
})

test("свёрнутый список у каждой полосы свой: свежие сессии одной полосы не вытесняют другую", () => {
  const fo = proj("fo", ["/w/fo"], [
    { id: "m", label: "main", path: "/w/fo", main: true },
    { id: "g", label: "user-guide", path: "/w/wt/guide", main: false },
  ])
  const grouping: TreeGrouping = { projects: [fo], splitSources: true, byLane: true }
  const main = ["m1", "m2", "m3", "m4", "m5"].map((id, i) => s(id, "/w/fo", 100 - i))
  const guide = ["g1", "g2", "g3", "g4"].map((id, i) => s(id, "/w/wt/guide", 50 - i))
  const g = folderGroups([...main, ...guide], "", grouping)[0]!
  const view = (full: (key: string) => boolean) =>
    laneParts(g, grouping, (x) => x.id === "g4", 3, full)?.map((p) => [p.key, p.rows.map((x) => x.id), p.hidden, p.sessions.length])
  assert.deepEqual(view(() => false), [
    ["lane:project:fo:m", ["m1", "m2", "m3"], 2, 5],
    // «Живая» g4 видна и за пределами трёх; одну скрытую не прячем.
    ["lane:project:fo:g", ["g1", "g2", "g3", "g4"], 0, 4],
  ])
  // «Показать ещё» раскрывает только свою полосу.
  assert.deepEqual(view((key) => key === "lane:project:fo:m")?.map((p) => p[1]), [["m1", "m2", "m3", "m4", "m5"], ["g1", "g2", "g3", "g4"]])
  assert.equal(laneParts(g, { ...grouping, byLane: false }, () => false, 3, () => false), null)
})

test("порядок групп: по имени, вручную (новые сверху), скрытый проект не виден нигде, пустые проекты не в поиске", () => {
  const grouping: TreeGrouping = { projects: [proj("zeta", ["/w/z"]), proj("alpha", ["/w/a"]), proj("empty", ["/w/e"])], splitSources: true, byLane: false }
  const list = [s("z1", "/w/z", 30), s("a1", "/w/a", 10), s("o1", "/w/other", 20), s("c1", "/w/a", 90, { source: "cron" })]
  const keys = (g: TreeGrouping, q = "") => folderGroups(list, q, g).map((x) => x.key)
  assert.deepEqual(keys(grouping), ["project:zeta", "dir:/w/other", "project:alpha", "project:empty", "source:cron"])
  assert.deepEqual(keys({ ...grouping, sort: "name" }), ["project:alpha", "project:empty", "dir:/w/other", "project:zeta", "source:cron"])
  // Вручную: сохранённый порядок; группы, которых в нём нет, сверху по активности.
  assert.deepEqual(keys({ ...grouping, sort: "manual", order: ["project:alpha", "project:zeta"] }), ["dir:/w/other", "project:empty", "project:alpha", "project:zeta", "source:cron"])
  // Скрытый проект: ни группы, ни его сессий (и в поиске), в «папку» сессии не уходят.
  assert.deepEqual(keys({ ...grouping, hidden: ["alpha"] }), ["project:zeta", "dir:/w/other", "project:empty", "source:cron"])
  assert.deepEqual(keys({ ...grouping, hidden: ["alpha"] }, "a1"), [])
  // Поиск: пустые проекты не видны.
  assert.deepEqual(keys(grouping, "z1"), ["project:zeta"])
  assert.deepEqual(movableGroups(folderGroups(list, "", grouping)), ["project:zeta", "dir:/w/other", "project:alpha", "project:empty"])
})

test("перестановка групп: перетаскивание и «Выше»/«Ниже», чужие ключи сохраняются в конце", () => {
  const shown = ["project:a", "dir:/x", "project:b"]
  assert.deepEqual(moveGroup(["gone"], shown, "project:b", "project:a", false), ["project:b", "project:a", "dir:/x", "gone"])
  assert.deepEqual(moveGroup([], shown, "project:a", "project:b", true), ["dir:/x", "project:b", "project:a"])
  assert.deepEqual(shiftGroup([], shown, "dir:/x", -1), ["dir:/x", "project:a", "project:b"])
  assert.deepEqual(shiftGroup([], shown, "project:b", 1), shown)
})

test("настройки дерева: порядок групп, ручной с видимого, скрытые проекты", () => {
  const store = new Map<string, unknown>()
  let changes = 0
  const view = new TreeSettings({ get: <T,>(k: string, f: T) => (store.has(k) ? (store.get(k) as T) : f), set: (k, v) => void store.set(k, v) }, () => changes++)
  assert.equal(view.sort(), "activity")
  view.setSort("manual", ["project:a", "dir:/x"])
  assert.deepEqual([view.sort(), view.order()], ["manual", ["project:a", "dir:/x"]])
  view.setSort("name", [])
  view.reorder(["dir:/x", "project:a"])
  assert.deepEqual([view.sort(), view.order()], ["manual", ["dir:/x", "project:a"]])
  store.set("projectSort", "junk")
  assert.equal(view.sort(), "activity")
  view.setProjectHidden("a", true)
  view.setProjectHidden("b", true)
  view.setProjectHidden("a", false)
  assert.deepEqual(view.hiddenProjects(), ["b"])
  assert.ok(changes >= 5)
})

test("архив: сессии в архиве своей группой в конце, не переставляется; patchMeta убирает пустую метку", () => {
  const groups = folderGroups([s("a", "/p", 5), s("b", "/p", 9, { archived: true }), s("c", "/q", 1)])
  assert.deepEqual(groups.map((g) => [g.key, g.sessions.map((x) => x.id).join()]), [["dir:/p", "a"], ["dir:/q", "c"], ["archive", "b"]])
  assert.equal(groups[2].archive, true)
  assert.deepEqual(movableGroups(groups), ["dir:/p", "dir:/q"])
  assert.deepEqual(patchMeta({}, "k", { archived: true }), { k: { archived: true } })
  assert.deepEqual(patchMeta({ k: { archived: true } }, "k", { archived: false }), {})
})
