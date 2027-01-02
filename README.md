# mmplayer

Portable desktop music + video player: [drawgui](https://github.com/BBDXF/drawgui) UI + QuickJS (JS app logic) + libmpv ([libmmpv](https://github.com/BBDXF/libmmpv)).
Status: **v1.6.1** — see [docs/plan.md](docs/plan.md).

[简体中文](README.zh-CN.md)

License: MIT (see [License](#license)).

## What it is
`mmplayer` is a C++20 host executable embedding QuickJS with the `dg`/`drawgui` modules (drawgui UI), `mpv` (libmpv, dlopen'ed), `http` (libcurl), `sys` (filesystem helpers) and `plugin` (andyplayer-compatible plugin runner). The player itself (`app/`, TypeScript + JSX) provides:

- Local library of **music and video**: multiple folders, incremental scan, tag/cover/duration cache; sidebar 全部 / 音乐 / 视频 filters (the music page adds an artist dropdown), folder groups, playlists; a 类型 column marks audio / video rows (cover slots show a default music / video glyph until a real picture loads); right-click a row for play / add to playlist / 详细信息 (tags, file facts, codec / bitrate / resolution of the loaded track); play queue with four play modes; search with pinyin and initials.
- libmpv playback of audio and local video (the video frame is rendered at the surface's own size, up to 1080p), lyrics (local LRC, embedded, plugins), cover art (embedded / folder). The Now Playing page shows cover + lyrics for audio, the video surface for video, and an idle hint when nothing is playing. Fullscreen (video, and cover + lyrics for audio) hides the app chrome; Esc leaves it.
- Light/dark mode and themes: Fluent 2 built in, Material 3 / Ant Design / shadcn bundled in `themes/`, plus your own (a folder or zip with `theme.json` + `user.css`; see [docs/theming.md](docs/theming.md)).
- Queue popup: the player bar has a queue button that opens a scrollable list of the play queue (playing entry highlighted, click to switch) on any page.
- Plugins: **music, video and lyrics** plugins (andyplayer-compatible format, typed ids `mm.music.* / mm.video.* / mm.lyrics.*`) with a plugin manager page (including an installer for the official plugin repository) and an online page (category 音乐 / 视频 / 歌词 → source → recommendations; search queries the selected source only; lyrics can be searched, previewed and applied to the playing track). The plugin spec and demos live in the [plugin repository](https://github.com/BBDXF/mmplayer-plugins). Online video playback is implemented; **hub** plugins (`mm.live.*` / `type: "hub"`) add a homepage and aggregate search across sources through a one-hop, function-whitelisted bridge.
- System tray (menu only: show window / play-pause / previous / next / quit; no icon-click action) and an optional "close to tray" switch in Settings (`closeToTray` in `config.json`, default off; playback continues while the window is hidden). Linux needs GTK3 and AppIndicator support in the desktop (stock GNOME needs the AppIndicator extension); without a tray the feature is simply absent. Needs drawgui ≥ ABI 0.44.
- About section at the bottom of Settings: version, component versions (drawgui, libmpv, FFmpeg), licences, links to the project and to the plugin spec / examples, open the data/licence folder, copy diagnostics (no music paths or tokens).
- Data directory chosen by `mmplayer.json` (portable by default), remembered state, drag & drop, global shortcuts.

Platforms: Linux x64, Windows x64 (Windows basics verified on a real machine). "Add folder" uses the native folder dialog; where the platform has no file-dialog backend (e.g. WSL without xdg portal / zenity) it asks for the path in a text box instead (dropping a folder onto the window always works).

## WSL (WSLg)
- **"Add folder" fails** (no dialog): WSL usually has neither an xdg portal nor `zenity`. Install it: `sudo apt install zenity` (Debian/Ubuntu) / `sudo pacman -S zenity` (Arch), then restart. Without it the button falls back to a text box for the path; dropping a folder onto the window always works. ([#1](https://github.com/BBDXF/mmplayerEx/issues/1))
- **Does not start after installing the release package**: a fresh WSL distro often lacks the system runtime libraries. See which are missing with `LD_LIBRARY_PATH=lib ldd bin/mmplayer lib/libmpv.so | grep "not found"` and install them: Arch `sudo pacman -S --needed sdl3 libdecor libpulse pipewire alsa-lib curl`; Debian/Ubuntu (names vary by release) `sudo apt install libdecor-0-0 libpulse0 libpipewire-0.3-0 libasound2 curl`. `run.sh` lists the missing libraries and sets `PULSE_SERVER` for WSLg automatically. ([#2](https://github.com/BBDXF/mmplayerEx/issues/2))

## Build (Linux)
Needs: cmake ≥ 3.20, ninja/make, g++ (C++20), libcurl dev (`libcurl4-openssl-dev`), python3, SDL3 ≥ 3.2 (`libsdl3-dev`, or `CMAKE_PREFIX_PATH` + `LD_LIBRARY_PATH` pointing to your own build; the release package compiles SDL3 from source and bundles it), and libpulse/libpipewire runtime libs for libmpv.
The video-profile libmpv additionally needs libva/libva-drm at runtime (VA-API hardware decode; mainstream desktop installs have them). libdisplay-info is shipped with libmpv (its soname differs across distros), so no system libdisplay-info is needed.
```
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build
build/bin/mmplayer ~/Music          # run the player on a folder
```
Dependencies (drawgui, libmmpv, quickjs-ng) are downloaded into `build/deps` with SHA256 verification.

## Linux package
`scripts/package-linux.sh` (after building) creates `dist/mmplayer-linux-x64{,.tar.gz}` (RPATH `$ORIGIN/../lib`, bundles libdrawgui, libdrawgui_js, libmpv, libdisplay-info, libSDL3, licenses, `run.sh`). Set `SDL3_LIB_DIR` to the dir with `libSDL3.so.0` if not auto-found. The release packages are built on Debian 12 (glibc 2.36) with SDL3 3.4.22 compiled from source, so they run on Debian 12/13, Ubuntu 24.04+, Arch and other glibc-based modern distros (Ubuntu 22.04 is glibc 2.35 and is not supported). The package root also holds `mmplayer.desktop` + `mmplayer.png` (edit `Exec=`, copy to `~/.local/share/applications` and `~/.local/share/icons/hicolor/256x256/apps`). Icon assets: `assets/`, regenerate with `tools/make_icons.py`; Windows exe is a GUI-subsystem app with embedded icon (`tools/check_pe.py` inspects it).

## Build (Windows, MSVC + vcpkg)
```
vcpkg install curl:x64-windows-static-md
cmake -S . -B build -DCMAKE_TOOLCHAIN_FILE=%VCPKG_ROOT%/scripts/buildsystems/vcpkg.cmake -DVCPKG_TARGET_TRIPLET=x64-windows-static-md
cmake --build build --config Release
```
`libmpv-2.dll` (mingw) is loaded at runtime via `LoadLibrary`, so no import library is needed.

## Plugins
andyplayer-compatible plugin scripts: see [docs/plugins.md](docs/plugins.md) / [中文](docs/plugins.zh-CN.md).
Minimal samples live in `examples/plugins/` (not shipped in the release packages; copy them into `<dataDir>/plugins` to try). Plugins may use unstable third-party APIs.
Data directory / portable mode (`mmplayer.json`): see [docs/config.md](docs/config.md) / [中文](docs/config.zh-CN.md). Theming / customisation: [docs/theming.md](docs/theming.md) / [中文](docs/theming.zh-CN.md).

## License
mmplayer's own code is MIT-licensed (see `LICENSE`, © 2026 BBDXF). The JS runtime comes from drawgui's `drawgui_js` library (MIT, includes quickjs-ng, MIT).

Third-party components:
| Component | License | Notes |
|---|---|---|
| libmpv / FFmpeg (via libmmpv) | LGPL | dynamically loaded; ship its `LICENSES` with binaries |
| drawgui | MIT | |
| quickjs-ng | MIT | |
| SDL3 | zlib | |
| libcurl | curl license | |
| mozillazg/pinyin-data | MIT | source of `app/pinyin-data.ts` (generated by `tools/gen_pinyin.py`, pinyin search) |


## Building against a local drawgui (dev override)

By default the build downloads the pinned, hash-verified drawgui release (`cmake/Deps.cmake`). To test against a local
drawgui build/install instead (pins untouched), point `MMPLAYER_DRAWGUI_LOCAL` at its install prefix (the dir holding
`include/drawgui/abi/drawgui.h` and `lib/cmake/drawgui`), as a cmake option or an env var:

```sh
cmake -S . -B build -DMMPLAYER_DRAWGUI_LOCAL=$HOME/drawgui/build/install
MMPLAYER_DRAWGUI_LOCAL=$HOME/drawgui/build/install cmake -S . -B build   # same, via env
```

Dev mode: the app is TypeScript (`app/*.ts`, bundled by esbuild at build time; set `DRAWGUI_ESBUILD` or have `esbuild` on PATH). `MMPLAYER_APP_DIR=<build>/mmplayer_pack_stage` runs the bundled stage dir; typecheck with `npx -y -p typescript tsc --noEmit -p app` (types come from the drawgui package via the CMake-generated, gitignored `app/tsconfig.paths.json`; re-run cmake configure after changing drawgui version).
