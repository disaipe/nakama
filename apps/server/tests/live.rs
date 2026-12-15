//! Живой канал хранилища (`/v1/vaults/{id}/live`): проверки доступа, пересылка
//! шифротекста другим устройствам, состав слушателей, совместимость `health`.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use http_body_util::BodyExt;
use nakama_server::{AppState, Config, api, auth, now_ms};
use serde_json::{Value, json};
use sync_proto::api::{LIVE_MAX_DATA, VaultSettings};
use sync_proto::crypto::new_encryption_with;
use tower::ServiceExt;

struct Server {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
}

impl Server {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(Config {
            data: dir.path().to_path_buf(),
            listen: ([127, 0, 0, 1], 0).into(),
            defaults: VaultSettings::default(),
        })
        .unwrap();
        let app = api::router(state.clone());
        Self {
            _dir: dir,
            state,
            app,
        }
    }

    async fn json(
        &self,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let body = match body {
            Some(v) => {
                req = req.header(header::CONTENT_TYPE, "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let res = self
            .app
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    /// Новое устройство: (токен, id).
    async fn device(&self, name: &str) -> (String, String) {
        let invite = auth::create_invite(&self.state.db, None, now_ms()).unwrap();
        let (s, v) = self
            .json(
                Method::POST,
                "/v1/redeem",
                None,
                Some(json!({"code": invite.code, "deviceName": name})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        (
            v["token"].as_str().unwrap().to_string(),
            v["deviceId"].as_str().unwrap().to_string(),
        )
    }

    async fn vault(&self, token: &str, encrypted: bool) -> String {
        let mut body = json!({"name": "Агенты"});
        if encrypted {
            let (enc, _) = new_encryption_with("пароль", 64, 1).unwrap();
            body["encryption"] = serde_json::to_value(enc).unwrap();
        }
        let (s, v) = self
            .json(Method::POST, "/v1/vaults", Some(token), Some(body))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        v["id"].as_str().unwrap().to_string()
    }

    async fn send(&self, token: &str, vault: &str, data: &str) -> (StatusCode, Value) {
        self.json(
            Method::POST,
            &format!("/v1/vaults/{vault}/live"),
            Some(token),
            Some(json!({ "data": data })),
        )
        .await
    }

    async fn open(&self, token: Option<&str>, vault: &str) -> (StatusCode, Option<Stream>) {
        let mut req = Request::get(format!("/v1/vaults/{vault}/live"));
        if let Some(t) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let res = self
            .app
            .clone()
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status();
        if !status.is_success() {
            return (status, None);
        }
        assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
        (
            status,
            Some(Stream {
                body: res.into_body(),
                buf: String::new(),
            }),
        )
    }
}

/// Поток SSE: события по одному (имя, данные).
struct Stream {
    body: Body,
    buf: String,
}

impl Stream {
    async fn next(&mut self) -> (String, String) {
        loop {
            if let Some(end) = self.buf.find("\n\n") {
                let block: String = self.buf.drain(..end + 2).collect();
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(v) = line.strip_prefix("event:") {
                        name = v.trim().to_string();
                    } else if let Some(v) = line.strip_prefix("data:") {
                        data.push_str(v.trim_start());
                    }
                }
                if !name.is_empty() {
                    return (name, data);
                }
                continue;
            }
            let frame = tokio::time::timeout(Duration::from_secs(5), self.body.frame())
                .await
                .expect("событие за 5 с")
                .unwrap()
                .unwrap();
            if let Ok(data) = frame.into_data() {
                self.buf.push_str(&String::from_utf8_lossy(&data));
            }
        }
    }

    /// Следующее событие `name` (остальные пропускаются), данные как JSON.
    async fn next_of(&mut self, name: &str) -> Value {
        loop {
            let (n, d) = self.next().await;
            if n == name {
                return serde_json::from_str(&d).unwrap();
            }
        }
    }

    /// Нет событий `name` в течение `ms`.
    async fn quiet(&mut self, name: &str, ms: u64) {
        let r = tokio::time::timeout(Duration::from_millis(ms), async {
            loop {
                let (n, d) = self.next().await;
                if n == name {
                    return d;
                }
            }
        })
        .await;
        assert!(r.is_err(), "лишнее событие {name}: {r:?}");
    }
}

fn sealed(n: usize) -> String {
    B64.encode(vec![7u8; n])
}

#[tokio::test]
async fn health_lists_live() {
    let srv = Server::new();
    let (s, v) = srv.json(Method::GET, "/v1/health", None, None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["protocol"], "v1");
    assert_eq!(v["features"], json!(["live"]));
}

#[tokio::test]
async fn live_access_checks() {
    let srv = Server::new();
    let (a, _) = srv.device("ПК").await;
    let plain = srv.vault(&a, false).await;
    let enc = srv.vault(&a, true).await;

    // Без токена, чужой токен.
    let (s, _) = srv.open(None, &enc).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = srv.open(Some("nks_wrong"), &enc).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{enc}/live"),
            None,
            Some(json!({"data": sealed(64)})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // Нет хранилища.
    let (s, _) = srv.open(Some(&a), "nope").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = srv.send(&a, "nope", &sealed(64)).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Хранилище без шифрования: канала нет.
    let (s, v) = srv.open(Some(&a), &plain).await;
    assert_eq!((s, v.is_none()), (StatusCode::BAD_REQUEST, true));
    let (s, v) = srv.send(&a, &plain, &sealed(64)).await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid"))
    );
    // Не base64, короче nonce и метки, больше предела.
    let (s, _) = srv.send(&a, &enc, "не base64").await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = srv.send(&a, &enc, &sealed(10)).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, v) = srv.send(&a, &enc, &sealed(LIVE_MAX_DATA)).await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::PAYLOAD_TOO_LARGE, Some("too_large"))
    );
    // Никто не слушает: принято, слушателей 0.
    let (s, v) = srv.send(&a, &enc, &sealed(64)).await;
    assert_eq!((s, v["listeners"].as_u64()), (StatusCode::OK, Some(0)));
    assert!(v["seq"].as_u64().unwrap() >= 1);
}

#[tokio::test]
async fn live_relays_between_devices() {
    let srv = Server::new();
    let (pc, pc_id) = srv.device("ПК").await;
    let (phone, phone_id) = srv.device("Телефон").await;
    let v = srv.vault(&pc, true).await;
    let other = srv.vault(&pc, true).await;

    // Телефон подключился: ready с ним самим.
    let (_, s) = srv.open(Some(&phone), &v).await;
    let mut ph = s.unwrap();
    assert_eq!(ph.next_of("ready").await["devices"], json!([phone_id]));

    // ПК шлёт: один слушатель, телефон получает шифротекст как есть, с отправителем.
    let data = sealed(100);
    let (s, r) = srv.send(&pc, &v, &data).await;
    assert_eq!((s, r["listeners"].as_u64()), (StatusCode::OK, Some(1)));
    let m = ph.next_of("message").await;
    assert_eq!(m["data"], data);
    assert_eq!(m["device"], pc_id);
    assert_eq!(m["seq"], r["seq"]);
    assert!(m["time"].as_i64().unwrap() > 0);

    // Сообщение другого хранилища телефон не получает.
    let (_, r) = srv.send(&pc, &other, &sealed(50)).await;
    assert_eq!(r["listeners"], 0);

    // ПК тоже открыл поток: телефон видит состав из двух устройств.
    let (_, s) = srv.open(Some(&pc), &v).await;
    let mut p = s.unwrap();
    let mut ids = vec![pc_id.clone(), phone_id.clone()];
    ids.sort();
    assert_eq!(p.next_of("ready").await["devices"], json!(ids));
    assert_eq!(ph.next_of("presence").await["devices"], json!(ids));

    // Телефон шлёт: ПК получает, свои сообщения телефону не приходят.
    let (_, r) = srv.send(&phone, &v, &sealed(60)).await;
    assert_eq!(r["listeners"], 1);
    assert_eq!(p.next_of("message").await["device"], phone_id);
    ph.quiet("message", 300).await;

    // Поток ПК закрыт: телефон видит, что слушает один; его сообщения теперь никто не получит.
    drop(p);
    assert_eq!(ph.next_of("presence").await["devices"], json!([phone_id]));
    let (_, r) = srv.send(&phone, &v, &sealed(60)).await;
    assert_eq!(r["listeners"], 0);
    let (_, r) = srv.send(&pc, &v, &sealed(60)).await;
    assert_eq!(r["listeners"], 1);
    drop(ph);
    assert!(srv.state.live.presence(&v).devices.is_empty());

    // На диск сервера живой канал ничего не пишет: у хранилища нет записей.
    let (_, vault) = srv
        .json(Method::GET, &format!("/v1/vaults/{v}"), Some(&pc), None)
        .await;
    assert_eq!(vault["head"], 0);
}

#[tokio::test]
async fn revoked_device_cannot_use_live() {
    let srv = Server::new();
    let (pc, _) = srv.device("ПК").await;
    let (phone, phone_id) = srv.device("Телефон").await;
    let v = srv.vault(&pc, true).await;
    let (s, _) = srv
        .json(
            Method::DELETE,
            &format!("/v1/devices/{phone_id}"),
            Some(&pc),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = srv.open(Some(&phone), &v).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = srv.send(&phone, &v, &sealed(64)).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}
