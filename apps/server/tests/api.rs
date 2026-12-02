//! Сценарии HTTP API целиком: приглашение → устройство → хранилище → содержимое →
//! запись → получение → конфликт → история → события → очистка.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use nakama_server::{AppState, Config, api, auth, now_ms};
use serde_json::{Value, json};
use sync_proto::api::VaultSettings;
use sync_proto::content_hash;
use sync_proto::crypto::{Meta, VaultKey, new_encryption_with};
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
            defaults: VaultSettings {
                max_file_size: 1024,
                history_days: 30,
            },
        })
        .unwrap();
        let app = api::router(state.clone());
        Self {
            _dir: dir,
            state,
            app,
        }
    }

    async fn call(
        &self,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Body,
    ) -> (StatusCode, Bytes) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let res = self
            .app
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = res.status();
        (status, res.into_body().collect().await.unwrap().to_bytes())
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
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, value)
    }

    /// Подключить устройство: код от сервера (`nakama-server invite`) → токен.
    async fn device(&self, name: &str) -> String {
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
        v["token"].as_str().unwrap().to_string()
    }

    async fn upload(&self, token: &str, vault: &str, bytes: &[u8]) -> String {
        let hash = content_hash(bytes);
        let (s, b) = self
            .call(
                Method::PUT,
                &format!("/v1/vaults/{vault}/blobs/{hash}"),
                Some(token),
                Body::from(bytes.to_vec()),
            )
            .await;
        assert!(s.is_success(), "{s} {b:?}");
        hash
    }
}

#[tokio::test]
async fn health_and_auth() {
    let srv = Server::new();
    let (s, v) = srv.json(Method::GET, "/v1/health", None, None).await;
    assert_eq!((s, v["protocol"].as_str()), (StatusCode::OK, Some("v1")));

    let (s, v) = srv.json(Method::GET, "/v1/vaults", None, None).await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("unauthorized"))
    );
    let (s, _) = srv
        .json(Method::GET, "/v1/vaults", Some("nks_wrong"), None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // Неверный код даёт 403, после 10 неверных будет 429 даже для верного.
    for _ in 0..10 {
        let (s, _) = srv
            .json(
                Method::POST,
                "/v1/redeem",
                None,
                Some(json!({"code": "AAAA-AAAA", "deviceName": "x"})),
            )
            .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
    }
    let invite = auth::create_invite(&srv.state.db, None, now_ms()).unwrap();
    let (s, v) = srv
        .json(
            Method::POST,
            "/v1/redeem",
            None,
            Some(json!({"code": invite.code, "deviceName": "x"})),
        )
        .await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited"))
    );
}

