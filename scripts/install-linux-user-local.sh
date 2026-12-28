#!/usr/bin/env bash

set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/.." && pwd)

binary_source="$repo_root/target/release/rust-clock"
binary_target="$HOME/.local/libexec/rust-clock/rust-clock"
launcher_source="$repo_root/installer/linux/rust-clock-launcher.sh"
launcher_target="$HOME/.local/bin/rust-clock"
applications_dir="$HOME/.local/share/applications"
desktop_source="$repo_root/assets/rust-clock.desktop"
desktop_target="$applications_dir/rust-clock.desktop"
autostart_target="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/rust-clock.desktop"

if [[ ! -s "$binary_source" || ! -x "$binary_source" ]]; then
    echo "Build Rust Clock first with cargo build --release" >&2
    exit 1
fi

# Stage each file beside its destination so a running clock can finish using
# the previous executable and no launch ever sees a partially written file.
staged=()
cleanup() {
    for path in "${staged[@]}"; do
        if [[ -f "$path" ]]; then
            rm -- "$path"
        fi
    done
}
trap cleanup EXIT

stage_file() {
    local -n output=$1
    local destination=$2
    mkdir -p -- "$(dirname -- "$destination")"
    output=$(mktemp -- "$destination.XXXXXXXX")
    staged+=("$output")
}

stage_file new_binary "$binary_target"
install -m755 "$binary_source" "$new_binary"
stage_file new_launcher "$launcher_target"
install -m755 "$launcher_source" "$new_launcher"

# Exec is a command line. TryExec is a literal filename.
exec_path=$launcher_target
if [[ "$exec_path" == *" "* ]]; then
    exec_path="\"$exec_path\""
fi

stage_file new_desktop "$desktop_target"
awk -v launcher="$launcher_target" -v command="$exec_path" '
    /^\[/ { main = ($0 == "[Desktop Entry]") }
    main && /^TryExec=/ { next }
    main && /^Exec=/ {
        print "TryExec=" launcher
        $0 = "Exec=" command
        found = 1
    }
    { print }
    END { if (!found) exit 1 }
' "$desktop_source" > "$new_desktop"
chmod 644 "$new_desktop"

# Autostart is opt-in. Only migrate known direct commands, keeping the
# existing enablement, delay, translations and any custom launch commands.
new_autostart=
if [[ -f "$autostart_target" && ! -L "$autostart_target" ]]; then
    stage_file candidate "$autostart_target"
    awk -v binary="$binary_target" -v launcher="$launcher_target" -v command="$exec_path" '
        /^\[/ { main = ($0 == "[Desktop Entry]") }
        main && ($0 == "Exec=rust-clock" || $0 == "Exec=" binary || $0 == "Exec=\"" binary "\"") {
            $0 = "Exec=" command
            changed = 1
        }
        main && ($0 == "TryExec=rust-clock" || $0 == "TryExec=" binary) {
            $0 = "TryExec=" launcher
            changed = 1
        }
        { lines[NR] = $0 }
        END { if (changed) for (i = 1; i <= NR; i++) print lines[i] }
    ' "$autostart_target" > "$candidate"
    if [[ -s "$candidate" ]]; then
        chmod --reference="$autostart_target" "$candidate"
        new_autostart=$candidate
    fi
fi

mv -T -- "$new_binary" "$binary_target"
mv -T -- "$new_launcher" "$launcher_target"
mv -T -- "$new_desktop" "$desktop_target"
if [[ -n "$new_autostart" ]]; then
    mv -T -- "$new_autostart" "$autostart_target"
    echo "Updated startup command: $autostart_target"
fi

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$applications_dir" >/dev/null 2>&1 || true
fi

echo "Installed binary: $binary_target"
echo "Installed launcher: $launcher_target"
echo "Installed desktop entry: $desktop_target"
