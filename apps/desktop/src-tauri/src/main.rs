// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Запущен ssh как SSH_ASKPASS: ответить на запрос и выйти, окно не нужно.
    if let Some(code) = nakama_lib::askpass_helper() {
        std::process::exit(code);
    }

    // Композитинг WebKit (ускорение видеокартой): до запуска любых потоков, см. rendering.rs.
    nakama_lib::prepare_rendering();

    nakama_lib::run()
}
