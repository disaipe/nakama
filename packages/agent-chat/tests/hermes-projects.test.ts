import assert from "node:assert/strict"
import { test } from "node:test"

import { laneFor, projectLanes, splitByLane, moveProject, previewLimit, previewSessions, sessionsShown, shiftProject, toProject } from "../src/hermes/projects-model.ts"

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

const s = (id: string, cwd: string, lastActive: number, pinned = false) => ({ id, cwd, lastActive, pinned })

test("проект из ответа gateway: основная папка, папки, архив", () => {
  assert.equal(nakama.primaryPath, "/dev/tauria")
  assert.deepEqual(nakama.folders.map((f) => f.path), ["/dev/tauria", "/dev/nakama"])
  assert.equal(fo.primaryPath, "/dev/fo")
  assert.ok(old.archived)
  assert.equal(toProject({}), null)
})

test("перестановка: перед/после цели, чужие проекты сохраняются, сдвиг у края без изменений", () => {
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

// Форма настоящего Hermes (`projects.tree`): repos[].groups[]: основной каталог и worktree.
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

test("laneFor: worktree внутри репозитория это своя полоса, подпапка это полоса родителя", () => {
  const lanes = projectLanes(tree).get("p1")!
  assert.equal(laneFor(lanes, "/dev/fo/.worktrees/fx/src")?.label, "fx")
  assert.equal(laneFor(lanes, "/dev/fo/app")?.label, "main")
  assert.equal(laneFor(lanes, "/dev/fox"), null)
})

test("splitByLane: одна полоса, не группировать; пустые полосы остаются; вне полос первыми", () => {
  const lanes = projectLanes(tree).get("p1")!
  assert.equal(splitByLane([{ cwd: "/dev/x" }], projectLanes(tree).get("p2")!), null)
  const s = [{ id: "a", cwd: "/dev/fo/.worktrees/fx" }, { id: "b", cwd: "/elsewhere" }, { id: "c", cwd: "/dev/fo" }]
  const parts = splitByLane(s, lanes)!
  assert.deepEqual(parts.map((p) => [p.lane?.label ?? null, p.sessions.map((x) => x.id)]), [[null, ["b"]], ["main", ["c"]], ["fx", ["a"]]])
  assert.deepEqual(splitByLane([s[0]!], lanes)!.map((p) => [p.lane?.label, p.sessions.length]), [["main", 0], ["fx", 1]])
})