#[tokio::test]
async fn devices_invite_and_revoke() {
    let srv = Server::new();
    let pc = srv.device("ПК").await;

    // Приглашение от подключённого устройства.
    let (s, inv) = srv.json(Method::POST, "/v1/invites", Some(&pc), None).await;
    assert_eq!(s, StatusCode::OK);
    let (s, phone) = srv
        .json(
            Method::POST,
            "/v1/redeem",
            None,
            Some(json!({"code": inv["code"], "deviceName": "Телефон"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let phone_token = phone["token"].as_str().unwrap();

    let (_, list) = srv.json(Method::GET, "/v1/devices", Some(&pc), None).await;
    let names: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|d| (d["name"].as_str().unwrap(), d["current"].as_bool().unwrap()))
        .collect();
    assert_eq!(names, vec![("ПК", true), ("Телефон", false)]);

    // Переименовать другое устройство; пустое имя и чужой id отклоняются.
    let id = phone["deviceId"].as_str().unwrap();
    let rename = |id: String, name: &'static str| {
        let srv = &srv;
        let pc = pc.clone();
        async move {
            srv.json(
                Method::PATCH,
                &format!("/v1/devices/{id}"),
                Some(&pc),
                Some(json!({ "name": name })),
            )
            .await
            .0
        }
    };
    assert_eq!(rename(id.into(), " Pixel ").await, StatusCode::NO_CONTENT);
    assert_eq!(rename(id.into(), "  ").await, StatusCode::BAD_REQUEST);
    assert_eq!(rename("nope".into(), "x").await, StatusCode::NOT_FOUND);
    let (_, list) = srv
        .json(Method::GET, "/v1/devices", Some(phone_token), None)
        .await;
    let names: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|d| (d["name"].as_str().unwrap(), d["current"].as_bool().unwrap()))
        .collect();
    assert_eq!(names, vec![("ПК", false), ("Pixel", true)]);

    let (s, _) = srv
        .json(
            Method::DELETE,
            &format!("/v1/devices/{id}"),
            Some(&pc),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = srv
        .json(Method::GET, "/v1/vaults", Some(phone_token), None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn sync_between_two_devices() {
    let srv = Server::new();
    let a = srv.device("A").await;
    let b = srv.device("B").await;

    let (s, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&a),
            Some(json!({"name": "Заметки"})),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(
        vault["settings"],
        json!({"maxFileSize": 1024, "historyDays": 30})
    );
    let v = vault["id"].as_str().unwrap();

    // A загружает содержимое и записывает файл.
    let text = "---\r\ntitle: x\r\n---\r\n\u{feff}Привет\r\n".as_bytes();
    let h1 = srv.upload(&a, v, text).await;
    let (s, _) = srv
        .call(
            Method::HEAD,
            &format!("/v1/vaults/{v}/blobs/{h1}"),
            Some(&b),
            Body::empty(),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&a),
            Some(json!({"changes": [{"key": "Папка/a.md", "base": null, "blob": h1, "mtime": 5}]})),
        )
        .await;
    assert_eq!(r["results"], json!([{"status": "applied", "seq": 1}]));

    // B получает изменение и байт в байт то же содержимое.
    let (_, page) = srv
        .json(
            Method::GET,
            &format!("/v1/vaults/{v}/changes?since=0"),
            Some(&b),
            None,
        )
        .await;
    assert_eq!(page["next"], 1);
    assert_eq!(page["more"], false);
    let e = &page["entries"][0];
    assert_eq!(
        (e["key"].as_str(), e["blob"].as_str()),
        (Some("Папка/a.md"), Some(h1.as_str()))
    );
    assert_eq!(e["size"], text.len());
    let (s, got) = srv
        .call(
            Method::GET,
            &format!("/v1/vaults/{v}/blobs/{h1}"),
            Some(&b),
            Body::empty(),
        )
        .await;
    assert_eq!((s, &got[..]), (StatusCode::OK, text));

    // A и B правят одну версию: A первым, у B конфликт.
    let h2 = srv.upload(&a, v, b"A").await;
    let h3 = srv.upload(&b, v, b"B").await;
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&a),
            Some(json!({"changes": [{"key": "Папка/a.md", "base": 1, "blob": h2}]})),
        )
        .await;
    assert_eq!(r["results"][0]["status"], "applied");
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&b),
            Some(json!({"changes": [{"key": "Папка/a.md", "base": 1, "blob": h3}]})),
        )
        .await;
    let res = &r["results"][0];
    assert_eq!(res["status"], "conflict");
    assert_eq!(res["head"]["blob"].as_str(), Some(h2.as_str()));

    // B разрешил конфликт: записывает итог поверх версии сервера.
    let merged = srv.upload(&b, v, b"AB").await;
    let head = res["head"]["seq"].as_u64().unwrap();
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&b),
            Some(json!({"changes": [{"key": "Папка/a.md", "base": head, "blob": merged}]})),
        )
        .await;
    assert_eq!(r["results"][0]["status"], "applied");

    // История: итог, конфликтная версия B, версия A, исходная.
    let (_, hist) = srv
        .json(
            Method::GET,
            &format!("/v1/vaults/{v}/history?key=%D0%9F%D0%B0%D0%BF%D0%BA%D0%B0%2Fa.md"),
            Some(&a),
            None,
        )
        .await;
    let flags: Vec<_> = hist
        .as_array()
        .unwrap()
        .iter()
        .map(|h| {
            (
                h["blob"].as_str().unwrap().to_string(),
                h["conflict"].as_bool().unwrap(),
                h["head"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        flags,
        vec![
            (merged, false, true),
            (h3, true, false),
            (h2, false, false),
            (h1, false, false)
        ]
    );

    // Удаление и надгробие в changes.
    let (_, page) = srv
        .json(
            Method::GET,
            &format!("/v1/vaults/{v}/changes?since=0"),
            Some(&a),
            None,
        )
        .await;
    let seq = page["entries"][0]["seq"].as_u64().unwrap();
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&a),
            Some(json!({"changes": [{"key": "Папка/a.md", "base": seq, "blob": null}]})),
        )
        .await;
    assert_eq!(r["results"][0]["status"], "applied");
    let (_, page) = srv
        .json(
            Method::GET,
            &format!("/v1/vaults/{v}/changes?since={seq}"),
            Some(&b),
            None,
        )
        .await;
    assert_eq!(page["entries"][0]["blob"], Value::Null);
}

