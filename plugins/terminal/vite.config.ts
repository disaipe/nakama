// Сборка плагина: `npm run build` — в dist/<id>/, `npm run dev` — пересборка прямо в папку
// плагинов приложения (подхватывается без перезапуска). Подробности — в @nakama/plugin-api/vite.
import { nakamaPlugin } from "@nakama/plugin-api/vite"

export default nakamaPlugin(import.meta.dirname)
