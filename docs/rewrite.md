# mmplayer 架构（当前状态）

## 技术栈
- TypeScript + JSX，运行在 drawgui（v0.6.5 包，ABI 0.46；GL 纹理视频路径要求 ABI ≥ 0.47，本地构建经 `MMPLAYER_DRAWGUI_LOCAL`）上：`drawgui/reactive`（signal / computed / effect）、`drawgui/jsx`。
- 状态集中在 `app/store.ts` 的 signal store；数据层不依赖 UI；派生状态放 `vm.ts`；视图为 `.tsx`，用响应式 props 绑定 signal。
- 播放用 libmpv，原生模块（mpv/http/media）在 `src/`。`src/mod_mpv.cpp`：dlopen 的 libmpv 客户端，SW 渲染上下文拉帧（`renderVideoFrame`）+ "gl" 渲染后端（`setRenderBackend` / `renderVideoFrameGL`：mpv 渲染进 GL 纹理，入口点经 drawgui 的 `dg_gl_get_proc_address` 加载，切后端后异步 `set vid auto` 重选视频轨——与 VO kill 同走 mpv dispatch FIFO），hwdec 默认 `*-copy`（JS 可按 `videoRenderer` 覆盖为 `auto-safe`）。GL 切换时请求 hwdec 链 `vaapi,vaapi-copy`（有序回退：直连零拷贝 → 解码器侧 copy → 内建软解）并传 native display 参数（EGL 探针 `eglGetCurrentDisplay` → X11 `XOpenDisplay` / Wayland `wl_display_connect` / DRM render fd `MPV_RENDER_PARAM_DRM_DISPLAY_V2`，详见 docs/plan.md“decode→texture 零拷贝”）；`hwdecMode()` 查询 `hwdec-current` 供 JS 显示解码路径。钉住的 libmpv v0.1.4 只编出 drm+vaapi（无 egl/x11/wayland），故本机期望 `copy (vaapi-copy)`——零拷贝需 egl-enabled 重编。

## 分层
1. 数据层（无 UI）：`model / library / player / playlistdata / lyrics / config / media / covers`，只写 store、不碰节点。
2. 派生层：`vm.ts`。
3. 视图层：`shell / playerbar / songs / groups / playlists / now / trackinfo / settings`（.tsx）与 `video.ts`（视频画面）。

