# Data directory

[中文](config.zh-CN.md)

mmplayer reads an optional bootstrap file `mmplayer.json` **next to the executable** (it is only read, never written by the app):

```json
{ "dataDir": "." }
```

| `dataDir` | Meaning |
|---|---|
| `"."` (default when the file/key is missing) | the executable's directory (portable mode) |
| an absolute path, or a path relative to the exe dir, or `~/...` | that directory (custom) |
| `"user"` | the OS user location: `$XDG_CONFIG_HOME` / `%APPDATA%` / `~/.config` + `/mmplayer` for config, `$XDG_CACHE_HOME` / `%LOCALAPPDATA%` / `~/.cache` + `/mmplayer` for caches |

## Layout (directory `D`, not `"user"`)

```
D/config.json queue.json playlists.json plugins.json   settings and state
D/plugins/*.js                                          plugins imported through the UI
D/cache/                                                tag cache, lyrics, covers, plugin storage
```
In `"user"` mode the paths are exactly the pre-existing ones.
Plugins are also scanned from `<exeDir>/plugins/`; if the same plugin id exists in both, the exe-dir one wins and the other shows "duplicate id".

## Fallback and legacy rules

- If `D` cannot be created or written (probed with a temp file), the user location is used and the reason is remembered (shown in Settings -> "数据目录" line).
- Legacy protection: with **no** `mmplayer.json`, no `<exeDir>/config.json`, and an existing user-location `config.json`, the user location keeps being used so existing data is not lost. Write `mmplayer.json` with `{"dataDir": "."}` to switch (data is not migrated automatically; copy the folder if wanted).

## Make it portable

Put `mmplayer.json` with `{"dataDir": "."}` next to the executable (or just create an empty `config.json` there), keep the folder on a writable drive.

## Theme fields in `mmplayer.json` and command line

Besides `dataDir`, `mmplayer.json` accepts (all optional; relative paths are relative to the executable, `~` works):

| Field | Meaning |
|---|---|
| `"themes": ["<dir or zip>", "<folder of themes>"]` | extra theme locations that appear in the Settings theme list |
| `"theme": "<path>"` or `[...]` | extra theme dirs / zips / `.json` / `.css` files applied after your personal files (not listed) |
| `"css": "<file>"` or `[...]` | extra stylesheets applied after your personal `user.css` |

Environment: `MMPLAYER_THEME`, `MMPLAYER_CSS` (applied like the fields above), `MMPLAYER_THEMES` (list entries). Several entries are separated by `:` (`;` on Windows). Command line (repeatable, applied last): `--theme <path>`, `--css <file>`. Order and details: [theming.md](theming.md).

## Tray and `closeToTray`

`config.json` option `closeToTray` (boolean, default `false`, also a switch in Settings). When on and the system tray was created, the close button hides the window to the tray instead of quitting; playback continues and the tray menu "显示窗口" brings the window back, "退出" quits (config is saved). Without a tray (headless driver, Linux desktop without GTK3 + AppIndicator support) the option has no effect and the Settings row is hidden. Tray icon clicks do nothing (SDL limitation); use the menu.

Settings -> About shows the version (CMake `VERSION` plus optional `-DMMPLAYER_VERSION_SUFFIX=-rcN` / env of the same name at configure time) and the data directory line; "复制诊断信息" copies a short report (versions, font, proxy host:port, theme, video render path, data dir mode, tray, plugin counts). With `MMPLAYER_DEBUG=1` the same report is printed at startup with a `[dbg]` prefix.

## Video render path (`config.json`)

`config.json` option `videoRenderer` (string, default `"auto"`; also 自动 / GPU / CPU chips in Settings → 播放与窗口) chooses how mpv's video frames reach the screen; the env var `MMPLAYER_VIDEO_RENDERER` (`auto` / `gpu` / `cpu`) wins over the config.

| Value | Meaning |
|---|---|
| `auto` (default) | GL path when available, permanent SW frames on any failure |
| `gpu` | request the GL path explicitly (same fallback behaviour as `auto`) |
| `cpu` | software frames only (`dg_node_set_image_rgba`) |

