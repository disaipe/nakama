//! HTTP API `/v1/...`: авторизация устройств, хранилища, содержимое, журнал, события.
//! Страница управления (`/`, `/admin/...`) находится в `admin.rs`.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{Stream, StreamExt};
use serde::Deserialize;
use sync_proto::api::{
    ChangesPage, CommitRequest, CommitResponse, CreateVault, Device, ErrorBody, ErrorCode,
    FEATURE_LIVE, Health, HistoryEntry, Invite, LIVE_MAX_DATA, LiveSend, LiveSent, RedeemRequest,
    RedeemResponse, RenameDevice, UpdateVault, Vault,
};
use sync_proto::{is_content_hash, path};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;

use crate::blobs::PutError;
use crate::{AppState, auth, db, now_ms};

/// Предел JSON-запроса (пакет `commit`).
const JSON_LIMIT: usize = 8 * 1024 * 1024;
/// Предел изменений в одном `commit`.
const MAX_BATCH: usize = 1000;
const MAX_NAME: usize = 200;
/// Как часто обновлять `last_seen` устройства.
const TOUCH_EVERY_MS: i64 = 60_000;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/redeem", post(redeem))
        .route("/v1/invites", post(create_invite))
        .route("/v1/devices", get(list_devices))
        .route(
            "/v1/devices/{id}",
            axum::routing::patch(rename_device).delete(revoke_device),
        )
        .route("/v1/vaults", get(list_vaults).post(create_vault))
        .route(
            "/v1/vaults/{id}",
            get(get_vault).patch(update_vault).delete(delete_vault),
        )
        .route(
            "/v1/vaults/{id}/blobs/{hash}",
            get(get_blob).head(head_blob).put(put_blob),
        )
        .route("/v1/vaults/{id}/commit", post(commit))
        .route("/v1/vaults/{id}/changes", get(changes))
        .route("/v1/vaults/{id}/history", get(history))
        .route("/v1/vaults/{id}/live", get(live_stream).post(live_send))
        .route("/v1/events", get(events))
        .merge(crate::admin::routes())
        .layer(axum::extract::DefaultBodyLimit::max(JSON_LIMIT))
        .with_state(state)
}

// ---- Ошибки ----

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: ErrorCode,
    message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub(crate) fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, ErrorCode::NotFound, "не найдено")
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, ErrorCode::Invalid, message)
    }

    fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            ErrorCode::Unauthorized,
            "устройство не подключено или отозвано",
        )
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        log::error!("база: {e}");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::Internal,
            "внутренняя ошибка сервера",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorBody {
            code: self.code,
            message: self.message,
        };
        (self.status, Json(body)).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

// ---- Авторизация ----

/// Устройство, сделавшее запрос (по `Authorization: Bearer <токен>`).
pub struct AuthDevice(pub String);

impl FromRequestParts<Arc<AppState>> for AuthDevice {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let token = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .ok_or_else(ApiError::unauthorized)?;
        let device = state
            .db
            .device_by_token(&auth::token_hash(token))?
            .ok_or_else(ApiError::unauthorized)?;
        let now = now_ms();
        if device.last_seen.is_none_or(|t| now - t >= TOUCH_EVERY_MS) {
            state.db.touch_device(&device.id, now)?;
        }
        Ok(AuthDevice(device.id))
    }
}

fn vault_or_404(state: &AppState, id: &str) -> ApiResult<Vault> {
    state.db.vault(id)?.ok_or_else(ApiError::not_found)
}

pub(crate) fn check_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        return Err(ApiError::invalid("неверное имя"));
    }
    Ok(name.to_string())
}

// ---- Обработчики ----

async fn health() -> Json<Health> {
    Json(Health {
        protocol: sync_proto::PROTOCOL.into(),
        version: env!("CARGO_PKG_VERSION").into(),
        features: vec![FEATURE_LIVE.into()],
    })
}

