// Запуск на десктопе (разработка); на Android точка входа: `run` в lib.rs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    nakama_mobile_lib::run()
}
