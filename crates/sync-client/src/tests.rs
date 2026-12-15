//! Синхронизация двух «устройств» (своя папка и своё состояние у каждого) через
//! настоящий `nakama-server` на свободном порту.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use nakama_server::{AppState, Config, auth};
use sync_proto::api::VaultSettings;

use super::engine::{Choice, Skipped};
use super::secrets::Memory;
use super::{BindRequest, BindTarget, ErrorCode, Manager, State};

struct Server {
    url: String,
    state: Arc<AppState>,
    _dir: tempfile::TempDir,
    _rt: tokio::runtime::Runtime,
    _stop: tokio::sync::oneshot::Sender<()>,
}

fn server(max_file_size: u64) -> Server {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::new(Config {
        data: dir.path().to_path_buf(),
        listen: ([127, 0, 0, 1], 0).into(),
        defaults: VaultSettings {
            max_file_size,
            history_days: 30,
        },
    })
    .unwrap();
    let listener = rt
        .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    rt.spawn(nakama_server::run(listener, state.clone(), async {
        let _ = rx.await;
    }));
    Server {
        url: format!("http://127.0.0.1:{port}"),
        state,
        _dir: dir,
        _rt: rt,
        _stop: tx,
    }
}

impl Server {
    fn code(&self) -> String {
        auth::create_invite(&self.state.db, None, super::now_ms())
            .unwrap()
            .code
    }
}

struct Device {
    root: PathBuf,
    m: Arc<Manager>,
    account: String,
    binding: String,
    _dir: tempfile::TempDir,
}

impl Device {
    fn new(
        srv: &Server,
        name: &str,
        target: BindTarget,
        pass: Option<&str>,
        threads: bool,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Заметки");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let m = Manager::with_threads(
            &dir.path().join("sync"),
            Box::new(Memory::default()),
            Box::new(|p: &Path| fs::remove_file(p)),
            Box::new(|_| {}),
            threads,
        )
        .unwrap();
        let account = m.connect(&srv.url, &srv.code(), name).unwrap().id;
        let status = m
            .bind(BindRequest {
                plugin: "markdown-library".into(),
                root: root.display().to_string(),
                account: account.clone(),
                target,
                passphrase: pass.map(Into::into),
            })
            .unwrap();
        Self {
            root,
            m,
            account,
            binding: status.binding,
            _dir: dir,
        }
    }

    fn vault(&self) -> String {
        self.m.store.binding(&self.binding).unwrap().unwrap().vault
    }

    fn sync(&self) -> super::engine::Report {
        self.m.sync_now(&self.binding).unwrap()
    }

    fn write(&self, rel: &str, bytes: &[u8]) {
        let p = self.root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, bytes).unwrap();
    }

    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        fs::read(self.root.join(rel)).ok()
    }

    fn files(&self) -> Vec<String> {
        let rules = super::scan::Rules::load(&self.root);
        super::scan::scan(&self.root, &rules)
            .unwrap()
            .into_keys()
            .collect()
    }
}

fn new_vault(encrypted: bool) -> BindTarget {
    BindTarget::New {
        name: "Заметки".into(),
        encrypted,
    }
}

/// Пара устройств с общим хранилищем.
fn pair(srv: &Server, encrypted: bool) -> (Device, Device) {
    let pass = encrypted.then_some("пароль");
    let a = Device::new(srv, "A", new_vault(encrypted), pass, false);
    let b = Device::new(srv, "B", BindTarget::Existing(a.vault()), pass, false);
    (a, b)
}

const NOTE: &[u8] = "\u{feff}---\r\ntitle: Привет\r\n---\r\n\r\nТекст\r\n".as_bytes();
const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0, 1, 2, 3, 255];

