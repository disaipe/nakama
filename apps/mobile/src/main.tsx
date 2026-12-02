import { createRoot } from "react-dom/client"
import { libraryRoot } from "./api"
import { createApp } from "./root"
import "./style.css"

// Тема телефона: светлая или тёмная, с переключением на ходу.
const dark = matchMedia("(prefers-color-scheme: dark)")
const applyTheme = () => {
  document.documentElement.classList.toggle("dark", dark.matches)
  document.documentElement.style.colorScheme = dark.matches ? "dark" : "light"
}
dark.addEventListener("change", applyTheme)
applyTheme()

// Без StrictMode: двойной запуск эффектов закрыл бы открытый документ.
// Папка библиотеки нужна до первой отрисовки: библиотека и экраны создаются для неё один раз.
void libraryRoot().then((root) => {
  const App = createApp(root)
  createRoot(document.getElementById("root")!).render(<App />)
})
