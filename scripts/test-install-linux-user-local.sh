#!/usr/bin/env bash
# Exercise two releases without building Rust or touching the real installation.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
export HOME="$work/home"
unset XDG_CONFIG_HOME
repo="$work/repo"
mkdir -p "$repo"/{scripts,installer/linux,assets,target/release}
cp "$root/scripts/install-linux-user-local.sh" "$repo/scripts/"
cp "$root/installer/linux/rust-clock-launcher.sh" "$repo/installer/linux/"
cp "$root/assets/rust-clock.desktop" "$repo/assets/"
installer="$repo/scripts/install-linux-user-local.sh"
release="$repo/target/release/rust-clock"
launcher="$HOME/.local/bin/rust-clock"
binary="$HOME/.local/libexec/rust-clock/rust-clock"
menu="$HOME/.local/share/applications/rust-clock.desktop"
startup="$HOME/.config/autostart/rust-clock.desktop"

cat > "$release" <<'STUB'
#!/bin/sh
printf '%s\n' v1 "${DISPLAY-unset}" "${WAYLAND_DISPLAY-unset}" "${WAYLAND_SOCKET-unset}" "$@"
STUB
chmod +x "$release"
"$installer" >/dev/null
test ! -e "$startup"
test -x "$launcher"
test -x "$binary"
cmp "$release" "$binary"
grep -Fxq "Exec=$launcher" "$menu"
grep -Fxq "TryExec=$launcher" "$menu"
export DISPLAY=:5 WAYLAND_DISPLAY=wayland-1 WAYLAND_SOCKET=9
diff -u <(printf '%s\n' v1 :5 unset unset 'two words' '*' -v) <("$launcher" 'two words' '*' -v)
diff -u <(printf '%s\n' v1 unset wayland-1 9) <(env -u DISPLAY "$launcher")
diff -u <(printf '%s\n' v1 :5 unset unset) <(env -u WAYLAND_DISPLAY -u WAYLAND_SOCKET "$launcher")
echo "Passed fresh install, argument forwarding and native Wayland fallback"

mkdir -p "$(dirname -- "$startup")" "$HOME/.config/rust-clock"
cat > "$startup" <<ENTRY
[Desktop Entry]
Name=Rust Clock
Type=Application
Exec=$launcher
X-GNOME-Autostart-enabled=true
X-GNOME-Autostart-Delay=5
ENTRY
cp "$startup" "$work/original.desktop"
printf 'position = [1728, 12]\n' > "$HOME/.config/rust-clock/config.toml"
printf 'alarm = []\n' > "$HOME/.config/rust-clock/alarms.toml"
cp -r "$HOME/.config/rust-clock" "$work/preferences"
sed -i 's/v1/v2/' "$release"
"$installer" >/dev/null
cmp "$release" "$binary"
cmp "$work/original.desktop" "$startup"
diff -r "$work/preferences" "$HOME/.config/rust-clock"
for entry in "$menu" "$startup"; do
    command_path=$(sed -n 's/^Exec=//p' "$entry")
    test "$command_path" = "$launcher"
    diff -u <(printf '%s\n' v2 :5 unset unset) <("$command_path")
done
echo "Passed upgrade to a different binary through the menu and startup entry"

export XDG_CONFIG_HOME="$work/custom-config"
startup="$XDG_CONFIG_HOME/autostart/rust-clock.desktop"
mkdir -p "$(dirname -- "$startup")"
cat > "$startup" <<ENTRY
[Desktop Entry]
Name=Rust Clock
Type=Application
Exec=$binary
TryExec=rust-clock
Hidden=true
X-GNOME-Autostart-enabled=false
X-GNOME-Autostart-Delay=10
ENTRY
"$installer" >/dev/null
grep -Fxq "Exec=$launcher" "$startup"
grep -Fxq "TryExec=$launcher" "$startup"
grep -Fxq 'Hidden=true' "$startup"
grep -Fxq 'X-GNOME-Autostart-enabled=false' "$startup"
grep -Fxq 'X-GNOME-Autostart-Delay=10' "$startup"
cmp "$work/original.desktop" "$HOME/.config/autostart/rust-clock.desktop"
echo "Passed legacy command migration with startup disabled"

printf '[Desktop Entry]\nExec=/opt/custom/clock --start\nHidden=false' > "$startup"
cp "$startup" "$work/custom.desktop"
"$installer" >/dev/null
cmp "$work/custom.desktop" "$startup"
echo "Passed custom startup command preservation"

# Upgrade the original layout where the release itself occupied the command path.
(
    export HOME="$work/home with spaces"
    unset XDG_CONFIG_HOME
    mkdir -p "$HOME/.local/bin" "$HOME/.config/autostart"
    cp "$release" "$HOME/.local/bin/rust-clock"
    cp "$repo/assets/rust-clock.desktop" "$HOME/.config/autostart/rust-clock.desktop"
    "$installer" >/dev/null
    for entry in "$HOME/.local/share/applications/rust-clock.desktop" "$HOME/.config/autostart/rust-clock.desktop"; do
        grep -Fxq "Exec=\"$HOME/.local/bin/rust-clock\"" "$entry"
    done
    diff -u <(printf '%s\n' v2 :5 unset unset) <("$HOME/.local/bin/rust-clock")
)
echo "Passed direct-binary upgrade and paths with spaces"

mv "$release" "$work/unavailable"
if "$installer" >/dev/null 2>&1; then
    echo "Expected installation to fail without a release" >&2
    exit 1
fi
cmp "$work/unavailable" "$binary"
diff -u <(printf '%s\n' v2 :5 unset unset) <("$launcher")
echo "Passed missing release check"
