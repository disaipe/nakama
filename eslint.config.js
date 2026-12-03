import js from "@eslint/js"
import { defineConfig, globalIgnores } from "eslint/config"
import reactHooks from "eslint-plugin-react-hooks"
import reactRefresh from "eslint-plugin-react-refresh"
import globals from "globals"
import tseslint from "typescript-eslint"

export default defineConfig([
  globalIgnores(["**/dist", "**/src-tauri", "**/node_modules", "target"]),
  {
    files: ["**/*.{ts,tsx,js}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    // Компоненты shadcn экспортируют рядом с компонентами варианты (buttonVariants) и хуки.
    files: ["apps/desktop/src/components/ui/**", "templates/*/src/components/ui/**", "plugins/*/src/components/ui/**", "packages/*/src/ui/**"],
    rules: { "react-refresh/only-export-components": "off" },
  },
  {
    files: ["**/*.config.{ts,js}", "scripts/**", "apps/desktop/scripts/**"],
    languageOptions: { globals: globals.node },
  },
])
