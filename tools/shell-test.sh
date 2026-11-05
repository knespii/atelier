#!/bin/sh
# Load the extension in a throwaway headless GNOME Shell and run
# tools/shell-test.js inside it. Settings (keyfile backend) and data live in
# tests/output/shell, caches in /tmp, so the running session is never touched.
#
# Usage: make shell-test        (results in tests/output/shell)
#        tools/shell-test.sh two-monitors
#                               (the same session on two monitors, with the
#                               checks for that; results in
#                               tests/output/shell-two-monitors)
#        tools/shell-test.sh dock
#                               (only the dock's checks, on one monitor;
#                               results in tests/output/shell)
#        tools/shell-test.sh lock
#                               (only the lock screen's checks, on one
#                               monitor; results in tests/output/shell. With
#                               ATELIER_TEST_WALLPAPER and ATELIER_TEST_MODEL,
#                               pictures (apart by colons) and a Depth
#                               Anything V2 .onnx, only read: the lock screen
#                               on those wallpapers too; ATELIER_TEST_SUBJECT,
#                               a BiRefNet .onnx, and ATELIER_TEST_LAYOUT,
#                               one's own widgets as the lockscreen key keeps
#                               them, optional)
set -eu

SUITE="${1:-main}"
cd "$(dirname "$0")/.."
REPO="$PWD"
ROOT="$REPO/tests/output/shell"
# (ATELIER_TEST_MONITOR=3840x2160, say, and ATELIER_TEST_SCALE=2: a part
# that measures how fast something is drawn does it at that scale.)
MONITORS="--virtual-monitor ${ATELIER_TEST_MONITOR:-1920x1080}"
if [ "$SUITE" = two-monitors ]; then
    # The main monitor and a smaller one beside it.
    ROOT="$REPO/tests/output/shell-two-monitors"
    MONITORS="$MONITORS --virtual-monitor 1280x1024"
fi
# (Elsewhere when asked: out of a container, say, the repository read-only.)
ROOT="${ATELIER_OUTPUT_ROOT:-$ROOT}"
# As a distribution has it (ATELIER_SHELL_MODE=ubuntu: Ubuntu's look, and
# its own extensions, with its dock and desktop icons turned off, as
# Atelier's README says).
MODE=""
DISABLED="@as []"
ICONS=""
if [ -n "${ATELIER_SHELL_MODE:-}" ]; then
    MODE="--mode=$ATELIER_SHELL_MODE"
    DISABLED="['ubuntu-dock@ubuntu.com', 'ding@rastersoft.com']"
    ICONS="icon-theme='Yaru'"
fi
# Apps' tray icons come through the AppIndicator extension, when it is
# installed (Debian's and Ubuntu's uuid, or the one from extensions.gnome.org).
TRAY=""
if [ "$SUITE" = main ]; then
    TRAY=", 'ubuntu-appindicators@ubuntu.com', 'appindicatorsupport@rgcjonas.gmail.com'"
fi
# ATELIER_TEST_EXTENSIONS=dir:dir: other extensions installed (their
# folders, linked) and turned on before Atelier, as in a session where
# Atelier came last – with their own default settings.
OTHERS=""
# Only a shell that still has X11 (48) is told to go without it.
NO_X11=""
if gnome-shell --help 2>&1 | grep -q -- '--no-x11'; then
    NO_X11="--no-x11"
fi
UUID="atelier@knespii.github.io"
BG=/usr/share/backgrounds/gnome

rm -rf "$ROOT"
mkdir -p "$ROOT/config/glib-2.0/settings" "$ROOT/data/gnome-shell/extensions" "$ROOT/bin"
# Sockets' paths have to fit in 108 bytes, too few under a deep checkout (a
# git worktree, say): the runtime dir, with the Wayland socket, and the
# cache are in /tmp. (Without its socket, an ibus-daemon ate memory without
# end and outlived the session.)
RUNTIME=$(mktemp -d)
CACHE=$(mktemp -d)
# ATELIER_TEST_ZIP=path: the extension as a user installs it, from that ZIP
# (make pack), instead of this checkout.
if [ -n "${ATELIER_TEST_ZIP:-}" ]; then
    mkdir -p "$ROOT/data/gnome-shell/extensions/$UUID"
    unzip -q "$ATELIER_TEST_ZIP" -d "$ROOT/data/gnome-shell/extensions/$UUID"
    # (The published ZIP has no BG Changer schema; the tests' fixtures take
    # over BG Changer data, so they get it.)
    cp "$REPO/schemas/org.gnome.shell.extensions.bg-changer.gschema.xml" \
        "$ROOT/data/gnome-shell/extensions/$UUID/schemas/"
    glib-compile-schemas "$ROOT/data/gnome-shell/extensions/$UUID/schemas"
