# mmplayer 现状

v1.6.1（drawgui v0.6.7 ABI 0.47，libmmpv v0.1.5，SDL3 3.4.22；TS + JSX），架构与模块见 `docs/rewrite.md`。

## 已有功能
- 文件夹扫描（增量）、标签缓存、媒体库（全部 / 音乐 / 视频筛选，音乐页歌手下拉，文件夹分组，“类型”列）、用户歌单。
- 视频：本地视频播放（画面按区域大小渲染，≤1080p）、正在播放页统一容纳音频 / 视频、全屏（隐藏界面，音频为封面 + 歌词）、封面默认图标、行右键菜单与详细信息、空闲提示页。
- 虚拟化歌曲表、搜索、播放队列、播放模式（顺序/循环/单曲/随机）。
- libmpv 播放、播放栏（进度/音量）、正在播放页与歌词（LRC，多编码）。
- 封面（内嵌/文件夹）、亮/暗主题与四套主题（Fluent 2 / Material 3 / Ant Design / shadcn）、全局快捷键、拖放、系统媒体会话。
- 状态恢复：当前曲目与进度、队列、歌单、音量、模式、主题、库文件夹。

- 插件系统（兼容 andyplayer 的音乐 / 视频 / 歌词插件，id 为 `mm.<类型>.<名字>`）、插件管理页（含官方插件仓库安装）、在线页（分类 音乐 / 视频 / 歌词；推荐 / 搜索 / 专辑 / 歌单 / 电台；歌词搜索与预览应用）。
- 数据目录：`mmplayer.json`，默认便携（见 `docs/config.md`）。

## 在线视频播放（已实现）
宿主按插件 `type: video` 识别在线视频条目（`video.isVideoTrack`），走视频面板与全屏；`getMediaSource` 的 `audioUrl` 以 mpv `audio-file=%字节长%值` 外挂，请求头对两路共用。

## 约定
- 数据层不依赖 UI；派生状态在 `vm.ts`；视图只读 signal。
- 无测试套件；验证 = `tsc --noEmit -p app` + 构建 + 无头启动（见 `AGENTS.md`）。
- 不改 drawgui；缺口记录后最小绕过。

## 视频 GPU 零拷贝（方案 A：已实现，2027-01）
状态：**已实现**（已合入 main）。drawgui 侧 = `feat/gpu-present` 的 GL 纹理接缝
（ABI 0.47：`dg_node_set_image_gl_texture` / `dg_window_gl_info` / `dg_gl_get_proc_address`，
本地构建经 `MMPLAYER_DRAWGUI_LOCAL=/tmp/opencode/dgprefix`，CMake 检查 ABI ≥ 0.47）；
mmplayer 侧 = `mod_mpv` 的 "gl" 渲染后端 + `video.ts` 的决策/回退。用户可见行为与
`videoRenderer` 设置见 docs/config.md“Video render path”。

- `mpv.setRenderBackend("gl"|"sw")`：切换渲染上下文。"gl" 需要 UI 线程有当前 GL 上下文
  （探针 `dg_gl_get_proc_address("glGetString")`，为 null = 窗口还没呈现过，下帧再试）；
  free 旧 ctx 会杀掉活动 VO（异步 kill + 取消选择），随后以异步命令 `set vid auto` 重选
  默认视频轨——kill 与命令同走 mpv 的 dispatch FIFO，重选排在 kill 之后（位置保留、音频不停；
  同步 `mpv_command` 会在 UI 线程拿 core 锁，可能落到 teardown 之后）。
  GL 创建失败时原生侧自动恢复 SW ctx。
- `mpv.renderVideoFrameGL({w,h})`：渲染一帧进 FBO 背衬的 RGBA8 纹理（mod_mpv 持有，
  入口点全部经 `dg_gl_get_proc_address` 加载，drawgui 只借用不删除）；仅当
  `MPV_RENDER_UPDATE_FRAME` 才渲染，每次渲染后 `report_swap`；JS 以
  `DG_GL_ORIGIN_TOP_LEFT` 推送纹理名（mpv 不带 FLIP_Y 时首行即画面顶部；用 BOTTOM_LEFT 会上下颠倒）。
- 回退设计（video.ts）：设置 `videoRenderer` auto|gpu|cpu（env `MMPLAYER_VIDEO_RENDERER`
  优先）；窗口报告 GL 渲染器且 ctx 就绪才尝试。任一失败（CPU 呈现器 / 创建 / 渲染 /
  推送错误 / `renderer_changed` GL→CPU 降级）→ 一行日志 + 本会话永久 SW：先
  `clearFrame()` 让 drawgui 释放借用槽，再切回 SW。设置变更清回退闩、下一帧生效，
  `cpu` 立即降级。hwdec：auto|gpu 在 create 时 `auto-safe`（GL VO 直接消费硬解帧，
  mpv 可自行回退 copy），cpu 保持平台 `*-copy` 默认；WSL `setup_hwdec_env` 钉住不变。
  GL 切换时升级为 `vaapi,vaapi-copy` 链 + native display 参数，见下节。
