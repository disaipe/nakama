//! Выполняется ли в терминале команда: процесс переднего плана его PTY — не сама оболочка.
//!
//! У каждого терминала есть корневой процесс: оболочка обычного сеанса или процесс панели
//! tmux (`#{pane_pid}`). Ядро раз в секунду читает `/proc/<корень>/stat`: поле `tpgid` —
//! группа процессов переднего плана его терминала. Совпадает с корнем (или терминала нет) —
//! оболочка ждёт ввода; другая группа — выполняется команда, её строка — из
//! `/proc/<группа>/cmdline`. Настройка оболочки не нужна; SSH без tmux — корень сам `ssh`,
//! поэтому «занят» он не бывает (команд удалённой оболочки отсюда не видно).
//!
//! Изменения уходят событием `terminal://activity`; команда, сменившая другую без возврата
//! к приглашению (`make && make test`), продолжает тот же период занятости.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Длина строки команды в событии, символов.
const COMMAND_MAX: usize = 200;

/// Что выполняется.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Running {
    /// Строка команды (последней в периоде занятости).
    pub command: String,
    /// Начало периода занятости, мс Unix.
    pub since: u64,
}

/// Состояние терминала: сеанс вкладки (`id`) и/или сеанс tmux (`tmux`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub plugin: String,
    pub id: Option<String>,
    pub tmux: Option<String>,
    /// Сейчас выполняется; `None` — оболочка ждёт ввода.
    pub running: Option<Running>,
    /// Только что завершилось (в событии перехода «занят → свободен»).
    pub ended: Option<Running>,
}

/// Терминал, который нужно опросить.
#[derive(Debug, Clone)]
pub struct Root {
    pub plugin: String,
    pub id: Option<String>,
    pub tmux: Option<String>,
    pub pid: u32,
}

/// Группа переднего плана, если это не корень: (группа, строка команды). Внешний `None` —
/// процесса уже нет (терминал пропал, а не освободился).
pub fn probe(root: u32) -> Option<Option<(i32, String)>> {
    let stat = std::fs::read_to_string(format!("/proc/{root}/stat")).ok()?;
    let tpgid = parse_tpgid(&stat)?;
    if tpgid <= 0 || tpgid as u32 == root {
        return Some(None);
    }
    let command = command_line(tpgid as u32).unwrap_or_else(|| "?".into());
    Some(Some((tpgid, command)))
}

/// Поле `tpgid` из `/proc/<pid>/stat`: после имени в скобках (в нём могут быть пробелы и `)`) —
/// state ppid pgrp session tty_nr tpgid.
fn parse_tpgid(stat: &str) -> Option<i32> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(5)?.parse().ok()
}