## 模块表（app/）
- `main.ts` 接线入口。
- `store.ts` 响应式 signal 状态。
- `model.ts` 共享领域类型。
- `vm.ts` 视图模型：由 store 与数据模块派生（行、分组、歌词行等）。库页的媒体类型筛选：视图 `{kind:"all", arg: null|"audio"|"video"}`；`artistFilter` 仅作用于音乐页。
- `library.ts` 文件夹扫描（增量、分片）、标签缓存、分组。
- `player.ts` libmpv 播放、队列、播放模式、播放状态持久化；`init()` 按 `videoRenderer` 设置请求 `hwdec=auto-safe`（GL 渲染路径），并挂 `MMPLAYER_VIDEO_DUMP` 探针。
- `playlistdata.ts` 用户歌单数据（playlists.json）。
- `lyrics.ts` 歌词查找、解码（UTF-8/UTF-16/GBK）、LRC 解析。
- `config.ts` 设置与缓存，JSON 原子写入。
- `media.ts` 系统媒体会话（MPRIS / SMTC）。
- `covers.ts` 封面字节获取（内嵌 → 文件夹图片，LRU）。
- `coverview.ts` 把封面挂到图片节点（行、播放栏、正在播放）。`bind(node, track, max, {node: 占位图标, video})`：真实图片就绪前显示默认的音乐 / 视频图标（`ICON.phMusic / phVideo`，固定灰色着色）。
- `ctx.ts` drawgui app / window / theme。
- `style.ts` 唯一样式表，颜色/圆角/间距仅用主题 token。
- `shortcuts.ts` 全局快捷键。
- `util.ts` 路径、格式化、环境标志。
- `shell.tsx` 标题栏 + 侧栏 + 主区 + 播放栏结构。
- `playerbar.tsx` 底部播放栏。
- `songs.tsx` 虚拟化歌曲表（全部/分组/歌单/队列）。
- `groups.tsx` 文件夹分组列表（歌手 / 专辑页已移除；`library.artists()` 仅供音乐页的歌手下拉使用）。
- `playlists.tsx` 侧栏歌单、命名、加入歌单菜单。
- `now.tsx` 正在播放页：音频 = 大封面 + 歌词，视频 = 画面区域（`area`，`video.ts` 的画面节点是其普通流式子节点），`S.started()` 为假（无曲目 / 恢复的队列条目尚未播放）时显示提示页；全屏时音频视图自带内边距。
- `video.ts` 视频画面与全屏：帧按画面节点的实际大小渲染（≤1080p）；渲染后端 auto/gpu 时先试 GL 纹理路径（`mpv.renderVideoFrameGL` → `dg_node_set_image_gl_texture`，零 CPU 拷贝），任一失败（CPU 呈现器 / 创建 / 渲染 / 推送 / `renderer_changed` 降级）一行日志 + 本会话永久回退 SW 帧（`setRenderBackend("sw")` 重选视频轨，位置保留），设置变更清回退闩（`videoRenderer`，见 docs/config.md）；首个 GL 帧记一行 `[video] hwdec: <label>`（`mpv.hwdecMode()` → `hwdecSig`，about 诊断读取）；全屏不改节点父级，而是隐藏标题栏 / 侧栏 / 页头 / 播放栏（`shell.tsx` 的 `chromeHidden`）；`toggleFs()` 先切到“正在播放”页；视频的快捷键（空格 / Enter / ← / → / Esc）由 action 监听处理，音频全屏只绑定 Esc。
- `queuepop.tsx` 播放栏的队列弹窗（`n.openQueue(anchor)`）：可滚动列表，高亮当前项，点击 `P.jumpTo`。
- `trackinfo.tsx` “详细信息”对话框（行右键菜单 → 详细信息）：标签 / 文件信息；已加载曲目另读 mpv 的编码、码率、采样率、分辨率、帧率。
- `online.ts` 在线歌曲：`trackFromSong` / `onlineTrack`（按 key 去重的注册表）/ `isOnline` / 持久化 side map 的读写。
- `plugins.ts` 插件管理数据层（扫描 / 热重载 / 启用 / 配置 / 日志，见 docs/plugins.md）。
- `pluginsview.tsx` 插件页（“插件”）：列表 + 启用开关、详情、按 userVariables 生成的配置表单、日志、删除（确认）、重新扫描 / 打开文件夹 / 拖入 .js 导入；仅在页面可见时监视目录。
- `onlinepage.tsx` 在线页（“在线”，含首页 / 专辑 / 歌单 / 视频详情）：顶部 hub chip（每个已启用的 `hub` 插件一个，含 `getHome()` 首页区块，点击条目执行 `homeAction` 返回的 `play / album / video / search / text` 指令）+ 分类 chip（音乐 / 视频 / 歌词）、来源下拉（该类型的插件）、搜索框（回车 / 按钮；hub 模式走 hub 聚合搜索，普通模式只查所选来源；歌词分类搜索歌词插件并预览 / 应用；可粘贴链接 / BV 号经 `resolveUrl` 解析）；结果（歌曲 → `store.onlineRows`，专辑/歌单/视频详情 → 封面列表或详情页用导航栈 + `getAlbumInfo` / `resolveUrl` / 音质菜单见 plugins.md）写入，由 `songs.tsx` 的虚拟化表格显示（vm 的 `online` 模式：双击 = `playOnline`，行内按钮 = 加入歌单 / 加入队列 / 下一首播放）；按 (插件, 分类|关键词) 缓存，代数计数丢弃过期响应，滚动到末尾自动翻页（去重，最多 1000 首）；页面隐藏时不做任何事。
- `settings.tsx` 设置页：库文件夹、播放与窗口（托盘开关、视频渲染路径 自动/GPU/CPU chip → `cfg.videoRenderer`，显示当前路径与 GL 回退原因，见 docs/config.md）、外观（明暗切换 + 主题 = 目录/zip（theme.json + user.css）：fluent2 为 drawgui 内置，material3 / ant / shadcn 在 `themes/` 随包提供，另可放用户主题，见 docs/theming.md；存 `cfg.theme`）。
- `about.ts` “关于”与诊断报告数据层（组件版本、Video 行含 `hwdec=<label>`、`复制诊断信息`）。
- `lyricsrc.ts` 插件歌词（缓存、并行 `searchLyrics`、宿主打分、`getLyricById`、`getLyric`）。
- `lyricmatch.tsx` 手动匹配歌词弹窗面板。
- `pluginmigrate.ts` 启动时一次性迁移旧插件 id。
- `quality.ts` 正在播放项的音质 / 线路（换源）选择弹窗。
- `swap.ts` 换源（按名称在其他插件/来源中找同一条目并切换）。
- `search.ts` 本地搜索匹配器（拼音、首字母、模糊）。
- `themes.ts` 主题加载与层级（theme.json + user.css）。
- `tray.ts` 系统托盘与关闭到托盘（ABI ≥ 0.42）。
- `iconpx.ts` / `pinyin-data.ts` / `version.ts` 生成数据（窗口图标、拼音表、版本号）。
- `types/` drawgui 类型声明。

