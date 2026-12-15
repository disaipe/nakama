//! Сквозное шифрование хранилища.
//!
//! Ключ: Argon2id от пароля и соли хранилища; из него HKDF-SHA256 выводит
//! три подключа: содержимое, пути (HMAC даёт ключ записи) и метаданные.
//! Содержимое и метаданные шифруются XChaCha20-Poly1305 со случайным nonce
//! (`nonce || шифротекст`). Метаданные (путь и хеш содержимого) привязаны
//! к ключу записи: сервер не может переставить их или содержимое между записями.

use std::fmt;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::api::Encryption;
use crate::{hex, random_bytes};

const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
/// На сколько байт шифротекст длиннее исходного содержимого.
pub const OVERHEAD: u64 = (NONCE_LEN + TAG_LEN) as u64;

const KDF: &str = "argon2id";
/// Параметры Argon2id по умолчанию: 64 МиБ, 3 прохода, 1 поток (~0,3 с).
pub const DEFAULT_MEMORY_KIB: u32 = 64 * 1024;
pub const DEFAULT_ITERATIONS: u32 = 3;
/// Предел параметров, пришедших с сервера: если больше, не считать (защита от зависания).
const MAX_MEMORY_KIB: u32 = 1024 * 1024;
const MAX_ITERATIONS: u32 = 64;

const CHECK_TEXT: &[u8] = b"nakama-vault-check";
const AAD_CHECK: &[u8] = b"nakama/check/v1";
const AAD_CONTENT: &[u8] = b"nakama/content/v1";
const AAD_META: &[u8] = b"nakama/meta/v1";
const AAD_LIVE: &[u8] = b"nakama/live/v1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CryptoError {
    /// Пароль не подходит к хранилищу.
    WrongPassword,
    /// Параметры шифрования хранилища не поддерживаются.
    BadParams,
    /// Данные повреждены или подменены.
    Corrupted,
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            CryptoError::WrongPassword => "неверный пароль хранилища",
            CryptoError::BadParams => "неподдерживаемые параметры шифрования",
            CryptoError::Corrupted => "данные повреждены или подменены",
        })
    }
}

impl std::error::Error for CryptoError {}

/// Зашифрованные метаданные записи.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Meta {
    /// Путь файла в корне.
    pub path: String,
    /// Хеш (шифротекста) содержимого версии; `None`: удаление.
    pub blob: Option<String>,
}

/// Ключи открытого хранилища.
#[derive(Clone)]
pub struct VaultKey {
    master: [u8; 32],
    content: [u8; 32],
    path: [u8; 32],
    meta: [u8; 32],
    live: [u8; 32],
}

impl fmt::Debug for VaultKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultKey(..)")
    }
}

/// Параметры шифрования для нового хранилища и его ключ (Argon2id по умолчанию).
pub fn new_encryption(passphrase: &str) -> Result<(Encryption, VaultKey), CryptoError> {
    new_encryption_with(passphrase, DEFAULT_MEMORY_KIB, DEFAULT_ITERATIONS)
}

/// То же с заданной стоимостью Argon2id (тесты берут маленькую).
pub fn new_encryption_with(
    passphrase: &str,
    memory_kib: u32,
    iterations: u32,
) -> Result<(Encryption, VaultKey), CryptoError> {
    let salt = random_bytes::<16>();
    let master = derive(passphrase, &salt, memory_kib, iterations, 1)?;
    let key = VaultKey::from_master(master);
    let check = key.seal(&key.content, CHECK_TEXT, AAD_CHECK);
    let enc = Encryption {
        kdf: KDF.into(),
        salt: B64.encode(salt),
        memory_kib,
        iterations,
        parallelism: 1,
        check: B64.encode(check),
    };
    Ok((enc, key))
}

fn derive(
    passphrase: &str,
    salt: &[u8],
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> Result<[u8; 32], CryptoError> {
    if memory_kib > MAX_MEMORY_KIB || iterations > MAX_ITERATIONS || parallelism > 16 {
        return Err(CryptoError::BadParams);
    }
    let params = Params::new(memory_kib, iterations, parallelism, Some(32))
        .map_err(|_| CryptoError::BadParams)?;
    let mut out = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut out)
        .map_err(|_| CryptoError::BadParams)?;
    Ok(out)
}

impl VaultKey {
    /// Открыть хранилище паролем: вывести ключ и сверить контрольную строку.
    pub fn unlock(passphrase: &str, enc: &Encryption) -> Result<Self, CryptoError> {
        if enc.kdf != KDF {
            return Err(CryptoError::BadParams);
        }
        let salt = B64.decode(&enc.salt).map_err(|_| CryptoError::BadParams)?;
        let check = B64.decode(&enc.check).map_err(|_| CryptoError::BadParams)?;
        let master = derive(
            passphrase,
            &salt,
            enc.memory_kib,
            enc.iterations,
            enc.parallelism,
        )?;
        let key = Self::from_master(master);
        match key.open(&key.content, &check, AAD_CHECK) {
            Ok(text) if text == CHECK_TEXT => Ok(key),
            _ => Err(CryptoError::WrongPassword),
        }
    }

