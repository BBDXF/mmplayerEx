# 插件

mmplayer 运行 **andyplayer 插件格式**的脚本（参见 andyplayer 的 `docs/PLUGIN_API.md`），
现有 andyplayer 的音乐/歌词插件无需修改即可加载。
原生模块：`src/mod_plugin.cpp`（`import * as plugin from "plugin"`）。

## 插件格式

插件是一个 ES5 风格脚本，定义全局 `var plugin = {...}`：

```js
var plugin = {
  id: 'my.music', name: 'My Music', version: '1.0.0', author: 'me',
  type: 'music',                       // 'music' | 'video' | 'lyrics'
  description: '...',                  // 可选：用途 + 配置说明（<= 1000 字符）
  userVariables: [],                   // 可选：设置表单（用 env.get 读取）
  searchTypes: ['song'],               // 可选
  search: function (keyword, page) { return {items: [], hasMore: false}; },
  getMediaSource: function (song) { return {url: '...', headers: {}}; }
};
```

规则：`id` 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`；`name` 1..100 字符；`version` 1..40；
`type` 为 `music`、`video`、`lyrics` 或 `hub`（`video` 插件与 `music` 使用相同的 `search` / `recommend` / `getMediaSource` 调用，宿主把它列在在线页的“视频”分类下）。完整的插件规范（音频 / 视频 / 歌词 / hub：清单、条目与结果结构、`getMediaSource` 返回值、demo）随插件仓库维护：https://github.com/BBDXF/mmplayer-plugins/blob/main/PLUGIN-SPEC.md（示例：https://github.com/BBDXF/mmplayer-plugins/tree/main/examples；设置 → 关于页有这两个链接）。`description` 可选（<= 1000 字符）：一段说明源码用途与配置方法
（cookies、`serverUrl` 等），显示在插件详情页。`capabilities` = `plugin` 上实际存在的函数名。
所有函数同步（返回 thenable 视为错误）；结果须可 JSON 序列化（最大 3 MB）。

## 沙箱

每个插件独占一个 QuickJS 运行时与专用线程（同一插件的调用串行），堆 32 MB、栈 1 MB，
仅有标准 ES 内置对象：无 `std`/`os`/模块/`import`，不能访问文件系统或任何宿主对象。
每次调用有 15 秒墙钟预算（真正的中断，可终止死循环），超时则以 `Error("plugin call timed out")` 拒绝。
环境变量 `MMPLAYER_PLUGIN_TIMEOUT_MS` 可覆盖预算（测试用）。

## 插件内可用 API（均为同步）

| API | 说明 |
| --- | --- |
| `http.get(url, headers?, opts?)` | -> `{status, headers（小写键）, body}` |
| `http.post(url, body, headers?, opts?)` | 字符串 body 原样发送，否则 `JSON.stringify` 并默认 `Content-Type: application/json` |
| `storage.get(k)` / `set(k, v)` / `remove(k)` | JSON 值，持久化到 `<storageDir>/<pluginId>.json` |
| `env.get(k)` / `env.getAll()` | 只读，由宿主通过 `plugin.setEnv` 提供；未知键返回 `null` |
| `crypto.md5(s)` / `crypto.hmacMd5(key, s)` | UTF-8 -> 小写十六进制 |
| `crypto.sha1(s, enc?)` / `sha256` / `sha512` | UTF-8 -> 摘要；`enc` = `'hex'`（默认）或 `'base64'` |
| `crypto.hmacSha1(key, s, enc?)` / `hmacSha256` | HMAC，`enc` 同上 |
| `crypto.aesEncrypt(data, key, opts?)` / `aesDecrypt` | AES-128/192/256（按密钥长度）。`opts`：`mode` `'cbc'`（默认，需 `iv`）/ `'ecb'`，`padding` `'pkcs7'`（默认）/ `'none'`，`inEnc`/`keyEnc`/`ivEnc` `'utf8'`（默认）/ `'hex'` / `'base64'`，`outEnc` `'hex'` / `'base64'`（加密默认 `'base64'`；解密默认 UTF-8 字符串）。输入非法时抛异常 |
| `crypto.rsaNoPadEncrypt(dataHex, modulusHex, exponentHex)` | 原始 RSA（无填充），`data^e mod n`，模数最大 4096 位 -> 小写十六进制，左补零至模数长度 |
| `crypto.randomHex(nBytes)` | 系统 CSPRNG，1..1024 字节 -> 十六进制 |
| `util.hexEncode(s)` / `hexDecode(hex)` | UTF-8 <-> 小写十六进制 |
| `util.base64Encode(s)` / `base64Decode(b64)` | UTF-8 |
| `console.log/warn/error` | 转发给 `plugin.onLog`（截断 4000 字符） |

`opts`：`{followRedirects: true, timeoutMs: 100..12000（默认 12000）}`。响应最大 3 MB。
网络错误抛出异常；HTTP 4xx/5xx 正常返回。

## 宿主 API（`import * as plugin from "plugin"`，见 `app/types/host.d.ts`）

```ts
plugin.open(id | null, source, {storageDir}): Promise<string>   // 元数据 JSON：id,name,version,author,type,description,userVariables,searchTypes,capabilities
plugin.call(id, fn, argsJson): Promise<string | null>     // plugin[fn](...JSON.parse(argsJson)) -> JSON 字符串
plugin.setEnv(id, {key: "value"})                         // 替换环境表（仅字符串）
plugin.close(id)                                          // 停止线程，未完成的调用被拒绝
plugin.onLog((id, level, text) => {})
```

`open` 只执行脚本求值（无其他副作用），校验失败时以可读的 Error 拒绝；`id` 必须与脚本中的 `plugin.id` 一致。
需先调用 `ui.run(app)`（结果经应用事件循环回送，与 `http` 模块相同）。

## 兼容性说明

andyplayer 的 Android 宿主会把共享脚本（`lyrics_common.js`、`config_common.js`）拼接到部分插件前面；
mmplayer 不做拼接，如插件在加载时需要它们，请自行把它们拼到传给 `open` 的源码前面。

## 插件目录与管理器（`app/plugins.ts`）

插件放在 `<configDir>/plugins/`（如 `~/.config/mmplayer/plugins/`，缺失时自动创建），其中每个 `*.js` 都是候选插件。
`plugins.ts` 在启动后不久扫描一次，插件管理页可见时每 3 秒扫描（`setWatching(true)`），也可按需 `scan()`。
按文件内容哈希热重载：变化的文件关闭后重开，删除的关闭，新增的打开，未变化的不动。
出错的插件仍留在列表中（`status: 'error'` + 原因）；id 重复时按文件名顺序第一个生效。
`plugin.open(null, source, opts)` 直接从脚本读取 id。状态保存在配置目录 `plugins.json`
（`{disabled: [id], env: {id: {key: value}}}`）；禁用的插件会被关闭（无线程）。store 信号：`plugins`、`pluginLogs`。
接口：`setEnabled`、`setEnv` / `getEnv`（若插件定义了 `onConfigChanged(key)` 则调用）、`remove`、`importFile`、
`installText` / `importFromUrl`（从 URL 或粘贴的源码安装）、`call<T>(id, fn, ...args)`、`enabledOf(type)`。示例：`examples/plugins/example-music.js`、`example-lyrics.js`（复制到插件目录即可；id 以 `example.` 开头的示例插件默认**关闭**，在插件页手动打开，选择记在 `plugins.json` 的 `enabled` 里）。

插件 id 统一在带类型的命名空间下：音乐源为 `mm.music.<名字>`，视频源为 `mm.video.<名字>`，歌词插件为 `mm.lyrics.<名字>`（示例保持 `example.*`）。以旧 id（`builtin.*`、`dev.*`、`mm.<名字>`）安装的插件在首次启动时自动迁移：脚本文件改名并重写其中的 `id`，已保存的设置（`plugins.json` 的 env / enabled / disabled、`plugin-storage`）、歌单 / 队列里的 `online:<id>:<songId>` key 以及 `onlineSource` 一并跟随。

## 插件页

侧栏“插件”（`app/pluginsview.tsx`）：左侧列表（按 音乐 → 视频 → 歌词 → 首页 排序；名称、`vX · 类型`、状态点、启用开关），右侧详情：元数据、简介（`description`）、功能、加载错误、
按 `userVariables` 生成的配置表单（“保存”经 `setEnv` 写入）、该插件最近 200 行日志（可清空）、删除（带确认）。
工具栏：重新扫描、打开插件文件夹（`sys.openPath`：xdg-open / ShellExecute / open）、显示文件夹路径；页面可见时把 `.js`
文件拖到窗口即导入（`importFile`）。目录监视（`setWatching`）仅在该页可见时运行。
`userVariables` 中 `secret: true` 的项使用 drawgui 的 `mask_char`（圆点遮罩）；drawgui 仍无完整的密码输入控件。

## 官方插件仓库

插件页有按钮 **官方插件仓库**：通过 GitHub contents 接口列出 `https://github.com/BBDXF/mmplayer-plugins`（分支 `main`，目录 `plugins/`）里的插件，点击某项即按 URL 安装方式安装。文件名 `<类型>-<名字>.js` 对应 id `mm.<类型>.<名字>`（`music-x.js`、`video-x.js`、`lyrics-x.js`、`live-x.js`）。插件按 音乐 → 视频 → 歌词 → 首页 排序。尚不支持清单里的 `login`（网页登录取 Cookie）和 `getUserInfo`，需手动把 Cookie 粘贴到插件设置。

