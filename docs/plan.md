# mmplayer 现状

v1.0.0（drawgui v0.4.0，libmmpv v0.1.0；TS + JSX），架构与模块见 `docs/rewrite.md`。

## 已有功能
- 文件夹扫描（增量）、标签缓存、媒体库（全部 / 音乐 / 视频筛选，音乐页歌手下拉，文件夹分组，“类型”列）、用户歌单。
- 视频：本地视频播放（画面按区域大小渲染，≤1080p）、正在播放页统一容纳音频 / 视频、全屏（隐藏界面，音频为封面 + 歌词）、封面默认图标、行右键菜单与详细信息、空闲提示页。
- 虚拟化歌曲表、搜索、播放队列、播放模式（顺序/循环/单曲/随机）。
- libmpv 播放、播放栏（进度/音量）、正在播放页与歌词（LRC，多编码）。
- 封面（内嵌/文件夹）、亮/暗主题与四套主题（Fluent 2 / Material 3 / Ant Design / shadcn）、全局快捷键、拖放、系统媒体会话。
- 状态恢复：当前曲目与进度、队列、歌单、音量、模式、主题、库文件夹。

- 插件系统（兼容 andyplayer 的音乐 / 视频 / 歌词插件，id 为 `mm.<类型>.<名字>`）、插件管理页（含官方插件仓库安装）、在线页（分类 音乐 / 视频 / 歌词；推荐 / 搜索 / 专辑 / 歌单 / 电台；歌词搜索与预览应用）。
- 数据目录：`mmplayer.json`，默认便携（见 `docs/config.md`）。

## 待办：在线视频播放
规范（`mmplayer-plugins` 的 `mmplayer-ex` 分支 README）已定：`getMediaSource` 可返回 `kind: 'video'` 与 `audioUrl`（分离的音频流，作为外挂音轨）。
已用 mpv 实测：`loadfile <url> replace -1 audio-file=<audioUrl>,…`（选项值须用 `key=%字节长%值` 形式，URL 里有逗号）可同步播放 DASH 画面 + 音频，请求头对两路共用。
宿主还缺：在线视频条目的识别（`isVideoPath` 只看扩展名；需要按插件 `type` / `kind` 判断，影响 now 页、播放栏、类型列、`video.show`）、`player.ts` 传入 `audio-file`、封面 / 默认图标的视频判断。

## 约定
- 数据层不依赖 UI；派生状态在 `vm.ts`；视图只读 signal。
- 无测试套件；验证 = `tsc --noEmit -p app` + 构建 + 无头启动（见 `AGENTS.md`）。
- 不改 drawgui；缺口记录后最小绕过。

## 缓行方案：视频 GPU 零拷贝（方案 A）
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

## 缓行：关窗/退出崩溃（2026-12-16 取证闭环，修复待做）

播过视频再退出，按关法分三种结局：drawgui 标题栏关闭按钮（内部 request_close）→ 0；
pkill（SIGTERM → JS `__mmOnSignal` → ui.quit）→ 0；xdotool windowclose（WM_DELETE）→ 134；
用户的 WSLg 关闭按钮 → 139。wmctrl -i -c 最近被 Weston 无视（早前两次却出过 139，未解）。
两条独立崩溃链，证据都在 `/tmp/opencode/vidrepro/`（crash1-4.txt、core1.txt、hang1.txt、
gdb*.txt；core_pattern 仍指向该目录的 core.%e.%p，重启还原）：

**139（用户路径）— vaapi-d3d12 链 dlclose 撞 core 线程退出析构。** 链：libva →
d3d12_drv_video.so（libgallium 的符号链接）→ libd3d12.so → libd3d12core.so；
`mpv_terminate_destroy()` 在 core 线程退出/join 之前把整条链 dlclose。dmesg 两种签名、
同一根因：
- `ip == fault ≈ 镜像+0xb10`（error 14）：析构派发跳进已 unmap 的链镜像（用户那次 +
  早期复现 6 条记录全是这个）；
- `ip` 在 libd3d12core.so[+0x36b48b]（error 4）：core 线程 dtor 里 `call [rax+8]`，
  rax 指向的表在已 unmap 的镜像里（三次运行 RAX 页内偏移恒 0x980）。

现有缓解只钉了 libd3d12core（`setup_hwdec_env`，RTLD_NODELETE）——不够，表/析构在
其余链镜像里。**修法**：`setup_hwdec_env` 钉整条链（自家句柄让引用计数 >0 → dlclose
变 no-op，fini/unmap/堆全不动）：libd3d12core、libd3d12、/usr/lib/dri/d3d12_drv_video.so、
libva.so.2、libva-drm.so.2。注意 libva 可能按与路径不同的名字 dlopen 驱动——钉完跑一次
查 maps 里 gallium 是否单份，双份就按 libva 用的名字补钉。

**134 — exit() 中断撞 ~Mpris。** WM_DELETE → 窗口在 SDL pump 里被拆 → SDL3 的 X 请求
打在已销毁窗口 → BadWindow → XSync → `_XDefaultError` → `exit()` → 静态析构 `~Mpris`
→ `std::thread` 仍可 join → terminate → abort（core1.txt 有全链 bt：abort ← terminate ←
~Mpris ← exit ← _XDefaultError ← XSync ← SDL3 ← pump）。正常路径没事：`shutdown_media`
→ `mpris_stop()`（mod_media.cpp:543）先 join 再走 `shutdown_mpv`。修法（两个都做）：
`~Mpris` 里 joinable 就 detach（安全网）；main.cpp 装 X error handler（XSetErrorHandler
吞 BadWindow、其余交还旧 handler）从源头拦 exit()——SDL3 可能后装盖掉，装完用 xdotool
windowclose 实测。

顺带缺口：MPRIS `Quit`（mod_media.cpp:376）只 push mpv "quit"，JS 不认 "shutdown" 事件
（main.ts:179 注释声称 MPRIS quit 是退出路径之一）→ mpv 死了 app 还活着。

复现配方：`ulimit -c unlimited`（新 shell 默认 0，坑过两次）→ config current=4/pos=0.5
（队列该位是视频）→ 启动等 MPRIS → PlayPause（启动是暂停态）→ 关窗。验证矩阵：标题栏
点击、xdotool windowclose、pkill 三路都 0 才算修完。