fn basic_flow(encrypted: bool) {
    let srv = server(1000);
    let (a, b) = pair(&srv, encrypted);
    a.write("a.md", NOTE);
    a.write("Папка/вложение.png", PNG);
    a.write(".obsidian/w.json", b"{}");
    a.write("черновики/x.md", b"x");
    a.write(
        ".nakamaignore",
        b"\xd1\x87\xd0\xb5\xd1\x80\xd0\xbd\xd0\xbe\xd0\xb2\xd0\xb8\xd0\xba\xd0\xb8/\n",
    );
    let r = a.sync();
    assert_eq!(r.uploaded, 2, "{r:?}");

    let r = b.sync();
    assert_eq!(r.downloaded, 2, "{r:?}");
    assert_eq!(
        b.read("a.md").unwrap(),
        NOTE,
        "байт в байт: BOM, CRLF, frontmatter"
    );
    assert_eq!(b.read("Папка/вложение.png").unwrap(), PNG);
    assert!(b.read(".obsidian/w.json").is_none());
    assert!(b.read("черновики/x.md").is_none());

    // Повторная синхронизация без изменений ничего не делает.
    assert_eq!(b.sync(), Default::default());
    assert_eq!(a.sync(), Default::default());

    // B правит, переименовывает и удаляет; A получает всё, переименование без скачивания.
    b.write("a.md", "правка B".as_bytes());
    fs::create_dir_all(b.root.join("Новая")).unwrap();
    fs::rename(
        b.root.join("Папка/вложение.png"),
        b.root.join("Новая/вложение.png"),
    )
    .unwrap();
    fs::remove_dir(b.root.join("Папка")).unwrap();
    let r = b.sync();
    assert_eq!((r.uploaded, r.deleted_remote), (2, 1), "{r:?}");
    let r = a.sync();
    assert_eq!((r.downloaded, r.renamed), (1, 1), "{r:?}");
    assert_eq!(a.read("a.md").unwrap(), "правка B".as_bytes());
    assert_eq!(a.read("Новая/вложение.png").unwrap(), PNG);
    assert!(
        !a.root.join("Папка").exists(),
        "пустая папка после переименования убрана"
    );

    fs::remove_file(a.root.join("a.md")).unwrap();
    assert_eq!(a.sync().deleted_remote, 1);
    assert_eq!(b.sync().deleted_local, 1);
    assert_eq!(b.files(), vec!["Новая/вложение.png"]);
}

#[test]
fn plain_vault_two_devices() {
    basic_flow(false);
}

#[test]
fn encrypted_vault_two_devices() {
    basic_flow(true);
}