async fn create_invite(
    State(state): State<Arc<AppState>>,
    AuthDevice(device): AuthDevice,
) -> ApiResult<Json<Invite>> {
    Ok(Json(auth::create_invite(
        &state.db,
        Some(&device),
        now_ms(),
    )?))
}

async fn redeem(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RedeemRequest>,
) -> ApiResult<Json<RedeemResponse>> {
    let name = check_name(&req.device_name)?;
    if !state.redeem_limit.allow() {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
            "слишком много попыток, попробуйте позже",
        ));
    }
    match auth::redeem(&state.db, &req.code, &name, now_ms())? {
        Some(r) => Ok(Json(r)),
        None => {
            state.redeem_limit.fail();
            Err(ApiError::new(
                StatusCode::FORBIDDEN,
                ErrorCode::Unauthorized,
                "код приглашения неверен или истёк",
            ))
        }
    }
}

async fn list_devices(
    State(state): State<Arc<AppState>>,
    AuthDevice(device): AuthDevice,
) -> ApiResult<Json<Vec<Device>>> {
    Ok(Json(state.db.list_devices(Some(&device))?))
}

/// Переименовать устройство (любое устройство сервера: как и отключить).
async fn rename_device(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
    Json(req): Json<RenameDevice>,
) -> ApiResult<StatusCode> {
    let name = check_name(&req.name)?;
    if state.db.rename_device(&id, &name)? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

async fn revoke_device(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    if state.db.revoke_device(&id, now_ms())? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

async fn list_vaults(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
) -> ApiResult<Json<Vec<Vault>>> {
    Ok(Json(state.db.list_vaults()?))
}

async fn create_vault(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Json(req): Json<CreateVault>,
) -> ApiResult<(StatusCode, Json<Vault>)> {
    let name = check_name(&req.name)?;
    if let Some(enc) = &req.encryption
        && (enc.kdf != "argon2id" || enc.salt.is_empty() || enc.check.is_empty())
    {
        return Err(ApiError::invalid("неверные параметры шифрования"));
    }
    let settings = req.settings.unwrap_or(state.config.defaults);
    let id = sync_proto::hex(&sync_proto::random_bytes::<16>());
    let vault = state
        .db
        .create_vault(&id, &name, req.encryption.as_ref(), settings, now_ms())?;
    Ok((StatusCode::CREATED, Json(vault)))
}

async fn get_vault(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
) -> ApiResult<Json<Vault>> {
    Ok(Json(vault_or_404(&state, &id)?))
}

async fn update_vault(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
    Json(mut patch): Json<UpdateVault>,
) -> ApiResult<Json<Vault>> {
    if let Some(name) = &patch.name {
        patch.name = Some(check_name(name)?);
    }
    if patch.max_file_size == Some(0) {
        return Err(ApiError::invalid("предел размера должен быть больше нуля"));
    }
    state
        .db
        .update_vault(&id, &patch)?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

async fn delete_vault(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    if !state.db.delete_vault(&id)? {
        return Err(ApiError::not_found());
    }
    state.blobs.remove_vault(&id).await;
    Ok(StatusCode::NO_CONTENT)
}

fn check_hash(hash: &str) -> ApiResult<()> {
    if is_content_hash(hash) {
        Ok(())
    } else {
        Err(ApiError::invalid("неверный хеш содержимого"))
    }
}

async fn head_blob(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path((id, hash)): Path<(String, String)>,
) -> ApiResult<Response> {
    check_hash(&hash)?;
    let size = state
        .db
        .blob_size(&id, &hash)?
        .ok_or_else(ApiError::not_found)?;
    Ok(([(header::CONTENT_LENGTH, size)], ()).into_response())
}

async fn get_blob(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path((id, hash)): Path<(String, String)>,
) -> ApiResult<Response> {
    check_hash(&hash)?;
    let size = state
        .db
        .blob_size(&id, &hash)?
        .ok_or_else(ApiError::not_found)?;
    let file = tokio::fs::File::open(state.blobs.path(&id, &hash))
        .await
        .map_err(|e| {
            log::error!("содержимое {id}/{hash} есть в базе, но не читается: {e}");
            ApiError::not_found()
        })?;
    let body = Body::from_stream(tokio_util::io::ReaderStream::new(file));
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            ),
            (header::CONTENT_LENGTH, HeaderValue::from(size)),
        ],
        body,
    )
        .into_response())
}

