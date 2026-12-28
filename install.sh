#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=$(pwd -P)
bin=${DEEPW_BIN_DIR:-"$HOME/.local/bin"}
extension=${PI_CODING_AGENT_DIR:-"$HOME/.omp/agent"}/extensions/omp-graph
if (( $# > 1 )) || [[ ${1:-} != '' && $1 != --omp ]]; then
  echo 'Usage: ./install.sh [--omp]' >&2
  exit 2
fi

for tool in node npm cmake cc make pkg-config; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. See README.md for Linux prerequisites." >&2; exit 1; }
done
node -e 'const [major,minor] = process.versions.node.split(".").map(Number); if (major < 22 || major === 22 && minor < 16) { console.error("Node.js 22.16 or later required"); process.exit(1) }'
pkg-config --print-errors --exists sqlite3 json-c libmicrohttpd libcrypto

check_target() {
  if [[ ( -e $2 || -L $2 ) && ! ( -L $2 && $(readlink "$2") == "$1" ) ]]; then
    echo "Refusing to overwrite $2. Move it aside before installing." >&2
    exit 1
  fi
}
check_target "$root/bin/claude-map" "$bin/claude-map"
check_target "$root/build/codemap" "$bin/codemap"
if [[ ${1:-} == --omp ]]; then check_target "$root/integrations/omp" "$extension"; fi

npm ci --ignore-scripts --no-audit --no-fund
npm run build
mkdir -p "$bin"
ln -sfnT "$root/bin/claude-map" "$bin/claude-map"
ln -sfnT "$root/build/codemap" "$bin/codemap"
if [[ ${1:-} == --omp ]]; then
  mkdir -p "$(dirname "$extension")"
  ln -sfnT "$root/integrations/omp" "$extension"
  echo 'Restart OMP to load /graph.'
fi
echo "Installed claude-map and codemap in $bin"
case ":$PATH:" in *":$bin:"*) ;; *) echo "Add $bin to your PATH." ;; esac
