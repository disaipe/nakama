//! Живой канал шифрованного хранилища (`/v1/vaults/{id}/live`): короткие сообщения
//! между устройствами без записи на сервер (`docs/plans/agent-companion.md`, этап 4).
//!
//! Сервер только пересылает шифротекст подписчикам хранилища, кроме самого отправителя,
//! и ничего не сохраняет: подписчика нет, значит сообщение пропало (у клиента для этого
//! остаются файлы хранилища). Состав слушателей (`presence`) рассылается при каждом
//! изменении: отправитель узнаёт, есть ли смысл слать.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use sync_proto::api::{LiveMessage, LivePresence, LiveSent};
use tokio::sync::broadcast;

/// Сколько потоков одного хранилища держать одновременно (все устройства вместе).
pub const MAX_STREAMS: usize = 32;
/// Очередь рассылки: отставший подписчик получает `resync`.
const BUS: usize = 512;

/// Событие внутренней рассылки (все хранилища в одном канале, подписчик фильтрует).
#[derive(Debug, Clone)]
pub enum Bus {
    Message {
        vault: String,
        msg: LiveMessage,
    },
    Presence {
        vault: String,
        presence: LivePresence,
    },
}

pub struct Live {
    seq: AtomicU64,
    bus: broadcast::Sender<Arc<Bus>>,
    /// Хранилище → устройство → сколько у него открытых потоков.
    streams: Arc<Mutex<HashMap<String, BTreeMap<String, usize>>>>,
}

/// Открытый поток устройства: при удалении снимает его из слушателей и рассылает состав.
pub struct Subscription {
    vault: String,
    device: String,
    streams: Arc<Mutex<HashMap<String, BTreeMap<String, usize>>>>,
    bus: broadcast::Sender<Arc<Bus>>,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let presence = {
            let mut all = self.streams.lock().unwrap();
            if let Some(devices) = all.get_mut(&self.vault) {
                if let Some(n) = devices.get_mut(&self.device) {
                    *n -= 1;
                    if *n == 0 {
                        devices.remove(&self.device);
                    }
                }
                if devices.is_empty() {
                    all.remove(&self.vault);
                }
            }
            presence_of(&all, &self.vault)
        };
        let _ = self.bus.send(Arc::new(Bus::Presence {
            vault: self.vault.clone(),
            presence,
        }));
    }
}

fn presence_of(all: &HashMap<String, BTreeMap<String, usize>>, vault: &str) -> LivePresence {
    LivePresence {
        devices: all
            .get(vault)
            .map(|d| d.keys().cloned().collect())
            .unwrap_or_default(),
    }
}

impl Default for Live {
    fn default() -> Self {
        Self::new()
    }
}

impl Live {
    pub fn new() -> Self {
        let (bus, _) = broadcast::channel(BUS);
        Self {
            seq: AtomicU64::new(0),
            bus,
            streams: Arc::default(),
        }
    }

    /// Разослать сообщение подписчикам хранилища (кроме потоков самого отправителя).
    pub fn send(&self, vault: &str, device: &str, data: String, time: i64) -> LiveSent {
        let listeners = {
            let all = self.streams.lock().unwrap();
            all.get(vault).map_or(0, |d| {
                d.iter()
                    .filter(|(dev, _)| *dev != device)
                    .map(|(_, n)| *n)
                    .sum::<usize>()
            })
        };
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        if listeners > 0 {
            let _ = self.bus.send(Arc::new(Bus::Message {
                vault: vault.to_string(),
                msg: LiveMessage {
                    seq,
                    device: device.to_string(),
                    time,
                    data,
                },
            }));
        }
        LiveSent {
            seq,
            listeners: listeners as u32,
        }
    }

    /// Подписать устройство на хранилище: приёмник рассылки (взят до рассылки
    /// нового состава, поэтому своё `presence` подписчик тоже получит), состав
    /// слушателей с ним самим и страж. `None`: у хранилища уже `MAX_STREAMS` потоков.
    pub fn subscribe(
        &self,
        vault: &str,
        device: &str,
    ) -> Option<(broadcast::Receiver<Arc<Bus>>, LivePresence, Subscription)> {
        let rx = self.bus.subscribe();
        let presence = {
            let mut all = self.streams.lock().unwrap();
            let devices = all.entry(vault.to_string()).or_default();
            if devices.values().sum::<usize>() >= MAX_STREAMS {
                return None;
            }
            *devices.entry(device.to_string()).or_default() += 1;
            presence_of(&all, vault)
        };
        let _ = self.bus.send(Arc::new(Bus::Presence {
            vault: vault.to_string(),
            presence: presence.clone(),
        }));
        let sub = Subscription {
            vault: vault.to_string(),
            device: device.to_string(),
            streams: self.streams.clone(),
            bus: self.bus.clone(),
        };
        Some((rx, presence, sub))
    }

    /// Устройства с открытым потоком хранилища.
    pub fn presence(&self, vault: &str) -> LivePresence {
        presence_of(&self.streams.lock().unwrap(), vault)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listeners_exclude_sender_and_follow_streams() {
        let live = Live::new();
        assert_eq!(live.send("v", "a", "x".into(), 0).listeners, 0);
        let (_rx1, p, s1) = live.subscribe("v", "a").unwrap();
        assert_eq!(p.devices, vec!["a"]);
        // Свой поток не считается.
        assert_eq!(live.send("v", "a", "x".into(), 0).listeners, 0);
        assert_eq!(live.send("v", "b", "x".into(), 0).listeners, 1);
        let (_rx2, p, s2) = live.subscribe("v", "b").unwrap();
        assert_eq!(p.devices, vec!["a", "b"]);
        assert_eq!(live.send("v", "a", "x".into(), 0).listeners, 1);
        // Другое хранилище не слышит.
        assert_eq!(live.send("w", "a", "x".into(), 0).listeners, 0);
        drop(s2);
        assert_eq!(live.presence("v").devices, vec!["a"]);
        drop(s1);
        assert!(live.presence("v").devices.is_empty());
        assert!(live.streams.lock().unwrap().is_empty());
    }

    #[test]
    fn stream_limit_per_vault() {
        let live = Live::new();
        let subs: Vec<_> = (0..MAX_STREAMS)
            .map(|i| live.subscribe("v", &format!("d{}", i % 3)).unwrap())
            .collect();
        assert!(live.subscribe("v", "d0").is_none());
        assert!(live.subscribe("w", "d0").is_some());
        drop(subs);
        assert!(live.subscribe("v", "d0").is_some());
    }

    #[test]
    fn seq_grows() {
        let live = Live::new();
        let a = live.send("v", "a", "x".into(), 0).seq;
        let b = live.send("v", "a", "x".into(), 0).seq;
        assert!(b > a && a >= 1);
    }
}