## 从 URL 或源码安装

插件页有「安装插件」区：粘贴插件 **URL**（`github.com/<owner>/<repo>/blob/<ref>/<path>` 链接自动归一化为对应的
`raw.githubusercontent.com` 地址；raw / gist 链接原样通过）由应用下载（HTTP GET，30 秒超时，最大 1 MB），或直接粘贴插件的
**JS 源码**。两条路径最终都走 `importFile`：脚本先被校验（在沙箱里打开一次读取 `plugin.id`），再复制到
`<configDir>/plugins/<id>.js`——同一 id 再次安装即覆盖。把 `.js` 文件拖到页面同样导入。`installText(input)`
（`app/plugins.ts`）按 `http(s)://` 前缀分派；`importFromUrl(url)` 是其中的下载部分。Cookie、服务器地址等不在 URL /
源码里：安装后在插件的配置表单（`userVariables`）中填写。

## 歌词（`app/lyricsrc.ts`）

当前曲目的查找顺序：本地同名 `.lrc` -> 内嵌标签歌词 -> 插件歌词缓存（`<cacheDir>/lyrics/<歌名+歌手哈希>.lrc`）-> 已启用的 `lyrics` 插件。
前三项即时完成；插件查询在曲目开始后异步进行（每首最多一个），仅当该曲目仍在播放时才更新歌词视图。
按关键词「歌名 歌手」「歌名」「文件名主干」依次并行调用所有启用歌词插件的 `searchLyrics`（单个插件出错只写日志，不影响其他插件），
候选合并后由主机评分：0.6 标题编辑距离相似度 + 0.3 歌手交集 + 0.1 时长相似度（未知计 0.5，双方已知且相差 > 10 秒则拒绝），
版本不一致（live / 伴奏等）扣 0.2，阈值 0.72；比较前统一大小写、标点、NFKC（保留 CJK）。
首个出现达标候选的关键词轮次即停止；对前 3 名依次调用 `getLyricById`，第一份有效 LRC 写入缓存。
所有插件均正常返回但无候选时写入 3 天的 `.none` 未命中标记（有插件出错则不写）。同一时间戳的译文显示为原文下方的小字。
在线曲目额外优先一级：来源音乐插件实现了 `getLyric`（capabilities 里有它）时先调用 `getLyric(song)`，有效 `lrc` 同样写入上面的 `.lrc` 缓存；失败或缺失再走 `lyrics` 插件（详见「在线歌曲」一节）。

