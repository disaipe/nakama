import assert from "node:assert/strict"
import { test } from "node:test"

import { groupKey, groupSessions, toggleHidden, laneFor, projectLanes, splitByLane, moveProject, previewLimit, previewSessions, sessionsShown, projectForCwd, sessionProjects, shiftProject, toProject } from "../src/projects-model.ts"

const nakama = toProject({
  id: "p1",
  name: "nakama",
  primary_path: "/dev/tauria",
  folders: [
    { path: "/dev/tauria", is_primary: true },
    { path: "/dev/nakama", is_primary: false },
  ],
})!
const fo = toProject({ id: "p2", name: "my-project", folders: [{ path: "/dev/fo", is_primary: true }] })!
const old = toProject({ id: "p3", name: "old", archived: true, folders: [{ path: "/dev/old" }] })!
const empty = toProject({ id: "p4", name: "aaa-empty", folders: [{ path: "/dev/empty" }] })!

const s = (id: string, cwd: string, lastActive: number, pinned = false) => ({ id, cwd, lastActive, pinned })

test("проект из ответа gateway: основная папка, папки, архив", () => {
  assert.equal(nakama.primaryPath, "/dev/tauria")
  assert.deepEqual(nakama.folders.map((f) => f.path), ["/dev/tauria", "/dev/nakama"])
  assert.equal(fo.primaryPath, "/dev/fo")
  assert.ok(old.archived)
  assert.equal(toProject({}), null)
})

test("проект папки: самая глубокая папка, не префикс имени, архивные не в счёт", () => {
  const deep = toProject({ id: "p5", name: "deep", folders: [{ path: "/dev/nakama/plugins" }] })!
  const list = [nakama, deep, old]
  assert.equal(projectForCwd(list, "/dev/nakama/plugins/hermes")?.id, "p5")
  assert.equal(projectForCwd(list, "/dev/nakama")?.id, "p1")
  assert.equal(projectForCwd(list, "/dev/nakama-2"), null)
  assert.equal(projectForCwd(list, "/dev/old/x"), null)
})

test("дерево: «без проекта» первой, проекты по активности, пустые — в конце", () => {
  const assigned = sessionProjects({
    projects: [
      { id: "__no_project__", isNoProject: true, sessionIds: ["s4"] },
      { id: "p2", sessionIds: ["s3"] },
    ],
  })
  const sessions = [s("s1", "/dev/nakama", 10), s("s2", "/dev/tauria/x", 30, true), s("s3", "/elsewhere", 20), s("s4", "/home", 50), s("s5", "/dev/old", 5)]
  const groups = groupSessions(sessions, [nakama, fo, old, empty], assigned, false)
  assert.deepEqual(
    groups.map((g) => [g.project?.name ?? null, g.sessions.map((x) => x.id)]),
    [
      [null, ["s4", "s5"]],
      ["nakama", ["s2", "s1"]],
      ["my-project", ["s3"]],
      ["aaa-empty", []],
    ],
  )
  // Поиск: пустые группы скрыты.
  const found = groupSessions([s("s1", "/dev/nakama", 10)], [nakama, fo, empty], new Map(), true)
  assert.deepEqual(found.map((g) => g.project?.id ?? null), ["p1"])
})

test("скрытые проекты: не видны вместе с сессиями (и в поиске), сессии не уходят в «Без проекта»", () => {
  const a = toProject({ id: "a", name: "alpha", folders: [{ path: "/a" }] })!
  const b = toProject({ id: "b", name: "beta", folders: [{ path: "/b" }] })!
  const sessions = [s("x", "/a/src", 50), s("y", "/b", 10), s("z", "/home", 5)]
  const ids = (searching: boolean) =>
    groupSessions(sessions, [a, b], new Map([["y", "b"]]), searching, { sort: "activity", order: [], hidden: ["b"] }).map((g) => [g.project?.id ?? null, g.sessions.map((x) => x.id)])
  assert.deepEqual(ids(false), [[null, ["z"]], ["a", ["x"]]])
  assert.deepEqual(ids(true), [[null, ["z"]], ["a", ["x"]]])
  assert.deepEqual(toggleHidden(["b"], "a", true), ["b", "a"])
  assert.deepEqual(toggleHidden(["b", "a"], "a", true), ["b", "a"])
  assert.deepEqual(toggleHidden(["b", "a"], "b", false), ["a"])
})

