# Deepw

A local software map for Claude Code, OMP or standalone exploration. Follow reads and edits, explore Python dependencies, and inspect captured changes in a browser. Claude Code works without OMP or MCP.

## Install on Linux

Run as your normal user:

```sh
git clone https://github.com/daniravaglia/deepw.git
cd deepw
./install.sh
```

The installer checks commands on PATH and harness configuration directories. No flags are needed. Open a new terminal if it updated your PATH.

| Detected | How to start |
| --- | --- |
| Claude Code | Run `claude-map` in your project. |
| OMP | Restart OMP and enter `/graph`. |
| Both | Both integrations are installed. |
| Neither | Run `codemap serve .` and open the printed URL. Standalone mode is always available. |

The installer may request `sudo` or `doas` for missing system packages. It supports APT, Pacman, APK, Zypper, DNF/YUM, XBPS, Nix Shell and Portage. Package availability varies. If your distribution lacks a package, provide a C17 compiler, Make, CMake 3.16+, pkg-config and development packages for SQLite, json-c, libmicrohttpd and OpenSSL. Harness integrations also require Node.js 22.16+ and npm. The first install needs network access to fetch missing dependencies.

## Update

From the same checkout:

```sh
git pull --ff-only
./install.sh
codemap --version
```

Rerun the installer after adding a harness, too. It checks integrations even when the native build is current. A failed build leaves the previous command in place. Successful updates switch the executable atomically and retain earlier releases so running servers can still read their assets. Restart active sessions to use the update.

Releases live under `~/.local/lib/deepw` and commands under `~/.local/bin`. Set `PREFIX` to change the installation prefix or `DEEPW_BIN_DIR` to override only the command directory. Use the same settings for updates. The installer upgrades links from the previous checkout-based installation and refuses to overwrite unrelated commands or extensions.

In a live session, open **Edits** to browse changes newest first. Filter by file or folder, select a filename to pause Follow and locate it on the map, or choose **Diff** to open that specific edit in a new tab.

## Claude Code

Install and sign in to Claude Code separately. The official mod integration requires Claude Code 2.1.287 or later. From a project directory, choose one:

```sh
claude-map                        # new conversation
claude-map -c                     # continue the latest conversation
claude-map -r                     # choose a conversation
claude-map --bin claude-personal -c
```

`--bin` must come first. Use an executable path, a command on PATH, or a Bash alias defined on that machine. Set `CLAUDE_MAP_BIN` for a persistent preference. The launcher prints a loopback URL and opens it automatically unless `CODEMAP_NO_OPEN=1` is set.

The session-only Claude Code mod shows tool calls reported by `tool.call`. Follow tracks reads and edits, highlights `Grep` and `Glob` matches, and marks files referenced by other tools separately. The map checks up to 256 structured path candidates per call.

During `Bash`, the Linux map watches project file accesses and changes, including those from scripts, pipelines and commands that exit with errors. It skips hidden entries and dependency/build directories. Access is shown as a reference, not proof Claude read the file. The watcher cannot distinguish simultaneous activity by other processes. Background work after the tool returns is not tracked. Diffs require a previous snapshot.

Do not use `--bare` or disable hooks/mods. Resuming a conversation starts a new map, not a reconstruction of past activity. The live map closes when Claude exits. Text diffs require snapshots up to 1 MiB. The native architecture index covers Python; files accessed in other languages stay on the map for the session.

## Standalone or OMP

```sh
codemap serve /path/to/python-project
```

Open the printed URL. Standalone mode has no agent history.

For OMP, use `/graph` or `/graph /path/to/project` after restarting. The installer places `extensions/omp-graph` under `PI_CODING_AGENT_DIR` or `~/.omp/agent`. If an unrelated extension already occupies that path, move it outside the extension search path before rerunning the installer.

The session URL grants access to local project source and captured changes. Keep it private. Do not copy credentials, session logs or Claude configuration into this repository.
