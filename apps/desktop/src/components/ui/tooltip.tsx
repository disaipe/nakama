// Подсказки живут в `@nakama/plugin-api/ui`: одна копия Radix и один провайдер на ядро и плагины
// (общая задержка, переход между соседними подсказками без паузы). Здесь путь shadcn для ядра.
export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@nakama/plugin-api/ui"