- 33ms 轮询不变（`FRAME_MS`）；GL 帧只在 `MPV_RENDER_UPDATE_FRAME` 时渲染，无新帧不重推。

### decode→texture 零拷贝（hwdec 链 + native display，2027-01）
GL 切换时 mod_mpv 请求硬解链与 native display 参数（`js_set_render_backend` GL 分支）：

- **hwdec 链**：GL ctx 创建成功后 `mpv_set_option_string("hwdec", "vaapi,vaapi-copy")`
  （非 Windows）——逗号列表 = 有序回退（vd_lavc `select_and_set_hwdec` 按序尝试，失败记入
  `attempted_hwdecs`）：`vaapi` 直连（零拷贝，需 render context 注册 VAAPI 设备）→
  `vaapi-copy`（解码器侧建设备，无需 VO 设备）→ mpv 内建软解（`hwdec-software-fallback`，
  默认 3 次）。随后的 `set vid auto` 重选视频轨，decoder 重 init 时重读选项，播放不中断；
  选项在 create 之后才写，GL 创建失败不留残值。链在 SW ctx 上同样成立（vaapi 直连无设备
  失败、vaapi-copy 照常解码），GL→SW 无需还原；每次 GL 切换重新生效。
- **native display 参数**（`acquire_gl_native()`，UI 线程、GL ctx 创建时，一次性）：EGL 探针
  `eglGetCurrentDisplay`（先 `dg_gl_get_proc_address`，SDL GL loader 不导出 EGL 符号时
  dlopen `libEGL.so.1` 兜底）——非 null = 当前是 EGL 上下文 → 传平台显示：
  `WAYLAND_DISPLAY` 已设（且 `SDL_VIDEODRIVER` 非 x11）→ `wl_display_connect(NULL)`
  （dlopen libwayland-client），否则 `XOpenDisplay(NULL)`（dlopen libX11，main.cpp 错误
  handler 先例；drawgui 不暴露 SDL_Window*，SDL pointer-property 路线没有句柄可查，
  XOpenDisplay 是侵入最小的拿 Display* 方式）。无 EGL 上下文（GLX/无）→ 跳过 X11/WL，
  只传 DRM。参数形态：`MPV_RENDER_PARAM_X11_DISPLAY` / `WL_DISPLAY` 存指针原值
  （native_resource_map size=0），`MPV_RENDER_PARAM_DRM_DISPLAY_V2` 在 create 时 memcpy
  结构体（栈上构造即可；vaapi 只读 `render_fd`）。句柄/fd 不关（进程生命周期，同 WSL
  dlopen 钉住约定）。DRM render node：`/dev/dri/renderD128` 优先，否则扫 `/dev/dri/renderD*`
  （O_RDWR → O_RDONLY）。
- **可观测性**：`mpv.hwdecMode()` → `{mode, label}`（mode = mpv `hwdec-current`，解码器
  未出帧时属性不可用，同样映射 "no"；label = `zero-copy (vaapi)` / `copy (vaapi-copy)` /
  `software`）。video.ts 在首个 GL 帧记一行 `[video] hwdec: <label>`（MMPLAYER_LOG /
  MMPLAYER_DEBUG 门控）并写 `hwdecSig`（toSw 清空）；about.ts 诊断 Video 行显示
  `hwdec=<label>`。
- **诚实说明（钉住的 libmpv v0.1.4）**：该构建 meson 配置 egl/x11/wayland/gbm 全关、
  仅 drm+vaapi+vaapi-drm 开（libplacebo 静态链接）；libmpv GL render ctx 走老 GL 渲染器
  （RA_GL），`ra_pl_get()`=NULL，vaapi interop 只编出 `dmabuf_interop_pl`（需 libplacebo
  GPU）→ **GL ctx 上注册不了任何 hwdec 设备 → vaapi 直连永远选不上 → 本构建期望模式为
  `copy (vaapi-copy)` 或 `software`**。零拷贝需 egl/x11(+wayland) 重编 libmpv；native
  display 参数照传（未消费的 native resource 是惰性的），未来 egl-enabled 构建 / native
  Linux 才消费。WSL2（vgem renderD128 + `LIBVA_DRIVER_NAME=d3d12`）因此只能证明回退路径
  （vaapi-copy，同 c7758ef 的验证结论）。

### 实现前分析（存档）
当前一帧（1080p RGBA ≈ 8MB）的路径：GPU 解码（vaapi d3d12-copy）→ 拷回 sysmem →
mpv SW render 转 RGBA → bridge → `dg_node_set_image_rgba`（catalog 拷贝一份）→
Skia CPU 光栅混进 UI 帧 → SDL 窗口表面呈现。瓶颈不在 mpv 在呈现层：drawgui 刻意
无 GL/GPU 上下文（Skia 光栅 surface + `SDL_UpdateWindowSurfaceRects`，见
`platform/sdl3/window_manager.cpp` 注释），视频帧必须落进 CPU 帧。