async fn put_blob(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path((id, hash)): Path<(String, String)>,
    body: Body,
) -> ApiResult<StatusCode> {
    check_hash(&hash)?;
    let vault = vault_or_404(&state, &id)?;
    if state.db.blob_size(&id, &hash)?.is_some() {
        return Ok(StatusCode::OK);
    }
    let limit = db::blob_limit(&vault);
    let size = match state
        .blobs
        .put(&id, &hash, limit, body.into_data_stream())
        .await
    {
        Ok(size) => size,
        Err(PutError::TooLarge) => {
            return Err(ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                ErrorCode::TooLarge,
                "больше предела хранилища",
            ));
        }
        Err(PutError::HashMismatch) => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                ErrorCode::HashMismatch,
                "хеш содержимого не совпал",
            ));
        }
        Err(PutError::Io(e)) => {
            log::error!("запись содержимого {id}/{hash}: {e}");
            return Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::Internal,
                "не удалось сохранить содержимое",
            ));
        }
    };
    state.db.insert_blob(&id, &hash, size, now_ms())?;
    Ok(StatusCode::CREATED)
}

async fn commit(
    State(state): State<Arc<AppState>>,
    AuthDevice(device): AuthDevice,
    Path(id): Path<String>,
    Json(req): Json<CommitRequest>,
) -> ApiResult<Json<CommitResponse>> {
    if req.changes.len() > MAX_BATCH {
        return Err(ApiError::invalid(format!(
            "не больше {MAX_BATCH} изменений в пакете"
        )));
    }
    let vault = vault_or_404(&state, &id)?;
    let (results, last) = state.db.commit(&vault, &device, &req.changes, now_ms())?;
    if let Some(seq) = last {
        // Нет подписчиков, это не ошибка.
        let _ = state.events.send(sync_proto::api::ChangeEvent {
            vault: id.clone(),
            seq,
        });
    }
    Ok(Json(CommitResponse { results }))
}

#[derive(Deserialize)]
struct ChangesQuery {
    #[serde(default)]
    since: u64,
    #[serde(default = "default_limit")]
    limit: u32,
}

fn default_limit() -> u32 {
    500
}

async fn changes(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
    Query(q): Query<ChangesQuery>,
) -> ApiResult<Json<ChangesPage>> {
    vault_or_404(&state, &id)?;
    Ok(Json(state.db.changes(&id, q.since, q.limit)?))
}

#[derive(Deserialize)]
struct HistoryQuery {
    key: String,
}

async fn history(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
    Path(id): Path<String>,
    Query(q): Query<HistoryQuery>,
) -> ApiResult<Json<Vec<HistoryEntry>>> {
    let vault = vault_or_404(&state, &id)?;
    if vault.encryption.is_none() {
        path::validate(&q.key).map_err(|e| ApiError::invalid(e.to_string()))?;
    } else if !is_content_hash(&q.key) {
        return Err(ApiError::invalid("ключ записи: не HMAC пути"));
    }
    Ok(Json(state.db.history(&id, &q.key)?))
}

