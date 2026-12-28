# Deepw

A local software map for Claude Code, OMP or standalone exploration. Follow reads and edits, explore Python dependencies, and inspect captured changes in a browser. Claude Code works without OMP or MCP.

## Install on Linux

Use Node.js 22.16 or later with npm, CMake 3.20+, a C17 compiler, Make and pkg-config. Install Git, desktop browser integration and the native development libraries with your distribution's package manager:

```sh
# Debian / Ubuntu
sudo apt install git build-essential cmake pkg-config libsqlite3-dev libjson-c-dev libmicrohttpd-dev libssl-dev xdg-utils

# Arch / EndeavourOS (includes Node and npm)
sudo pacman -S --needed git base-devel cmake nodejs npm sqlite json-c libmicrohttpd openssl xdg-utils
```

```sh
git clone https://github.com/daniravaglia/deepw.git
cd deepw
./install.sh
export PATH="$HOME/.local/bin:$PATH"
```

The installer downloads locked npm dependencies (including the Tree-sitter runtime and Python grammar), builds locally and links `claude-map` and `codemap` into `~/.local/bin`. Keep the checkout in place. Set `DEEPW_BIN_DIR` to change the link directory. Existing unrelated commands are not overwritten. Update with `git pull --ff-only` and rerun the installer.

## Claude Code

Install and sign in to Claude Code separately. The official mod integration requires Claude Code 2.1.287 or later. From a project directory, choose one:

```sh
claude-map                        # new conversation
claude-map -c                     # continue the latest conversation
claude-map -r                     # choose a conversation
claude-map --bin claude-personal -c
```

`--bin` must come first. Use an executable path, a command on PATH, or a Bash alias defined on that machine. Set `CLAUDE_MAP_BIN` for a persistent preference. The launcher prints a loopback URL and opens it automatically unless `CODEMAP_NO_OPEN=1` is set.

The Claude integration uses a session-only official Claude Code mod and its `tool.call` callback. It observes `Read`, `Edit`, `Write` and `NotebookEdit`; it does not infer file changes from arbitrary `Bash` commands because those commands do not declare their affected files. Do not use `--bare` or disable hooks/mods. Resuming a conversation starts a new map, not a reconstruction of past activity. The live map closes when Claude exits. Text diffs require snapshots up to 1 MiB. The native architecture index covers Python; other files can appear through agent activity.

## Standalone or OMP

```sh
codemap serve /path/to/python-project
```

Open the printed URL. Standalone mode has no agent history.

For OMP, run `./install.sh --omp` and restart OMP. Use `/graph` or `/graph /path/to/project`. If you already have an `omp-graph` extension, move that directory outside the extension search path first. The installer uses `PI_CODING_AGENT_DIR` or `~/.omp/agent`.

The session URL grants access to local project source and captured changes. Keep it private. Do not copy credentials, session logs or Claude configuration into this repository.