    /// Ключ из сохранённых байтов (системное хранилище секретов устройства).
    pub fn from_bytes(master: [u8; 32]) -> Self {
        Self::from_master(master)
    }

    /// Байты ключа для сохранения на устройстве.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.master
    }

    fn from_master(master: [u8; 32]) -> Self {
        let hk = Hkdf::<Sha256>::new(None, &master);
        let sub = |info: &[u8]| {
            let mut out = [0u8; 32];
            hk.expand(info, &mut out)
                .expect("32 байта это допустимая длина HKDF");
            out
        };
        Self {
            master,
            content: sub(b"nakama content"),
            path: sub(b"nakama path"),
            meta: sub(b"nakama meta"),
            live: sub(b"nakama live"),
        }
    }

    /// Ключ записи для пути: одинаковый на всех устройствах с этим паролем.
    pub fn entry_key(&self, path: &str) -> String {
        let mut mac =
            <Hmac<Sha256> as Mac>::new_from_slice(&self.path).expect("HMAC принимает любой ключ");
        mac.update(path.as_bytes());
        hex(&mac.finalize().into_bytes())
    }

    pub fn seal_content(&self, plain: &[u8]) -> Vec<u8> {
        self.seal(&self.content, plain, AAD_CONTENT)
    }

    pub fn open_content(&self, sealed: &[u8]) -> Result<Vec<u8>, CryptoError> {
        self.open(&self.content, sealed, AAD_CONTENT)
    }

    /// Метаданные записи `entry_key(meta.path)`, base64.
    pub fn seal_meta(&self, meta: &Meta) -> String {
        let json = serde_json::to_vec(meta).expect("Meta сериализуется");
        let aad = meta_aad(&self.entry_key(&meta.path));
        B64.encode(self.seal(&self.meta, &json, &aad))
    }

    /// Расшифровать метаданные и проверить, что они от этой записи и этого содержимого.
    pub fn open_meta(
        &self,
        key: &str,
        blob: Option<&str>,
        sealed: &str,
    ) -> Result<Meta, CryptoError> {
        let bytes = B64.decode(sealed).map_err(|_| CryptoError::Corrupted)?;
        let json = self.open(&self.meta, &bytes, &meta_aad(key))?;
        let meta: Meta = serde_json::from_slice(&json).map_err(|_| CryptoError::Corrupted)?;
        if self.entry_key(&meta.path) != key || meta.blob.as_deref() != blob {
            return Err(CryptoError::Corrupted);
        }
        Ok(meta)
    }

    /// Сообщение живого канала хранилища `vault` от устройства `device`, отправленное в
    /// `time` (мс Unix). Хранилище, устройство и время входят в проверку подлинности:
    /// сервер не может переслать сообщение в другое хранилище, приписать его другому
    /// устройству или выдать за более новое.
    pub fn seal_live(&self, vault: &str, device: &str, time: i64, plain: &[u8]) -> Vec<u8> {
        let mut msg = Vec::with_capacity(8 + plain.len());
        msg.extend_from_slice(&time.to_be_bytes());
        msg.extend_from_slice(plain);
        self.seal(&self.live, &msg, &live_aad(vault, device))
    }

    /// Расшифровать сообщение живого канала: `(время отправки, содержимое)`.
    pub fn open_live(
        &self,
        vault: &str,
        device: &str,
        sealed: &[u8],
    ) -> Result<(i64, Vec<u8>), CryptoError> {
        let msg = self.open(&self.live, sealed, &live_aad(vault, device))?;
        if msg.len() < 8 {
            return Err(CryptoError::Corrupted);
        }
        let (time, plain) = msg.split_at(8);
        let time = i64::from_be_bytes(time.try_into().expect("8 байт"));
        Ok((time, plain.to_vec()))
    }

    fn seal(&self, key: &[u8; 32], msg: &[u8], aad: &[u8]) -> Vec<u8> {
        let nonce = random_bytes::<NONCE_LEN>();
        let cipher = XChaCha20Poly1305::new(key.into());
        let ct = cipher
            .encrypt(XNonce::from_slice(&nonce), Payload { msg, aad })
            .expect("шифрование в памяти не падает");
        let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        out
    }

    fn open(&self, key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if sealed.len() < NONCE_LEN + TAG_LEN {
            return Err(CryptoError::Corrupted);
        }
        let (nonce, ct) = sealed.split_at(NONCE_LEN);
        XChaCha20Poly1305::new(key.into())
            .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad })
            .map_err(|_| CryptoError::Corrupted)
    }
}

fn live_aad(vault: &str, device: &str) -> Vec<u8> {
    let mut aad = AAD_LIVE.to_vec();
    for part in [vault, device] {
        aad.push(0);
        aad.extend_from_slice(part.as_bytes());
    }
    aad
}

