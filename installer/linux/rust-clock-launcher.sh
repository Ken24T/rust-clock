#!/bin/sh
# Use the X11 window controls on Cinnamon Wayland via XWayland.
# Keep native Wayland available when there is no X server.
if [ -n "${DISPLAY:-}" ]; then
    unset WAYLAND_DISPLAY WAYLAND_SOCKET
fi
exec "$HOME/.local/libexec/rust-clock/rust-clock" "$@"
