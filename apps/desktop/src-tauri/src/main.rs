// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `nakama mcp-tasks …`: MCP-сервер очереди задач (stdio), агент запускает его по записи
    // mcpServers сессии задачи. Разбор до Tauri: окно и рендеринг не нужны.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|c| c == "mcp-tasks") {
        std::process::exit(nakama_tasks::cli_main(&args[1..]));
    }

    // Запущен ssh как SSH_ASKPASS: ответить на запрос и выйти, окно не нужно.
    if let Some(code) = nakama_lib::askpass_helper() {
        std::process::exit(code);
    }

    // Композитинг WebKit (ускорение видеокартой): до запуска любых потоков, см. rendering.rs.
    nakama_lib::prepare_rendering();

    nakama_lib::run()
}