已做的便宜优化：bridge 用外部 ArrayBuffer（`JS_NewArrayBuffer`，realloc=NULL）替代
`JS_NewArrayBufferCopy`——宿主 `video_buf` 持久复用，唯一消费者同步拷贝，省一次整帧
memcpy。

方案 A（真零拷贝）= 真 vaapi + mpv GL/Vulkan render API（帧留 GPU 纹理）+ drawgui 换
Skia GPU 呈现 + image 节点收外部纹理。paint 代码不用重写（SkCanvas API），死的是
raster surface + SDL 表面层。互操作矩阵：native Linux 最干净（dma-buf FD → GL external
memory）；Windows 次之（d3d11va shared handle）；WSL 最野（D3D12 heap 导入，坑最多，
却是日常开发环境）。数周到数月级，属 drawgui 下一个大版本（"GPU 呈现"），不是 mmplayer
补丁。

触发条件：4K60/HDR 播放、笔记本电池续航、或可视化引擎级需求出现时再启动。
当前 33ms 轮询拉帧（`FRAME_MS`）在 24-60fps 内容下延迟 <1 帧，不可感知，不动。

## 已修：关窗/退出崩溃（2026-12-16 取证，2026-12-25 收尾）

历史现场：播过视频再退出，按关法分三种结局：drawgui 标题栏关闭按钮（内部 request_close）→ 0；
pkill（SIGTERM → JS `__mmOnSignal` → ui.quit）→ 0；xdotool windowclose（WM_DELETE）→ 134；
用户的 WSLg 关闭按钮 → 139。两条独立崩溃链，证据在 `/tmp/opencode/vidrepro/`（crash1-4.txt、core1.txt、
hang1.txt、gdb*.txt；core_pattern 指向该目录的 core.%e.%p，重启还原）。

**139（用户路径）— vaapi-d3d12 链 dlclose 撞 core 线程退出析构。** 链：libva →
d3d12_drv_video.so（libgallium 的符号链接）→ libd3d12.so → libd3d12core.so；
`mpv_terminate_destroy()` 在 core 线程退出/join 之前把整条链 dlclose。dmesg 两种签名、
同一根因：析构派发跳进已 unmap 的链镜像；或 core 线程 dtor 里 `call [rax+8]`，rax 指向已 unmap 的表。
修法：`setup_hwdec_env`（`src/mod_mpv.cpp:153-170`）用 RTLD_NODELETE 钉整条链，使 dlclose 变 no-op；
`~Mpris` joinable 就 detach（`src/mod_media.cpp:161-162`）作安全网；MPRIS `Quit` 改走 JS `shutdown`
（`src/mod_media.cpp:383` → `app/media.ts:82` → `app/main.ts:231`）。

**134 — exit() 中断撞 ~Mpris。** WM_DELETE → 窗口在 SDL pump 里被拆 → SDL3 的 X 请求打在已销毁
窗口 → BadWindow → XSync → `_XDefaultError` → `exit()` → 静态析构 `~Mpris` → `std::thread`
仍可 join → terminate → abort（core1.txt 全链 bt）。修法：`src/main.cpp:65-127` 装 X error
handler 吞资源消失类错误（BadWindow 3 / BadPixmap 4 / BadDrawable 9），并给外部销毁兜底 kick
shutdown；其余交旧 handler。

**验证矩阵（目标三路均 0）：** 标题栏点击、xdotool windowclose、pkill 三路。当前在新一轮 Xvnc/Weston 隔离环境里
`xdotool windowclose` 路径仍有挂起（WM 只 DestroyNotify，不发 WM_DELETE_WINDOW，详见下文），
需要真实窗口管理器（发 WM_DELETE_WINDOW）或用户 WSLg 环境复测；SIGTERM 与标题栏关闭路径无崩溃。

## 已知环境限制：Weston X11 后端的 windowclose 语义（2026-12-25）

隔离验证环境 `DISPLAY=:0`（Weston WM）下，`xdotool windowclose` / `wmctrl` 类请求不是向窗口发
`WM_DELETE_WINDOW` ClientMessage，而是直接销毁窗口（X11 事件序列 `ClientMessage 0x136(_SDL_WAKEUP)` →
`DestroyNotify` → `UnmapNotify` → SDL3/XInput2 BadWindow），不经过 SDL 的
`SDL_EVENT_WINDOW_CLOSE_REQUESTED` → drawgui `window_closed` 路径；纯 SDL3 C 程序、drawgui
`02_hello_js` 示例与 EX 均无法从这条路径收到关闭事件。装吞 BadWindow 的 X error handler
只能避免 134/139，却会让应用停留在无窗口事件循环中（挂起）；放行默认 handler 则以
`BadWindow` exit(1) 退出。不让默认 handler exit 就不能闭环：这是 WM 行为与 SDL3 事件源的问题，
不是 EX/drawgui 的 JS 退出逻辑缺陷。在会发 `WM_DELETE_WINDOW` 的 WM（WSLg、普通 X11 WM）上
`window_closed` → JS `shutdown` → `ui.quit(0)` 才会触发。
