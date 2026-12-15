//! Бандл логики (apps/host/js, `npm run build -w apps/host`) вшивается в бинарник: файл
//! `js/dist/host.mjs`, если он собран, иначе заглушка, которая честно сообщает, что бандла нет
//! (так `cargo test` и `cargo clippy` работают без сборки JS).

use std::path::PathBuf;

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let bundle = manifest.join("js").join("dist").join("host.mjs");
    println!("cargo:rerun-if-changed={}", bundle.display());
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("host.mjs");
    let text = std::fs::read_to_string(&bundle).unwrap_or_else(|_| {
        "process.stderr.write(\"nakama-host собран без логики JS: npm run build -w apps/host, затем cargo build\\n\")\nprocess.exit(3)\n"
            .to_string()
    });
    std::fs::write(&out, text).unwrap();
}
