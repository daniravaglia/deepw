#!/bin/sh
set -eu

have() { command -v "$1" >/dev/null 2>&1; }
agent=${PI_CODING_AGENT_DIR:-"$HOME/.omp/agent"}
omp=false
claude=false
if have omp || [ -d "$agent" ]; then omp=true; fi
if have "${CLAUDE_MAP_BIN:-claude}" || [ -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" ]; then claude=true; fi
need_js=false
if "$omp" || "$claude"; then need_js=true; fi
js_ready() {
    ! "$need_js" || { have npm && have node && node -e '
        const [major, minor] = process.versions.node.split(".").map(Number);
        process.exit(major > 22 || major === 22 && minor >= 16 ? 0 : 1);
    '; }
}
ready() {
    have cc && have make && have cmake && have pkg-config &&
        pkg-config --exists sqlite3 json-c libmicrohttpd libcrypto && js_ready
}
root() {
    if [ "$(id -u)" = 0 ]; then "$@"
    elif have sudo; then sudo "$@"
    elif have doas; then doas "$@"
    else echo 'Installing missing packages requires sudo, doas or root.' >&2; exit 1
    fi
}

if ! ready; then
    set -- cmake make gcc ca-certificates
    if ! js_ready; then set -- "$@" nodejs npm; fi
    if have apt-get; then
        root apt-get update
        root apt-get install -y "$@" build-essential pkg-config libsqlite3-dev libjson-c-dev libmicrohttpd-dev libssl-dev
    elif have pacman; then
        root pacman -S --needed --noconfirm "$@" pkgconf sqlite json-c libmicrohttpd openssl
    elif have apk; then
        root apk add "$@" musl-dev pkgconf sqlite-dev json-c-dev libmicrohttpd-dev openssl-dev
    elif have zypper; then
        root zypper --non-interactive install "$@" pkg-config sqlite3-devel libjson-c-devel libmicrohttpd-devel libopenssl-devel
    elif have dnf || have yum; then
        manager=dnf
        have dnf || manager=yum
        root "$manager" install -y "$@" pkgconfig sqlite-devel json-c-devel libmicrohttpd-devel openssl-devel
    elif have xbps-install; then
        root xbps-install -Sy "$@" pkg-config sqlite-devel json-c-devel libmicrohttpd-devel openssl-devel
    elif have nix-shell && [ -z "${IN_NIX_SHELL:-}" ]; then
        export CODEMAP_INSTALLER="$0"
        exec nix-shell -p gcc gnumake cmake pkg-config sqlite json_c libmicrohttpd openssl nodejs \
            --run 'exec sh "$CODEMAP_INSTALLER"'
    elif have emerge; then
        if ! js_ready; then root emerge net-libs/nodejs; fi
        root emerge --noreplace dev-build/cmake dev-build/make sys-devel/gcc dev-build/pkgconf dev-db/sqlite dev-libs/json-c net-libs/libmicrohttpd dev-libs/openssl
    fi
    if ! js_ready; then
        echo 'Harness integrations require Node.js 22.16 or newer and npm.' >&2
        exit 1
    fi
    if ! ready; then
        echo 'Need a C17 compiler, make, CMake, pkg-config and development packages for SQLite, json-c, libmicrohttpd and OpenSSL.' >&2
        exit 1
    fi
fi

src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
prefix=${PREFIX:-"$HOME/.local"}
mkdir -p "$prefix"
prefix=$(CDPATH= cd -- "$prefix" && pwd)
bindir=${DEEPW_BIN_DIR:-"$prefix/bin"}
releases=$prefix/lib/deepw
mkdir -p "$bindir" "$releases"
bindir=$(CDPATH= cd -- "$bindir" && pwd)
bin=$bindir/codemap
extension=$agent/extensions/omp-graph
check_target() {
    if [ -e "$1" ] || [ -L "$1" ]; then
        case $(readlink "$1" || :) in
            "$src/$2"|"$releases"/release.*/*) ;;
            *) echo "Refusing to overwrite unrelated $1. Move it aside first." >&2; exit 1 ;;
        esac
    fi
}
check_target "$bin" build/codemap
if "$omp"; then check_target "$extension" integrations/omp; fi
if "$claude"; then check_target "$bindir/claude-map" bin/claude-map; fi
build=$(mktemp -d)
release=
stage=
cleanup() {
    rm -rf "$build"
    if [ -n "$stage" ]; then rm -rf "$stage"; fi
    # A signal may arrive just after the atomic rename.
    if [ -n "$release" ] && [ "$(readlink "$bin" || :)" != "$release/bin/codemap" ]; then
        rm -rf "$release"
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
export LC_ALL=C

# Hash build inputs, not checkout timestamps or unrelated commits.
(
    cd "$src"
    sha256sum CMakeLists.txt include/*.h src/*.c src/*.h web/*
    if [ -f node_modules/tree-sitter-python/src/parser.c ]; then
        sha256sum node_modules/tree-sitter-python/src/*.c node_modules/tree-sitter-python/src/tree_sitter/*.h
    fi
    uname -m
    pkg-config --modversion sqlite3 json-c libmicrohttpd libcrypto
    runtime=node_modules/tree-sitter/vendor/tree-sitter/lib
    if [ -f "$runtime/src/lib.c" ]; then
        find "$runtime" -type f -exec sha256sum {} + > "$build/runtime-files"
        sort "$build/runtime-files"
    fi
) > "$build/inputs"
digest=$(sha256sum "$build/inputs")
digest=${digest%% *}
current=$(readlink "$bin" || :)
current=${current%/bin/codemap}

if [ -n "$current" ] && [ -x "$bin" ] && [ -f "$current/checksums" ] &&
    [ "$(cat "$current/digest" 2>/dev/null || :)" = "$digest" ] &&
    (cd "$current" && sha256sum -c checksums >/dev/null 2>&1) &&
    version=$("$bin" --version); then
    echo "$version is up to date."
else
    version=$(printf '%.12s' "$digest")
    if revision=$(git -C "$src" rev-parse --short HEAD 2>/dev/null); then
        version=$revision+$version
    fi
    # Each binary keeps its own asset path, including while an old server runs.
    release=$(mktemp -d "$releases/release.XXXXXXXX")
    cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="$release" -DWEB_DIR="$release/share/codemap/web" \
        -DCODEMAP_VERSION="$version"
    cmake --build "$build" --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-2}"
    cmake --install "$build"
    "$release/bin/codemap" --version
    (cd "$release" && sha256sum bin/codemap share/codemap/web/* > checksums)
    printf '%s\n' "$digest" > "$release/digest"
    chmod 755 "$release"
    current=$release
fi

# Reconcile harnesses even when the native build was already current.
if "$need_js"; then
    (cd "$src" && sha256sum core/*.js integrations/omp/index.js integrations/claude/launch.mjs \
        integrations/claude/mod/.claude-plugin/plugin.json integrations/claude/mod/hooks/* package*.json) > "$build/js-inputs"
    js=$(sha256sum "$build/js-inputs")
    bundle=$current/graph-${js%% *}
    if [ ! -d "$bundle" ]; then
        stage=$(mktemp -d "$current/.graph.XXXXXXXX")
        mkdir -p "$stage/core" "$stage/integrations/omp"
        cp "$src/core/"*.js "$stage/core/"
        cp "$src/integrations/omp/index.js" "$stage/integrations/omp/"
        cp -R "$src/integrations/claude" "$stage/integrations/"
        cp "$src/package.json" "$src/package-lock.json" "$stage/"
        chmod 755 "$stage/integrations/claude/launch.mjs" "$stage"
        mkdir "$stage/build"
        ln -s ../../bin/codemap "$stage/build/codemap"
        ln -s ../../share/codemap/web "$stage/build/web"
        (cd "$stage" && npm ci --include=dev --ignore-scripts --no-audit --no-fund)
        mv -T "$stage" "$bundle"
        stage=
    fi
fi

# Stage beside each destination so rename never crosses filesystems.
publish() {
    if [ "$(readlink "$2" || :)" = "$1" ]; then return; fi
    mkdir -p "$(dirname "$2")"
    stage=$(mktemp -d "$(dirname "$2")/.codemap.XXXXXXXX")
    ln -s "$1" "$stage/link"
    mv -Tf "$stage/link" "$2"
    rmdir "$stage"
    stage=
}

if [ -n "$release" ]; then
    publish "$release/bin/codemap" "$bin"
    release=
    echo "Installed codemap $version."
fi

if "$omp"; then
    publish "$bundle/integrations/omp" "$extension"
    echo 'OMP: restart and use /graph.'
fi
if "$claude"; then
    publish "$bundle/integrations/claude/launch.mjs" "$bindir/claude-map"
    echo 'Claude Code: start with claude-map.'
fi

case :$PATH: in
    *:"$bindir":*) ;;
    *)
        if [ "$bindir" = "$HOME/.local/bin" ]; then
            line='export PATH="$HOME/.local/bin:$PATH"'
            shell=${SHELL:-sh}
            case ${shell##*/} in
                bash) rc=$HOME/.bashrc ;;
                zsh) rc=${ZDOTDIR:-$HOME}/.zshrc ;;
                fish) rc=${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish; line='fish_add_path "$HOME/.local/bin"' ;;
                *) rc=$HOME/.profile ;;
            esac
            mkdir -p "$(dirname "$rc")"
            grep -Fqx "$line" "$rc" 2>/dev/null || printf '\n%s\n' "$line" >> "$rc"
            echo 'Open a new terminal to use codemap by name.'
        else
            echo "Add $bindir to PATH to use codemap by name."
        fi ;;
esac
printf 'Try now: "%s" serve .\n' "$bin"
