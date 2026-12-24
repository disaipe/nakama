#!/usr/bin/env bash
# Статический бинарник nakama-host (musl) для сервера: сначала бандл логики JS (он вшивается в
# бинарник), затем кросс-сборка через cargo-zigbuild, как у nakama-server.
#   npm run build:host [-- arm64|amd64]   (по умолчанию arm64)
# Результат: bin/nakama-host-<архитектура> в корне репозитория.
# Нужны rustup с целью aarch64-unknown-linux-musl (x86_64-…), zig и cargo-zigbuild в каталоге
# NAKAMA_CROSS (по умолчанию ~/.local/share/rust-cross), см. docs/sync-server.md.
set -euo pipefail

arch=${1:-arm64}
case "$arch" in
  arm64) target=aarch64-unknown-linux-musl ;;
  amd64) target=x86_64-unknown-linux-musl ;;
  *) echo "архитектура: arm64 или amd64" >&2; exit 2 ;;
esac

root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"

# Логика JS: типы, тесты и бандл js/dist/host.mjs (без него хост соберётся с заглушкой).
nice -n 19 npm run build -w apps/host

# Кросс-тулчейн только для этой сборки: не в ~/.cargo/bin, иначе системный cargo
# находит там заглушки rustup вместо своих cargo-fmt/cargo-clippy.
# Каталога нет (CI): rustup, zig и cargo-zigbuild уже в PATH.
cross=${NAKAMA_CROSS:-$HOME/.local/share/rust-cross}
if [ -d "$cross" ]; then
  export RUSTUP_HOME="$cross/rustup"
  export PATH="$cross/bin:$HOME/.local/opt/zig:$PATH"
fi

nice -n 19 cargo zigbuild --locked --release -p nakama-host --target "$target"
out="bin/nakama-host-$arch"
mkdir -p bin
# Копия рядом и переименование: запущенный бинарник не мешает замене.
install -m 755 "target/$target/release/nakama-host" "$out.tmp"
mv "$out.tmp" "$out"
file "$out" 2>/dev/null || true
echo "готово: $out"
