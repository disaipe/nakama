import type { GraphRow } from "./graph.ts"

/** Ширина дорожки графа, px. */
const LANE = 14

const laneX = (k: number) => k * LANE + LANE / 2 + 2
const laneColor = (c: number) => `var(--palette-${(c % 8) + 1})`
/** Отрезок между дорожками: прямой или плавный изгиб с вертикальными концами. */
const segment = (x1: number, y1: number, x2: number, y2: number) =>
  x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`

/**
 * Граф одной строки истории: линии через строку, к узлу и от узла, сам узел.
 * `lanes` — общая ширина колонки графа; `head` — HEAD открытого рабочего каталога (кольцо).
 */
export function GraphCell({ row, lanes, height, head }: { row: GraphRow; lanes: number; height: number; head: boolean }) {
  const cx = laneX(row.col)
  const mid = height / 2
  return (
    <svg width={lanes * LANE + 4} height={height} className="shrink-0 overflow-hidden" aria-hidden>
      <g fill="none" strokeWidth={2} strokeLinecap="round">
        {row.through.map((s) => (
          <path key={`t${s.x}`} d={segment(laneX(s.x), 0, laneX(s.x), height)} stroke={laneColor(s.color)} />
        ))}
        {row.up.map((s) => (
          <path key={`u${s.x}`} d={segment(laneX(s.x), 0, cx, mid)} stroke={laneColor(s.color)} />
        ))}
        {row.down.map((s) => (
          <path key={`d${s.x}`} d={segment(cx, mid, laneX(s.x), height)} stroke={laneColor(s.color)} />
        ))}
      </g>
      {head ? (
        <circle cx={cx} cy={mid} r={5} fill="var(--background)" stroke={laneColor(row.color)} strokeWidth={2.5} />
      ) : (
        <circle cx={cx} cy={mid} r={4} fill={laneColor(row.color)} stroke="var(--background)" strokeWidth={1.5} />
      )}
    </svg>
  )
}