### 手动匹配（正在播放页 ->「匹配歌词」）

面板（`app/lyricmatch.tsx`）用可编辑的关键词（默认「歌名 歌手」）搜索**所有**已启用的歌词插件，候选按主机评分排序（时长不符的排在最后，不设阈值），
点击某条即应用：`getLyricById` -> 通过 LRC 校验 -> 写入与自动查找相同的缓存文件并附带 `<hash>.manual` 标记（同时删除过期的 `.none`），然后刷新歌词视图。
因此优先级为 **手动选择 > 本地 `.lrc` > 内嵌歌词 > 自动缓存 > 插件查找**。「清除手动匹配」会删除 `.lrc`、`.manual`、`.none`（不写负缓存），自动查找随后可重新运行。
没有启用的歌词插件时，面板显示提示而不是空列表。

## 在线歌曲

音乐插件返回的歌曲是一等曲目（`Track.online = {plugin, song}`）。其 key（用作 `Track.path`，也是队列 / 歌单里保存的字符串）为
`online:<pluginId>:<songId>`，key 相同即同一首歌。`queue.json` 与 `playlists.json` 保存 key 字符串，并增加 side map
`online: {"<key>": {plugin, song}}`（只写被引用的条目；没有歌单含在线歌曲时 `playlists.json` 仍是纯数组，否则为 `{playlists, online}`），
重启后据此重建曲目；插件缺失 / 被禁用时条目保留，播放时报“插件 X 不可用”。
播放地址从不保存：播放时才调用 `getMediaSource(song, qualityId)`（返回字段：`url`、`kind`、`audioUrl`、`headers`、`backupUrls`，另有仅供展示的 `quality` / `mime`；宿主目前读取 `url`、`headers`、`backupUrls`，`kind` / `audioUrl` 预留给在线视频），仅接受 `http(s)` 地址，`headers` 交给 mpv（User-Agent / Referer 作为 mpv 选项，
其余走 `http-header-fields`），按序尝试 `backupUrls`，已被切走的曲目的迟到结果会被丢弃。`live` 歌曲无时长、忽略 seek。
歌词：先用该插件自己的 `getLyric(song)`，再走歌词插件；封面通过 `http` 模块取 `artwork` 地址。