fn command_line(pid: u32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let parts: Vec<String> = raw
        .split(|&b| b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    let first = parts.first()?;
    let name = first.rsplit('/').next().unwrap_or(first);
    let line = std::iter::once(name.to_string())
        .chain(parts[1..].iter().cloned())
        .collect::<Vec<_>>()
        .join(" ");
    Some(line.chars().take(COMMAND_MAX).collect())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Ключ терминала: сеанс tmux живёт дольше вкладки, поэтому ключ — его имя.
fn key(r: &Root) -> (String, String) {
    let k = match (&r.tmux, &r.id) {
        (Some(t), _) => format!("t:{t}"),
        (None, Some(id)) => format!("s:{id}"),
        (None, None) => String::new(),
    };
    (r.plugin.clone(), k)
}

/// Состояние опроса.
#[derive(Default)]
pub struct Tracker {
    busy: HashMap<(String, String), Running>,
    /// Последняя известная пара (id, tmux) терминала — вкладку могли открыть или закрыть.
    names: HashMap<(String, String), (Option<String>, Option<String>)>,
}

impl Tracker {
    /// Учесть опрос; вернуть изменения. Терминал пропал — молча забыть (выход процесса
    /// показывает плашка, а не уведомление).
    pub fn step(&mut self, now: Vec<(Root, Option<(i32, String)>)>, at: u64) -> Vec<Activity> {
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (root, fg) in now {
            let k = key(&root);
            seen.insert(k.clone());
            let names = (root.id.clone(), root.tmux.clone());
            let renamed = self.names.get(&k) != Some(&names);
            self.names.insert(k.clone(), names);
            let prev = self.busy.get(&k).cloned();
            let next = fg.map(|(_, command)| Running {
                command,
                since: prev.as_ref().map_or(at, |p| p.since),
            });
            if next == prev && !renamed {
                continue;
            }
            let ended = match (&prev, &next) {
                (Some(p), None) => Some(p.clone()),
                _ => None,
            };
            match &next {
                Some(n) => self.busy.insert(k.clone(), n.clone()),
                None => self.busy.remove(&k),
            };
            out.push(Activity {
                plugin: root.plugin,
                id: root.id,
                tmux: root.tmux,
                running: next,
                ended,
            });
        }
        self.busy.retain(|k, _| seen.contains(k));
        self.names.retain(|k, _| seen.contains(k));
        out
    }

    /// Текущее состояние терминалов плагина (для перезагрузки плагина).
    pub fn current(&self, plugin: &str) -> Vec<Activity> {
        self.busy
            .iter()
            .filter(|((p, _), _)| p == plugin)
            .map(|(k, r)| {
                let (id, tmux) = self.names.get(k).cloned().unwrap_or_default();
                Activity {
                    plugin: plugin.to_string(),
                    id,
                    tmux,
                    running: Some(r.clone()),
                    ended: None,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tpgid_after_name_with_parens() {
        let stat = "123 (my (odd) name) S 1 123 123 34816 456 4194304 0";
        assert_eq!(parse_tpgid(stat), Some(456));
        assert_eq!(parse_tpgid("1 (init) S 0 1 1 0 -1 0"), Some(-1));
        assert_eq!(parse_tpgid("garbage"), None);
    }

    fn root(id: &str) -> Root {
        Root {
            plugin: "terminal".into(),
            id: Some(id.into()),
            tmux: None,
            pid: 1,
        }
    }

    #[test]
    fn busy_period_and_end() {
        let mut t = Tracker::default();
        // Первый опрос: свободен — событие (терминал появился).
        let ev = t.step(vec![(root("s1"), None)], 0);
        assert_eq!(ev.len(), 1);
        assert!(ev[0].running.is_none() && ev[0].ended.is_none());
        assert!(t.step(vec![(root("s1"), None)], 1).is_empty());
        // Началась команда.
        let ev = t.step(vec![(root("s1"), Some((10, "make".into())))], 1000);
        assert_eq!(ev[0].running.as_ref().unwrap().since, 1000);
        // Сменилась другая (make && make test) — тот же период.
        let ev = t.step(vec![(root("s1"), Some((11, "make test".into())))], 2000);
        let r = ev[0].running.as_ref().unwrap();
        assert_eq!((r.command.as_str(), r.since), ("make test", 1000));
        assert_eq!(t.current("terminal").len(), 1);
        // Закончилась.
        let ev = t.step(vec![(root("s1"), None)], 5000);
        let e = ev[0].ended.as_ref().unwrap();
        assert_eq!((e.command.as_str(), e.since), ("make test", 1000));
        assert!(ev[0].running.is_none());
        assert!(t.current("terminal").is_empty());
    }

    #[test]
    fn vanished_terminal_is_forgotten_silently() {
        let mut t = Tracker::default();
        t.step(vec![(root("s1"), Some((10, "sleep 9".into())))], 0);
        assert!(t.step(vec![], 1).is_empty());
        assert!(t.current("terminal").is_empty());
    }

    #[test]
    fn tmux_keeps_state_when_tab_detaches() {
        let mut t = Tracker::default();
        let mut r = root("s1");
        r.tmux = Some("terminal_a".into());
        t.step(vec![(r.clone(), Some((10, "sleep 9".into())))], 0);
        // Вкладку закрыли, сеанс в фоне: тот же период, событие с id = None.
        let mut bg = r.clone();
        bg.id = None;
        let ev = t.step(vec![(bg.clone(), Some((10, "sleep 9".into())))], 1000);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].id, None);
        assert_eq!(ev[0].running.as_ref().unwrap().since, 0);
        let ev = t.step(vec![(bg, None)], 2000);
        assert_eq!(ev[0].tmux.as_deref(), Some("terminal_a"));
        assert!(ev[0].ended.is_some());
    }

    #[test]
    fn foreground_of_real_pty() {
        use portable_pty::{CommandBuilder, PtySize, native_pty_system};
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/bash");
        cmd.args(["--norc", "--noprofile", "-i"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut w = pair.master.take_writer().unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while reader.read(&mut buf).is_ok_and(|n| n > 0) {}
        });
        let pid = child.process_id().unwrap();
        let wait = |want: bool| {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < end {
                let fg = probe(pid).unwrap();
                if fg.is_some() == want {
                    return fg;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            panic!("foreground != {want}");
        };
        use std::io::{Read, Write};
        wait(false);
        w.write_all(b"sleep 30\r").unwrap();
        let (_, cmd) = wait(true).unwrap();
        assert_eq!(cmd, "sleep 30");
        w.write_all(b"\x03").unwrap();
        wait(false);
        child.kill().unwrap();
    }
}