#[test]
fn encrypted_server_sees_no_paths_or_text() {
    let srv = server(1000);
    let (a, _b) = pair(&srv, true);
    a.write("Личное/дневник.md", "тайна".as_bytes());
    a.sync();
    let vault = a.vault();
    let page = srv.state.db.changes(&vault, 0, 10).unwrap();
    let e = &page.entries[0];
    assert!(sync_proto::is_content_hash(&e.key), "ключ: HMAC, не путь");
    let blob = fs::read(srv.state.blobs.path(&vault, e.blob.as_ref().unwrap())).unwrap();
    assert!(!String::from_utf8_lossy(&blob).contains("тайна"));

    // Неверный пароль на новом устройстве не подключает хранилище.
    let dir = tempfile::tempdir().unwrap();
    let m = Manager::with_threads(
        dir.path(),
        Box::new(Memory::default()),
        Box::new(|p: &Path| fs::remove_file(p)),
        Box::new(|_| {}),
        false,
    )
    .unwrap();
    let account = m.connect(&srv.url, &srv.code(), "C").unwrap().id;
    let err = m
        .bind(BindRequest {
            plugin: "markdown-library".into(),
            root: dir.path().display().to_string(),
            account,
            target: BindTarget::Existing(vault),
            passphrase: Some("не тот".into()),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::WrongPassword);
}

#[test]
fn conflict_keeps_local_file_and_resolves() {
    let srv = server(1000);
    let (a, b) = pair(&srv, false);
    a.write("a.md", b"base\n");
    a.sync();
    b.sync();

    a.write("a.md", b"A\n");
    b.write("a.md", b"B\n");
    a.sync();
    let r = b.sync();
    assert_eq!(r.conflicts, 1, "{r:?}");
    assert_eq!(b.read("a.md").unwrap(), b"B\n", "файл на диске не тронут");
    assert_eq!(b.files(), vec!["a.md"], "рядом нет лишних файлов");
    let c = b.m.conflicts(&b.binding).unwrap();
    assert_eq!(c.len(), 1);
    let theirs =
        b.m.with_engine(&b.binding, |e| e.conflict_content("a.md"))
            .unwrap();
    assert_eq!(theirs, b"A\n");
    assert_eq!(b.m.statuses("markdown-library").unwrap()[0].conflicts, 1);

    // Пока конфликт не решён, B не отправляет файл.
    assert_eq!(b.sync().uploaded, 0);

    // B сливает вручную и оставляет своё, оно уходит поверх версии A.
    b.write("a.md", b"A\nB\n");
    b.m.resolve(&b.binding, "a.md", Choice::Local).unwrap();
    assert_eq!(b.sync().uploaded, 1);
    a.sync();
    assert_eq!(a.read("a.md").unwrap(), b"A\nB\n");

    // Второй конфликт: B принимает версию сервера.
    a.write("a.md", b"A2\n");
    b.write("a.md", b"B2\n");
    a.sync();
    assert_eq!(b.sync().conflicts, 1);
    b.m.resolve(&b.binding, "a.md", Choice::Remote).unwrap();
    assert_eq!(b.read("a.md").unwrap(), b"A2\n");
    assert_eq!(b.sync(), Default::default());
    assert!(b.m.conflicts(&b.binding).unwrap().is_empty());

    // История: все версии, конфликтные помечены.
    let hist = b.m.with_engine(&b.binding, |e| e.history("a.md")).unwrap();
    assert!(hist.len() >= 5, "{hist:?}");
    assert!(hist.iter().any(|h| h.conflict));
    let first = hist.last().unwrap().entry.blob.clone().unwrap();
    let old =
        b.m.with_engine(&b.binding, |e| e.version_content(&first, 1000))
            .unwrap();
    assert_eq!(old, b"base\n");
}

#[test]
fn same_edit_on_both_devices_is_not_a_conflict() {
    let srv = server(1000);
    let (a, b) = pair(&srv, true);
    a.write("a.md", b"x");
    b.write("a.md", b"x");
    a.sync();
    let r = b.sync();
    assert_eq!(r.conflicts, 0, "{r:?}");
    assert!(b.m.conflicts(&b.binding).unwrap().is_empty());
}

#[test]
fn edit_wins_over_delete() {
    let srv = server(1000);
    let (a, b) = pair(&srv, false);
    a.write("a.md", b"base");
    a.sync();
    b.sync();

    // A удаляет, B правит, у обоих остаётся правка.
    fs::remove_file(a.root.join("a.md")).unwrap();
    b.write("a.md", b"edit");
    a.sync();
    b.sync();
    a.sync();
    assert_eq!(a.read("a.md").unwrap(), b"edit");
    assert_eq!(b.read("a.md").unwrap(), b"edit");

    // Наоборот: B правит первым, A удаляет поверх старой версии: файл возвращается.
    b.write("a.md", b"edit2");
    b.sync();
    fs::remove_file(a.root.join("a.md")).unwrap();
    a.sync();
    assert_eq!(a.read("a.md").unwrap(), b"edit2");
}

#[test]
fn too_large_files_are_skipped_and_limit_is_configurable() {
    let srv = server(10);
    let (a, b) = pair(&srv, false);
    a.write("big.png", &[7u8; 50]);
    a.write("a.md", b"small");
    let r = a.sync();
    assert_eq!(r.uploaded, 1);
    assert!(
        matches!(&r.skipped[..], [Skipped::TooLarge { path, size: 50, limit: 10 }] if path == "big.png")
    );
    let status = &a.m.statuses("markdown-library").unwrap()[0];
    assert_eq!(status.skipped.len(), 1);

    a.m.update_vault(
        &a.binding,
        &sync_proto::api::UpdateVault {
            max_file_size: Some(100),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(a.sync().uploaded, 1);
    b.sync();
    assert_eq!(b.read("big.png").unwrap(), vec![7u8; 50]);
}

#[test]
fn refuses_to_wipe_server_when_folder_is_empty() {
    let srv = server(1000);
    let (a, b) = pair(&srv, false);
    for i in 0..25 {
        a.write(&format!("{i}.md"), b"x");
    }
    a.sync();
    for i in 0..25 {
        fs::remove_file(a.root.join(format!("{i}.md"))).unwrap();
    }
    let err = a.m.sync_now(&a.binding).unwrap_err();
    assert_eq!(err.code, ErrorCode::Refused);
    assert_eq!(
        a.m.statuses("markdown-library").unwrap()[0].state,
        State::Error
    );
    b.sync();
    assert_eq!(b.files().len(), 25, "на сервере ничего не удалено");

    // Пропала сама папка: тоже отказ.
    fs::remove_dir_all(&b.root).unwrap();
    assert_eq!(
        b.m.sync_now(&b.binding).unwrap_err().code,
        ErrorCode::Refused
    );
}

#[test]
fn unbind_keeps_files_and_disconnect_revokes_nothing_on_disk() {
    let srv = server(1000);
    let (a, _b) = pair(&srv, false);
    a.write("a.md", b"x");
    a.sync();
    a.m.unbind(&a.binding).unwrap();
    assert_eq!(a.read("a.md").unwrap(), b"x");
    assert!(a.m.statuses("markdown-library").unwrap().is_empty());
    a.m.disconnect(&a.account).unwrap();
    assert!(a.m.accounts().unwrap().is_empty());
}

/// Переименование устройств: на сервере, своё имя и в подключении.
#[test]
fn rename_device_updates_server_and_own_account() {
    let srv = server(1000);
    let (a, b) = pair(&srv, false);
    let own = a.m.accounts().unwrap()[0].device_id.clone();
    let other = b.m.accounts().unwrap()[0].device_id.clone();
    a.m.rename_device(&a.account, &own, " Телефон ").unwrap();
    a.m.rename_device(&a.account, &other, "ПК").unwrap();
    assert_eq!(a.m.accounts().unwrap()[0].device_name, "Телефон");
    // Чужое имя в подключении B не меняется само: B узнаёт его из списка устройств.
    assert_eq!(b.m.accounts().unwrap()[0].device_name, "B");
    let mut names: Vec<_> =
        a.m.devices(&a.account)
            .unwrap()
            .into_iter()
            .map(|d| d.name)
            .collect();
    names.sort();
    assert_eq!(names, ["ПК", "Телефон"]);
    // Пустое имя сервер отклоняет (400: ошибка сервера с его текстом).
    assert!(a.m.rename_device(&a.account, &own, "").is_err());
}

/// С фоновыми потоками: правка на A доходит до B сама (событие сервера → синхронизация).
#[test]
fn background_threads_propagate_changes() {
    let srv = server(1000);
    let a = Device::new(&srv, "A", new_vault(false), None, true);
    let b = Device::new(&srv, "B", BindTarget::Existing(a.vault()), None, true);
    a.write("a.md", b"auto");
    a.m.trigger(&a.binding);
    let until = Instant::now() + Duration::from_secs(20);
    while b.read("a.md").as_deref() != Some(&b"auto"[..]) {
        assert!(Instant::now() < until, "B не получил файл");
        std::thread::sleep(Duration::from_millis(100));
    }
    a.m.shutdown();
    b.m.shutdown();
}

#[test]
fn offline_shows_state_without_client_error_text() {
    let srv = server(1000);
    let a = Device::new(&srv, "A", new_vault(false), None, false);
    a.sync();
    drop(srv);
    let err = a.m.sync_now(&a.binding).unwrap_err();
    assert_eq!(err.code, ErrorCode::Offline);
    let status = &a.m.statuses("markdown-library").unwrap()[0];
    assert_eq!(status.state, State::Offline);
    assert_eq!(status.error, None);
}

// ---- Канал компаньона ----

/// Устройство без привязок; удаление «в корзину» считается (у канала его быть не должно).
struct Bare {
    m: Arc<Manager>,
    account: String,
    trashed: Arc<std::sync::atomic::AtomicUsize>,
    _dir: tempfile::TempDir,
}

fn bare(srv: &Server, name: &str) -> Bare {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let dir = tempfile::tempdir().unwrap();
    let trashed = Arc::new(AtomicUsize::new(0));
    let count = trashed.clone();
    let m = Manager::with_threads(
        &dir.path().join("sync"),
        Box::new(Memory::default()),
        Box::new(move |p: &Path| {
            count.fetch_add(1, Ordering::SeqCst);
            fs::remove_file(p)
        }),
        Box::new(|_| {}),
        false,
    )
    .unwrap();
    let account = m.connect(&srv.url, &srv.code(), name).unwrap().id;
    Bare {
        m,
        account,
        trashed,
        _dir: dir,
    }
}

impl Bare {
    fn enable(&self, vault: Option<String>, pass: &str) -> super::Result<super::Status> {
        self.m.companion_enable(
            "agents",
            super::companion::Enable {
                account: self.account.clone(),
                name: vault.is_none().then(|| "Телефон".into()),
                vault,
                passphrase: pass.into(),
                host: false,
            },
        )
    }

    fn enable_host(&self, vault: Option<String>, pass: &str) -> super::Result<super::Status> {
        self.m.companion_enable(
            "agents",
            super::companion::Enable {
                account: self.account.clone(),
                name: vault.is_none().then(|| "Агенты".into()),
                vault,
                passphrase: pass.into(),
                host: true,
            },
        )
    }

    fn sync(&self) -> super::engine::Report {
        let id = self.m.companion_status("agents").unwrap().unwrap().binding;
        self.m.sync_now(&id).unwrap()
    }
}

/// ПК пишет снимок, телефон его получает и пишет команду, ПК её видит; удаление команды
/// доходит до ПК без корзины. Хранилище шифрованное, история версий выключена.
#[test]
fn companion_channel_round_trip() {
    let srv = server(10_000_000);
    let pc = bare(&srv, "ПК");
    let phone = bare(&srv, "Телефон");
    assert_eq!(pc.m.companion_status("agents").unwrap(), None);
    let st = pc.enable(None, "пароль").unwrap();
    assert!(st.encrypted);
    assert!(st.plugin.starts_with("companion:"));
    let vault = pc.m.remote_vaults(&pc.account).unwrap();
    assert_eq!(vault.len(), 1);
    assert_eq!(vault[0].settings.history_days, 0);
    assert!(vault[0].encryption.is_some());

    // Плагин не видит канал через свои привязки `ctx.sync`.
    assert!(pc.m.statuses("agents").unwrap().is_empty());

    let host = br#"{"name":"pc","seen":1}"#;
    assert!(pc.m.companion_write("agents", "host.json", host).unwrap());
    assert!(
        !pc.m.companion_write("agents", "host.json", host).unwrap(),
        "то же содержимое не пишется"
    );
    pc.m.companion_write("agents", "sessions/acp-claude@s1/head.json", b"{}")
        .unwrap();
    assert_eq!(pc.sync().uploaded, 2);

    // Неверный пароль и хранилище без шифрования отклоняются.
    let err = phone
        .enable(Some(vault[0].id.clone()), "не тот")
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::WrongPassword);
    assert_eq!(phone.m.companion_status("agents").unwrap(), None);
    phone.enable(Some(vault[0].id.clone()), "пароль").unwrap();
    phone.sync();
    assert_eq!(
        phone
            .m
            .companion_read("agents", "host.json")
            .unwrap()
            .unwrap(),
        host
    );
    assert_eq!(
        phone.m.companion_list("agents", "").unwrap(),
        ["host.json", "sessions/acp-claude@s1/head.json"]
    );

    let cmd = br#"{"id":"c1","kind":"prompt"}"#;
    phone
        .m
        .companion_write("agents", "inbox/dev/c1.json", cmd)
        .unwrap();
    phone.sync();
    pc.sync();
    assert_eq!(
        pc.m.companion_list("agents", "inbox").unwrap(),
        ["inbox/dev/c1.json"]
    );
    assert_eq!(
        pc.m.companion_read("agents", "inbox/dev/c1.json")
            .unwrap()
            .unwrap(),
        cmd
    );

    assert!(
        phone
            .m
            .companion_remove("agents", "inbox/dev/c1.json")
            .unwrap()
    );
    assert!(
        !phone
            .m
            .companion_remove("agents", "inbox/dev/c1.json")
            .unwrap()
    );
    phone.sync();
    pc.sync();
    assert!(pc.m.companion_list("agents", "inbox").unwrap().is_empty());
    assert_eq!(
        pc.m.companion_read("agents", "inbox/dev/c1.json").unwrap(),
        None
    );
    use std::sync::atomic::Ordering;
    assert_eq!(
        pc.trashed.load(Ordering::SeqCst),
        0,
        "служебные файлы не в корзину"
    );

    // Выключение: привязка и папка уходят, хранилище на сервере остаётся.
    let root = pc.m.companion_root("agents").unwrap();
    pc.m.companion_disable("agents").unwrap();
    assert!(!root.exists());
    assert_eq!(pc.m.companion_status("agents").unwrap(), None);
    assert_eq!(
        pc.m.companion_read("agents", "host.json").unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(pc.m.remote_vaults(&pc.account).unwrap().len(), 1);
}

#[test]
fn companion_needs_encryption_and_valid_paths() {
    let srv = server(10_000_000);
    let pc = bare(&srv, "ПК");
    let plain = Device::new(&srv, "A", new_vault(false), None, false);
    let err = pc.enable(Some(plain.vault()), "пароль").unwrap_err();
    assert_eq!(err.code, ErrorCode::Denied);
    assert_eq!(pc.enable(None, "").unwrap_err().code, ErrorCode::Invalid);
    assert!(!pc.m.companion_root("agents").unwrap().exists());

    pc.enable(None, "пароль").unwrap();
    assert_eq!(
        pc.enable(None, "пароль").unwrap_err().code,
        ErrorCode::Invalid
    );
    for bad in ["../x.json", ".tmp", "a//b", "/abs"] {
        let e = pc.m.companion_write("agents", bad, b"x").unwrap_err();
        assert_eq!(e.code, ErrorCode::Invalid, "{bad}");
    }
    let big = vec![b'x'; super::companion::MAX_FILE + 1];
    assert_eq!(
        pc.m.companion_write("agents", "big.json", &big)
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
    // У другого плагина свой канал, и он не включён.
    assert_eq!(
        pc.m.companion_read("markdown-library", "host.json")
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        pc.m.companion_read("../agents", "host.json")
            .unwrap_err()
            .code,
        ErrorCode::Invalid
    );
}

/// Следующее событие живого канала, для которого `want` истинно (остальные пропускаются).
/// Протокол 2: два хоста и телефон в одном хранилище. Хост синхронизирует только свою папку
/// `hosts/<id>/` (правило ядра: при включении с `host` или при первой записи в свою папку),
/// телефон видит обе; команды телефона доходят каждому хосту в его папку.
#[test]
fn companion_hosts_sync_only_own_folder() {
    let srv = server(10_000_000);
    let h1 = bare(&srv, "ПК");
    let h2 = bare(&srv, "Шлюз");
    let phone = bare(&srv, "Телефон");
    h1.enable_host(None, "пароль").unwrap();
    let vault = h1.m.remote_vaults(&h1.account).unwrap()[0].id.clone();
    // Второй хост включён как прежде (без `host`): правило появится с первой записью в свою папку.
    h2.enable(Some(vault.clone()), "пароль").unwrap();
    phone.enable(Some(vault), "пароль").unwrap();
    let d1 = h1.m.companion_device("agents").unwrap();
    let d2 = h2.m.companion_device("agents").unwrap();
    let dp = phone.m.companion_device("agents").unwrap();
    assert_ne!(d1, d2);
    let root2 = h2.m.companion_root("agents").unwrap();
    assert!(!root2.join(super::scan::IGNORE_FILE).exists());

    let w = |b: &Bare, path: String, text: &str| {
        b.m.companion_write("agents", &path, text.as_bytes())
            .unwrap();
    };
    w(&h1, format!("hosts/{d1}/host.json"), r#"{"name":"pc"}"#);
    w(&h1, format!("hosts/{d1}/sessions/a=2Fs1/head.json"), "{}");
    w(&h2, format!("hosts/{d2}/host.json"), r#"{"name":"pi"}"#);
    assert_eq!(
        fs::read_to_string(root2.join(super::scan::IGNORE_FILE)).unwrap(),
        super::companion::host_rules(&d2)
    );
    for _ in 0..2 {
        h1.sync();
        h2.sync();
        phone.sync();
    }
    w(&phone, format!("hosts/{d1}/inbox/{dp}/c1.json"), "{}");
    w(&phone, format!("hosts/{d2}/inbox/{dp}/c2.json"), "{}");
    for _ in 0..2 {
        phone.sync();
        h1.sync();
        h2.sync();
    }

    assert_eq!(
        h1.m.companion_list("agents", "").unwrap(),
        [
            format!("hosts/{d1}/host.json"),
            format!("hosts/{d1}/inbox/{dp}/c1.json"),
            format!("hosts/{d1}/sessions/a=2Fs1/head.json"),
        ]
    );
    assert_eq!(
        h2.m.companion_list("agents", "").unwrap(),
        [
            format!("hosts/{d2}/host.json"),
            format!("hosts/{d2}/inbox/{dp}/c2.json")
        ]
    );
    let mut all = vec![
        format!("hosts/{d1}/host.json"),
        format!("hosts/{d1}/inbox/{dp}/c1.json"),
        format!("hosts/{d1}/sessions/a=2Fs1/head.json"),
        format!("hosts/{d2}/host.json"),
        format!("hosts/{d2}/inbox/{dp}/c2.json"),
    ];
    all.sort();
    assert_eq!(phone.m.companion_list("agents", "").unwrap(), all);
    // Правило скрытое: на сервер и телефону не уходит.
    let rootp = phone.m.companion_root("agents").unwrap();
    assert!(!rootp.join(super::scan::IGNORE_FILE).exists());

    // Удаление в чужой папке хоста не трогает: телефон убрал команду, хост 1 её больше не видит,
    // хост 2 о ней и не знал.
    phone
        .m
        .companion_remove("agents", &format!("hosts/{d1}/inbox/{dp}/c1.json"))
        .unwrap();
    phone.sync();
    h1.sync();
    h2.sync();
    assert!(
        h1.m.companion_list("agents", &format!("hosts/{d1}/inbox"))
            .unwrap()
            .is_empty()
    );
    assert_eq!(h2.m.companion_list("agents", "").unwrap().len(), 2);
}

fn live_wait(
    rx: &std::sync::mpsc::Receiver<super::live::LiveIn>,
    want: impl Fn(&super::live::LiveIn) -> bool,
) -> super::live::LiveIn {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let left = until.saturating_duration_since(Instant::now());
        let ev = rx
            .recv_timeout(left)
            .expect("событие живого канала за 10 с");
        if want(&ev) {
            return ev;
        }
    }
}

fn live_text(ev: &super::live::LiveIn) -> Option<&str> {
    match ev {
        super::live::LiveIn::Message { text, .. } => Some(text),
        _ => None,
    }
}

/// Живой канал: ПК и телефон обмениваются сообщениями через настоящий сервер мимо
/// файлов; состав слушателей; подменённые, чужие, старые и повторные сообщения
/// отбрасываются; на сервер в хранилище ничего не пишется.
#[test]
fn companion_live_channel() {
    use super::live::LiveIn;
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as B64;

    let srv = server(10_000_000);
    let pc = bare(&srv, "ПК");
    let phone = bare(&srv, "Телефон");
    assert_eq!(
        pc.m.companion_live_send("agents", "x").unwrap_err().code,
        ErrorCode::NotFound,
        "канал не включён"
    );
    pc.enable(None, "пароль").unwrap();
    let vault = pc.m.remote_vaults(&pc.account).unwrap()[0].id.clone();
    phone.enable(Some(vault.clone()), "пароль").unwrap();
    let pc_dev = pc.m.accounts().unwrap()[0].device_id.clone();
    let phone_dev = phone.m.accounts().unwrap()[0].device_id.clone();

    assert!(pc.m.companion_live_supported("agents").unwrap());
    assert_eq!(pc.m.companion_live_send("agents", "{}").unwrap(), 0);
    let big = "x".repeat(super::live::MAX_TEXT + 1);
    assert_eq!(
        pc.m.companion_live_send("agents", &big).unwrap_err().code,
        ErrorCode::Invalid
    );

    // Телефон слушает в своём потоке.
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = phone.m.companion_live_listen("agents", move |ev| {
        let _ = tx.send(ev);
    });
    assert_eq!(
        live_wait(&rx, |e| matches!(e, LiveIn::Ready { .. })),
        LiveIn::Ready { others: vec![] }
    );

    // ПК шлёт: телефон получает расшифрованный текст с отправителем.
    let text = r#"{"delta":"привет с ПК"}"#;
    assert_eq!(pc.m.companion_live_send("agents", text).unwrap(), 1);
    let ev = live_wait(&rx, |e| matches!(e, LiveIn::Message { .. }));
    let LiveIn::Message { device, time, .. } = &ev else {
        unreachable!()
    };
    assert_eq!(live_text(&ev), Some(text));
    assert_eq!(device, &pc_dev);
    assert!((super::now_ms() - time).abs() < 10_000);

    // ПК открыл свой поток: у ПК в составе телефон, у телефона ПК.
    let mut pc_stream = pc.m.companion_live_open("agents").unwrap();
    assert_eq!(
        pc_stream.next().unwrap().unwrap(),
        LiveIn::Ready {
            others: vec![phone_dev.clone()]
        }
    );
    assert_eq!(
        live_wait(
            &rx,
            |e| matches!(e, LiveIn::Presence { others } if !others.is_empty())
        ),
        LiveIn::Presence {
            others: vec![pc_dev.clone()]
        }
    );
    assert_eq!(phone.m.companion_live_send("agents", "ответ").unwrap(), 1);
    let ev = pc_stream
        .find(|e| matches!(e, Ok(LiveIn::Message { .. })))
        .unwrap()
        .unwrap();
    assert_eq!(live_text(&ev), Some("ответ"));

    // Подделки от имени ПК (сервер, укравший токен, или чужой ключ): телефон их не видит.
    let t = pc.m.live_target("agents").unwrap();
    let now = super::now_ms();
    let send = |sealed: Vec<u8>| t.client.live_send(&t.vault, B64.encode(sealed)).unwrap();
    send(vec![0u8; 64]); // мусор
    send(t.key.seal_live("other-vault", &pc_dev, now, b"other vault"));
    send(t.key.seal_live(&t.vault, &phone_dev, now, b"wrong device"));
    send(
        t.key
            .seal_live(&t.vault, &pc_dev, now - 10 * 60_000, b"old"),
    );
    send(
        t.key
            .seal_live(&t.vault, &pc_dev, now + 10 * 60_000, b"future"),
    );
    let (_, other_key) = sync_proto::crypto::new_encryption_with("p", 64, 1).unwrap();
    send(other_key.seal_live(&t.vault, &pc_dev, now, b"other key"));
    let once = t.key.seal_live(&t.vault, &pc_dev, now, b"once");
    send(once.clone());
    send(once);
    pc.m.companion_live_send("agents", "last").unwrap();
    let mut got = Vec::new();
    while got.last().map(String::as_str) != Some("last") {
        let ev = live_wait(&rx, |e| matches!(e, LiveIn::Message { .. }));
        got.push(live_text(&ev).unwrap().to_string());
    }
    assert_eq!(got, ["once", "last"]);

    // Поток ПК закрыт: телефон видит, что остался один.
    drop(pc_stream);
    assert_eq!(
        live_wait(&rx, |e| matches!(e, LiveIn::Presence { .. })),
        LiveIn::Presence { others: vec![] }
    );

    // Живой канал не пишет в хранилище: у него только файлы канала (их нет).
    assert_eq!(pc.m.remote_vaults(&pc.account).unwrap()[0].head, 0);

    // Остановка: поток телефона закрывается на ближайшем событии (сообщение или пульс),
    // сервер замечает закрытое соединение при следующей записи в него.
    handle.stop();
    let until = Instant::now() + Duration::from_secs(40);
    while srv.state.live.presence(&vault).devices.contains(&phone_dev) {
        assert!(Instant::now() < until, "поток телефона не закрылся");
        pc.m.companion_live_send("agents", "wake").unwrap();
        std::thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(pc.m.companion_live_send("agents", "x").unwrap(), 0);

    // Канал выключен: живого канала тоже нет.
    phone.m.companion_disable("agents").unwrap();
    assert_eq!(
        phone.m.companion_live_send("agents", "x").unwrap_err().code,
        ErrorCode::NotFound
    );
}
