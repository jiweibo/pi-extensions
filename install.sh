#!/bin/sh
# Install native Pi extensions. Check all requested paths before copying any file.
set -eu
umask 077
cd "$(dirname "$0")"
dest="${HOME:?HOME is not set}/.pi/agent/extensions"
force=0
usage() {
    echo "Usage: sh install.sh [--force] [pi-exit] [pi-recall] [pi-remote-workspace] [pi-obsidian] [pi-btw]" >&2
}
while [ "$#" -gt 0 ]; do
    case "$1" in
        --force) force=1; shift ;;
        --) shift; break ;;
        -h|--help) usage; exit 0 ;;
        -*) usage; exit 2 ;;
        *) break ;;
    esac
done
if [ "$#" -eq 0 ]; then set -- pi-exit pi-recall pi-remote-workspace pi-obsidian pi-btw; fi

files() {
    case "$1" in
        pi-remote-workspace) echo "permissions.ts local.ts transport.ts worker.py index.ts" ;;
        pi-exit|pi-recall|pi-obsidian|pi-btw) echo "index.ts" ;;
    esac
}

for name do
    case "$name" in
        pi-exit|pi-recall|pi-remote-workspace|pi-obsidian|pi-btw) ;;
        *) usage; exit 2 ;;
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
        if [ -L "$target" ] || { [ -e "$target" ] && [ ! -f "$target" ]; }; then
            echo "Existing path left intact: $target. Remove the symlink or non-file path before installing." >&2
            exit 1
        fi
        if [ "$force" -eq 0 ] && [ -e "$target" ] && ! cmp -s "$name/$file" "$target"; then
            echo "Existing path left intact: $target. Back up your changes or rerun with --force to overwrite it." >&2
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
        if [ "$force" -eq 1 ] || [ ! -e "$target" ]; then cp "$name/$file" "$target"; fi
    done
    if [ "$force" -eq 1 ]; then
        echo "Installed or updated: $dest/$name/index.ts"
    else
        echo "$dest/$name/index.ts"
    fi
done
echo "Restart Pi or run /reload."