test("порядок проектов: по имени (с числами, без регистра) и вручную, новые — сверху", () => {
  const a10 = toProject({ id: "a10", name: "app 10", folders: [{ path: "/a10" }] })!
  const a9 = toProject({ id: "a9", name: "App 9", folders: [{ path: "/a9" }] })!
  const b = toProject({ id: "b", name: "beta", folders: [{ path: "/b" }] })!
  const sessions = [s("x", "/b", 50), s("y", "/a10", 10)]
  const names = (sort: "name" | "manual" | "activity", order: string[] = []) =>
    groupSessions(sessions, [a10, a9, b], new Map(), false, { sort, order }).map((g) => g.project?.id ?? null)
  assert.deepEqual(names("activity"), ["b", "a10", "a9"])
  assert.deepEqual(names("name"), ["a9", "a10", "b"])
  // a9 нет в сохранённом порядке — новый проект, сверху; чужой id «zz» не мешает.
  assert.deepEqual(names("manual", ["a10", "zz", "b"]), ["a9", "a10", "b"])
})

test("перестановка: перед/после цели, чужие проекты сохраняются, сдвиг у края — без изменений", () => {
  const shown = ["a", "b", "c"]
  const saved = ["c", "other", "a", "b"]
  assert.deepEqual(moveProject(saved, shown, "c", "a", false), ["c", "a", "b", "other"])
  assert.deepEqual(moveProject(saved, shown, "a", "c", true), ["b", "c", "a", "other"])
  assert.deepEqual(moveProject(saved, shown, "a", "a", true), ["a", "b", "c", "other"])
  assert.deepEqual(shiftProject(saved, shown, "b", -1), ["b", "a", "c", "other"])
  assert.deepEqual(shiftProject(saved, shown, "b", 1), ["a", "c", "b", "other"])
  assert.deepEqual(shiftProject(saved, shown, "a", -1), ["a", "b", "c", "other"])
})

test("свёрнутый проект: 3 последние + закреплённые и живые; одну сессию не прячем", () => {
  const list = [s("p", "/", 0, true), ...[1, 2, 3, 4, 5, 6].map((i) => s(`s${i}`, "/", 10 - i))]
  const live = new Set(["s5"])
  const r = previewSessions(list, (x) => live.has(x.id))
  assert.deepEqual(r.shown.map((x) => x.id), ["p", "s1", "s2", "s3", "s5"])
  assert.equal(r.hidden, 2)
  const four = previewSessions(list.slice(1, 5), () => false)
  assert.deepEqual([four.shown.length, four.hidden], [4, 0])
})

test("какие сессии видны: свой режим, иначе по прежней «Показывать все сессии»", () => {
  assert.equal(sessionsShown("active", true), "active")
  assert.equal(sessionsShown(null, true), "all")
  assert.equal(sessionsShown(null, false), "recent")
  assert.equal(sessionsShown("junk", false), "recent")
})

test("только закреплённые и активные: неважные скрыты все, кнопка «ещё» считает их", () => {
  const s = (id: string, pinned = false) => ({ id, pinned })
  const list = [s("a"), s("b", true), s("c"), s("d"), s("e")]
  const r = previewSessions(list, (x) => x.id === "d", previewLimit("active"))
  assert.deepEqual(r.shown.map((x) => x.id), ["b", "d"])
  assert.equal(r.hidden, 3)
  assert.equal(previewLimit("recent"), 3)
})

