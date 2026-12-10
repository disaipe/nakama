# Иконка приложения

Исходники иконки для десктопа и Android. Готовые PNG, ICO, ICNS и mipmap руками не править: после изменения исходников выполнить из корня репозитория

```bash
npm run icons
```

Скрипт `scripts/build-icons.js` запускает `tauri icon` с описанием `icon.json` и раскладывает результат:

- `apps/desktop/src-tauri/icons/` и `apps/mobile/src-tauri/icons/`: только файлы, которые там уже есть;
- `apps/mobile/src-tauri/gen/android/app/src/main/res/`: mipmap, адаптивная иконка и цвет её фона.

| Файл | Что это |
|---|---|
| `nakama.svg` | рисунок линиями (`currentColor`, без фона): основа для остальных и для значка внутри интерфейса |
| `app-icon.svg` | иконка десктопа: белый рисунок на тёмной скруглённой плитке `#262626` |
| `android-fg.svg` | передний слой адаптивной иконки Android (фон: `bg_color` в `icon.json`) |
| `android-monochrome.svg` | монохромный слой: тематические значки Android 13+ перекрашивают его в цвета темы |
| `icon.json` | описание для `tauri icon` (`android_fg_scale` уменьшает рисунок в старых, не адаптивных иконках) |

Рисунок в `app-icon.svg` и слоях Android: копия `nakama.svg`, отцентрированная по своим габаритам и уменьшенная (`transform` у группы). Изменился `nakama.svg`: перенести изменения в эти файлы.
