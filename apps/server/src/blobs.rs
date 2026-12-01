//! Содержимое файлов на диске сервера: `<data>/vaults/<хранилище>/blobs/<ab>/<хеш>`.
//!
//! Запись идёт во временный файл (`<data>/tmp`) с подсчётом хеша на лету, проверка
//! хеша и размера, `fsync`, переименование на место. Файл на месте всегда целый.

use std::io;
use std::path::{Path, PathBuf};

use futures_util::{Stream, StreamExt};
use sync_proto::{Hasher, hex, random_bytes};
use tokio::fs;
use tokio::io::AsyncWriteExt;

pub struct Blobs {
    root: PathBuf,
    tmp: PathBuf,
}

pub enum PutError {
    TooLarge,
    HashMismatch,
    Io(io::Error),
}

impl From<io::Error> for PutError {
    fn from(e: io::Error) -> Self {
        PutError::Io(e)
    }
}

impl Blobs {
    pub fn new(data: &Path) -> io::Result<Self> {
        let root = data.join("vaults");
        let tmp = data.join("tmp");
        std::fs::create_dir_all(&root)?;
        std::fs::create_dir_all(&tmp)?;
        // Обрывки загрузок прошлого запуска.
        for e in std::fs::read_dir(&tmp)? {
            let _ = std::fs::remove_file(e?.path());
        }
        Ok(Self { root, tmp })
    }

    pub fn path(&self, vault: &str, hash: &str) -> PathBuf {
        self.root
            .join(vault)
            .join("blobs")
            .join(&hash[..2])
            .join(hash)
    }

    /// Принять поток байтов с ожидаемым хешем; возвращает размер.
    pub async fn put<S, E>(
        &self,
        vault: &str,
        hash: &str,
        limit: u64,
        body: S,
    ) -> Result<u64, PutError>
    where
        S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
        E: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let tmp = self.tmp.join(hex(&random_bytes::<12>()));
        let result = self.receive(&tmp, hash, limit, body).await;
        match result {
            Ok(size) => {
                let dest = self.path(vault, hash);
                if let Some(dir) = dest.parent() {
                    fs::create_dir_all(dir).await?;
                }
                if let Err(e) = fs::rename(&tmp, &dest).await {
                    let _ = fs::remove_file(&tmp).await;
                    return Err(e.into());
                }
                Ok(size)
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp).await;
                Err(e)
            }
        }
    }

    async fn receive<S, E>(
        &self,
        tmp: &Path,
        hash: &str,
        limit: u64,
        mut body: S,
    ) -> Result<u64, PutError>
    where
        S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
        E: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let mut file = fs::File::create(tmp).await?;
        let mut hasher = Hasher::default();
        let mut size = 0u64;
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| PutError::Io(io::Error::other(e)))?;
            size += chunk.len() as u64;
            if size > limit {
                return Err(PutError::TooLarge);
            }
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
        }
        if hasher.finish() != hash {
            return Err(PutError::HashMismatch);
        }
        file.sync_all().await?;
        Ok(size)
    }

    pub async fn remove(&self, vault: &str, hash: &str) {
        let path = self.path(vault, hash);
        if let Err(e) = fs::remove_file(&path).await
            && e.kind() != io::ErrorKind::NotFound
        {
            log::warn!("не удалось удалить {}: {e}", path.display());
        }
    }

    pub async fn remove_vault(&self, vault: &str) {
        let dir = self.root.join(vault);
        if let Err(e) = fs::remove_dir_all(&dir).await
            && e.kind() != io::ErrorKind::NotFound
        {
            log::warn!("не удалось удалить {}: {e}", dir.display());
        }
    }
}
