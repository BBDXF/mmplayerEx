# Plugins

mmplayer runs plugin scripts in the **andyplayer plugin format** (see andyplayer's
`docs/PLUGIN_API.md`); existing andyplayer music/lyrics plugins load unchanged.
Native module: `src/mod_plugin.cpp` (`import * as plugin from "plugin"`).
Plugins are scanned from `<exeDir>/plugins/` and `<dataDir>/plugins/` (see [config.md](config.md)); UI imports go to the data dir.

## Plugin format

A plugin is one ES5-style script that defines a global `var plugin = {...}`:

```js
var plugin = {
  id: 'my.music', name: 'My Music', version: '1.0.0', author: 'me',
  type: 'music',                       // 'music' | 'video' | 'lyrics'
  description: '...',                  // optional: usage + config notes (<= 1000 chars)
  userVariables: [],                   // optional settings form (read with env.get)
  searchTypes: ['song'],               // optional
  search: function (keyword, page) { return {items: [], hasMore: false}; },
  getMediaSource: function (song) { return {url: '...', headers: {}}; }
};
```

Rules: `id` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`; `name` 1..100 chars; `version` 1..40;
`type` is `music`, `video`, `lyrics` or `hub` (`video` plugins use the same `search` / `recommend` / `getMediaSource` calls as `music`; the host lists them under the 视频 category of the online page). The complete plugin spec (audio / video / lyrics / hub: manifest, item and result shapes, the `getMediaSource` return value, demos) is maintained with the plugin repository: https://github.com/BBDXF/mmplayer-plugins/blob/main/PLUGIN-SPEC.md (examples: https://github.com/BBDXF/mmplayer-plugins/tree/main/examples; Settings -> About links to both). `description` is optional (<= 1000 chars): a one-paragraph note on
what the source is and how to configure it (cookies, `serverUrl`, ...), shown in the detail pane.
`capabilities` = the functions that really exist on `plugin`.
All functions are synchronous (a returned thenable is an error); results must be JSON-serialisable (max 3 MB).

## Sandbox

Each plugin has its own QuickJS runtime on a dedicated thread (calls are serialized),
32 MB heap, 1 MB stack, standard ES builtins only: no `std`/`os`/modules/`import`, no
filesystem, no host objects. Each call has a 15 s wall-clock budget (a real interrupt
aborts infinite loops) -> rejection `Error("plugin call timed out")`.
`MMPLAYER_PLUGIN_TIMEOUT_MS` overrides the budget (testing).

## APIs available inside a plugin (all synchronous)

| API | Notes |
| --- | --- |
| `http.get(url, headers?, opts?)` | -> `{status, headers (lowercase keys), body}` |
| `http.post(url, body, headers?, opts?)` | string body is sent as-is, otherwise `JSON.stringify` + `Content-Type: application/json` |
| `storage.get(k)` / `set(k, v)` / `remove(k)` | JSON values, persisted to `<storageDir>/<pluginId>.json` |
| `env.get(k)` / `env.getAll()` | read-only, filled by the host (`plugin.setEnv`); unknown -> `null` |
| `crypto.md5(s)` / `crypto.hmacMd5(key, s)` | UTF-8 -> lowercase hex |
| `crypto.sha1(s, enc?)` / `sha256` / `sha512` | UTF-8 -> hash; `enc` = `'hex'` (default) or `'base64'` |
| `crypto.hmacSha1(key, s, enc?)` / `hmacSha256` | HMAC, same `enc` |
| `crypto.aesEncrypt(data, key, opts?)` / `aesDecrypt` | AES-128/192/256 (by key length). `opts`: `mode` `'cbc'` (default, needs `iv`) / `'ecb'`, `padding` `'pkcs7'` (default) / `'none'`, `inEnc`/`keyEnc`/`ivEnc` `'utf8'` (default) / `'hex'` / `'base64'`, `outEnc` `'hex'` / `'base64'` (encrypt default `'base64'`; decrypt default UTF-8 string). Bad input throws |
| `crypto.rsaNoPadEncrypt(dataHex, modulusHex, exponentHex)` | raw RSA (no padding), `data^e mod n`, modulus up to 4096 bits -> lowercase hex padded to the modulus length |
| `crypto.randomHex(nBytes)` | OS CSPRNG, 1..1024 bytes -> hex |
| `util.hexEncode(s)` / `hexDecode(hex)` | UTF-8 <-> lowercase hex |
| `util.base64Encode(s)` / `base64Decode(b64)` | UTF-8 |
| `console.log/warn/error` | forwarded to `plugin.onLog` (truncated to 4000 chars) |

`opts`: `{followRedirects: true, timeoutMs: 100..12000 (default 12000)}`. Responses are limited to 3 MB.
Network errors throw (`http: <host>: <reason> [curl <code>, os <errno>, <proxy>]`; see docs/config.md "Network proxy"); HTTP 4xx/5xx return normally.

## Host API (`import * as plugin from "plugin"`, see `app/types/host.d.ts`)

```ts
plugin.open(id | null, source, {storageDir}): Promise<string>   // metadata JSON: id,name,version,author,type,description,userVariables,searchTypes,capabilities
plugin.call(id, fn, argsJson): Promise<string | null>     // plugin[fn](...JSON.parse(argsJson)) -> JSON string
plugin.setEnv(id, {key: "value"})                         // replaces the env map (strings only)
plugin.close(id)                                          // stops the thread, pending calls reject
plugin.onLog((id, level, text) => {})
```

`open` only evaluates the script (no other side effects) and rejects with a readable
Error if validation fails; `id` must equal the script's `plugin.id`. Requires `ui.run(app)` first
(results are delivered through the app event loop, like the `http` module).

## Compatibility notes

andyplayer's Android host concatenates shared helpers (`lyrics_common.js`, `config_common.js`)
in front of some plugins; mmplayer does not do that, so prepend them yourself to the source passed to `open`
if a plugin needs them at load time.

## Plugin directory and manager (`app/plugins.ts`)

Plugins live in `<configDir>/plugins/` (e.g. `~/.config/mmplayer/plugins/`; created on demand); every `*.js`
file there is a candidate. `plugins.ts` scans it at startup (shortly after the first frame), every 3 s while the plugin
manager page is visible (`setWatching(true)`) and on demand (`scan()`). A per-file content hash drives
hot reload: changed files are closed + reopened, removed files closed, new files opened, unchanged ones untouched.
Broken plugins stay in the list (`status: 'error'` + message); for duplicate ids the first file (name order) wins.
`plugin.open(null, source, opts)` takes the id from the script itself. State: `plugins.json` in the config dir
(`{disabled: [ids], env: {id: {key: value}}}`); disabled plugins are closed (no thread). Store signals: `plugins`, `pluginLogs`.
API: `setEnabled`, `setEnv` / `getEnv` (calls `plugin.onConfigChanged(key)` if defined), `remove`, `importFile`,
`installText` / `importFromUrl` (install from a URL or pasted source), `call<T>(id, fn, ...args)`, `enabledOf(type)` (include `"hub"`). Examples: `examples/plugins/example-music.js`, `example-lyrics.js` (plugins whose id starts with `example.` start **disabled**; switch them on in the plugin page, the choice is kept in `plugins.json` as `enabled`)
(copy them into the plugin directory).

Plugin ids live in one typed namespace: `mm.music.<name>` for music sources, `mm.video.<name>` for video sources, `mm.lyrics.<name>` for lyrics plugins, `mm.live.<name>` for hub plugins (which provide the Online page homepage / aggregate search; examples keep `example.*`). Plugins installed under older ids (`builtin.*`, `dev.*`, `mm.<name>`) are migrated automatically on first start: the script file is renamed and its `id` rewritten, the saved settings (`plugins.json` env / enabled / disabled, `plugin-storage`), the `online:<id>:<songId>` keys in playlists / queue and `onlineSource` follow.

## Plugin page

The sidebar entry "插件" (`app/pluginsview.tsx`) lists the plugins (name, `vX · type`, status dot, enable switch) with a detail
panel: metadata, the `description` paragraph, capabilities, the load error, a config form generated from `userVariables` (saved through `setEnv`),
the plugin's last 200 log lines (clear button) and delete (confirm dialog). Toolbar: rescan, open the plugin folder
(`sys.openPath`: xdg-open / ShellExecute / open) and the folder path; dropping a `.js` file on the window while the page is
visible imports it (`importFile`). The folder watch (`setWatching`) runs only while the page is visible.
`userVariables` entries with `secret: true` use drawgui's `mask_char` (bullet masking); drawgui still has no full password-input widget.

## Official plugin repository

The Plugins page has a button **官方插件仓库** that lists `https://github.com/BBDXF/mmplayer-plugins` (branch `mmplayer-ex`,
folder `plugins/` on branch `main`) through the GitHub contents API and installs a clicked file like a URL install. Ids follow the typed namespace
`mm.music.<name>` / `mm.video.<name>` / `mm.lyrics.<name>` / `mm.live.<name>` (`music-x.js`, `video-x.js`, `lyrics-x.js`, `live-x.js`).
Older ids (`builtin.*`, `dev.*`, `mm.<name>`) are migrated to that namespace on start (`app/pluginmigrate.ts`). The plugin list is
ordered music, video, lyrics, hub. Not supported yet: the `login` (webview cookie login) and `getUserInfo` manifest entries.

