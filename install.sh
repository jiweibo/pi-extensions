#!/bin/sh
# Install only standalone entries. piw has its own launcher and installer.
set -eu
umask 077
cd "$(dirname "$0")"
dest="${HOME:?HOME is not set}/.pi/agent/extensions"
if [ "$#" -eq 0 ]; then set -- pi-exit pi-recall; fi

# Check every requested name and destination before writing any file.
for name do
    case "$name" in
        pi-exit|pi-recall) ;;
        *) echo "Usage: sh install.sh [pi-exit] [pi-recall]" >&2; exit 1 ;;
    esac
    test -f "$name/index.ts" || { echo "Missing $name/index.ts" >&2; exit 1; }
    target="$dest/$name/index.ts"
    for other in "$dest/$name.ts" "$dest/$name.js" "$dest/$name/index.js"; do
        if [ "$other" = "$dest/$name.ts" ] && [ -f "$other" ] && [ ! -e "$target" ] &&
           cmp -s "$name/index.ts" "$other"; then
            continue
        fi
        if [ -e "$other" ] || [ -L "$other" ]; then
            echo "Existing extension left intact: $other. Keep only one copy of $name." >&2
            exit 1
        fi
    done
    if [ -L "$dest/$name" ] || [ -L "$target" ] ||
       { [ -e "$dest/$name" ] && [ ! -d "$dest/$name" ]; } ||
       { [ -e "$target" ] && [ ! -f "$target" ]; } ||
       { [ -e "$target" ] && ! cmp -s "$name/index.ts" "$target"; }; then
        echo "Existing path left intact: $target. Back up your changes before replacing it." >&2
        exit 1
    fi
done

for name do
    if [ -f "$dest/$name.ts" ]; then
        echo "Already installed: $dest/$name.ts"
        continue
    fi
    mkdir -p "$dest/$name"
    target="$dest/$name/index.ts"
    if [ ! -e "$target" ]; then cp "$name/index.ts" "$target"; fi
    echo "$target"
done
echo "Restart Pi or run /reload."
