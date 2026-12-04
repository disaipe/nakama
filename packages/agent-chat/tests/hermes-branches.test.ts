import assert from "node:assert/strict"
import { test } from "node:test"

import { branchParents, branchStems, nestBranches } from "../src/hermes/branches.ts"

const s = (id: string, lastActive: number, pinned = false) => ({ id, lastActive, pinned })
const ids = (list: { id: string }[]) => list.map((x) => x.id)

test("branchParents: только _branched_from, не сжатие и не /new", () => {
  const tree = {
    projects: [
      {
        isNoProject: true,
        previewSessions: [
          { id: "root" },
          // Ветка в форме живой строки `_project_tree_row`.
          { id: "fork", parent_session_id: "root", _branched_from: "root", _reset_from: null },
          // Продолжение после сжатия: parent_session_id есть, метки ветки нет.
          { id: "tip", parent_session_id: "old", _branched_from: null, _lineage_root_id: "old", _lineage_ids: ["old", "tip"] },
          // /new: новая беседа с сохранённой связью.
          { id: "reset", parent_session_id: "root", _branched_from: "root", _reset_from: "root" },
        ],
      },
      { id: "p1", previewSessions: [{ id: "fork2", _branched_from: "old" }] },
    ],
  }
  const parents = branchParents(tree)
  assert.deepEqual([...parents], [
    ["fork", "root"],
    // Родитель сжат после ветвления: ветка вкладывается под нынешнюю строку его разговора.
    ["fork2", "tip"],
  ])
})

test("branchParents: пустое и чужое дерево", () => {
  assert.equal(branchParents(null).size, 0)
  assert.equal(branchParents({ projects: [{ previewSessions: "x" }] }).size, 0)
})

test("nestBranches: ветки под родителем, свежие выше, группа поднимается по ветке", () => {
  const parents = new Map([
    ["b1", "a"],
    ["b2", "a"],
    ["b1x", "b1"],
  ])
  const list = [s("c", 50), s("b2", 40), s("d", 30), s("b1x", 25), s("b1", 20), s("a", 10)]
  assert.deepEqual(ids(nestBranches(list, parents)), ["c", "a", "b2", "b1", "b1x", "d"])
})

test("nestBranches: закреплённые сверху, родителя нет в списке: ветка корнем", () => {
  const parents = new Map([
    ["b", "a"],
    ["orphan", "gone"],
  ])
  const list = [s("p", 1, true), s("b", 90), s("orphan", 80), s("a", 5)]
  assert.deepEqual(ids(nestBranches(list, parents)), ["p", "a", "b", "orphan"])
})

test("nestBranches: цикл родителей ничего не теряет", () => {
  const parents = new Map([
    ["a", "b"],
    ["b", "a"],
  ])
  const out = nestBranches([s("a", 2), s("b", 1), s("c", 3)], parents)
  assert.deepEqual(ids(out).sort(), ["a", "b", "c"])
})

test("branchStems: ├ у средней, └ у последней, уровень ветки ветки; без родителя выше нет", () => {
  const parents = new Map([
    ["b1", "a"],
    ["b2", "a"],
    ["b1x", "b1"],
    ["z", "hidden"],
  ])
  const stems = branchStems([s("a", 0), s("b1", 0), s("b1x", 0), s("b2", 0), s("z", 0)], parents)
  assert.deepEqual([...stems], [
    ["a", null],
    ["b1", { last: false, depth: 1 }],
    ["b1x", { last: true, depth: 2 }],
    ["b2", { last: true, depth: 1 }],
    ["z", null],
  ])
})