## Install from a URL or pasted source

The Plugins page has an **安装插件** section: paste a plugin **URL** (a `github.com/<owner>/<repo>/blob/<ref>/<path>` link is
normalised to its `raw.githubusercontent.com` form; raw / gist links pass through) and the app downloads it (HTTP GET, 30 s
timeout, max 1 MB), or paste the plugin's **JS source** directly. Both paths end in `importFile`: the script is validated
(opened once in the sandbox to read its `plugin.id`) and copied to `<configDir>/plugins/<id>.js` — installing the same id
again overwrites it. Dropping `.js` files on the page imports them the same way. `installText(input)` (`app/plugins.ts`)
dispatches on the `http(s)://` prefix; `importFromUrl(url)` is the download half. Cookies, server URLs etc. are not part
of the URL or source: configure them in the plugin's config form (`userVariables`) after installing.

## Lyrics (`app/lyricsrc.ts`)

Lookup order for the playing track: local same-name `.lrc` -> embedded tag lyrics -> cached plugin lyrics
(`<cacheDir>/lyrics/<hash of title+artist>.lrc`) -> enabled `lyrics` plugins. The first three are instant; the plugin lookup runs
asynchronously after the track starts (at most one per track) and fills the lyric view only if that track is still current.
For the keywords "title artist", "title", file-name stem (in that order) `searchLyrics({keyword,title,artist,durationMs})` is called on all
enabled lyrics plugins in parallel (errors go to the plugin log and do not abort the others); candidates are merged and scored by the host:
0.6 * title edit-distance similarity + 0.3 * artist overlap + 0.1 * duration similarity (0.5 when unknown, rejected when both known and
differ > 10 s), -0.2 for a version mismatch (live / instrumental ...), accept >= 0.72, text normalised (case, punctuation, NFKC; CJK kept).
The first keyword round with an acceptable candidate wins; `getLyricById` is tried on its best 3 and the first valid LRC is cached.
If every plugin answered but nothing matched, a `.none` marker is written for 3 days (not written when any plugin errored).
A translation line at the same timestamp is shown as a smaller second line.