fn meta_aad(key: &str) -> Vec<u8> {
    let mut aad = AAD_META.to_vec();
    aad.push(0);
    aad.extend_from_slice(key.as_bytes());
    aad
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(pass: &str) -> (Encryption, VaultKey) {
        new_encryption_with(pass, 64, 1).unwrap()
    }

    #[test]
    fn unlock_with_right_password_only() {
        let (enc, key) = vault("пароль");
        let again = VaultKey::unlock("пароль", &enc).unwrap();
        assert_eq!(again.to_bytes(), key.to_bytes());
        assert_eq!(
            VaultKey::unlock("другой", &enc).unwrap_err(),
            CryptoError::WrongPassword
        );
    }

    #[test]
    fn rejects_unsupported_params() {
        let (mut enc, _) = vault("p");
        enc.memory_kib = MAX_MEMORY_KIB + 1;
        assert_eq!(
            VaultKey::unlock("p", &enc).unwrap_err(),
            CryptoError::BadParams
        );
        let (mut enc, _) = vault("p");
        enc.kdf = "scrypt".into();
        assert_eq!(
            VaultKey::unlock("p", &enc).unwrap_err(),
            CryptoError::BadParams
        );
    }

    #[test]
    fn content_round_trip_and_tamper() {
        let (_, key) = vault("p");
        let text = "# Заметка\r\n".as_bytes();
        let sealed = key.seal_content(text);
        assert_eq!(sealed.len() as u64, text.len() as u64 + OVERHEAD);
        assert_eq!(key.open_content(&sealed).unwrap(), text);
        let mut bad = sealed.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert_eq!(key.open_content(&bad).unwrap_err(), CryptoError::Corrupted);
        let (_, other) = vault("p");
        assert_eq!(
            other.open_content(&sealed).unwrap_err(),
            CryptoError::Corrupted
        );
        // Каждый раз новый nonce.
        assert_ne!(key.seal_content(b"x"), key.seal_content(b"x"));
    }

    #[test]
    fn entry_key_is_stable_per_key() {
        let (enc, key) = vault("p");
        let again = VaultKey::unlock("p", &enc).unwrap();
        assert_eq!(key.entry_key("a/b.md"), again.entry_key("a/b.md"));
        assert_ne!(key.entry_key("a/b.md"), key.entry_key("a/c.md"));
        assert!(crate::is_content_hash(&key.entry_key("x")));
        let (_, other) = vault("p");
        assert_ne!(key.entry_key("a/b.md"), other.entry_key("a/b.md"));
    }

    #[test]
    fn meta_bound_to_entry_and_blob() {
        let (_, key) = vault("p");
        let meta = Meta {
            path: "Папка/a.md".into(),
            blob: Some("ab".repeat(32)),
        };
        let sealed = key.seal_meta(&meta);
        let k = key.entry_key(&meta.path);
        assert_eq!(
            key.open_meta(&k, meta.blob.as_deref(), &sealed).unwrap(),
            meta
        );
        // Чужая запись или чужое содержимое: подмена.
        let other = key.entry_key("b.md");
        assert_eq!(
            key.open_meta(&other, meta.blob.as_deref(), &sealed)
                .unwrap_err(),
            CryptoError::Corrupted
        );
        assert_eq!(
            key.open_meta(&k, Some(&"cd".repeat(32)), &sealed)
                .unwrap_err(),
            CryptoError::Corrupted
        );
        assert_eq!(
            key.open_meta(&k, None, &sealed).unwrap_err(),
            CryptoError::Corrupted
        );
    }

    #[test]
    fn live_bound_to_vault_and_device() {
        let (_, key) = vault("p");
        let sealed = key.seal_live("v1", "d1", 1234, "дельта".as_bytes());
        assert_eq!(
            key.open_live("v1", "d1", &sealed).unwrap(),
            (1234, "дельта".as_bytes().to_vec())
        );
        // Другое хранилище, другое устройство, другой ключ, порча: отказ.
        assert!(key.open_live("v2", "d1", &sealed).is_err());
        assert!(key.open_live("v1", "d2", &sealed).is_err());
        let (_, other) = vault("p");
        assert!(other.open_live("v1", "d1", &sealed).is_err());
        let mut bad = sealed.clone();
        bad[30] ^= 1;
        assert!(key.open_live("v1", "d1", &bad).is_err());
        // Ключ живого канала не совпадает с ключом содержимого.
        assert!(key.open_content(&sealed).is_err());
        // Пустое сообщение допустимо.
        let empty = key.seal_live("v1", "d1", -1, b"");
        assert_eq!(key.open_live("v1", "d1", &empty).unwrap(), (-1, vec![]));
    }

    #[test]
    fn key_bytes_round_trip() {
        let (_, key) = vault("p");
        let again = VaultKey::from_bytes(key.to_bytes());
        let sealed = key.seal_content(b"x");
        assert_eq!(again.open_content(&sealed).unwrap(), b"x");
    }
}
