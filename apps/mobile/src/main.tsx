import { createRoot } from "react-dom/client"
import { App } from "./app"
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
createRoot(document.getElementById("root")!).render(<App />)
