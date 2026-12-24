/**
 * Компоненты для плагинов (`@nakama/plugin-api/ui`): одна реализация на ядро и все плагины,
 * во время работы их отдаёт приложение. Классы Tailwind попадают в CSS плагина через `theme.css`.
 */
export { FindBar } from "./find-bar.tsx"
export { ImageZoom } from "./image-zoom.tsx"
export { PasswordInput } from "./password-input.tsx"
export { ResizeHandle } from "./resize-handle.tsx"
export { Spinner } from "./spinner.tsx"
// Не компоненты, но плагинам нужна та же копия модуля, что у ядра (общая история полей).
// eslint-disable-next-line react-refresh/only-export-components
export { forgetTextUndo, installTextUndo } from "./text-undo.ts"
export { PluginScopeContext } from "./plugin-scope.ts"
export {
  Tip,
  TOOLTIP_DELAY_MS,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./tooltip.tsx"
