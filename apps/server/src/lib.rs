//! Сервер синхронизации nakama (`docs/plans/sync.md`).

pub mod admin;
pub mod api;
pub mod auth;
pub mod blobs;
pub mod db;
pub mod live;

use std::io;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sync_proto::api::{ChangeEvent, VaultSettings};
use tokio::sync::broadcast;

use crate::auth::FailureLimit;
use crate::blobs::Blobs;
use crate::db::Db;

/// Очистка истории и содержимого без ссылок.
const GC_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone)]
pub struct Config {
    /// Каталог данных: `nakama-sync.db`, `vaults/`, `tmp/`.
    pub data: PathBuf,
    pub listen: SocketAddr,
    /// Настройки новых хранилищ, если клиент не передал свои.
    pub defaults: VaultSettings,
}

pub struct AppState {
    pub config: Config,
    pub db: Db,
    pub blobs: Blobs,
    pub events: broadcast::Sender<ChangeEvent>,
    /// Живой канал хранилищ (только в памяти).
    pub live: live::Live,
    pub redeem_limit: FailureLimit,
    /// Неверные пароли администратора.
    pub admin_limit: FailureLimit,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

pub fn open_db(config: &Config) -> io::Result<Db> {
    std::fs::create_dir_all(&config.data)?;
    Db::open(&config.data.join("nakama-sync.db")).map_err(io::Error::other)
}

impl AppState {
    pub fn new(config: Config) -> io::Result<Arc<Self>> {
        let db = open_db(&config)?;
        let blobs = Blobs::new(&config.data)?;
        let (events, _) = broadcast::channel(1024);
        Ok(Arc::new(Self {
            config,
            db,
            blobs,
            events,
            live: live::Live::new(),
            redeem_limit: FailureLimit::new(10, Duration::from_secs(10 * 60)),
            admin_limit: FailureLimit::new(10, Duration::from_secs(10 * 60)),
        }))
    }

    /// Проход очистки: версии старше срока истории и содержимое без ссылок.
    pub async fn gc(&self, now: i64) -> rusqlite::Result<usize> {
        let removed = self.db.gc(now)?;
        for (vault, hash) in &removed {
            self.blobs.remove(vault, hash).await;
        }
        Ok(removed.len())
    }
}

/// Запустить сервер до сигнала остановки (SIGINT/SIGTERM).
pub async fn serve(config: Config) -> io::Result<()> {
    let state = AppState::new(config)?;
    let listener = tokio::net::TcpListener::bind(state.config.listen).await?;
    log::info!(
        "nakama-server {} слушает {}, данные в {}",
        env!("CARGO_PKG_VERSION"),
        state.config.listen,
        state.config.data.display()
    );
    run(listener, state, shutdown()).await
}

/// Обслуживать `listener` до `stop` (тесты клиента запускают сервер на свободном порту).
pub async fn run(
    listener: tokio::net::TcpListener,
    state: Arc<AppState>,
    stop: impl std::future::Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let gc_state = state.clone();
    let gc = tokio::spawn(async move {
        let mut tick = tokio::time::interval(GC_EVERY);
        loop {
            tick.tick().await;
            match gc_state.gc(now_ms()).await {
                Ok(0) => {}
                Ok(n) => log::info!("очистка: удалено содержимого: {n}"),
                Err(e) => log::error!("очистка: {e}"),
            }
        }
    });

    let result = axum::serve(listener, api::router(state))
        .with_graceful_shutdown(stop)
        .await;
    gc.abort();
    result
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
    log::info!("остановка");
}