## 在线页

侧栏“在线”一行内依次是：**分类下拉**（音乐 / 视频 / 歌词，记在 config.json 的 `onlineCategory`，决定列出哪种类型的插件）、**来源下拉**（该类型下已启用的插件，记在 `onlineSource`）、搜索框和搜索按钮。搜索只查询当前来源。页头只显示标题，数量显示在列表底部（“已加载 N 项” / “共 N 项 · 没有更多了”）。

- **音乐 / 视频**：关键词为空时显示推荐：`getRecommendCategories()`（一级或两级）给出分类 chip，`recommend(page, categoryId)` 给出结果；有关键词调用 `search(keyword, page, type)`，类型 chip（歌曲 / 专辑 / 歌单）按 `plugin.searchTypes`（宿主默认 song，有 `getAlbumInfo` 时加 album）。结果为 `{items?, albums?, hasMore}`：歌曲进入通用歌曲表（双击经 `playOnline` 播放已加载列表；行按钮：加入歌单 / 队列 / 下一首播放 / “更多”菜单；右键：播放 / 加入歌单 / 详细信息；在线条目的详细信息还含插件名 / 版本 / id、条目 ID、所属专辑或合集、封面地址、插件 `extra` 里的标量字段、画质设置，解析后还有插件返回的画质 / 类型 / mime / 流服务器，已加载时另有编码、码率、分辨率），专辑/歌单显示为封面列表（样式同分组列表；没有图片的封面显示默认的 music / video 图标），两者都有时用 chip 切换。点开专辑/歌单在页内显示详情（返回、封面、标题、作者、数量），歌曲来自 `getAlbumInfo(album, page)`（自动翻页，最多 2000；详情里的 `albums` 子目录再次列出，可逐级返回），并提供“播放全部 / 添加全部到队列 / 添加全部到歌单”，先读完剩余页（显示进度，截断会提示）。搜索框内容匹配 `^(https?://|BV|ml\d|mid:)` 时先调用 `resolveUrl`（歌曲 → 列表，专辑 → 详情），失败再普通搜索。播放带 `getQualities` 的插件条目时，播放栏（全屏时的控制条）有一个“画质 / 音质”图标按钮（悬停提示），列表同下，选择后在当前位置重新加载；行内“更多”菜单：打开专辑（歌曲带 `albumRef`）、音质（`getQualities`，选择按插件存入 config.json 的 `onlineQuality`，播放时作为 `getMediaSource` 第 2 参数）。直播歌曲显示“[直播]”。结果按（插件、类型、分类|关键词）在应用运行期间缓存，过期响应由代数计数器丢弃。
- **歌词**：只搜索所选的歌词插件：`searchLyrics({keyword, title: keyword, artist: "", durationMs: 0})` → 候选列表（标题、歌手、专辑、时长）。点击候选调用 `getLyricById(id)` 并在预览窗口显示歌词文本；“应用到当前播放”把它存为当前曲目的手动歌词（与正在播放页“匹配歌词”面板使用同样的缓存文件和 `.manual` 标记）。
- **来源与换源（规范 v3）**：插件实现 `getSources()` 后，在线页在插件下拉旁多一个“站点 / 平台”下拉，所选 id 作为 `getRecommendCategories` / `recommend` / `search` 的最后一个参数。右键菜单和播放栏有“换源”：宿主按名字在其他插件 / 来源搜索同名条目，只替换这一次播放。插件还可实现 `getSearchSeeds(item)`（规范 v3.1）：条目的确定性备选关键词（如去掉季号的片名），宿主对每个来源按顺序尝试，某个关键词有结果即停止。
- **线路（规范 v3）**：插件实现 `getLines(item)` 后，播放栏 / 全屏条出现线路（地球）按钮；所选 id 作为 `getMediaSource` 的第 3 个参数传回，条目在当前位置重新加载。流失败时宿主先试 `backupUrls`，再试下一条未试过的线路。详见插件仓库的 `PLUGIN-SPEC.md`（含 `mirrors` 用户变量约定）。
- `video` 插件列在“视频”分类下，调用与 `music` 插件相同。它们的 `getMediaSource` 结果可带 `kind: 'video'` 与 `audioUrl`（见插件规范）；宿主按插件类型把在线条目当作视频播放（画面走视频面板，支持全屏），`audioUrl` 以 mpv 的 `audio-file` 外挂（与画面流共用 `headers`）。
