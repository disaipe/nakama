/**
 * Вид проекта, как в Hermes desktop (`project-appearance.tsx`): цвет из 12 оттенков и значок.
 * Хранит Hermes (`projects.update` `color`/`icon`, `""` — сбросить) — один вид во всех клиентах.
 * Значки Hermes — имена codicon; здесь у каждого свой значок lucide.
 */
import type { IconComponent } from "@nakama/plugin-api"
import {
  BookIcon,
  BookMarkedIcon,
  BugIcon,
  CloudIcon,
  DatabaseIcon,
  FlameIcon,
  FlaskConicalIcon,
  GaugeIcon,
  GiftIcon,
  GlobeIcon,
  HeartIcon,
  HouseIcon,
  KeyRoundIcon,
  LibraryIcon,
  LightbulbIcon,
  MonitorIcon,
  PackageIcon,
  RadioTowerIcon,
  RocketIcon,
  ShieldIcon,
  SmartphoneIcon,
  StarIcon,
  TargetIcon,
  TelescopeIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react"

/**
 * Оттенки Hermes desktop (`PROFILE_SWATCHES`): шаг 30°, насыщенность 68%, светлота 58%.
 * Это данные, а не тема: цвет проекта хранит Hermes (`projects.update`) и показывает Hermes desktop.
 */
// theme-colors: data
export const PROJECT_COLORS = Array.from({ length: 12 }, (_, i) => `hsl(${i * 30} 68% 58%)`)

/** Значки Hermes desktop (`PROJECT_ICONS`) по порядку. */
export const PROJECT_ICONS: [string, IconComponent][] = [
  ["folder-library", LibraryIcon],
  ["repo", BookMarkedIcon],
  ["rocket", RocketIcon],
  ["beaker", FlaskConicalIcon],
  ["flame", FlameIcon],
  ["star-full", StarIcon],
  ["heart", HeartIcon],
  ["zap", ZapIcon],
  ["target", TargetIcon],
  ["lightbulb", LightbulbIcon],
  ["tools", WrenchIcon],
  ["device-desktop", MonitorIcon],
  ["device-mobile", SmartphoneIcon],
  ["terminal", TerminalIcon],
  ["dashboard", GaugeIcon],
  ["globe", GlobeIcon],
  ["broadcast", RadioTowerIcon],
  ["cloud", CloudIcon],
  ["database", DatabaseIcon],
  ["package", PackageIcon],
  ["book", BookIcon],
  ["organization", UsersIcon],
  ["bug", BugIcon],
  ["shield", ShieldIcon],
  ["key", KeyRoundIcon],
  ["gift", GiftIcon],
  ["telescope", TelescopeIcon],
  ["home", HouseIcon],
]

const ICONS = new Map(PROJECT_ICONS)

/** Значок проекта по имени Hermes; неизвестное — `null` (тогда папка). */
export const projectIcon = (name: string | null): IconComponent | null => (name && ICONS.get(name)) || null

const swatches = new Map<string, IconComponent>()

/** Кружок цвета для пункта меню (значок пункта). */
export function colorSwatch(color: string): IconComponent {
  let s = swatches.get(color)
  if (!s) {
    s = ({ className }) => (
      <svg viewBox="0 0 16 16" className={className} aria-hidden>
        <circle cx="8" cy="8" r="6" fill={color} />
      </svg>
    )
    swatches.set(color, s)
  }
  return s
}
