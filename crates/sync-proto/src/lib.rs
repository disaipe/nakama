//! Протокол синхронизации nakama: общие для сервера и клиента типы запросов
//! и ответов, проверка путей, хеши содержимого и сквозное шифрование.
//!
//! Устройство протокола описано в `docs/plans/sync.md`. Крейт без tokio и HTTP:
//! его берут и `nakama-server`, и клиент в `apps/desktop/src-tauri`.

pub mod api;
pub mod crypto;
pub mod path;

use sha2::{Digest, Sha256};

/// Версия протокола: префикс адресов (`/v1/...`).
pub const PROTOCOL: &str = "v1";

/// Хеш содержимого: SHA-256 строчными шестнадцатеричными цифрами.
pub fn content_hash(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Хеш содержимого по частям (поток при загрузке).
#[derive(Default)]
pub struct Hasher(Sha256);

impl Hasher {
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    pub fn finish(self) -> String {
        hex(&self.0.finalize())
    }
}

/// Строка: хеш содержимого (64 шестнадцатеричные цифры, строчные).
pub fn is_content_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

/// Случайные байты из генератора системы.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out).expect("системный генератор случайных чисел недоступен");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_known_value() {
        assert_eq!(
            content_hash(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut h = Hasher::default();
        h.update(b"a");
        h.update(b"bc");
        assert_eq!(h.finish(), content_hash(b"abc"));
    }

    #[test]
    fn hash_format() {
        assert!(is_content_hash(&content_hash(b"")));
        assert!(!is_content_hash("ABC"));
        assert!(!is_content_hash(&"A".repeat(64)));
        assert!(!is_content_hash(&"0".repeat(63)));
    }
}