### Manual match (Now Playing -> "匹配歌词")

The panel (`app/lyricmatch.tsx`) searches **all** enabled lyrics plugins with an editable keyword (default "title artist"), lists every
candidate sorted by host score (duration-rejected ones last; no threshold) and applies the clicked one: `getLyricById` -> must pass the LRC
check -> written to the same cache file as the automatic path plus a `<hash>.manual` marker (a stale `.none` is removed), then the lyric view reloads.
Precedence is therefore **manual pick > local `.lrc` > embedded > automatic cache > plugin lookup**. "Clear" deletes `.lrc`, `.manual`
and `.none` (no negative marker), so the automatic lookup runs again. With no enabled lyrics plugin the panel shows a hint instead of a list.

## Online songs

Songs returned by a `music` plugin are first-class tracks (`Track.online = {plugin, song}`). Their key (used as `Track.path`,
in the queue and in playlists) is `online:<pluginId>:<songId>`; the same key is the same song. `queue.json` and `playlists.json`
keep the key strings and add a side map `online: {"<key>": {plugin, song}}` containing only the referenced entries
(`playlists.json` stays a bare array when no playlist holds an online song, else `{playlists, online}`), so a restored list
rebuilds its tracks; if the plugin is missing/disabled the item stays and playing it fails with "插件 X 不可用".
The URL is never stored: at play time `getMediaSource(song, qualityId)` is called (result fields: `url`, `kind`, `audioUrl`, `headers`, `backupUrls`, plus informational `quality` / `mime`; the host reads `url`, `headers` and `backupUrls` today, `kind` / `audioUrl` are reserved for online video), only `http(s)` URLs are accepted, `headers` are handed to mpv
(User-Agent / Referer as mpv options, the rest via `http-header-fields`), `backupUrls` are tried in order, and a stale result of a
skipped track is dropped. `live` songs have no duration and ignore seeking. Lyrics: the plugin's own `getLyric(song)` first, then
the lyrics plugins; the artwork URL is fetched through the `http` module.

