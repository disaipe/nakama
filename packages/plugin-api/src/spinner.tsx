import type { SVGProps } from "react"

/** Лепестков в индикаторе: шаг анимации `steps(8)` (настройка «Анимации») поворачивает ровно на один. */
const PETALS = 8

/**
 * Индикатор загрузки: кольцо лепестков с убывающей яркостью (как в iOS и GTK). Вращается
 * утилитой `animate-spin`, поэтому подчиняется настройке «Анимации»: при 8 шагах в секунду
 * «голова» перескакивает на соседний лепесток и движение выглядит ровным, неподвижный
 * индикатор («Экономные») всё равно читается как загрузка. Размер и цвет как у значков
 * lucide: `className="size-4 text-muted-foreground"`.
 */
export function Spinner({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      // Как значки lucide: без подписи скрыт от чтения с экрана.
      aria-hidden={props["aria-label"] ? undefined : true}
      {...props}
      className={className ? `animate-spin ${className}` : "animate-spin"}
    >
      {Array.from({ length: PETALS }, (_, i) => (
        <line
          key={i}
          x1="12"
          y1="2.5"
          x2="12"
          y2="6.5"
          opacity={(0.15 + (0.85 * (i + 1)) / PETALS).toFixed(2)}
          transform={`rotate(${(360 / PETALS) * i} 12 12)`}
        />
      ))}
    </svg>
  )
}
