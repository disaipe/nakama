//! `nakama-host`: хост агентов nakama без окна (docs/plans/agent-host.md, docs/agent-host.md).
//! Ядро Rust из общих крейтов (синхронизация и связь с телефоном, агенты ACP, Hermes) и логика
//! плагина agents в Node.js через мост stdio; настройка командной строкой.

mod bridge;
mod cli;
mod core;
mod ops;
mod preview;
mod service;
mod settings;
mod socket;

use std::path::PathBuf;

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    // MCP-сервер очереди задач (stdio): до разбора общих флагов, stdout занят протоколом.
    if raw.first().is_some_and(|c| c == "mcp-tasks") {
        std::process::exit(nakama_tasks::cli_main(&raw[1..]));
    }
    let args = match cli::Args::parse(raw) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("nakama-host: {e}");
            std::process::exit(2);
        }
    };
    if args.has("-h") || args.has("--help") || args.pos.first().is_some_and(|c| c == "help") {
        print!("{}", cli::HELP);
        return;
    }
    if args.has("-V") || args.has("--version") {
        println!("nakama-host {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    // Служба пишет в журнал (journald: stderr); командная строка только предупреждения.
    let service = args.pos.first().is_some_and(|c| c == "run");
    let level = if service { "info" } else { "warn" };
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or(level))
        .format_timestamp(None)
        .init();
    let data = match args.value("--data").map(PathBuf::from) {
        Some(p) if p.is_absolute() => p,
        Some(p) => std::env::current_dir()
            .map(|d| d.join(p))
            .unwrap_or_default(),
        None => match core::default_data_dir() {
            Some(p) => p,
            None => {
                eprintln!("nakama-host: нет папки данных: задайте --data <папка>");
                std::process::exit(2);
            }
        },
    };
    if let Err(e) = cli::run(args, data) {
        eprintln!("nakama-host: {e}");
        std::process::exit(1);
    }
}