#[tokio::test]
async fn blob_checks_and_settings() {
    let srv = Server::new();
    let a = srv.device("A").await;
    let (_, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&a),
            Some(json!({"name": "x", "settings": {"maxFileSize": 4, "historyDays": 7}})),
        )
        .await;
    let v = vault["id"].as_str().unwrap();

    let bad = content_hash(b"other");
    let (s, b) = srv
        .call(
            Method::PUT,
            &format!("/v1/vaults/{v}/blobs/{bad}"),
            Some(&a),
            Body::from("abc"),
        )
        .await;
    let err: Value = serde_json::from_slice(&b).unwrap();
    assert_eq!(
        (s, err["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("hash_mismatch"))
    );

    let big = content_hash(b"12345");
    let (s, b) = srv
        .call(
            Method::PUT,
            &format!("/v1/vaults/{v}/blobs/{big}"),
            Some(&a),
            Body::from("12345"),
        )
        .await;
    let err: Value = serde_json::from_slice(&b).unwrap();
    assert_eq!(
        (s, err["code"].as_str()),
        (StatusCode::PAYLOAD_TOO_LARGE, Some("too_large"))
    );

    // Неудачные загрузки не оставляют файлов.
    let tmp = srv._dir.path().join("tmp");
    assert_eq!(std::fs::read_dir(&tmp).unwrap().count(), 0);

    // Предел меняется настройкой хранилища.
    let (s, vault) = srv
        .json(
            Method::PATCH,
            &format!("/v1/vaults/{v}"),
            Some(&a),
            Some(json!({"maxFileSize": 10, "historyDays": 0})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        vault["settings"],
        json!({"maxFileSize": 10, "historyDays": 0})
    );
    srv.upload(&a, v, b"12345").await;

    let (s, _) = srv
        .call(
            Method::GET,
            &format!("/v1/vaults/{v}/blobs/{bad}"),
            Some(&a),
            Body::empty(),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = srv
        .call(
            Method::GET,
            &format!("/v1/vaults/{v}/blobs/..%2Fx"),
            Some(&a),
            Body::empty(),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Удаление хранилища убирает и его файлы.
    let (s, _) = srv
        .json(Method::DELETE, &format!("/v1/vaults/{v}"), Some(&a), None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(!srv._dir.path().join("vaults").join(v).exists());
    let (s, _) = srv
        .json(Method::GET, &format!("/v1/vaults/{v}"), Some(&a), None)
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn encrypted_vault() {
    let srv = Server::new();
    let a = srv.device("A").await;
    let b = srv.device("B").await;
    let (enc, key) = new_encryption_with("пароль", 64, 1).unwrap();
    let (s, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&a),
            Some(json!({"name": "Секрет", "encryption": enc})),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let v = vault["id"].as_str().unwrap();

    let sealed = key.seal_content("тайна".as_bytes());
    let blob = srv.upload(&a, v, &sealed).await;
    let path = "Личное/дневник.md";
    let k = key.entry_key(path);
    let meta = key.seal_meta(&Meta {
        path: path.into(),
        blob: Some(blob.clone()),
    });

    // Путь вместо HMAC и запись без метаданных не принимаются.
    let (_, r) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{v}/commit"),
            Some(&a),
            Some(json!({"changes": [
                {"key": path, "base": null, "blob": blob, "meta": meta},
                {"key": k, "base": null, "blob": blob},
                {"key": k, "base": null, "blob": blob, "meta": meta},
            ]})),
        )
        .await;
    let st: Vec<_> = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["status"].as_str().unwrap())
        .collect();
    assert_eq!(st, vec!["rejected", "rejected", "applied"]);

    // Второе устройство: пароль → ключ → путь и содержимое.
    let (_, vault) = srv
        .json(Method::GET, &format!("/v1/vaults/{v}"), Some(&b), None)
        .await;
    let enc = serde_json::from_value(vault["encryption"].clone()).unwrap();
    assert!(VaultKey::unlock("не тот", &enc).is_err());
    let key_b = VaultKey::unlock("пароль", &enc).unwrap();
    let (_, page) = srv
        .json(
            Method::GET,
            &format!("/v1/vaults/{v}/changes"),
            Some(&b),
            None,
        )
        .await;
    let e = &page["entries"][0];
    let meta = key_b
        .open_meta(
            e["key"].as_str().unwrap(),
            e["blob"].as_str(),
            e["meta"].as_str().unwrap(),
        )
        .unwrap();
    assert_eq!(meta.path, path);
    let (_, bytes) = srv
        .call(
            Method::GET,
            &format!("/v1/vaults/{v}/blobs/{blob}"),
            Some(&b),
            Body::empty(),
        )
        .await;
    assert_eq!(key_b.open_content(&bytes).unwrap(), "тайна".as_bytes());

    // На диске сервера только шифротекст.
    let on_disk = std::fs::read(srv.state.blobs.path(v, &blob)).unwrap();
    assert!(!String::from_utf8_lossy(&on_disk).contains("тайна"));
}

#[tokio::test]
async fn events_stream() {
    let srv = Server::new();
    let a = srv.device("A").await;
    let (_, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&a),
            Some(json!({"name": "x"})),
        )
        .await;
    let v = vault["id"].as_str().unwrap().to_string();

    let req = Request::get("/v1/events")
        .header(header::AUTHORIZATION, format!("Bearer {a}"))
        .body(Body::empty())
        .unwrap();
    let res = srv.app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();
    let frame = body.frame().await.unwrap().unwrap().into_data().unwrap();
    assert!(String::from_utf8_lossy(&frame).contains("event: ready"));

    let blob = srv.upload(&a, &v, b"x").await;
    srv.json(
        Method::POST,
        &format!("/v1/vaults/{v}/commit"),
        Some(&a),
        Some(json!({"changes": [{"key": "a.md", "base": null, "blob": blob}]})),
    )
    .await;
    let frame = body.frame().await.unwrap().unwrap().into_data().unwrap();
    let text = String::from_utf8_lossy(&frame).to_string();
    assert!(text.contains("event: change"), "{text}");
    assert!(
        text.contains(&format!(r#"{{"vault":"{v}","seq":1}}"#)),
        "{text}"
    );
}

#[tokio::test]
async fn gc_removes_old_versions_and_files() {
    let srv = Server::new();
    let a = srv.device("A").await;
    let (_, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&a),
            Some(json!({"name": "x", "settings": {"maxFileSize": 100, "historyDays": 0}})),
        )
        .await;
    let v = vault["id"].as_str().unwrap();
    let h1 = srv.upload(&a, v, b"1").await;
    let h2 = srv.upload(&a, v, b"2").await;
    srv.json(
        Method::POST,
        &format!("/v1/vaults/{v}/commit"),
        Some(&a),
        Some(json!({"changes": [{"key": "a.md", "base": null, "blob": h1}]})),
    )
    .await;
    srv.json(
        Method::POST,
        &format!("/v1/vaults/{v}/commit"),
        Some(&a),
        Some(json!({"changes": [{"key": "a.md", "base": 1, "blob": h2}]})),
    )
    .await;
    // Через два часа: прежняя версия и её содержимое удалены, текущая на месте.
    let removed = srv.state.gc(now_ms() + 2 * 60 * 60 * 1000).await.unwrap();
    assert_eq!(removed, 1);
    assert!(!srv.state.blobs.path(v, &h1).exists());
    assert!(srv.state.blobs.path(v, &h2).exists());
}

// ---- Страница управления ----

/// Запрос страницы: cookie сессии и заголовок `X-Nakama-Admin`.
async fn admin(
    srv: &Server,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    csrf: bool,
    body: Option<Value>,
) -> (StatusCode, Value, Option<String>) {
    let mut req = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        req = req.header(header::COOKIE, format!("nks_admin={c}"));
    }
    if csrf {
        req = req.header("x-nakama-admin", "1");
    }
    let body = match body {
        Some(v) => {
            req = req.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let res = srv
        .app
        .clone()
        .oneshot(req.body(body).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let set_cookie = res
        .headers()
        .get(header::SET_COOKIE)
        .map(|v| v.to_str().unwrap().to_string());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value, set_cookie)
}

/// Значение сессии из `Set-Cookie` и проверка флагов.
fn session_from(set_cookie: Option<String>) -> String {
    let c = set_cookie.expect("Set-Cookie");
    for flag in ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"] {
        assert!(c.contains(flag), "{c}");
    }
    c.split(';')
        .next()
        .unwrap()
        .strip_prefix("nks_admin=")
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn admin_page_and_static() {
    let srv = Server::new();
    let req = Request::builder().uri("/").body(Body::empty()).unwrap();
    let res = srv.app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let csp = res.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(csp.contains("script-src 'self'") && csp.contains("frame-ancestors 'none'"));
    let html = res.into_body().collect().await.unwrap().to_bytes();
    assert!(
        std::str::from_utf8(&html)
            .unwrap()
            .contains("/admin/app.js")
    );
    for (uri, kind) in [
        ("/admin/app.js", "text/javascript"),
        ("/admin/app.css", "text/css"),
    ] {
        let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
        let res = srv.app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{uri}");
        assert!(
            res.headers()[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with(kind)
        );
    }
}

#[tokio::test]
async fn admin_setup_login_and_devices() {
    let srv = Server::new();
    let (s, v, _) = admin(&srv, Method::GET, "/admin/api/state", None, false, None).await;
    assert_eq!(
        (s, v["setup"].as_bool(), v["authed"].as_bool()),
        (StatusCode::OK, Some(true), Some(false))
    );

    // Без X-Nakama-Admin, с коротким паролем: отказ; затем пароль задаётся один раз.
    let pw = json!({"password": "пароль-админа"});
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/setup",
        None,
        false,
        Some(pw.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/setup",
        None,
        true,
        Some(json!({"password": "short"})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _, c) = admin(
        &srv,
        Method::POST,
        "/admin/api/setup",
        None,
        true,
        Some(pw.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let session = session_from(c);
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/setup",
        None,
        true,
        Some(json!({"password": "другой-пароль"})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (_, v, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/state",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(
        (v["setup"].as_bool(), v["authed"].as_bool()),
        (Some(false), Some(true))
    );

    // Без сессии и без заголовка: отказ.
    let (s, _, _) = admin(&srv, Method::GET, "/admin/api/devices", None, false, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/devices",
        Some("чужой"),
        false,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/invites",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Код со страницы подключает устройство.
    let (s, invite, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/invites",
        Some(&session),
        true,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = srv
        .json(
            Method::POST,
            "/v1/redeem",
            None,
            Some(json!({"code": invite["code"], "deviceName": "Телефон"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let token = v["token"].as_str().unwrap().to_string();
    let id = v["deviceId"].as_str().unwrap().to_string();

    let (_, list, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/devices",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["name"], "Телефон");

    // Переименовать: пустое имя даёт ошибка, неизвестное устройство даёт 404.
    let uri = format!("/admin/api/devices/{id}");
    let (s, _, _) = admin(
        &srv,
        Method::PATCH,
        &uri,
        Some(&session),
        true,
        Some(json!({"name": "  "})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _, _) = admin(
        &srv,
        Method::PATCH,
        "/admin/api/devices/nope",
        Some(&session),
        true,
        Some(json!({"name": "x"})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _, _) = admin(
        &srv,
        Method::PATCH,
        &uri,
        Some(&session),
        true,
        Some(json!({"name": "Pixel"})),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, list, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/devices",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(list[0]["name"], "Pixel");

    // Сводка хранилищ: файлы, размер, место с историей.
    let (_, vault) = srv
        .json(
            Method::POST,
            "/v1/vaults",
            Some(&token),
            Some(json!({"name": "Заметки"})),
        )
        .await;
    let vid = vault["id"].as_str().unwrap();
    let h1 = srv.upload(&token, vid, b"one").await;
    let (s, _) = srv
        .json(
            Method::POST,
            &format!("/v1/vaults/{vid}/commit"),
            Some(&token),
            Some(json!({"changes": [{"key": "a.md", "base": null, "blob": h1, "mtime": 0}]})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let h2 = srv.upload(&token, vid, b"second").await;
    srv.json(
        Method::POST,
        &format!("/v1/vaults/{vid}/commit"),
        Some(&token),
        Some(json!({"changes": [{"key": "a.md", "base": 1, "blob": h2, "mtime": 0}]})),
    )
    .await;
    let (s, vaults, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/vaults",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let v = &vaults[0];
    assert_eq!(
        (v["name"].as_str(), v["files"].as_u64(), v["size"].as_u64()),
        (Some("Заметки"), Some(1), Some(6))
    );
    assert_eq!(
        (
            v["stored"].as_u64(),
            v["versions"].as_u64(),
            v["encrypted"].as_bool()
        ),
        (Some(9), Some(2), Some(false))
    );
    assert!(v["lastChange"].as_i64().is_some());

    // Отключить: токен устройства перестаёт действовать.
    let (s, _, _) = admin(&srv, Method::DELETE, &uri, Some(&session), true, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = srv
        .json(Method::GET, "/v1/vaults", Some(&token), None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (_, list, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/devices",
        Some(&session),
        false,
        None,
    )
    .await;
    assert!(list.as_array().unwrap().is_empty());

    // Выход гасит сессию; вход по паролю.
    let (s, _, c) = admin(
        &srv,
        Method::POST,
        "/admin/api/logout",
        Some(&session),
        true,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(c.unwrap().contains("Max-Age=0"));
    let (s, _, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/devices",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/login",
        None,
        true,
        Some(json!({"password": "не тот"})),
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _, c) = admin(
        &srv,
        Method::POST,
        "/admin/api/login",
        None,
        true,
        Some(pw.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let session = session_from(c);

    // Сброс пароля (nakama-server reset-admin) гасит все сессии и снова открывает настройку.
    assert!(srv.state.db.reset_admin().unwrap());
    let (_, v, _) = admin(
        &srv,
        Method::GET,
        "/admin/api/state",
        Some(&session),
        false,
        None,
    )
    .await;
    assert_eq!(
        (v["setup"].as_bool(), v["authed"].as_bool()),
        (Some(true), Some(false))
    );
}

#[tokio::test]
async fn admin_login_rate_limit() {
    let srv = Server::new();
    let pw = json!({"password": "пароль-админа"});
    let (s, _, _) = admin(
        &srv,
        Method::POST,
        "/admin/api/setup",
        None,
        true,
        Some(pw.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    for _ in 0..10 {
        let (s, _, _) = admin(
            &srv,
            Method::POST,
            "/admin/api/login",
            None,
            true,
            Some(json!({"password": "неверный"})),
        )
        .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }
    let (s, v, _) = admin(&srv, Method::POST, "/admin/api/login", None, true, Some(pw)).await;
    assert_eq!(
        (s, v["code"].as_str()),
        (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited"))
    );
}
