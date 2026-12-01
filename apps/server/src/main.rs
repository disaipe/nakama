//! `nakama-server`: сервер синхронизации библиотек nakama.
//!
//! ```text
//! nakama-server serve            запустить сервер
//! nakama-server invite           код приглашения для подключения устройства
//! nakama-server devices          подключённые устройства
//! nakama-server revoke <id>      отозвать устройство
//! nakama-server reset-admin      сбросить пароль страницы управления (её снова можно настроить)
//! ```
//!
//! Настройки задаются через переменные окружения (или флаги `--data`, `--listen`):
//! `NAKAMA_SYNC_DATA` (каталог данных, по умолчанию `./data`),
//! `NAKAMA_SYNC_LISTEN` (адрес, по умолчанию `127.0.0.1:8470`),
//! `NAKAMA_SYNC_MAX_FILE_SIZE` (байт, по умолчанию 100 МБ) и
//! `NAKAMA_SYNC_HISTORY_DAYS` (по умолчанию 30), для новых хранилищ.

use std::path::PathBuf;
use std::process::ExitCode;

use nakama_server::{Config, auth, now_ms, open_db};
use sync_proto::api::VaultSettings;

const USAGE: &str = "использование: nakama-server <serve|invite|devices|revoke <id>|reset-admin> [--data <каталог>] [--listen <адрес>]";

fn main() -> ExitCode {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> Result<T, String> {
    match std::env::var(name) {
        Ok(v) => v
            .parse()
            .map_err(|_| format!("{name}: неверное значение «{v}»")),
        Err(_) => Ok(default),
    }
}

fn run() -> Result<(), String> {
    let defaults = VaultSettings::default();
    let mut config = Config {
        data: env_or("NAKAMA_SYNC_DATA", PathBuf::from("data"))?,
        listen: env_or("NAKAMA_SYNC_LISTEN", ([127, 0, 0, 1], 8470).into())?,
        defaults: VaultSettings {
            max_file_size: env_or("NAKAMA_SYNC_MAX_FILE_SIZE", defaults.max_file_size)?,
            history_days: env_or("NAKAMA_SYNC_HISTORY_DAYS", defaults.history_days)?,
        },
    };

    let mut args = std::env::args().skip(1);
    let mut command = Vec::new();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data" => config.data = args.next().ok_or(USAGE)?.into(),
            "--listen" => {
                let v = args.next().ok_or(USAGE)?;
                config.listen = v
                    .parse()
                    .map_err(|_| format!("--listen: неверный адрес «{v}»"))?;
            }
            "-h" | "--help" => {
                println!("{USAGE}");
                return Ok(());
            }
            _ => command.push(arg),
        }
    }

    let command: Vec<&str> = command.iter().map(String::as_str).collect();
    match command.as_slice() {
        ["serve"] => tokio::runtime::Runtime::new()
            .map_err(|e| e.to_string())?
            .block_on(nakama_server::serve(config))
            .map_err(|e| format!("сервер: {e}")),
        ["invite"] => {
            let db = open_db(&config).map_err(|e| e.to_string())?;
            let invite = auth::create_invite(&db, None, now_ms()).map_err(|e| e.to_string())?;
            println!("{}", invite.code);
            eprintln!(
                "код действует {} мин, один раз",
                auth::INVITE_TTL_MS / 60_000
            );
            Ok(())
        }
        ["devices"] => {
            let db = open_db(&config).map_err(|e| e.to_string())?;
            for d in db.list_devices(None).map_err(|e| e.to_string())? {
                println!("{}\t{}", d.id, d.name);
            }
            Ok(())
        }
        ["revoke", id] => {
            let db = open_db(&config).map_err(|e| e.to_string())?;
            if db.revoke_device(id, now_ms()).map_err(|e| e.to_string())? {
                println!("устройство {id} отозвано");
                Ok(())
            } else {
                Err(format!("устройство {id} не найдено"))
            }
        }
        ["reset-admin"] => {
            let db = open_db(&config).map_err(|e| e.to_string())?;
            if db.reset_admin().map_err(|e| e.to_string())? {
                println!("пароль страницы управления сброшен: задайте новый, открыв её в браузере");
            } else {
                println!("пароль страницы управления не был задан");
            }
            Ok(())
        }
        _ => Err(USAGE.into()),
    }
}
