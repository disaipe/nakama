//! Страница управления сервером (`/`): вход по паролю администратора, приглашения,
//! устройства (переименовать, отключить) и сводка хранилищ без путей и содержимого.
//!
//! Пароль задаёт тот, кто первым откроет страницу (`POST /admin/api/setup`, пока пароля нет);
//! сбросить: `nakama-server reset-admin`. Сессия: cookie `HttpOnly; Secure; SameSite=Strict`,
//! на сервере хранится только SHA-256 её токена. Изменяющие запросы дополнительно требуют
//! заголовок `X-Nakama-Admin: 1`: чужой сайт не может его выставить, CORS сервер не разрешает.
//! Страница: статические файлы `admin/`, встроенные в бинарник.

use std::sync::Arc;

use argon2::Argon2;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use axum::Json;
use axum::Router;
use axum::extract::{FromRequestParts, Path, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sync_proto::api::{Device, ErrorCode, Invite};
use sync_proto::random_bytes;

use crate::api::{ApiError, check_name};
use crate::db::VaultStats;
use crate::{AppState, auth, now_ms};

pub const SESSION_COOKIE: &str = "nks_admin";
/// Заголовок изменяющих запросов страницы.
pub const CSRF_HEADER: &str = "x-nakama-admin";
const SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD: usize = 8;
const MAX_PASSWORD: usize = 1024;

const PAGE: &str = include_str!("admin/index.html");
const SCRIPT: &str = include_str!("admin/app.js");
const STYLE: &str = include_str!("admin/app.css");
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; \
img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

type AdminResult<T> = Result<T, ApiError>;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(page))
        .route("/admin/app.js", get(script))
        .route("/admin/app.css", get(style))
        .route("/admin/api/state", get(state))
        .route("/admin/api/setup", post(setup))
        .route("/admin/api/login", post(login))
        .route("/admin/api/logout", post(logout))
        .route("/admin/api/invites", post(invite))
        .route("/admin/api/devices", get(devices))
        .route("/admin/api/devices/{id}", patch(rename).delete(revoke))
        .route("/admin/api/vaults", get(vaults))
}

// ---- Статика ----

fn asset(body: &'static str, kind: &'static str) -> Response {
    let mut res = body.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    res
}

async fn page() -> Response {
    asset(PAGE, "text/html; charset=utf-8")
}

async fn script() -> Response {
    asset(SCRIPT, "text/javascript; charset=utf-8")
}

async fn style() -> Response {
    asset(STYLE, "text/css; charset=utf-8")
}

// ---- Пароль и сессия ----

fn hash_password(password: &str) -> Result<String, ApiError> {
    let salt = SaltString::encode_b64(&random_bytes::<16>()).map_err(internal)?;
    Ok(Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(internal)?
        .to_string())
}

fn verify_password(password: &str, stored: &str) -> bool {
    PasswordHash::new(stored).is_ok_and(|h| {
        Argon2::default()
            .verify_password(password.as_bytes(), &h)
            .is_ok()
    })
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    log::error!("администратор: {e}");
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        ErrorCode::Internal,
        "внутренняя ошибка сервера",
    )
}

fn denied() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        ErrorCode::Unauthorized,
        "нужно войти",
    )
}

/// Argon2 занимает процессор десятки миллисекунд: не в потоке обработчиков.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> AdminResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(internal)
}

fn session_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .find(|(k, _)| *k == SESSION_COOKIE)
        .map(|(_, v)| v.to_string())
}

fn cookie(value: &str, max_age_s: i64) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}={value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age={max_age_s}"
    ))
    .expect("cookie только из ASCII")
}

/// Новая сессия: токен в cookie, на сервере хранится его хэш.
fn start_session(state: &AppState) -> AdminResult<Response> {
    let token = URL_SAFE_NO_PAD.encode(random_bytes::<32>());
    let now = now_ms();
    state
        .db
        .create_admin_session(&auth::token_hash(&token), now, now + SESSION_TTL_MS)?;
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut()
        .insert(header::SET_COOKIE, cookie(&token, SESSION_TTL_MS / 1000));
    Ok(res)
}

/// Вошедший администратор. Для изменяющих запросов нужен ещё и заголовок `X-Nakama-Admin: 1`.
pub struct Admin;

impl FromRequestParts<Arc<AppState>> for Admin {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        if parts.method != Method::GET && !has_csrf_header(&parts.headers) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                ErrorCode::Unauthorized,
                "запрос не со страницы управления",
            ));
        }
        let token = session_token(&parts.headers).ok_or_else(denied)?;
        if state
            .db
            .admin_session_valid(&auth::token_hash(&token), now_ms())?
        {
            Ok(Admin)
        } else {
            Err(denied())
        }
    }
}

