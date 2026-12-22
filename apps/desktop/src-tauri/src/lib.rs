mod acp;
mod activity;
mod askpass;
mod clipboard;
mod file_drop;
mod file_page;
mod files;
mod git;
mod hermes;
mod notify;
mod pickers;
mod plugins;
mod rendering;
mod ssh;
mod sync;
mod terminal;
mod tmux;

use tauri::Manager;

/// Журнал: `<папка данных>/logs/nakama.log`, новый файл после 5 МБ, хранятся 5 последних.
/// Уровень: `info`; `NAKAMA_LOG=debug` (или `trace`, `warn`, `error`) меняет его.
fn log_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
    let level = std::env::var("NAKAMA_LOG")
        .ok()
        .and_then(|v| v.parse::<log::LevelFilter>().ok())
        .unwrap_or(log::LevelFilter::Info);
    tauri_plugin_log::Builder::new()
        .clear_targets()
        .target(Target::new(TargetKind::LogDir {
            file_name: Some("nakama".into()),
        }))
        .target(Target::new(TargetKind::Stderr))
        .level(level)
        .max_file_size(5 * 1024 * 1024)
        .rotation_strategy(RotationStrategy::KeepSome(5))
        .timezone_strategy(TimezoneStrategy::UseLocal)
        .build()
}

/// Синхронизация библиотек: состояние в `<папка данных>/sync`, секреты в системном
/// хранилище, удаление файлов в корзину, смена состояния: событие `sync://status`.
fn sync_state(app: &tauri::AppHandle) -> Result<sync::commands::SyncState, String> {
    use tauri::Emitter;
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    let handle = app.clone();
    let manager = sync::Manager::new(
        &data.join("sync"),
        Box::new(sync::secrets::Keyring::new(&data.display().to_string())),
        Box::new(|path| trash::delete(path).map_err(std::io::Error::other)),
        Box::new(move |status| {
            let _ = handle.emit("sync://status", status);
        }),
    )
    .map_err(|e| e.message)?;
    if let Err(e) = manager.start() {
        log::warn!("sync: {}", e.message);
    }
    let files = app.clone();
    Ok(sync::commands::SyncState::new(
        manager,
        move |plugin, root| files.state::<files::FilesState>().has_root(plugin, root),
    ))
}

/// До запуска WebKit: композитинг по настройке «Ускорение отрисовки видеокартой» (`rendering.rs`).
pub fn prepare_rendering() {
    rendering::prepare()
}