## 开发流程
1. 安装 esbuild（如 `npm i esbuild`），设 `DRAWGUI_ESBUILD=<path>/node_modules/.bin/esbuild`。
2. `cmake -S . -B <build> -G Ninja` 配置时会写出 `app/tsconfig.paths.json`（drawgui 类型路径）。
3. 类型检查：`npx tsc --noEmit -p app`。
4. 构建：`ninja -C <build>`。
5. 开发运行：`MMPLAYER_APP_DIR=<build>/mmplayer_pack_stage <build>/bin/mmplayer`。
6. 无测试套件；验证 = tsc + 构建 + 无头启动：`SDL_VIDEODRIVER=dummy MMPLAYER_AO=null timeout -s KILL 5 bin/mmplayer`，无 JS 报错。GL/hwdec 路径另需真实显示：`DISPLAY=:0`（WSLg）+ 队列里一个视频 + `MMPLAYER_DEBUG=1` 运行，看 `[video] GL render backend active` / `[video] hwdec: <label>` 行——钉住的 libmpv 只编出 drm+vaapi，`copy (vaapi-copy)` / `software` 即预期（零拷贝需 egl-enabled 重编，见 docs/plan.md）。

## 在线歌曲（数据层）
- 音乐插件的歌曲是一等 `Track`：`t.online = {plugin, song}`，`t.path` 为合成 key `online:<pluginId>:<songId>`（不是真实路径），`hasCover=false, tagged=true`，`dur` = `song.duration`(ms)/1000（`live` 歌曲为 0）。`library.ensureTrack` 对 `online:` key 走 `online.ts`，库扫描 / 标签缓存 / 分组只处理 `lib.tracks`，不会碰在线曲目。
- `player.ts`：播放时才解析 `plugins.call(id,'getMediaSource',song)`（不缓存、不持久化）；只接受 http/https；`headers` 中 User-Agent / Referer 作为 mpv 的 `user-agent` / `referrer`（随 loadfile 逐文件生效），其余通过 `change-list http-header-fields`（每次 loadfile 前先清空，本地文件也清空）；加载失败按序尝试 `backupUrls`。`playGen` 计数丢弃过期的异步结果；解析失败 / 插件不可用（“插件 X 不可用”）走原有错误路径（`S.error`，连续 3 次失败停止跳歌）。`live` 歌曲忽略 seek。API：`playOnline(songs,index,pluginId)`、`addOnline(songs,pluginId,{play?,next?})`、`queueAdd`（= `enqueue`）；歌单用 `playlistdata.addOnlineToPlaylist`。
- 封面：`covers.ts` 对 `song.artwork`（http/https）用 `http` 模块取 arraybuffer（≤600 KB，进同一 LRU，失败缓存为 null），到达后 `onReady` 通知 `coverview` / `S.coverRev`。歌词见 plugins.md。
- 网络播放稳定性（`player.ts`）：初始化时对 libmpv 设置 `cache=yes`、`demuxer-max-bytes=32MiB`、`demuxer-readahead-secs=30`、`cache-secs=60`、`network-timeout=20` 与 `stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=10`（本地文件不受影响）。`live: true` 的在线歌曲遇到 `end-file` 的 eof/error 时不切下一首，而是重新 `getMediaSource` 并重启同一电台，最多 5 次、退避 1/2/4/8/16 s，连续播放超过 30 s 后计数归零，放弃时才设置 `S.error`；非直播在线歌曲播放中出错（reason error）先用新解析的 URL 从当前位置重试一次，再走原有的跳过逻辑（连续 3 次失败停止，`playGen` 防过期解析）。
