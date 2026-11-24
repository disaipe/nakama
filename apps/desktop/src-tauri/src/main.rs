// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Запущен ssh как SSH_ASKPASS: ответить на запрос и выйти, окно не нужно.
    if let Some(code) = nakama_lib::askpass_helper() {
        std::process::exit(code);
    }

    // WebKitGTK рисует текст в прокручиваемых областях (отдельные GPU-слои) без
    // субпиксельного сглаживания — он выглядит полужирным. Без композитинга весь
    // текст рисуется одинаково. Явно заданное значение переменной не перетираем.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
        // SAFETY: вызывается первым делом в main, до запуска любых потоков.
        unsafe { std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1") };
    }

    nakama_lib::run()
}