fn has_csrf_header(headers: &HeaderMap) -> bool {
    headers.get(CSRF_HEADER).is_some_and(|v| v == "1")
}

fn require_csrf(headers: &HeaderMap) -> AdminResult<()> {
    if has_csrf_header(headers) {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            ErrorCode::Unauthorized,
            "запрос не со страницы управления",
        ))
    }
}

fn no_store(mut res: Response) -> Response {
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

// ---- Обработчики ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdminState {
    /// Пароль ещё не задан: страница предлагает его задать.
    setup: bool,
    authed: bool,
    version: &'static str,
}

async fn state(State(state): State<Arc<AppState>>, headers: HeaderMap) -> AdminResult<Response> {
    let setup = state.db.admin_password()?.is_none();
    let authed = match session_token(&headers) {
        Some(t) => state
            .db
            .admin_session_valid(&auth::token_hash(&t), now_ms())?,
        None => false,
    };
    Ok(no_store(
        Json(AdminState {
            setup,
            authed,
            version: env!("CARGO_PKG_VERSION"),
        })
        .into_response(),
    ))
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
}

async fn setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PasswordBody>,
) -> AdminResult<Response> {
    require_csrf(&headers)?;
    let n = body.password.chars().count();
    if !(MIN_PASSWORD..=MAX_PASSWORD).contains(&n) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            ErrorCode::Invalid,
            format!("пароль должен быть не короче {MIN_PASSWORD} символов"),
        ));
    }
    if state.db.admin_password()?.is_some() {
        return Err(already_set());
    }
    let hash = blocking(move || hash_password(&body.password)).await??;
    if !state.db.set_admin_password_once(&hash, now_ms())? {
        return Err(already_set());
    }
    log::info!("администратор: пароль задан");
    start_session(&state)
}

fn already_set() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, ErrorCode::Invalid, "пароль уже задан")
}

async fn login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PasswordBody>,
) -> AdminResult<Response> {
    require_csrf(&headers)?;
    if !state.admin_limit.allow() {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
            "слишком много попыток, попробуйте позже",
        ));
    }
    let stored = state.db.admin_password()?;
    let ok = match stored {
        Some(stored) if body.password.len() <= MAX_PASSWORD * 4 => {
            blocking(move || verify_password(&body.password, &stored)).await?
        }
        _ => false,
    };
    if !ok {
        state.admin_limit.fail();
        log::warn!("администратор: неверный пароль");
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            ErrorCode::Unauthorized,
            "неверный пароль",
        ));
    }
    start_session(&state)
}

async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> AdminResult<Response> {
    require_csrf(&headers)?;
    if let Some(t) = session_token(&headers) {
        state.db.delete_admin_session(&auth::token_hash(&t))?;
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(header::SET_COOKIE, cookie("", 0));
    Ok(res)
}

async fn invite(State(state): State<Arc<AppState>>, _: Admin) -> AdminResult<Response> {
    let invite: Invite = auth::create_invite(&state.db, None, now_ms())?;
    log::info!("администратор: создан код приглашения");
    Ok(no_store(Json(invite).into_response()))
}

async fn devices(State(state): State<Arc<AppState>>, _: Admin) -> AdminResult<Response> {
    let list: Vec<Device> = state.db.list_devices(None)?;
    Ok(no_store(Json(list).into_response()))
}

#[derive(Deserialize)]
struct RenameBody {
    name: String,
}

async fn rename(
    State(state): State<Arc<AppState>>,
    _: Admin,
    Path(id): Path<String>,
    Json(body): Json<RenameBody>,
) -> AdminResult<StatusCode> {
    let name = check_name(&body.name)?;
    if state.db.rename_device(&id, &name)? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

async fn revoke(
    State(state): State<Arc<AppState>>,
    _: Admin,
    Path(id): Path<String>,
) -> AdminResult<StatusCode> {
    if state.db.revoke_device(&id, now_ms())? {
        log::info!("администратор: устройство {id} отключено");
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

async fn vaults(State(state): State<Arc<AppState>>, _: Admin) -> AdminResult<Response> {
    let list: Vec<VaultStats> = state.db.vault_stats()?;
    Ok(no_store(Json(list).into_response()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_round_trip() {
        let h = hash_password("пароль-123").unwrap();
        assert!(h.starts_with("$argon2id$"));
        assert!(verify_password("пароль-123", &h));
        assert!(!verify_password("пароль-124", &h));
        assert!(!verify_password("пароль-123", "мусор"));
    }

    #[test]
    fn cookie_parsing() {
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            HeaderValue::from_static("a=1; nks_admin=tok; b=2"),
        );
        assert_eq!(session_token(&h).as_deref(), Some("tok"));
        assert_eq!(session_token(&HeaderMap::new()), None);
    }
}