GL path: mpv's render API (`MPV_RENDER_API_TYPE_OPENGL`) draws frames into a GL texture that `mod_mpv` owns; `video.ts` hands the texture name to `dg_node_set_image_gl_texture()` (drawgui ABI 0.47) with `DG_GL_ORIGIN_BOTTOM_LEFT` and drawgui samples it on the GPU — no per-frame CPU copy. The switch is attempted lazily from the frame loop once the window reports a GL renderer (`dg_window_gl_info()`) and a GL context is current on the UI thread; `hwdec=auto-safe` is requested at `mpv.create` for `auto`/`gpu` (the GL render VO consumes hw frames; mpv falls back to copy itself if the interop fails). `cpu` keeps the platform `*-copy` hwdec default.

Fallback: any GL failure — CPU presenter, render-context create/render error, texture push error, or a `renderer_changed` (GL→CPU) degrade — prints one `[video]` line ("SW fallback - <reason>") and switches the render context back to SW; mpv re-selects the video track (async `set vid auto`, queued behind the context switch's async VO kill), so the playback position is preserved and audio never stops. The session then stays on SW until the setting changes. Changing the setting (chips) clears the fallback latch and takes effect on the next frame; `cpu` demotes an active GL path immediately. The settings row and the "复制诊断信息" report show the active path and the fallback reason.

Build note: the GL path needs drawgui ABI ≥ 0.47 (`dg_node_set_image_gl_texture()` / `dg_window_gl_info()` / `dg_gl_get_proc_address()`); CMake fails early with a hint when the consumed drawgui is older. `-DMMPLAYER_DRAWGUI_LOCAL=<install prefix>` (cmake option or env) points the build at a local drawgui install instead of the pinned package.

## Online page options (`config.json`)

| Key | Meaning |
|---|---|
| `onlineCategory` | `"music"` (default) \| `"video"` \| `"lyrics"`: the category dropdown of the Online page |
| `onlineHub` | id of the active `hub` plugin on the Online page (`""` = category mode); a hub shows its `getHome()` homepage and aggregate search |
| `onlineSource` | id of the selected plugin (kept across categories; falls back to the first enabled plugin of the category) |
| `onlineQuality` | `{pluginId: qualityId}`: the quality chosen in a row's "more" menu, passed as 2nd argument to `getMediaSource` |

## Network proxy (online plugins / streams)

Plugin HTTP uses libcurl on the host; streams are played by libmpv. Proxy selection, first match wins:

1. `"proxy"` in `config.json` (e.g. `"http://host:port"`; `"none"` forces a direct connection) or the environment variable `MMPLAYER_PROXY` (wins over the config).
2. Standard env vars `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (handled by curl).
3. Windows only: the system proxy of the current user (Internet Options): auto-detect (WPAD), PAC script, or the manual proxy with its bypass list (`*.corp.com;<local>`). Results are cached per host for 60 s. Streams (mpv) get the proxy resolved for each playback URL, including PAC results.

On Windows the TLS check uses the system certificate store (revocation check is best-effort), so a corporate TLS-inspection root CA (e.g. Zscaler) installed in Windows works. Certificate verification cannot be turned off.

Plugin errors now name the host, the curl phase/code and the proxy used, e.g. `http: api.bilibili.com: network timeout [curl 28, os 0, no proxy]`. `plugin call timed out` means the whole call budget (15 s) ran out; the text in brackets is the last failed request.

Troubleshooting (Windows):
- `curl -v https://api.bilibili.com/` in cmd: does it work without a proxy? `netsh winhttp show proxy` shows the WinHTTP proxy; Internet Options shows the user proxy / PAC URL.
- Set `"proxy": "http://host:port"` in `config.json` (or `set MMPLAYER_PROXY=http://host:port`) to override.
- Run `set MMPLAYER_DEBUG=1` then `mmplayer.exe` from cmd to see `[mmplayer] plugin http ...` lines (chosen proxy host:port and curl error).
- Slow networks: `set MMPLAYER_PLUGIN_TIMEOUT_MS=60000` (whole call budget; a single request is capped at 12 s).
- Proxies that require authentication (NTLM/Kerberos login prompts) are not supported; use `http://user:pass@host:port` in `proxy` if basic auth is accepted.
