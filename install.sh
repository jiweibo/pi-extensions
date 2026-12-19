#!/bin/sh
# Install native Pi extensions. Check all requested paths before copying any file.
set -eu
umask 077
cd "$(dirname "$0")"
dest="${HOME:?HOME is not set}/.pi/agent/extensions"
if [ "$#" -eq 0 ]; then set -- pi-exit pi-recall pi-remote-workspace pi-obsidian; fi

files() {
    case "$1" in
        pi-remote-workspace) echo "transport.ts worker.py index.ts" ;;
        pi-exit|pi-recall) echo "index.ts" ;;
        pi-obsidian) echo "index.ts recommendation.mjs recommendation.d.mts" ;;
    esac
}

for name do
    case "$name" in
        pi-exit|pi-recall|pi-remote-workspace|pi-obsidian) ;;
        *) echo "Usage: sh install.sh [pi-exit] [pi-recall] [pi-remote-workspace] [pi-obsidian]" >&2; exit 1 ;;
    esac
    dir="$dest/$name"
    if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
        echo "Existing path left intact: $dir" >&2
        exit 1
    fi
    for other in "$dir.ts" "$dir.js" "$dir/index.js"; do
        if [ "$name" != pi-remote-workspace ] && [ "$other" = "$dir.ts" ] &&
           [ -f "$other" ] && [ ! -e "$dir/index.ts" ] && cmp -s "$name/index.ts" "$other"; then
            continue
        fi
        if [ -e "$other" ] || [ -L "$other" ]; then
            echo "Existing extension left intact: $other. Keep only one copy of $name." >&2
            exit 1
        fi
    done
    for file in $(files "$name"); do
        test -f "$name/$file" || { echo "Missing $name/$file" >&2; exit 1; }
        target="$dir/$file"
        if [ -L "$target" ] || { [ -e "$target" ] && { [ ! -f "$target" ] || ! cmp -s "$name/$file" "$target"; }; }; then
            echo "Existing path left intact: $target. Back up your changes before replacing it." >&2
            exit 1
        fi
    done
done

for name do
    if [ -f "$dest/$name.ts" ]; then
        echo "Already installed: $dest/$name.ts"
        continue
    fi
    mkdir -p "$dest/$name"
    for file in $(files "$name"); do
        target="$dest/$name/$file"
        if [ ! -e "$target" ]; then cp "$name/$file" "$target"; fi
    done
    echo "$dest/$name/index.ts"
done
echo "Restart Pi or run /reload."