else
    ln -s "$REPO" "$ROOT/data/gnome-shell/extensions/$UUID"
fi
for dir in $(printf '%s' "${ATELIER_TEST_EXTENSIONS:-}" | tr ':' ' '); do
    other=$(basename "$dir")
    ln -s "$dir" "$ROOT/data/gnome-shell/extensions/$other"
    OTHERS="$OTHERS'$other', "
done

# The helper services the session starts (calendar, accounts, files...)
# could outlive it; they go with it, also when the test is stopped, and so
# do its runtime dir and cache. (It gets no input method at all.)
cleanup() {
    for dir in /proc/[0-9]*; do
        if grep -qzxF "ATELIER_TEST_OUTPUT=$ROOT" "$dir/environ" 2>/dev/null; then
            kill "${dir#/proc/}" 2>/dev/null || true
        fi
    done
    rm -rf "$RUNTIME" "$CACHE"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
printf '#!/bin/sh\nexit 0\n' > "$ROOT/bin/ibus-daemon"
chmod +x "$ROOT/bin/ibus-daemon"

# A deliberately hostile, outdated shell theme: the switcher must stay usable.
mkdir -p "$ROOT/data/themes/Hostile/gnome-shell"
cat > "$ROOT/data/themes/Hostile/gnome-shell/gnome-shell.css" <<'CSS'
stage { color: #ff00ff; font-size: 22pt; font-family: serif; }
StLabel { color: #00ff00; }
StBoxLayout { spacing: 40px; padding: 30px; background-color: rgba(255, 0, 0, 0.5); }
StButton { background-color: yellow; border: 5px solid red; border-radius: 0; }
#panel { background-color: orange; }
CSS

# A GTK theme with a GTK 4 version, for the ~/.config/gtk-4.0 links.
for f in gtk-3.0/gtk.css gtk-4.0/gtk.css gtk-4.0/gtk-dark.css gtk-4.0/assets/check.svg; do
    mkdir -p "$(dirname "$ROOT/data/themes/Modern/$f")"
    echo "/* $f */" > "$ROOT/data/themes/Modern/$f"
done

# Adwaita-dark, which a profile names, comes with gnome-themes-extra, which
# not every system has (Ubuntu 26.04 doesn't); GTK has no such theme built in.
if [ ! -f /usr/share/themes/Adwaita-dark/gtk-3.0/gtk.css ]; then
    mkdir -p "$ROOT/data/themes/Adwaita-dark/gtk-3.0"
    echo "/* Adwaita-dark */" > "$ROOT/data/themes/Adwaita-dark/gtk-3.0/gtk.css"
fi

# Without GDM (in a container), the shell can't lock the screen and says so
# in a notification at its first start, which the island would show over
# the tests: it has been said already.
touch "$ROOT/data/gnome-shell/lock-warning-shown"

# BG Changer's library with the wallpaper currently on the desktop.
LEGACY_WALLPAPER="$ROOT/data/bg-changer/wallpapers/1234abcd-amber.jxl"
mkdir -p "$(dirname "$LEGACY_WALLPAPER")"
cp "$BG/amber-d.jxl" "$LEGACY_WALLPAPER"

# Pictures for the Wallpapers tab
mkdir -p "$ROOT/data/Wallpapers"
cp "$BG/blobs-d.svg" "$ROOT/data/Wallpapers/blobs.svg"
cp "$BG/pills-d.jxl" "$ROOT/data/Wallpapers/pills.jxl"

# Claude Code's history, made up: three answers in this block, one two days ago.
CLAUDE="$ROOT/claude"
mkdir -p "$CLAUDE/projects/-home-test-project"
answer() {
    printf '{"type":"assistant","timestamp":"%s","requestId":"req_%s","sessionId":"session","message":{"id":"msg_%s","role":"assistant","usage":{"input_tokens":3,"output_tokens":%s,"cache_creation_input_tokens":1000,"cache_read_input_tokens":20000}}}\n' \
        "$(date -u -d "$1" +%Y-%m-%dT%H:%M:%S.000Z)" "$2" "$2" "$3"
}
{
    answer '-30 min' 1 500
    answer '-20 min' 2 500
    answer '-10 min' 3 500
    answer '-10 min' 3 500 # streamed twice
    answer '-2 days' 4 4000
} > "$CLAUDE/projects/-home-test-project/session.jsonl"

PROFILES="[\
{\"id\":\"amber\",\"name\":\"Amber\",\"wallpaper\":\"$BG/amber-d.jxl\",\"colorScheme\":\"prefer-dark\",\"accentColor\":\"orange\",\"iconTheme\":\"Adwaita\"},\
{\"id\":\"rainbow\",\"name\":\"LCD Rainbow\",\"wallpaper\":\"$BG/lcd-rainbow-d.jxl\",\"colorScheme\":\"prefer-dark\",\"accentColor\":\"auto\",\"gtkTheme\":\"Adwaita-dark\",\"font\":\"Cantarell 11\"},\
{\"id\":\"glass\",\"name\":\"Glass Chip\",\"wallpaper\":\"$BG/glass-chip-l.jxl\",\"colorScheme\":\"prefer-light\",\"accentColor\":\"teal\",\"gtkTheme\":\"Adwaita\",\"shellTheme\":\"\"},\
{\"id\":\"hostile\",\"name\":\"Hostile Theme\",\"wallpaper\":\"$BG/fold-d.jxl\",\"colorScheme\":\"prefer-dark\",\"shellTheme\":\"Hostile\"},\
{\"id\":\"modern\",\"name\":\"Modern\",\"wallpaper\":\"$BG/amber-d.jxl\",\"colorScheme\":\"prefer-dark\",\"gtkTheme\":\"Modern\",\"gtk4\":true}]"

cat > "$ROOT/config/glib-2.0/settings/keyfile" <<EOF
[org/gnome/shell]
enabled-extensions=[$OTHERS'$UUID', 'user-theme@gnome-shell-extensions.gcampax.github.com'$TRAY]
disabled-extensions=$DISABLED

[org/gnome/desktop/background]
picture-uri='file://$LEGACY_WALLPAPER'
picture-uri-dark='file://$LEGACY_WALLPAPER'

[org/gnome/desktop/interface]
color-scheme='prefer-dark'
$ICONS

[org/gnome/terminal/legacy/profiles:]
list=['b1dcc9dd-5262-4d8d-a863-c897e6d979b9']
default='b1dcc9dd-5262-4d8d-a863-c897e6d979b9'

[org/gnome/shell/extensions/atelier]
wallpaper-folder='$ROOT/data/Wallpapers'

# Seeded as BG Changer data, so Atelier has to take it over on start.
[org/gnome/shell/extensions/bg-changer]
looks='$PROFILES'
active-look='amber'
EOF
# ATELIER_TEST_SETTINGS=file: more settings, in the keyfile's own form
# (another extension's, as a session has them).
if [ -n "${ATELIER_TEST_SETTINGS:-}" ]; then
    cat "$ATELIER_TEST_SETTINGS" >> "$ROOT/config/glib-2.0/settings/keyfile"
fi

status=0
# A private runtime dir keeps the helper services this session starts away
# from the sockets of the real session (keyring, gvfs, document portal...).
# gvfs mounts nothing in it, so that it can be removed.
# (The main suite takes some 9 minutes here, and more in the GNOME 50
# container: room for a slower machine; ATELIER_TEST_TIMEOUT, in seconds,
# for less or more.)
env -u XDG_SESSION_ID -u DISPLAY -u WAYLAND_SOCKET -u GNOME_KEYRING_CONTROL -u SSH_AUTH_SOCK \
    WAYLAND_DISPLAY=atelier-test-0 XDG_RUNTIME_DIR="$RUNTIME" GVFS_DISABLE_FUSE=1 PATH="$ROOT/bin:$PATH" \
    XDG_CONFIG_HOME="$ROOT/config" XDG_DATA_HOME="$ROOT/data" XDG_CACHE_HOME="$CACHE" \
    CLAUDE_CONFIG_DIR="$CLAUDE" GSETTINGS_BACKEND=keyfile ATELIER_TEST_OUTPUT="$ROOT" ATELIER_TEST_SUITE="$SUITE" \
    dbus-run-session -- timeout --kill-after=5 "${ATELIER_TEST_TIMEOUT:-1500}" \
    gnome-shell --headless $MONITORS $NO_X11 $MODE \
        --wayland-display=atelier-test-0 --force-animations \
        --automation-script="$REPO/tools/shell-test-entry.js" \
    > "$ROOT/shell.log" 2>&1 || status=$?

echo "gnome-shell exited with status $status (log: $ROOT/shell.log)"
grep -E "JS ERROR|JS WARNING|Atelier|bg-changer" "$ROOT/shell.log" | head -40 || true
echo
if [ -f "$ROOT/results.txt" ]; then
    # Shutting down, the shell takes its UI down while JS still runs. What
    # is out of it is left to the garbage collector, which can't run its
    # handlers and says so: GNOME's actors that Atelier holds, say.
    exit_log=$(sed -n '/Shutting down GNOME Shell/,$p' "$ROOT/shell.log")
    if [ -z "$exit_log" ]; then
        echo "FAIL  the shell shuts down at the end" >> "$ROOT/results.txt"
    elif printf '%s\n' "$exit_log" | grep -m 5 -E "sweeping phase of GC|JS callback during garbage collection"; then
        echo "FAIL  nothing is left to the garbage collector as the shell shuts down" >> "$ROOT/results.txt"
    else
        echo "PASS  nothing is left to the garbage collector as the shell shuts down" >> "$ROOT/results.txt"
    fi
    # The main loop turns a while longer then: what waited for a frame or a
    # timeout must not run and touch the actors that are gone.
    # GNOME's own battery tile (ui/status/system.js) is left out: it connects
    # to UPower's 'g-properties-changed' and never disconnects, so a battery
    # change while the shell quits reaches the tile GNOME destroyed. Only
    # when its stack is all GNOME's and GJS's: anything of an extension's in
    # it still fails.
    if [ -n "$exit_log" ]; then
        touched=$(printf '%s\n' "$exit_log" | awk -v uuid="$UUID" -v own="$ROOT/gnome-own.txt" '
            function flush() {
                if (block == "")
                    return
                # (All of it GNOME'"'"'s and GJS'"'"'s: no frame from a file, as any of an
                # extension'"'"'s would be.)
                if (power && block ~ /ui\/status\/system\.js/ && block !~ /file:\/\// && index(block, uuid) == 0)
                    gnome++
                else
                    printf "%s", block
                block = ""; power = 0; left = 0
            }
            /already disposed|not in the stage/ {
                flush(); block = $0 "\n"; power = /Gjs_status_system_PowerToggle/; left = 5; next
            }
            left > 0 {
                block = block $0 "\n"
                if (--left == 0)
                    flush()
                next
            }
            END { flush(); if (gnome) print gnome > own }')
        if [ -s "$ROOT/gnome-own.txt" ]; then
            echo "note: GNOME's own battery tile was touched after it was gone ($(cat "$ROOT/gnome-own.txt")×), not counted"
        fi
        if [ -n "$touched" ] && printf '%s\n' "$touched" | head -20; then
            echo "FAIL  nothing touches the UI once it is gone as the shell shuts down" >> "$ROOT/results.txt"
        else
            echo "PASS  nothing touches the UI once it is gone as the shell shuts down" >> "$ROOT/results.txt"
        fi
    fi
    cat "$ROOT/results.txt"
    ! grep -q '^FAIL' "$ROOT/results.txt"
else
    echo "No results written"
    exit 1
fi