/// `nakama` запущен как `SSH_ASKPASS` терминала: ответить ssh и выйти (`askpass.rs`).
pub fn askpass_helper() -> Option<i32> {
    askpass::helper()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Первым: остальное уже может писать в журнал.
        .plugin(log_plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Размер, положение и «развёрнуто» окна между запусками (`~/.config/<id>/.window-state.json`).
        // Рамку не запоминает: её задаёт настройка `nakama.window-frame`.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .setup(|app| {
            // Настройки приложения и плагинов (JSON в `settings/`): до всего остального.
            files::settings::setup(app.handle(), true)?;
            // Без наблюдателя приложение работает, просто без автоперезагрузки плагинов.
            if let Err(e) = plugins::start_watcher(app.handle()) {
                log::warn!("plugins watcher disabled: {e}");
            }
            app.manage(files::FilesState::load(
                app.handle(),
                files::platform(app.handle()),
            )?);
            // Без наблюдателя плагины не узнают о внешних изменениях файлов.
            if let Err(e) = files::start_watcher(app.handle()) {
                log::warn!("files watcher disabled: {e}");
            }
            app.manage(sync_state(app.handle())?);
            app.manage(git::GitState::load(app.handle())?);
            app.manage(git::Ops::default());
            // Без наблюдателя плагины не узнают об изменениях в репозиториях.
            if let Err(e) = git::start_watcher(app.handle()) {
                log::warn!("git watcher disabled: {e}");
            }
            app.manage(terminal::TerminalState::load(app.handle())?);
            app.manage(hermes::HermesState::load(
                app.handle(),
                pickers::hermes(app.handle()),
            )?);
            app.manage(acp::AgentsState::load(
                app.handle(),
                pickers::acp(app.handle()),
            )?);
            file_drop::start(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            files::settings::settings_load,
            files::settings::settings_write,
            files::settings::settings_flush,
            plugins::get_plugins_dir,
            rendering::rendering_gpu,
            rendering::rendering_set_gpu,
            plugins::list_plugins,
            plugins::read_plugin_file,
            plugins::read_plugin_readme,
            plugins::read_plugin_asset,
            file_page::file_page_read_text,
            file_page::file_page_read_bytes,
            file_page::file_page_version,
            file_page::file_page_write_text,
            file_page::file_page_open_external,
            file_page::file_page_reveal,
            files::files_roots,
            files::files_add_root,
            files::files_remove_root,
            files::files_tree,
            files::files_read_text,
            files::files_read_bytes,
            files::files_write_text,
            files::files_create_file,
            files::files_create_dir,
            files::files_rename,
            files::files_trash,
            files::files_reveal,
            files::files_open_external,
            files::files_create_binary,
            files::files_paste_files,
            files::files_move,
            files::files_copy,
            git::git_version,
            git::git_repos,
            git::git_add_repo,
            git::git_remove_repo,
            git::git_info,
            git::git_status,
            git::git_tree_state,
            git::git_worktrees,
            git::git_log,
            git::git_find_commit,
            git::git_refs,
            git::git_commit,
            git::git_diff,
            git::git_read_file,
            git::git_open_file,
            git::git_base_text,
            git::git_write_file,
            git::git_list_dir,
            git::git_create_file,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_create_commit,
            git::git_remotes,
            git::git_fetch,
            git::git_pull,
            git::git_push,
            git::git_cancel,
            git::git_create_branch,
            git::git_switch,
            git::git_rename_branch,
            git::git_delete_branch,
            git::git_set_upstream,
            git::git_create_tag,
            git::git_delete_tag,
            git::git_delete_remote_ref,
            git::git_push_tags,
            git::git_remote_list,
            git::git_remote_add,
            git::git_remote_rename,
            git::git_remote_set_url,
            git::git_remote_remove,
            git::git_reveal,
            git::git_merge,
            git::git_local_commits,
            git::git_drop_commit,
            git::git_reword_commit,
            git::git_rebase,
            git::git_cherry_pick,
            git::git_revert,
            git::git_reset,
            git::git_operation,
            git::git_resolve,
            git::git_stashes,
            git::git_stash_push,
            git::git_stash,
            git::git_apply_patch,
            git::git_worktree_base,
            git::git_pick_worktree_base,
            git::git_worktree_add,
            git::git_worktree_remove,
            git::git_worktree_lock,
            git::git_worktree_unlock,
            git::git_worktree_move,
            git::git_worktree_prune,
            git::git_worktree_script_info,
            git::git_worktree_script_approve,
            git::git_worktree_script_run,
            sync::commands::sync_device_name,
            sync::commands::sync_accounts,
            sync::commands::sync_connect,
            sync::commands::sync_disconnect,
            sync::commands::sync_remote_vaults,
            sync::commands::sync_devices,
            sync::commands::sync_invite,
            sync::commands::sync_revoke,
            sync::commands::sync_bind,
            sync::commands::sync_unbind,
            sync::commands::sync_status,
            sync::commands::sync_now,
            sync::commands::sync_pause,
            sync::commands::sync_vault_settings,
            sync::commands::sync_conflicts,
            sync::commands::sync_conflict_content,
            sync::commands::sync_resolve,
            sync::commands::sync_history,
            sync::commands::sync_version_content,
            sync::commands::companion_status,
            sync::commands::companion_enable,
            sync::commands::companion_disable,
            sync::commands::companion_read,
            sync::commands::companion_write,
            sync::commands::companion_remove,
            sync::commands::companion_list,
            sync::commands::companion_sync,
            sync::commands::companion_live_supported,
            sync::commands::companion_live_send,
            sync::commands::companion_live_listen,
            terminal::terminal_profiles,
            terminal::terminal_save_profile,
            terminal::terminal_remove_profile,
            terminal::terminal_set_default,
            terminal::terminal_approve,
            terminal::terminal_spawn,
            terminal::terminal_attach,
            terminal::terminal_detach,
            terminal::terminal_ack,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            terminal::terminal_sessions,
            terminal::terminal_tmux_version,
            terminal::terminal_tmux_sessions,
            terminal::terminal_tmux_kill,
            terminal::terminal_tmux_rename,
            terminal::terminal_activity,
            notify::app_notify,
            terminal::terminal_tmux_app_menu,
            terminal::terminal_tmux_mouse,
            terminal::terminal_ssh_hosts,
            terminal::terminal_save_host,
            terminal::terminal_remove_host,
            terminal::terminal_pick_identity,
            terminal::terminal_ssh_remember,
            terminal::terminal_askpass_reply,
            acp::agents_list,
            acp::agents_save,
            acp::agents_remove,
            acp::agents_approve,
            acp::agents_check_env,
            acp::agents_connect,
            acp::agents_status,
            acp::agents_request,
            acp::agents_respond,
            acp::agents_disconnect,
            acp::agents_busy,
            acp::agents_pick_folder,
            acp::agents_pick_files,
            acp::agents_clipboard_files,
            acp::agents_clipboard_image,
            acp::agents_list_dir,
            acp::agents_read_image,
            acp::agents_read_text,
            acp::agents_save_file,
            acp::agents_open_file,
            acp::agents_open_folder,
            acp::agents_catalog,
            acp::agents_skills,
            acp::agents_install,
            acp::agents_uninstall,
            hermes::hermes_program,
            hermes::hermes_set_program,
            hermes::hermes_approve,
            hermes::hermes_connect,
            hermes::hermes_status,
            hermes::hermes_request,
            hermes::hermes_respond,
            hermes::hermes_disconnect,
            hermes::hermes_pick_files,
            hermes::hermes_clipboard_files,
            hermes::hermes_clipboard_image,
            hermes::hermes_pick_folder,
            hermes::hermes_read_image,
            hermes::hermes_read_preview,
            hermes::hermes_resolve_path,
            hermes::hermes_read_text,
            hermes::hermes_open_folder,
            hermes::hermes_open_file,
            hermes::hermes_connections,
            hermes::hermes_save_connection,
            hermes::hermes_remove_connection,
            hermes::hermes_approve_connection,
            hermes::hermes_sign_in,
            hermes::hermes_sign_out,
            hermes::hermes_ssh_hosts,
            hermes::hermes_list_dirs,
            hermes::hermes_default_cwd,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Процессы ACP-агентов не переживают nakama (сессии остаются у агентов).
            if let tauri::RunEvent::Exit = event {
                // Несохранённые настройки (запись отложена на 300 мс).
                files::settings::shutdown(app);
                app.state::<acp::AgentsState>().shutdown();
            }
        });
}
