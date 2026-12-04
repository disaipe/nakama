import assert from "node:assert/strict"
import { test } from "node:test"
import { countWork, isUnread, nextMarks, sessionStatus } from "../src/session-status.ts"
import { folderGroups, folderName, groupLanes, projectOf, type TreeGrouping, type TreeProject, loudest, matchesQuery, patchMeta, previewLimit, previewSessions, toggleHidden, TreeSettings, type TreeSession } from "../src/session-tree.ts"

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
  assert.deepEqual(plain.map((g) => g.key), ["project:fo"])
  assert.equal(groupLanes(plain[0]!, plain[0]!.sessions, { ...grouping, byLane: false }), null)
})
