//! Токены устройств и коды приглашений.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sync_proto::api::{Invite, RedeemResponse};
use sync_proto::{content_hash, hex, random_bytes};

use crate::db::{Db, Result};

/// Срок кода приглашения.
pub const INVITE_TTL_MS: i64 = 15 * 60 * 1000;
/// Алфавит кода: без похожих символов (0/O, 1/I).
const CODE_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LEN: usize = 8;

/// На сервере хранится только SHA-256 токена.
pub fn token_hash(token: &str) -> String {
    content_hash(token.as_bytes())
}

/// Код без разделителей и в верхнем регистре: «abcd-efgh» = «ABCDEFGH».
pub fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(|c| !matches!(c, '-' | ' '))
        .flat_map(char::to_uppercase)
        .collect()
}

fn new_code() -> String {
    // 32 символа алфавита, это ровно 5 бит: остаток от деления не искажает распределение.
    random_bytes::<CODE_LEN>()
        .iter()
        .map(|b| CODE_ALPHABET[(b & 31) as usize] as char)
        .collect()
}

/// Новое приглашение; код показывается как `ABCD-EFGH`.
pub fn create_invite(db: &Db, created_by: Option<&str>, now: i64) -> Result<Invite> {
    let code = new_code();
    let expires = now + INVITE_TTL_MS;
    db.create_invite(&token_hash(&code), created_by, now, expires)?;
    Ok(Invite {
        code: format!("{}-{}", &code[..4], &code[4..]),
        expires,
    })
}

/// Обменять код на токен нового устройства.
pub fn redeem(db: &Db, code: &str, name: &str, now: i64) -> Result<Option<RedeemResponse>> {
    let code = normalize_code(code);
    let device_id = hex(&random_bytes::<16>());
    let token = format!("nks_{}", URL_SAFE_NO_PAD.encode(random_bytes::<32>()));
    let ok = db.redeem_invite(
        &token_hash(&code),
        &device_id,
        name,
        &token_hash(&token),
        now,
    )?;
    Ok(ok.then_some(RedeemResponse { device_id, token }))
}

/// Ограничение неверных кодов: не больше `max` за `window` на весь сервер.
pub struct FailureLimit {
    max: usize,
    window: Duration,
    failures: Mutex<VecDeque<Instant>>,
}

impl FailureLimit {
    pub fn new(max: usize, window: Duration) -> Self {
        Self {
            max,
            window,
            failures: Mutex::new(VecDeque::new()),
        }
    }

    pub fn allow(&self) -> bool {
        let mut f = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        while f
            .front()
            .is_some_and(|t| now.duration_since(*t) > self.window)
        {
            f.pop_front();
        }
        f.len() < self.max
    }

    pub fn fail(&self) {
        self.failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_format() {
        let code = new_code();
        assert_eq!(code.len(), CODE_LEN);
        assert!(code.bytes().all(|b| CODE_ALPHABET.contains(&b)));
        assert_eq!(normalize_code("abcd-efgh"), "ABCDEFGH");
        assert_eq!(normalize_code(" AB CD "), "ABCD");
    }

    #[test]
    fn invite_round_trip() {
        let db = Db::memory().unwrap();
        let invite = create_invite(&db, None, 0).unwrap();
        let lower = invite.code.to_lowercase();
        let r = redeem(&db, &lower, "ПК", 1).unwrap().unwrap();
        assert!(r.token.starts_with("nks_"));
        assert_eq!(
            db.device_by_token(&token_hash(&r.token))
                .unwrap()
                .unwrap()
                .id,
            r.device_id
        );
        assert!(redeem(&db, &invite.code, "ПК", 2).unwrap().is_none());
    }

    #[test]
    fn failure_limit() {
        let l = FailureLimit::new(2, Duration::from_secs(60));
        assert!(l.allow());
        l.fail();
        l.fail();
        assert!(!l.allow());
    }
}
