import assert from "node:assert/strict"
import { test } from "node:test"

import { mapSegments, segmentAt, type MapMark } from "../src/diff-map.ts"

const add: MapMark = { lane: "full", kind: "add" }
const del: MapMark = { lane: "full", kind: "del" }
const hunk: MapMark = { lane: "full", kind: "hunk" }

test("соседние строки одного вида — один участок", () => {
  assert.deepEqual(mapSegments([[hunk], [], [del], [del], [add], [], [add]]), [
    { lane: "full", kind: "hunk", start: 0, end: 1 },
    { lane: "full", kind: "del", start: 2, end: 4 },
    { lane: "full", kind: "add", start: 4, end: 5 },
    { lane: "full", kind: "add", start: 6, end: 7 },
  ])
})

test("две колонки: удаления слева и добавления справа идут параллельно", () => {
  const old: MapMark = { lane: "old", kind: "del" }
  const nw: MapMark = { lane: "new", kind: "add" }
  assert.deepEqual(mapSegments([[old, nw], [old, nw], [nw]]), [
    { lane: "old", kind: "del", start: 0, end: 2 },
    { lane: "new", kind: "add", start: 0, end: 3 },
  ])
})

test("участок под строкой: ближайший в пределах допуска, заголовки ханков не считаются", () => {
  const segs = mapSegments([[hunk], [], [], [add], [add], [], [], [], [del]])
  assert.equal(segmentAt(segs, 4)?.start, 3)
  assert.equal(segmentAt(segs, 0), null)
  assert.equal(segmentAt(segs, 1, 2)?.start, 3)
  assert.equal(segmentAt(segs, 7, 1)?.kind, "del")
  assert.equal(segmentAt(segs, 6, 1), null)
})