/// Поток событий: `ready` сразу после подключения, `change` на каждую запись,
/// `resync`: если клиент отстал и пропустил события (забрать `changes` заново).
async fn events(
    State(state): State<Arc<AppState>>,
    _: AuthDevice,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = BroadcastStream::new(state.events.subscribe());
    let ready = futures_util::stream::once(async { Ok(Event::default().event("ready").data("")) });
    let changes = rx.map(|item| {
        Ok(match item {
            Ok(ev) => Event::default()
                .event("change")
                .json_data(ev)
                .expect("событие сериализуется"),
            Err(BroadcastStreamRecvError::Lagged(_)) => Event::default().event("resync").data(""),
        })
    });
    Sse::new(ready.chain(changes)).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
}

// ---- Живой канал (`live.rs`) ----

/// Пульс потока живого канала: чаще, чем у `/v1/events`, чтобы клиент быстрее
/// замечал обрыв и мог закрыть поток по своей остановке.
const LIVE_KEEPALIVE: Duration = Duration::from_secs(15);

/// Хранилище для живого канала: есть и шифрованное (сервер не должен видеть
/// содержимое сообщений, а без ключа хранилища у клиентов его нечем закрыть).
fn live_vault(state: &AppState, id: &str) -> ApiResult<Vault> {
    let vault = vault_or_404(state, id)?;
    if vault.encryption.is_none() {
        return Err(ApiError::invalid(
            "живой канал есть только у шифрованного хранилища",
        ));
    }
    Ok(vault)
}

async fn live_send(
    State(state): State<Arc<AppState>>,
    AuthDevice(device): AuthDevice,
    Path(id): Path<String>,
    Json(req): Json<LiveSend>,
) -> ApiResult<Json<LiveSent>> {
    live_vault(&state, &id)?;
    if req.data.len() > LIVE_MAX_DATA {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            ErrorCode::TooLarge,
            "сообщение больше предела живого канала",
        ));
    }
    use base64::Engine;
    let ok = base64::engine::general_purpose::STANDARD
        .decode(&req.data)
        .is_ok_and(|b| b.len() as u64 >= sync_proto::crypto::OVERHEAD);
    if !ok {
        return Err(ApiError::invalid("сообщение: не шифротекст в base64"));
    }
    Ok(Json(state.live.send(&id, &device, req.data, now_ms())))
}

/// Поток живого канала хранилища: `ready` с составом слушателей, затем `message`
/// (сообщения других устройств), `presence` (изменился состав), `resync` (поток
/// отстал и пропустил сообщения: состояние взять из файлов хранилища).
async fn live_stream(
    State(state): State<Arc<AppState>>,
    AuthDevice(device): AuthDevice,
    Path(id): Path<String>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    live_vault(&state, &id)?;
    let (rx, presence, guard) = state.live.subscribe(&id, &device).ok_or_else(|| {
        ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
            "слишком много потоков живого канала",
        )
    })?;
    let ready = futures_util::stream::once(async move {
        Ok(Event::default()
            .event("ready")
            .json_data(presence)
            .expect("состав сериализуется"))
    });
    let vault = id;
    let events = BroadcastStream::new(rx).filter_map(move |item| {
        // Страж живёт, пока живёт поток: закрытие потока снимает устройство из слушателей.
        let _keep = &guard;
        let event = match item {
            Ok(bus) => match &*bus {
                crate::live::Bus::Message { vault: v, msg }
                    if *v == vault && msg.device != device =>
                {
                    Some(Event::default().event("message").json_data(msg))
                }
                crate::live::Bus::Presence { vault: v, presence } if *v == vault => {
                    Some(Event::default().event("presence").json_data(presence))
                }
                _ => None,
            },
            Err(BroadcastStreamRecvError::Lagged(_)) => {
                Some(Ok(Event::default().event("resync").data("")))
            }
        };
        let event = event.map(|e| Ok::<_, Infallible>(e.expect("событие сериализуется")));
        async move { event }
    });
    // Первое `presence` после `ready` повторяет его же состав: подписка на рассылку
    // взята до рассылки, клиент просто перезапишет состав тем же значением.
    Ok(Sse::new(ready.chain(events)).keep_alive(KeepAlive::new().interval(LIVE_KEEPALIVE)))
}