## Online page

The sidebar entry "在线" has, in one row: a **category dropdown** (音乐 / 视频 / 歌词, `onlineCategory` in config.json) that chooses the plugin type, a **source dropdown** listing the enabled plugins of that type (remembered as `onlineSource`), a search box and the search button. Search only queries the selected source. The page header shows just the title; counts are in the footer of the list ("已加载 N 项" / "共 N 项 · 没有更多了").

- **音乐 / 视频**: with an empty keyword the plugin's recommendations are shown: `getRecommendCategories()` (flat or 2-level) gives category chips and `recommend(page, categoryId)` the results. With a keyword `search(keyword, page, type)` is called; type chips (歌曲 / 专辑 / 歌单) follow `plugin.searchTypes` (the host defaults it to song, plus album when `getAlbumInfo` exists). A result is `{items?: [song], albums?: [album], hasMore}`: songs go to the normal songs table (double click plays the loaded list through `playOnline`; row buttons: add to playlist / queue / play next / "more" menu; right click: play / add to playlist / details; for online items the details dialog also shows the plugin name / version / id, item id, album or collection, artwork URL, plugin `extra` scalars, the quality setting and, once resolved, the quality / kind / mime / stream host the plugin reported, plus codec / bitrate / resolution while loaded), albums and playlists to a cover list (same look as the group lists; covers without a picture show the default music / video glyph); when a result has both, chips switch between them. Opening an album/playlist shows a detail view inside the page (back button, cover, title, artist, count) with its songs from `getAlbumInfo(album, page)` (auto paging, cap 2000; `albums` inside a detail are listed again, with a back stack) and the buttons 播放全部 / 添加全部到队列 / 添加全部到歌单, which first read every remaining page (progress shown; a truncated list is announced). Search text that matches `^(https?://|BV|ml\d|mid:)` is first passed to `resolveUrl` (song -> list, album -> detail), falling back to a normal search. While an item of a plugin with `getQualities` plays, the player bar (and the fullscreen control bar) shows a quality (options) icon button that opens the same list; picking one reloads the playing item at the current position. The "more" row menu offers 打开专辑 (song has `albumRef`) and 音质 (`getQualities`; the choice is stored per plugin in `config.json` `onlineQuality` and passed as 2nd argument to `getMediaSource`). Live songs are tagged "[直播]". Results are cached per (plugin, type, category|keyword) while the app runs, stale responses are dropped (generation counter).
- **歌词**: searches the selected lyrics plugin only: `searchLyrics({keyword, title: keyword, artist: "", durationMs: 0})` -> candidate list (title, artist, album, duration). Clicking a candidate fetches `getLyricById(id)` and shows the lyric text in a preview dialog; "应用到当前播放" stores it as the playing track's manual lyric (same cache files and `.manual` marker as the Now Playing "匹配歌词" panel).
- **Sources and 换源 (spec v3)**: a plugin that implements `getSources()` gets a second dropdown on the Online page (sites / platforms); the id is passed as the last argument of `getRecommendCategories` / `recommend` / `search`. The right-click menu and the player bar have a 换源 button: the host searches the same name in other plugins / sources and swaps it in for this play only. A plugin may also implement `getSearchSeeds(item)` (spec v3.1): deterministic keyword variants for the item (e.g. a title without its season suffix); the host tries them in order per source and stops at the first keyword that yields a match.
- **Lines (spec v3)**: a plugin that implements `getLines(item)` gets a line (globe) button in the player bar / fullscreen bar; the chosen id is passed as `getMediaSource`'s 3rd argument and the item reloads at the current position. When a stream fails the host tries `backupUrls`, then the next untried line. The plugin repository's `PLUGIN-SPEC.md` has the details (also the `mirrors` user-variable convention).
- `video` plugins are listed under 视频 with the same calls as `music` plugins. Their `getMediaSource` result may carry `kind: 'video'` and `audioUrl` (see the plugin spec); the host plays online items of a `video` plugin as video (video surface, fullscreen); `audioUrl` is attached with mpv's `audio-file` (shares `headers` with the picture stream).
