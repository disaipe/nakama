//! Уведомления на рабочем столе (org.freedesktop.Notifications через `notify-rust`).
//!
//! `app_notify` показывает уведомление и ждёт, что с ним сделают: щелчок — окно приложения
//! разворачивается и получает фокус, команда возвращает `true` (плагин открывает нужное);
//! закрыли или истекло — `false`.
//!
//! Для e2e: `NAKAMA_NOTIFY_LOG=<файл>` — вместо уведомления строка JSON в файл; ответ —
//! «щелчок», если задано `NAKAMA_NOTIFY_CLICK=1`. Настоящий рабочий стол тесты не трогают.

use std::io::Write;

use tauri::{AppHandle, Manager, Runtime};

fn focus_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
pub async fn app_notify<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    body: String,
    action: String,
) -> Result<bool, String> {
    let clicked = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        if let Some(path) = std::env::var_os("NAKAMA_NOTIFY_LOG") {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|e| e.to_string())?;
            let line = serde_json::json!({ "title": title, "body": body, "action": action });
            writeln!(f, "{line}").map_err(|e| e.to_string())?;
            return Ok(std::env::var("NAKAMA_NOTIFY_CLICK").as_deref() == Ok("1"));
        }
        let handle = notify_rust::Notification::new()
            .appname("nakama")
            .summary(&title)
            .body(&body)
            .action("default", &action)
            .show()
            .map_err(|e| e.to_string())?;
        let mut clicked = false;
        handle.wait_for_action(|a| clicked = a != "__closed");
        Ok(clicked)
    })
    .await
    .map_err(|e| e.to_string())??;
    if clicked {
        focus_window(&app);
    }
    Ok(clicked)
}
