#!/usr/bin/env bash
# Уборка target/ от устаревших артефактов сборки, чтобы каталог не рос без предела.
#   scripts/sweep-target.sh            убрать (неиспользуемое дольше DAYS дней, по умолчанию 7)
#   scripts/sweep-target.sh --dry-run  только показать, сколько освободится
#   scripts/sweep-target.sh --install  поставить пользовательский таймер systemd (раз в неделю)
#   scripts/sweep-target.sh --uninstall  убрать таймер
# Артефакты прошлых версий зависимостей и компилятора: cargo-sweep (`pacman -S cargo-sweep`).
# Каталоги target/*/incremental cargo-sweep не трогает: их, не изменявшиеся DAYS дней, убирает сам
# скрипт (cargo создаёт новый каталог на каждый вариант сборки и старые не удаляет).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
days="${DAYS:-7}"
unit="nakama-sweep-target"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

case "${1:-}" in
--install)
	mkdir -p "$units"
	cat >"$units/$unit.service" <<EOF
[Unit]
Description=Уборка target/ nakama от устаревших артефактов сборки

[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=$root/scripts/sweep-target.sh
EOF
	cat >"$units/$unit.timer" <<EOF
[Unit]
Description=Еженедельная уборка target/ nakama

[Timer]
OnCalendar=Sun 13:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
	systemctl --user daemon-reload
	systemctl --user enable --now "$unit.timer"
	systemctl --user list-timers "$unit.timer" --no-pager
	exit 0
	;;
--uninstall)
	systemctl --user disable --now "$unit.timer" 2>/dev/null || true
	rm -f "$units/$unit.service" "$units/$unit.timer"
	systemctl --user daemon-reload
	exit 0
	;;
--dry-run | "") ;;
*)
	echo "неизвестный аргумент: $1" >&2
	exit 2
	;;
esac
dry="${1:-}"

target="$root/target"
[ -d "$target" ] || exit 0

# Идёт сборка: ничего не трогать, уборка в следующий раз.
if pgrep -x cargo >/dev/null || pgrep -x rustc >/dev/null; then
	echo "идёт сборка (cargo/rustc), уборка пропущена"
	exit 0
fi

if ! command -v cargo-sweep >/dev/null; then
	echo "нет cargo-sweep (pacman -S cargo-sweep)" >&2
	exit 1
fi

before="$(du -sb "$target" | cut -f1)"
cargo sweep --time "$days" ${dry:+--dry-run} "$root"

old=()
while IFS= read -r -d '' dir; do old+=("$dir"); done < <(find "$target" -mindepth 3 -maxdepth 3 -path '*/incremental/*' -type d -mtime +"$days" -print0)
if [ "${#old[@]}" -gt 0 ]; then
	size="$(du -scb "${old[@]}" | tail -1 | cut -f1)"
	echo "incremental: ${#old[@]} каталогов старше $days дней, $(numfmt --to=iec "$size")"
	[ -n "$dry" ] || rm -rf "${old[@]}"
fi

after="$(du -sb "$target" | cut -f1)"
[ -n "$dry" ] || echo "target: $(numfmt --to=iec "$before") -> $(numfmt --to=iec "$after")"