test("группы источников: Telegram и cron — из проектов в конец, по активности; выключено — как раньше", () => {
  const src = (id: string, cwd: string, lastActive: number, source: string) => ({ ...s(id, cwd, lastActive), source })
  const sessions = [
    src("h1", "/dev/nakama", 10, "gui"),
    src("h2", "/home", 5, "local"),
    src("c1", "/dev/nakama", 40, "cron"),
    src("c2", "/home", 20, "cron"),
    src("t1", "", 30, "telegram"),
    src("t2", "", 50, "Telegram"),
  ]
  const groups = groupSessions(sessions, [nakama], new Map(), false, { sort: "activity", order: [], splitSources: true })
  assert.deepEqual(
    groups.map((g) => [groupKey(g), g.sessions.map((x) => x.id)]),
    [
      ["__none__", ["h2"]],
      ["p1", ["h1"]],
      ["source:telegram", ["t2", "t1"]],
      ["source:cron", ["c1", "c2"]],
    ],
  )
  const flat = groupSessions(sessions, [nakama], new Map(), false, { sort: "activity", order: [] })
  assert.deepEqual(flat.map((g) => [groupKey(g), g.sessions.length]), [["__none__", 4], ["p1", 2]])
  // Только сессии других источников (myhost без проектов): пустой «без проекта» не показывается.
  const myhost = groupSessions([src("c3", "/home", 1, "cron")], [], new Map(), false, { sort: "activity", order: [], splitSources: true })
  assert.deepEqual(myhost.map(groupKey), ["source:cron"])
})

// Форма настоящего Hermes (`projects.tree`): repos[].groups[] — основной каталог и worktree.
const tree = {
  projects: [
    { id: "__no_project__", isNoProject: true, repos: [{ groups: [{ id: "__no_project__", label: "Home", path: null }] }] },
    {
      id: "p1",
      repos: [
        {
          id: "/dev/fo",
          groups: [
            { id: "/dev/fo::branch::main", label: "main", path: "/dev/fo", isMain: true, isKanban: false },
            { id: "/dev/fo/.worktrees/fx", label: "fx", path: "/dev/fo/.worktrees/fx", isMain: false, isKanban: false },
            { id: "/dev/fo::kanban", label: "kanban", path: "/dev/fo/.worktrees", isMain: false, isKanban: true },
          ],
        },
      ],
    },
    { id: "p2", repos: [{ groups: [{ id: "/dev/x::branch::main", label: "x", path: "/dev/x", isMain: true }] }] },
  ],
}

test("projectLanes: полосы проектов без «без проекта» и без kanban", () => {
  const lanes = projectLanes(tree)
  assert.deepEqual([...lanes.keys()], ["p1", "p2"])
  assert.deepEqual(lanes.get("p1"), [
    { id: "/dev/fo::branch::main", label: "main", path: "/dev/fo", main: true },
    { id: "/dev/fo/.worktrees/fx", label: "fx", path: "/dev/fo/.worktrees/fx", main: false },
  ])
  assert.deepEqual(projectLanes({}), new Map())
})

test("laneFor: worktree внутри репозитория — своя полоса, подпапка — полоса родителя", () => {
  const lanes = projectLanes(tree).get("p1")!
  assert.equal(laneFor(lanes, "/dev/fo/.worktrees/fx/src")?.label, "fx")
  assert.equal(laneFor(lanes, "/dev/fo/app")?.label, "main")
  assert.equal(laneFor(lanes, "/dev/fox"), null)
})

test("splitByLane: одна полоса — не группировать; пустые полосы остаются; вне полос — первыми", () => {
  const lanes = projectLanes(tree).get("p1")!
  assert.equal(splitByLane([{ cwd: "/dev/x" }], projectLanes(tree).get("p2")!), null)
  const s = [{ id: "a", cwd: "/dev/fo/.worktrees/fx" }, { id: "b", cwd: "/elsewhere" }, { id: "c", cwd: "/dev/fo" }]
  const parts = splitByLane(s, lanes)!
  assert.deepEqual(parts.map((p) => [p.lane?.label ?? null, p.sessions.map((x) => x.id)]), [[null, ["b"]], ["main", ["c"]], ["fx", ["a"]]])
  assert.deepEqual(splitByLane([s[0]!], lanes)!.map((p) => [p.lane?.label, p.sessions.length]), [["main", 0], ["fx", 1]])
})

test("projectForCwd: worktree рядом с репозиторием (вне папок проекта) — по полосам", () => {
  const p = toProject({ id: "p1", name: "fo", folders: [{ path: "/dev/fo", is_primary: true }] })!
  const lanes = new Map([["p1", [{ id: "w", label: "fo-fix", path: "/dev/fo-fix", main: false }]]])
  assert.equal(projectForCwd([p], "/dev/fo-fix/src"), null)
  assert.equal(projectForCwd([p], "/dev/fo-fix/src", lanes)?.id, "p1")
})
