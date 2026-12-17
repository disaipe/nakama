import assert from "node:assert/strict"
import { test } from "node:test"
import { HermesError } from "@nakama/plugin-api"
import { HermesProjects, lookParams, projectNameOf, type ProjectOpsHost } from "../src/hermes/project-ops.ts"
import type { Project } from "../src/hermes/projects-model.ts"

const project: Project = { id: "p_1", name: "demo", primaryPath: "/w/demo", folders: [{ path: "/w/demo", primary: true }], archived: false, color: null, icon: null }

function host(over: Partial<ProjectOpsHost> = {}) {
  const calls: [string, unknown][] = []
  const log: string[] = []
  const h: ProjectOpsHost = {
    request: (async (method: string, params?: object) => {
      calls.push([method, params])
      if (method === "projects.create") return { project: { id: "p_new", name: (params as { name: string }).name, folders: [{ path: "/w/new", is_primary: true }] } }
      return {}
    }) as ProjectOpsHost["request"],
    t: (key, options) => (options ? `${key}:${JSON.stringify(options)}` : key),
    pickFolder: async () => "/w/new/",
    confirm: async () => true,
    error: (title, description) => void log.push(`${title}|${description}`),
    refresh: async () => void log.push("refresh"),
    ...over,
  }
  return { h, calls, log }
}

test("имя нового проекта: последний компонент папки; цвет и значок: пустая строка сбрасывает, нет поля: не трогать", () => {
  assert.equal(projectNameOf("/w/new/"), "new")
  assert.deepEqual(lookParams("p", { color: null }), { id: "p", color: "" })
  assert.deepEqual(lookParams("p", { icon: "rocket" }), { id: "p", icon: "rocket" })
})

test("новый проект из папки: запрос как у Hermes desktop, отмена диалога: ничего", async () => {
  const { h, calls, log } = host()
  const created = await new HermesProjects(h).create()
  assert.equal(created?.id, "p_new")
  assert.deepEqual(calls, [["projects.create", { name: "new", folders: ["/w/new/"], primary_path: "/w/new/" }]])
  assert.deepEqual(log, ["refresh"])
  const none = host({ pickFolder: async () => null })
  assert.equal(await new HermesProjects(none.h).create(), null)
  assert.deepEqual(none.calls, [])
})

test("новый проект для известной папки (настройки проекта с доски задач): без системного диалога", async () => {
  const { h, calls } = host({ pickFolder: async () => assert.fail("диалог не нужен") })
  assert.equal((await new HermesProjects(h).create("/w/repo"))?.id, "p_new")
  assert.deepEqual(calls, [["projects.create", { name: "repo", folders: ["/w/repo"], primary_path: "/w/repo" }]])
})

test("правки проекта: имя (пустое и прежнее не шлёт), папки, архив, удаление после подтверждения", async () => {
  const { h, calls } = host()
  const ops = new HermesProjects(h)
  await ops.rename(project, "  ")
  await ops.rename(project, "demo")
  await ops.rename(project, " Новое ")
  await ops.setLook("p_1", { color: "hsl(0 68% 58%)" })
  await ops.addFolder("p_1")
  await ops.setPrimary("p_1", "/w/new/")
  await ops.removeFolder("p_1", "/w/demo")
  await ops.archive("p_1")
  await ops.remove(project)
  assert.deepEqual(calls, [
    ["projects.update", { id: "p_1", name: "Новое" }],
    ["projects.update", { id: "p_1", color: "hsl(0 68% 58%)" }],
    ["projects.add_folder", { id: "p_1", path: "/w/new/" }],
    ["projects.set_primary", { id: "p_1", path: "/w/new/" }],
    ["projects.remove_folder", { id: "p_1", path: "/w/demo" }],
    ["projects.archive", { id: "p_1" }],
    ["projects.delete", { id: "p_1" }],
  ])
  const no = host({ confirm: async () => false })
  await new HermesProjects(no.h).remove(project)
  assert.deepEqual(no.calls, [])
})

test("ошибка Hermes: сообщение с причиной, список всё равно перечитан; перенос сессии в проект", async () => {
  const failing = host({
    request: (async () => {
      throw new HermesError("invalid", "bad name", { code: 4000, message: "bad name", data: { reason: "duplicate_name" } })
    }) as ProjectOpsHost["request"],
  })
  await new HermesProjects(failing.h).rename(project, "x")
  assert.deepEqual(failing.log, ["errors.project|duplicate_name", "refresh"])
  const { h, log } = host()
  const moved: unknown[] = []
  await new HermesProjects(h).moveSession("s1", "/w/demo", async (...a: unknown[]) => void moved.push(a), () => void log.push("done"))
  assert.deepEqual(moved, [["s1", "workspace", { cwd: "/w/demo" }]])
  assert.deepEqual(log, ["done", "refresh"])
})
