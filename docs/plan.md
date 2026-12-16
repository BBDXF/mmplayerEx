# mmplayer 现状

v1.0.0（drawgui v0.4.0，libmmpv v0.1.0；TS + JSX），架构与模块见 `docs/rewrite.md`。

## 已有功能
- 文件夹扫描（增量）、标签缓存、全部歌曲/歌手/专辑/文件夹分组、用户歌单。
- 虚拟化歌曲表、搜索、播放队列、播放模式（顺序/循环/单曲/随机）。
- libmpv 播放、播放栏（进度/音量）、正在播放页与歌词（LRC，多编码）。
- 封面（内嵌/文件夹）、亮/暗主题与四套主题（Fluent 2 / Material 3 / Ant Design / shadcn）、全局快捷键、拖放、系统媒体会话。
- 状态恢复：当前曲目与进度、队列、歌单、音量、模式、主题、库文件夹。

- 插件系统（兼容 andyplayer 的音乐/歌词插件）、插件管理页、在线页（搜索/推荐/专辑/歌单/电台）、歌词插件。
- 数据目录：`mmplayer.json`，默认便携（见 `docs/config.md`）。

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
