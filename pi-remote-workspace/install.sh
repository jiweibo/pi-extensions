#!/bin/sh
# Install private user files only. No sudo, network, ssh connection or changes to shell rc files.
set -eu
umask 077
cd "$(dirname "$0")"
command -v ssh >/dev/null && command -v node >/dev/null && command -v pi >/dev/null || {
    echo 'Missing ssh, node or pi on PATH.' >&2
    exit 1
}
node -e 'let [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<19)||a===23){console.error("Use Node 22.19+ LTS or 24+");process.exit(1)}'
app="$HOME/.local/share/pi-remote-workspace"
bin="$HOME/.local/bin/piw"
config="$HOME/.config/pi-remote"
if [ -e "$bin" ] || [ -L "$bin" ]; then
    if [ "$(readlink "$bin" || true)" != "$app/piw.ts" ]; then
        echo "Existing command left intact: $bin" >&2
        exit 1
    fi
fi
mkdir -p "$app" "$HOME/.local/bin" "$config"
for file in piw.ts index.ts context.ts memory.ts compaction.ts transport.ts worker.py package.json LICENSE; do
    cp "$file" "$app/$file"
done
chmod 700 "$app/piw.ts"
if [ ! -L "$bin" ]; then ln -s "$app/piw.ts" "$bin"; fi
if [ ! -e "$config/workspaces.json" ]; then
    cp workspaces.example.json "$config/workspaces.json"
fi
echo "Pi $(pi --offline --version) · installed $bin"
echo "Edit $config/workspaces.json then run $bin --list and $bin --doctor."
